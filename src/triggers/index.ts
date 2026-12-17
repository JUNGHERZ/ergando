// Trigger registry: holds the active source instances, built from the
// registry's sources (src/registry/), reloads them on every pass (a saved
// change takes effect without a restart) and provides the overview for
// CLI, API and UI. It notes every fetch of a pass (when, how it
// went, what it brought; src/triggers/fetches.ts), tells where a source stands
// (a mailbox's mark, a schedule's position) and tests a source step by step
// without changing anything.

import type { AppConfig } from "../core/config.js";
import type { MailAdapter, MailServerOffers, MailSignInWait } from "../core/types.js";
import type { StateStore } from "../core/store.js";
import type { DbClock } from "../core/db-clock.js";
import type { Registry } from "../registry/store.js";
import {
  elapsed,
  mailToItem,
  specFingerprint,
  type CollectContext,
  type IncomingItem,
  type SourceMark,
  type SourceSpec,
  type SourceTestResult,
  type SourceWatch,
  type TestStep,
  type TriggerSource,
} from "./types.js";
import { FetchLog, isStoreError, type FetchStatus } from "./fetches.js";
import { isSaid, said, SaidError, sameText, say, textOf, type Text } from "../i18n/said.js";
import { itemId } from "../core/ids.js";
import { serialized } from "../core/serial.js";
import { WebhookTrigger } from "./webhook.js";
import { redactSpec, specFromSource, type SecretVault } from "./specs.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { ImapMailAdapter } from "../tools/mail-imap.js";
import type { ImapClient, ImapRole } from "../tools/imap-session.js";
import { NoMailboxAdapter } from "../tools/mail-none.js";
import { join } from "node:path";
import type { Db } from "mongodb";
import { CronTrigger, CursorStore } from "./cron.js";
import { ManualInputError, ManualQueue, ManualTrigger, type ManualInput } from "./manual.js";
import type { InboxStore } from "../core/inbox.js";
import { MailverseSource, normalizeAddress, smtpAddressOf, SmtpSource } from "./inbound.js";
import type { SmtpReceiverState } from "./smtp-receiver.js";
import { StoredMailAdapter } from "../tools/mail-stored.js";
import { NotionTriggerSource, type NotionHandle } from "./notion-source.js";
import type { NotionClientOptions } from "../notion/client.js";

/**
 * A mailbox's high-water mark in one folder: the UIDVALIDITY the
 * UIDs belong to, the last UID handed to the inbox, when the mark began and
 * when a pass last read the folder. While older mails are collected again
 * (a backfill, a server reset, an upgrade), `rescan` says from which date on
 * and how far it got: UIDs above `after` up to `upto`, the mark when it began.
 * With CONDSTORE `uidnext` and `modseq` are the folder's UIDNEXT and
 * HIGHESTMODSEQ when a pass last took everything above the mark: a pass that
 * finds both so skips its search.
 */
export interface MailCursor {
  uidvalidity: number;
  last_uid: number;
  started_at: string;
  /** When a pass last read the folder through: a reset rescans from shortly before it */
  checked_at?: string;
  uidnext?: number;
  modseq?: string;
  rescan?: { since: string; after: number; upto: number; stuck?: StuckTries };
  /** Resets in a row: a server that hands out a new UIDVALIDITY on every connection */
  resets?: number;
  /** A new mail the server would not hand out, and how many passes in a row */
  stuck?: StuckTries;
  /** Before 0.3.6: the date a rescan from the mark ran from (`last_uid` was then how far it got) */
  rescan_since?: string;
}

/** A mail the server refused, by its UID, and how many passes in a row it did */
interface StuckTries {
  uid: number;
  tries: number;
}

/** The cursor key of a mailbox folder; a source deleted and created anew begins a mark of its own. */
function mailCursorKey(spec: SourceSpec, folder: string): string {
  return `mail:${spec.name}:${spec.since ?? ""}:${folder}`;
}

/** How far back a rescan after a reset reaches before the last pass (IMAP's SINCE counts whole days) */
const RESCAN_MARGIN_MS = 24 * 3_600_000;

/** After this many passes in a row that the server refused a mail, the source goes on without it */
const STUCK_TRIES = 3;

/** Which of these item IDs the inbox has (rescans skip them without downloading the mail) */
export type KnownItems = (ids: string[]) => Promise<Set<string>>;

/** What a mailbox source reads from the inbox */
interface MailInbox {
  known: KnownItems;
  /** When the newest item of the source in a folder arrived, counting only those since a time */
  newest: (source: string, opts: { folder: string; since?: string }) => Promise<string | null>;
}

interface MailSourceOptions {
  name: string;
  kind: "fake" | "imap";
  folder: string;
  maxEmails: number;
  cursors?: CursorStore;
  key?: string;
  /** When the source was created: a source of the same name from before is another one */
  createdAt?: string;
  /** Where a newly connected mailbox begins: with the mails arriving from now on, or with all in the folder */
  start: "now" | "all";
  /** What the inbox has of this source: for a rescan and for a source older than its mark */
  inbox?: MailInbox;
  /** A connection of its own for a test (a real mailbox): it signs in anew and does not wait behind a pass */
  probe?: () => MailAdapter;
  /** How long a test waits in all, every step together */
  testTimeoutMs: number;
  /** Waits for news with IMAP IDLE while a daemon runs (idle: false in the source switches it off) */
  idle?: boolean;
}

/** HIGHESTMODSEQ `now` is lower than `before` (both known): against RFC 7162 without a new UIDVALIDITY */
function wentBack(before: string | undefined, now: string | undefined): boolean {
  if (before === undefined || now === undefined) return false;
  try {
    return BigInt(now) < BigInt(before);
  } catch {
    return false;
  }
}

/**
 * Mail adapter as a trigger source (fake and imap use the same wrapper). With
 * UIDs and the database it collects only mails above its high-water mark,
 * oldest first, and moves the mark once they are in the inbox (commit). Older
 * mails come again only on request or after a server reset: a rescan looks for
 * mails dated since a day, one page per pass after the new mail, skipping
 * what the inbox has; new mail never waits for it, and an error in the rescan
 * holds back only the rescan.
 */
class MailTriggerSource implements TriggerSource {
  name: string;
  kind: string;
  description: Text;
  /** The mark this pass reached and the mark it read: written once the mails are in the inbox, unless someone changed it since */
  private pending: { next: MailCursor; read: string | null } | null = null;
  private readonly folder: string;
  private readonly maxEmails: number;
  private readonly cursors: CursorStore | undefined;
  private readonly key: string | undefined;
  /** Since when no daemon waits for news here (built, or the wait stopped) */
  private unwatchedSince = new Date().toISOString();

  constructor(
    readonly mail: MailAdapter,
    private readonly opts: MailSourceOptions,
  ) {
    this.name = opts.name;
    this.kind = opts.kind;
    this.folder = opts.folder;
    this.maxEmails = opts.maxEmails;
    this.cursors = opts.cursors;
    this.key = opts.key;
    this.description = opts.kind === "imap" ? said("source.desc.mailbox", { mode: mail.mode, folder: opts.folder }) : said("source.desc.fake", { folder: opts.folder });
  }

  async collect(): Promise<IncomingItem[]> {
    const { cursors, key } = this;
    if (!cursors || !key || !this.mail.listSince || !this.mail.folderState) {
      // Without UIDs or a database: every mail in the folder, the inbox keeps each once
      const msgs = await this.mail.list(this.folder, false, this.maxEmails);
      return msgs.map((m) => mailToItem(this.name, this.folder, m));
    }
    const read = await cursors.get(key);
    const now = new Date().toISOString();
    let cur = parseCursor(read);
    if (!cur) {
      const st = await this.mail.folderState(this.folder);
      const newest = await this.newestBeforeMarks();
      if (newest) {
        // A source from before the marks (0.3.1 or older): what came while Ergando was stopped comes still
        const since = new Date(Date.parse(newest) - RESCAN_MARGIN_MS).toISOString();
        cur = { uidvalidity: st.uidvalidity, last_uid: st.uidnext - 1, started_at: now, rescan: { since, after: 0, upto: st.uidnext - 1 } };
      } else if (this.opts.start === "now") {
        // Newly connected: nothing from before; older mails only on request (sources.backfill)
        await cursors.replace(key, null, JSON.stringify({ uidvalidity: st.uidvalidity, last_uid: st.uidnext - 1, started_at: now, checked_at: now }));
        return [];
      } else {
        cur = { uidvalidity: st.uidvalidity, last_uid: 0, started_at: now };
      }
    } else if (cur.rescan_since !== undefined) {
      // A mark from 0.3.2 to 0.3.5 in the middle of a rescan: `last_uid` was how far it got, not the top.
      // Above it lies the rest of that rescan (with its date) and only above the top new mail.
      const st = await this.mail.folderState(this.folder);
      const { rescan_since: since, ...rest } = cur;
      const top = st.uidvalidity === cur.uidvalidity ? Math.max(cur.last_uid, st.uidnext - 1) : cur.last_uid;
      cur = { ...rest, last_uid: top, rescan: { since, after: cur.last_uid, upto: top } };
    }
    const items: IncomingItem[] = [];
    let next: MailCursor;
    // New mail first, above the mark; nothing is downloaded if the folder was renumbered, nothing searched if it stands as the last whole pass left it (CONDSTORE)
    const seen = typeof cur.uidnext === "number" && typeof cur.modseq === "string" ? { uidnext: cur.uidnext, modseq: cur.modseq } : undefined;
    const got = await this.mail.listSince(this.folder, cur.last_uid, this.maxEmails, cur.uidvalidity, seen);
    if (got.uidvalidity !== cur.uidvalidity) {
      // The server reset the folder: its UIDs mean nothing any more. New mail continues from its top; what
      // came since shortly before the last pass is looked for by date (the inbox has the rest once), and
      // an older date a rescan was asked for still holds
      const st = await this.mail.folderState(this.folder);
      const fromLastPass = Date.parse(cur.checked_at ?? cur.started_at) - RESCAN_MARGIN_MS;
      const asked = cur.rescan ? Date.parse(cur.rescan.since) : Number.NaN;
      const since = new Date(Number.isNaN(asked) ? fromLastPass : Math.min(asked, fromLastPass)).toISOString();
      if (cur.rescan) console.warn(`[triggers] Quelle "${this.name}": ${this.folder} wurde auf dem Server neu nummeriert; das Nachholen ab ${since.slice(0, 10)} beginnt von vorn`);
      const resets = (cur.resets ?? 0) + 1;
      if (resets === 3) console.warn(`[triggers] Quelle "${this.name}": der Server vergibt bei jedem Durchlauf eine neue UIDVALIDITY für ${this.folder}; Ergando sammelt dort nach Datum ein`);
      next = { uidvalidity: st.uidvalidity, last_uid: st.uidnext - 1, started_at: cur.started_at, checked_at: now, resets, rescan: { since, after: 0, upto: st.uidnext - 1 } };
    } else {
      items.push(...got.mails.map((m) => mailToItem(this.name, this.folder, m)));
      const top = got.mails.length > 0 ? (got.mails[got.mails.length - 1]?.uid ?? cur.last_uid) : cur.last_uid;
      const { resets: _resets, stuck: _stuck, uidnext: _uidnext, modseq: _modseq, ...rest } = cur;
      next = { ...rest, last_uid: Math.max(cur.last_uid, top), checked_at: now };
      if (wentBack(cur.modseq, got.seen?.modseq)) {
        console.warn(`[triggers] Quelle "${this.name}": HIGHESTMODSEQ von ${this.folder} ging zurück (${cur.modseq} → ${got.seen?.modseq}) ohne neue UIDVALIDITY; Ergando sucht wie ohne CONDSTORE`);
      }
      // The folder as this pass found it, when it took everything above the mark: the next pass that finds it so has nothing to do
      if (got.complete && got.seen?.modseq !== undefined) {
        next.uidnext = got.seen.uidnext;
        next.modseq = got.seen.modseq;
      }
      if (got.stuck) {
        const tries = cur.stuck?.uid === got.stuck.uid ? cur.stuck.tries + 1 : 1;
        if (tries >= STUCK_TRIES) {
          console.warn(`[triggers] Quelle "${this.name}": Die Mail mit UID ${got.stuck.uid} in ${this.folder} gibt der Server nicht heraus (${got.stuck.reason}); nach ${tries} Durchläufen geht es ohne sie weiter`);
          next.last_uid = Math.max(next.last_uid, got.stuck.uid);
        } else next.stuck = { uid: got.stuck.uid, tries };
      }
    }
    // Then one page of older mails, if a rescan runs; its failure holds back only the rescan
    const rescan = next.rescan;
    if (rescan && this.mail.rescan) {
      try {
        const page = await this.mail.rescan(this.folder, {
          since: new Date(rescan.since),
          afterUid: rescan.after,
          uptoUid: rescan.upto,
          limit: this.maxEmails,
          expect: next.uidvalidity,
          known: async (messageIds) => {
            const inbox = this.opts.inbox;
            if (!inbox) return new Set();
            const ids = new Map(messageIds.map((m) => [itemId("email", this.name, m), m]));
            const have = await inbox.known([...ids.keys()]);
            return new Set([...have].map((id) => ids.get(id) ?? ""));
          },
        });
        // Renumbered meanwhile: the rescan stays as it is, the next pass handles the reset
        if (page.uidvalidity === next.uidvalidity) {
          items.push(...page.mails.map((m) => mailToItem(this.name, this.folder, m)));
          const { stuck: _stuck, ...range } = rescan;
          if (page.stuck) {
            const tries = rescan.stuck?.uid === page.stuck.uid ? rescan.stuck.tries + 1 : 1;
            if (tries >= STUCK_TRIES) {
              console.warn(`[triggers] Quelle "${this.name}": Die ältere Mail mit UID ${page.stuck.uid} in ${this.folder} gibt der Server nicht heraus (${page.stuck.reason}); nach ${tries} Durchläufen geht das Nachholen ohne sie weiter`);
              next.rescan = { ...range, after: page.stuck.uid };
            } else next.rescan = { ...range, after: page.nextUid ?? range.after, stuck: { uid: page.stuck.uid, tries } };
          } else if (page.nextUid === null) delete next.rescan;
          else next.rescan = { ...range, after: page.nextUid };
        }
      } catch (err) {
        // New mail goes on; the same page comes again with the next pass
        console.warn(`[triggers] Quelle "${this.name}": Nachholen in ${this.folder} fehlgeschlagen (${err instanceof Error ? err.message : String(err)}); neuer Versuch im nächsten Durchlauf`);
      }
    } else if (rescan) delete next.rescan;
    this.pending = { next, read };
    return items;
  }

  /**
   * The newest inbox item of a source that never had a mark (0.3.1 or older),
   * from this folder and since the source was created; null for any other: a
   * source that has a mark in another folder (the folder changed) or one
   * created anew under an old name begins like a new one.
   */
  private async newestBeforeMarks(): Promise<string | null> {
    const inbox = this.opts.inbox;
    if (!inbox || !this.cursors) return null;
    if (await this.cursors.anyWithPrefix(`mail:${this.name}:`)) return null;
    return inbox.newest(this.name, { folder: this.folder, ...(this.opts.createdAt ? { since: this.opts.createdAt } : {}) });
  }

  async commit(): Promise<void> {
    if (!this.pending || !this.cursors || !this.key) return;
    const { next, read } = this.pending;
    this.pending = null;
    // Only over the mark this pass read: a backfill in between keeps its rescan, the next pass reads anew
    await this.cursors.replace(this.key, read, JSON.stringify(next));
  }

  /** The mark in its folder as it stands (sources.get); null before the first pass set one */
  async mark(): Promise<SourceMark | null> {
    if (!this.cursors || !this.key) return null;
    const cur = parseCursor(await this.cursors.get(this.key));
    if (!cur) return null;
    return {
      kind: "mailbox",
      folder: this.folder,
      uidvalidity: cur.uidvalidity,
      last_uid: cur.last_uid,
      started_at: cur.started_at,
      checked_at: cur.checked_at ?? null,
      ...(cur.rescan ? { backfill: { since: cur.rescan.since, after: cur.rescan.after, upto: cur.rescan.upto } } : {}),
      ...(typeof cur.uidnext === "number" && typeof cur.modseq === "string" ? { uidnext: cur.uidnext, modseq: cur.modseq } : {}),
    };
  }

  /** Waits for news in its folder (IMAP IDLE on a connection of its own), unless the source switched that off */
  watch(onNews: () => void): void {
    if (this.opts.idle !== true || !this.mail.watch) return;
    this.mail.watch(this.folder, onNews);
  }

  async unwatch(): Promise<void> {
    if (this.mail.watchState?.()) this.unwatchedSince = new Date().toISOString();
    await this.mail.unwatch?.();
  }

  /** Its passes after the server refused their sign-in: how often, why, and when they sign in again */
  signInWait(): MailSignInWait | null {
    return this.kind === "imap" ? (this.mail.signInWait?.() ?? null) : null;
  }

  /** How it learns of new mail (sources.get): waiting in IDLE, or polling and why */
  watching(): SourceWatch | undefined {
    if (this.kind !== "imap" || !this.mail.watchState) return undefined;
    if (this.opts.idle !== true) return { mode: "polling", reason: "off", since: this.unwatchedSince };
    return this.mail.watchState() ?? { mode: "polling", reason: "stopped", since: this.unwatchedSince };
  }

  /**
   * The test of a mailbox (sources.test): connect and sign in (a real
   * mailbox on a connection of its own), open the folder read-only, and count
   * the mails above the mark without downloading them. Nothing moves: not the
   * mark, not a flag, nothing goes into the inbox. One deadline holds for the
   * whole test, not for each step; past it the answer
   * names the step that was under way, and the test's connection is closed.
   */
  async test(): Promise<SourceTestResult> {
    const mail = this.opts.probe?.() ?? this.mail;
    const steps: TestStep[] = [];
    let step: TestStep["step"] = "connect";
    let start = performance.now();
    const limit = this.opts.testTimeoutMs;
    let late = false;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        late = true;
        reject(new SaidError(said("source.test_timeout", { name: this.name, seconds: Math.max(1, Math.round(limit / 1000)) })));
      }, limit);
    });
    const run = async (): Promise<SourceTestResult> => {
      let offers: MailServerOffers | undefined;
      if (mail.connect) {
        // What the server offers: IDLE lets the source wait for news, CONDSTORE spares the search of an unchanged folder
        offers = (await mail.connect()) ?? undefined;
        steps.push({ step, ok: true, ms: elapsed(start), ...(offers ? { idle: offers.idle, condstore: offers.condstore } : {}) });
        // Signed in on the test's own connection: the passes that wait after refused sign-ins begin anew at once
        if (mail !== this.mail) this.mail.retrySignIn?.();
      }
      step = "folder";
      start = performance.now();
      if (!mail.examine) throw new SaidError(said("source.cannot_examine", { name: this.name }));
      const box = await mail.examine(this.folder);
      steps.push({ step, ok: true, ms: elapsed(start), folder: this.folder, exists: box.exists, uidvalidity: box.uidvalidity, uidnext: box.uidnext });
      step = "new";
      start = performance.now();
      const { waiting, mark, reset } = await this.waitingAbove(mail, box);
      // A pass takes at most max_emails of them; the others come with the passes after it
      const next = waiting === null ? null : Math.min(waiting, this.maxEmails);
      steps.push({ step, ok: true, ms: elapsed(start), new_items: next, waiting, max_emails: this.maxEmails, mark, start: this.opts.start, ...(reset ? { reset: true } : {}) });
      return { ok: true, steps, new_items: next, waiting, facts: { folder: this.folder, uidvalidity: box.uidvalidity, ...(offers ? { idle: offers.idle, condstore: offers.condstore } : {}) } };
    };
    try {
      return await Promise.race([run(), deadline]);
    } catch (err) {
      // Said in the caller's language by sources.test; words from a mail server pass as they came
      let error: Text = textOf(err);
      if (isStoreError(err)) {
        // Every token reads the answer: a driver's words (a host, a database) stay in the server log
        console.error(`[triggers] Test der Quelle "${this.name}": Datenbank: ${say("de", error)}`);
        error = said("source.store_failed");
      }
      // The steps up to now: one that ends after the deadline does not join the answer
      const done = [...steps, { step, ok: false, ms: elapsed(start), error }];
      return { ok: false, steps: done, error, facts: { folder: this.folder } };
    } finally {
      clearTimeout(timer);
      if (mail !== this.mail) {
        // The test's own connection goes; past the deadline the answer does not wait for a server that keeps silent
        const closing = mail.dispose().catch(() => undefined);
        if (!late) await closing;
      }
    }
  }

  /**
   * What waits in the folder for the passes: the mails above the mark; with no
   * mark yet nothing (start now) or every mail (start all); null when it is not
   * known (no database, a source from before the marks, a renumbered folder).
   */
  private async waitingAbove(
    mail: MailAdapter,
    box: { uidvalidity: number; exists: number },
  ): Promise<{ waiting: number | null; mark: { uidvalidity: number; last_uid: number } | null; reset: boolean }> {
    if (!this.cursors || !this.key) return { waiting: null, mark: null, reset: false };
    const cur = parseCursor(await this.cursors.get(this.key));
    if (!cur) {
      if (await this.newestBeforeMarks()) return { waiting: null, mark: null, reset: false };
      return { waiting: this.opts.start === "now" ? 0 : box.exists, mark: null, reset: false };
    }
    const mark = { uidvalidity: cur.uidvalidity, last_uid: cur.last_uid };
    if (cur.uidvalidity !== box.uidvalidity || !mail.countAbove) return { waiting: null, mark, reset: cur.uidvalidity !== box.uidvalidity };
    const waiting = await mail.countAbove(this.folder, cur.last_uid, cur.uidvalidity);
    return { waiting, mark, reset: waiting === null };
  }

  /** Older mails again (sources.backfill): those dated `since` or later, up to the current mark, one page per pass. */
  async backfill(since: string): Promise<void> {
    if (!this.cursors || !this.key || !this.mail.folderState || !this.mail.rescan) throw new SaidError(said("source.no_uids", { name: this.name }));
    const st = await this.mail.folderState(this.folder);
    const cur = parseCursor(await this.cursors.get(this.key));
    const now = new Date().toISOString();
    const base: MailCursor =
      cur && cur.uidvalidity === st.uidvalidity && cur.rescan_since === undefined
        ? cur
        : { uidvalidity: st.uidvalidity, last_uid: st.uidnext - 1, started_at: cur?.started_at ?? now, checked_at: now };
    const { rescan_since: _old, rescan: _rescan, ...rest } = base;
    await this.cursors.set(this.key, JSON.stringify({ ...rest, rescan: { since, after: 0, upto: base.last_uid } }));
    this.pending = null;
  }

  async dispose(): Promise<void> {
    await this.mail.dispose();
  }
}

function parseCursor(raw: string | null): MailCursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as MailCursor;
    return typeof c.uidvalidity === "number" && typeof c.last_uid === "number" ? c : null;
  } catch {
    return null;
  }
}

export interface SourceStatus {
  name: string;
  kind: string;
  /** Said in the caller's language by sources.list and sources.get */
  description: Text;
  enabled: boolean;
  /** Load/build error (if the source is not running) */
  error?: Text;
  /** Displayed parameters (redacted) */
  params?: Record<string, unknown>;
}

/**
 * A source's test as sources.test answers it: ready or why not, its steps
 * with their durations, how long the whole test took, how many items the
 * next pass would bring, and further facts of the source (a mailbox's folder
 * and UIDVALIDITY).
 */
export type SourceTest = { ok: boolean; enabled: boolean; error?: Text; ms: number; steps: TestStep[]; new_items?: number | null; waiting?: number | null } & Record<string, unknown>;

/** How long a test waits for a mailbox at most, all its steps together: an answer in the UI should not take a minute */
const TEST_TIMEOUT_MS = 30_000;

/** Kinds whose items come into the inbox by themselves: no pass fetches from them */
const PUSH_KINDS: ReadonlySet<string> = new Set(["smtp", "mailverse"]);

export interface TriggerRegistry {
  sources: TriggerSource[];
  /** The webhook plugin (if a webhook source exists) — for the HTTP route */
  webhook?: WebhookTrigger;
  /** Is `name` an enabled webhook source? Only those accept POSTs. */
  hasWebhook(name: string): boolean;
  /** The dotted path whose value makes a post to this webhook source a signal too, if it has one */
  webhookSignalKey(name: string): string | undefined;
  /** Overview for CLI/HTTP/UI: name, type, description, status */
  describe(): SourceStatus[];
  /**
   * Collect the items of one loop pass. With `only`, just these sources: a
   * pass for one agent must not take queued items (webhook, manual) or due
   * schedules that other agents are waiting for. Nothing is committed: what a
   * source holds for it (the manual queue's claims) it gives back at once.
   */
  collectAll(only?: ReadonlySet<string>, ctx?: CollectContext): Promise<IncomingItem[]>;
  /**
   * One pass over every built source: collect, hand the items to
   * `ingest` (the inbox, which answers with the IDs that were new to it), and
   * only then let the source move on (`commit`). A source that fails is
   * reported and the others go on, and gives back what it holds for the pass
   * (`release`); each fetch is noted with its time, result and what it
   * brought. Returns the sources that delivered items.
   * With `only`, just these sources (news in a mailbox).
   */
  pollAll(
    ingest: (items: IncomingItem[]) => Promise<readonly string[] | void>,
    only?: ReadonlySet<string>,
    /** everySource: also the sources another core process holds (a pass a person asked for) */
    opts?: { everySource?: boolean },
  ): Promise<{ sources: string[]; items: number; errors: string[] }>;
  /**
   * Several core processes on one database: the sources one process at a time collects from and waits on
   * (built, enabled, neither a webhook nor mail that comes in by itself), each under a lease of its own
   */
  leasable?(): string[];
  /**
   * The sources this process holds the leases of: only they are collected by a timed pass and wait for news here; a
   * source given up stops waiting, one taken over begins to. null (the default, one process alone): every source
   */
  own?(sources: ReadonlySet<string> | null): Promise<void>;
  /** The last fetch of each source by name, from the database, with the creation time of the source it belongs to */
  fetches(): Promise<Map<string, FetchStatus & { since: string | null }>>;
  /** Where a source stands (sources.get): a mailbox's mark, a schedule's position; null when it has none */
  mark(source: string): Promise<SourceMark | null>;
  /**
   * The daemon waits for news: every built mailbox that can (IMAP with IDLE, not switched off) waits on a
   * connection of its own and calls `onNews` with its name when new mail came; sources built later join. With null,
   * every wait ends (its connection logs out). The CLI and tests that start no scheduler never wait.
   */
  watch?(onNews: ((source: string) => void) | null): Promise<void>;
  /** How a source learns of new mail (sources.get); null for one that cannot wait for news, or is off or broken */
  watching?(source: string): SourceWatch | null;
  /** An IMAP mailbox's passes after refused sign-ins (sources.get and sources.list); null otherwise */
  signInWait?(source: string): MailSignInWait | null;
  /** A test of a built source that changes nothing (sources.test) */
  test(source: string): Promise<SourceTest>;
  /** Collect a mailbox's older mails again, from `since` on (sources.backfill) */
  backfill(source: string, since: string): Promise<void>;
  /** Queue a manual run on a source of kind manual; returns the item ID */
  enqueueManual(source: string, input: ManualInput): Promise<string>;
  /**
   * The sources of kind smtp an address reaches: enabled,
   * built, and with that address (a +tag in it reaches the same source). Empty
   * for a foreign domain and for an unknown address alike.
   */
  inboundTargets(address: string): string[];
  /**
   * A source of kind mailverse by name: built and ready; `off` when switched off, `{ broken }` with the reason when it
   * could not be built (its secret cannot be opened, say); null when there is none
   */
  mailverseSource(name: string): MailverseSource | "off" | { broken: Text | null } | null;
  /** Load the registry's sources and build changed or new instances. */
  refresh(): Promise<{ added: string[]; removed: string[]; errors: Text[] }>;
  /**
   * Mail adapter of the source an item came from — looked up fresh from the
   * current state each time, so also after a reload. Sources without a mailbox
   * (webhook, unknown names) return a placeholder whose actions fail with a
   * clear message; there is no fallback to another mailbox.
   */
  resolveMail(sourceName: string): MailAdapter;
  /** A Notion source as built now, for notion.*; undefined when it is none, off or not ready */
  notion?(sourceName: string): NotionHandle | undefined;
  /** First mailbox currently built — only for the demo mailbox, never for routing. */
  primaryMail(): MailAdapter | undefined;
  disposeAll(): Promise<void>;
}

interface BuiltSource {
  spec: SourceSpec;
  fingerprint: string;
  source: TriggerSource;
  mail?: MailAdapter;
  error?: Text;
}

export interface TriggerRegistryOptions {
  /** The store's database: schedules keep their position there, manual runs their queue */
  db?: Db;
  /** The inbox: webhook posts go there before their answer */
  inbox?: InboxStore;
  /** Tests only: the clock of the schedules */
  now?: () => Date;
  /** Tests only: the IMAP connections of a mailbox source, a stand-in for ImapFlow (for the queues, or the wait for news) */
  imapClient?: (source: string) => (role: ImapRole) => ImapClient;
  /**
   * Tests only: how often a mailbox's wait for news renews its IDLE, how long news waits before it asks for a pass,
   * and the first wait after a refused sign-in
   */
  imapWatch?: { renewMs?: number; settleMs?: number; authRetryMs?: number };
  /** The vault: where ${vault:…} references of sources are opened */
  vault?: SecretVault | null;
  /** Tests only: how long a mailbox's test waits in all (default 30 s) */
  testTimeoutMs?: number;
  /** The state of Ergando's SMTP receiver, for the test of a source of kind smtp; null when it is off */
  smtpReceiver?: () => SmtpReceiverState | null;
  /** Tests only: how the Notion client of a source waits between tries */
  notionClient?: Partial<NotionClientOptions>;
  /**
   * Where ${env:…} references of sources are looked up (default: the process's environment). A tenant other than the
   * default one gets none: the installation's environment is not its to read
   */
  environment?: NodeJS.ProcessEnv;
  /**
   * The database's clock, the installation's: the claims of the manual queue's entries go by it, as leases and the
   * claims of runs do, since passes in several core processes compare them; without it the host's clock
   */
  clock?: Pick<DbClock, "now">;
}

export function buildTriggerRegistry(
  cfg: AppConfig,
  store: StateStore,
  agentRegistry: Registry,
  opts: TriggerRegistryOptions = {},
): TriggerRegistry {
  const built = new Map<string, BuiltSource>();
  let webhook: WebhookTrigger | undefined;
  const cursors = opts.db ? new CursorStore(opts.db) : undefined;
  // What the inbox has of a mailbox: a rescan skips it, a source older than its mark catches up from it
  const inbox = opts.inbox;
  const mailInbox: MailInbox | undefined = inbox
    ? { known: (ids: string[]) => inbox.existing(ids), newest: (source: string, o: { folder: string; since?: string }) => inbox.newestReceived(source, o) }
    : undefined;
  const clock = opts.clock;
  const manualQueue = opts.db ? new ManualQueue(opts.db, cfg.dataDir, clock ? { now: () => clock.now() } : {}) : undefined;
  const fetchLog = opts.db ? new FetchLog(opts.db) : undefined;
  const testTimeoutMs = opts.testTimeoutMs ?? TEST_TIMEOUT_MS;

  /** Who hears of news while the daemon waits for it; null while it does not */
  let onNews: ((source: string) => void) | null = null;
  /** The sources this core process holds (several processes on one database); null: every source */
  let owned: ReadonlySet<string> | null = null;
  const owns = (name: string): boolean => owned === null || owned.has(name);

  function mailSource(
    spec: SourceSpec,
    kind: "fake" | "imap",
    folder: string,
    maxEmails: number,
    start: "now" | "all",
    probe?: () => MailAdapter,
  ): MailSourceOptions {
    return {
      name: spec.name,
      kind,
      folder,
      maxEmails,
      ...(cursors ? { cursors } : {}),
      key: mailCursorKey(spec, folder),
      ...(spec.since ? { createdAt: spec.since } : {}),
      start,
      ...(mailInbox ? { inbox: mailInbox } : {}),
      ...(probe ? { probe } : {}),
      testTimeoutMs,
      // IDLE is on unless the source switches it off; it runs only where the server offers it
      ...(kind === "imap" ? { idle: spec.params.idle !== false } : {}),
    };
  }

  /** A built source waits for news while the daemon does: a mailbox with IDLE, enabled and not broken */
  function startWatch(entry: BuiltSource): void {
    if (!onNews || !entry.spec.enabled || entry.error || !entry.source.watch || !owns(entry.spec.name)) return;
    const name = entry.spec.name;
    entry.source.watch(() => onNews?.(name));
  }

  /** The IMAP adapter of a source; a test makes one of its own with a shorter deadline */
  function imapAdapter(spec: SourceSpec, timeoutMs?: number): ImapMailAdapter {
    return new ImapMailAdapter(
      {
        host: String(spec.params.host),
        port: typeof spec.params.port === "number" ? spec.params.port : 993,
        user: String(spec.params.user),
        password: String(spec.params.password),
        tls: spec.params.tls !== false,
        tlsVerify: spec.params.tls_verify !== false,
        starttls: spec.params.starttls !== false,
        smtp: cfg.smtp.host ? cfg.smtp : undefined,
      },
      { ...(opts.imapClient ? { client: opts.imapClient(spec.name) } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(opts.imapWatch ?? {}) },
    );
  }

  async function buildSource(spec: SourceSpec): Promise<BuiltSource> {
    const fp = specFingerprint(spec);
    if (!spec.enabled) {
      return { spec, fingerprint: fp, source: makeDisabledSource(spec) };
    }
    if (spec.kind === "fake") {
      const folder = typeof spec.params.folder === "string" ? spec.params.folder : "INBOX";
      // Fake mailbox: DATA_DIR/mailbox/<name>; the old default names keep DATA_DIR/mailbox
      const adapter = new FakeMailAdapter(
        spec.name === "fake-mailbox" || spec.name === "fake-demo"
          ? join(cfg.dataDir, "mailbox")
          : join(cfg.dataDir, "mailbox", spec.name),
      );
      const start = spec.params.start === "now" ? "now" : "all";
      const src = new MailTriggerSource(adapter, mailSource(spec, "fake", folder, cfg.maxEmailsPerRun, start));
      return { spec, fingerprint: fp, source: src, mail: adapter };
    }
    if (spec.kind === "imap") {
      const folders = Array.isArray(spec.params.folders) && spec.params.folders.length > 0
        ? (spec.params.folders as string[])
        : ["INBOX"];
      const adapter = imapAdapter(spec);
      const maxEmails = typeof spec.params.max_emails === "number" ? spec.params.max_emails : cfg.maxEmailsPerRun;
      const folder = folders[0] ?? "INBOX";
      // A real mailbox begins at its current mark unless the source says otherwise
      const start = spec.params.start === "all" ? "all" : "now";
      // A test signs in on a connection of its own: it times the sign-in and never waits behind a pass
      const src = new MailTriggerSource(adapter, mailSource(spec, "imap", folder, maxEmails, start, () => imapAdapter(spec, testTimeoutMs)));
      return { spec, fingerprint: fp, source: src, mail: adapter };
    }
    if (spec.kind === "cron") {
      if (!cursors) throw new SaidError(said("source.cron_needs_db"));
      return { spec, fingerprint: fp, source: new CronTrigger(spec.name, spec.params, cursors, opts.now, spec.since) };
    }
    if (spec.kind === "manual") {
      if (!manualQueue) throw new SaidError(said("source.manual_needs_db"));
      return { spec, fingerprint: fp, source: new ManualTrigger(spec.name, manualQueue) };
    }
    if (spec.kind === "webhook") {
      // One queue for all webhook sources; each item carries its hook name as source.
      webhook = webhook ?? new WebhookTrigger(store, opts.inbox);
      return { spec, fingerprint: fp, source: webhook };
    }
    // Mail that comes in by itself: nothing to collect, the items come into the inbox on their own;
    // their actions work from the raw mail kept with the item
    if (spec.kind === "smtp") {
      // A tenant's sources live at its own domain, whatever they name
      const params = cfg.inbound.ownDomain ? { ...spec.params, domain: undefined } : spec.params;
      const source = new SmtpSource(spec.name, smtpAddressOf(spec.name, params, cfg.inbound.domain), () => opts.smtpReceiver?.() ?? null);
      return { spec, fingerprint: fp, source, mail: new StoredMailAdapter(spec.name, "smtp", cfg.smtp) };
    }
    if (spec.kind === "mailverse") {
      const source = new MailverseSource(spec.name, String(spec.params.signing_secret ?? ""), cfg.publicUrl);
      return { spec, fingerprint: fp, source, mail: new StoredMailAdapter(spec.name, "mailverse", cfg.smtp) };
    }
    if (spec.kind === "notion") {
      // A Notion data source: the token resolved from its reference, the set of the last look in the cursors
      if (!cursors) throw new SaidError(said("source.notion_needs_db"));
      const p = spec.params;
      const src = new NotionTriggerSource(
        spec.name,
        {
          token: String(p.token ?? ""),
          database: String(p.database ?? ""),
          ...(p.filter && typeof p.filter === "object" ? { filter: p.filter as Record<string, unknown> } : {}),
          start: p.start === "all" ? "all" : "now",
          max_pages: typeof p.max_pages === "number" ? p.max_pages : 10,
        },
        cursors,
        { ...(opts.notionClient ? { client: opts.notionClient } : {}), ...(opts.now ? { now: opts.now } : {}) },
      );
      return { spec, fingerprint: fp, source: src };
    }
    throw new SaidError(said("source.unknown_kind", { kind: spec.kind }));
  }

  function makeDisabledSource(spec: SourceSpec): TriggerSource {
    return {
      name: spec.name,
      kind: spec.kind,
      description: said("source.desc.disabled", { kind: spec.kind, name: spec.name }),
      async collect() { return []; },
      async dispose() {},
    };
  }

  async function dispose(entry: BuiltSource): Promise<void> {
    // The webhook queue is shared by all webhook sources and lives in the store.
    if (entry.spec.kind === "webhook") return;
    try {
      await entry.source.dispose();
    } catch {
      // connection may already be gone
    }
  }

  async function applySpecs(
    specs: { spec: SourceSpec; error?: Text }[],
  ): Promise<{ added: string[]; removed: string[] }> {
    const added: string[] = [];
    const removed: string[] = [];
    const desired = new Map(specs.map((s) => [s.spec.name, s]));

    // tear down removed sources
    for (const [name, cur] of built) {
      if (!desired.has(name)) {
        await dispose(cur);
        built.delete(name);
        removed.push(name);
      }
    }

    // build new/changed sources (fingerprint comparison)
    for (const { spec, error } of specs) {
      const fp = specFingerprint(spec);
      const existing = built.get(spec.name);
      if (existing && existing.fingerprint === fp && sameText(existing.error, error)) continue;
      if (existing) await dispose(existing);
      if (error) {
        // A reference that cannot be resolved: keep the source visible, but off
        built.set(spec.name, { spec, fingerprint: fp, source: makeDisabledSource(spec), error });
        added.push(spec.name);
        continue;
      }
      try {
        const entry = await buildSource(spec);
        built.set(spec.name, entry);
        // A changed source waits anew, a new one begins to (the old one's wait ended with its dispose)
        startWatch(entry);
      } catch (err) {
        const message = textOf(err);
        built.set(spec.name, { spec, fingerprint: fp, source: makeDisabledSource(spec), error: message });
        console.error(`[triggers] Quelle "${spec.name}" fehlgeschlagen: ${say("de", message)}`);
      }
      added.push(spec.name);
    }
    return { added, removed };
  }

  /**
   * One pass at a time: the scheduler and every change to the vault or a
   * source call it, and side by side a slower pass that had read a value
   * before it was archived could finish last and build the source with it
   * again. Each call waits for a pass that began after it.
   */
  const refresh = serialized(async (): Promise<{ added: string[]; removed: string[]; errors: Text[] }> => {
    const records = await agentRegistry.listSources();
    const errors: Text[] = [];
    const specs: Array<{ spec: SourceSpec; error?: Text }> = [];
    for (const record of records) {
      const { spec, errors: refErrors } = await specFromSource(record, opts.environment ?? process.env, opts.vault ?? null);
      if (refErrors.length > 0) errors.push(said("source.error_of", { name: record.name, reason: refErrors }));
      specs.push(refErrors.length > 0 ? { spec, error: refErrors } : { spec });
    }
    const { added, removed } = await applySpecs(specs);
    return { added, removed, errors };
  });

  return {
    get sources(): TriggerSource[] {
      return [...built.values()].map((b) => b.source);
    },
    get webhook() {
      return webhook;
    },
    hasWebhook(name: string): boolean {
      const entry = built.get(name);
      return entry !== undefined && entry.spec.kind === "webhook" && entry.spec.enabled && !entry.error;
    },
    webhookSignalKey(name: string): string | undefined {
      const entry = built.get(name);
      const key = entry?.spec.kind === "webhook" ? entry.spec.params.signal_key : undefined;
      return typeof key === "string" && key ? key : undefined;
    },
    describe(): SourceStatus[] {
      return [...built.values()].map((b) => ({
        name: b.spec.name,
        kind: b.spec.kind,
        description: b.source.description,
        enabled: b.spec.enabled && !b.error,
        ...(b.error ? { error: b.error } : {}),
        params: redactSpec(b.spec).params as Record<string, unknown>,
      }));
    },
    async collectAll(only?: ReadonlySet<string>, ctx?: CollectContext): Promise<IncomingItem[]> {
      const out: IncomingItem[] = [];
      // All webhook sources share one queue: take it once per pass, and only the
      // posts of hooks that are enabled, built and wanted; the others keep waiting.
      const hooks = [...built.values()]
        .filter((b) => b.spec.kind === "webhook" && b.spec.enabled && !b.error && (!only || only.has(b.spec.name)))
        .map((b) => b.spec.name);
      for (const b of built.values()) {
        if (b.spec.kind === "webhook" || PUSH_KINDS.has(b.spec.kind)) continue;
        if (only && !only.has(b.spec.name)) continue;
        try {
          const got = await b.source.collect(ctx);
          out.push(...got);
          // Nothing goes into the inbox here: what a source holds for this look waits for the next pass at once
          await b.source.release?.(got.map((i) => i.id));
        } catch (err) {
          console.error(`[triggers] Quelle "${b.spec.name}" fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (webhook && hooks.length > 0) {
        try {
          out.push(...(await webhook.peekHooks(hooks)));
        } catch (err) {
          console.error(`[triggers] Webhook-Warteschlange fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return out;
    },
    async pollAll(
      ingest: (items: IncomingItem[]) => Promise<readonly string[] | void>,
      only?: ReadonlySet<string>,
      pollOpts: { everySource?: boolean } = {},
    ): Promise<{ sources: string[]; items: number; errors: string[] }> {
      const sources: string[] = [];
      const errors: string[] = [];
      let items = 0;
      // What each fetch did is kept; failing to keep it does not stop the pass
      const note = async (write: (log: FetchLog) => Promise<void>): Promise<void> => {
        if (!fetchLog) return;
        try {
          await write(fetchLog);
        } catch (err) {
          console.error(`[triggers] Abholstand nicht gespeichert: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      const once = async (
        name: string,
        collect: () => Promise<IncomingItem[]>,
        commit?: (ids: readonly string[]) => Promise<void>,
        noted?: { since: string | undefined },
        release?: (ids: readonly string[]) => Promise<void>,
      ): Promise<void> => {
        const start = performance.now();
        /** What the source handed out for this pass, once it did */
        let collected: IncomingItem[] | null = null;
        try {
          const got = await collect();
          collected = got;
          const fresh = got.length > 0 ? await ingest(got) : [];
          // In the inbox now: the source may move on
          await commit?.(got.map((i) => i.id));
          if (got.length > 0) sources.push(name);
          items += got.length;
          if (noted) {
            const known = Array.isArray(fresh) ? { fresh: fresh.length } : {};
            await note((log) => log.succeeded(name, noted.since, { at: new Date().toISOString(), items: got.length, ...known, ms: elapsed(start) }));
          }
        } catch (err) {
          // Not in the inbox, or the source could not move on: what it holds for this pass waits for the next pass at
          // once (a hold that cannot be given back runs out by itself)
          if (release && collected && collected.length > 0) await release(collected.map((i) => i.id)).catch(() => undefined);
          // The pass's errors and the log stay German; the fetch status keeps the Said beside them for the caller's language
          const text = textOf(err);
          const reason = say("de", text);
          const message = `${name}: ${reason}`;
          errors.push(message);
          console.error(`[triggers] Quelle ${message}`);
          if (noted) {
            // The source's own words are a hint for whoever reads the list; those of the database stay in the server log
            const stage = collected !== null || isStoreError(err) ? "store" : "collect";
            await note((log) => log.failed(name, noted.since, { at: new Date().toISOString(), stage, ...(stage === "collect" ? { error: reason, ...(isSaid(text) ? { said: text } : {}) } : {}), ms: elapsed(start) }));
          }
        }
      };
      for (const b of built.values()) {
        // Mail over SMTP or Mailverse comes into the inbox by itself: there is nothing to fetch
        if (b.spec.kind === "webhook" || PUSH_KINDS.has(b.spec.kind) || !b.spec.enabled || b.error) continue;
        if (only && !only.has(b.spec.name)) continue;
        // Another core process holds it: its timed passes collect it; a pass a person asked for collects
        // it here too, which only finds what the inbox has already or moves the mark first
        if (!pollOpts.everySource && !owns(b.spec.name)) continue;
        await once(b.spec.name, () => b.source.collect(), b.source.commit?.bind(b.source), { since: b.spec.since }, b.source.release?.bind(b.source));
      }
      // Posts still waiting in the older webhook queue go to the inbox too, and leave the queue only then
      const hooks = [...built.values()].filter((b) => b.spec.kind === "webhook" && b.spec.enabled && !b.error).map((b) => b.spec.name);
      const hook = webhook;
      if (hook && hooks.length > 0 && !only) {
        await once(
          "webhook",
          () => hook.peekHooks(hooks),
          (ids) => hook.removeHooks(ids),
        );
      }
      return { sources, items, errors };
    },
    async fetches(): Promise<Map<string, FetchStatus & { since: string | null }>> {
      return fetchLog ? fetchLog.all() : new Map();
    },
    async mark(source: string): Promise<SourceMark | null> {
      const entry = built.get(source);
      if (!entry || entry.error || !entry.spec.enabled || !entry.source.mark) return null;
      return entry.source.mark();
    },
    async watch(listener: ((source: string) => void) | null): Promise<void> {
      onNews = listener;
      if (listener) {
        for (const b of built.values()) startWatch(b);
        return;
      }
      // Every wait ends; its connection logs out (or is closed after 3 s)
      await Promise.all([...built.values()].map(async (b) => b.source.unwatch?.().catch(() => undefined)));
    },
    leasable(): string[] {
      return [...built.values()].filter((b) => b.spec.enabled && !b.error && b.spec.kind !== "webhook" && !PUSH_KINDS.has(b.spec.kind)).map((b) => b.spec.name);
    },
    async own(sources: ReadonlySet<string> | null): Promise<void> {
      const before = owned;
      owned = sources === null ? null : new Set(sources);
      for (const b of built.values()) {
        const name = b.spec.name;
        const was = before === null || before.has(name);
        const now = owns(name);
        // Given up: its wait ends (its connection logs out); taken over: it begins to wait while the daemon does
        if (was && !now) await b.source.unwatch?.().catch(() => undefined);
        else if (!was && now) startWatch(b);
      }
    },
    watching(source: string): SourceWatch | null {
      const entry = built.get(source);
      if (!entry || entry.error || !entry.spec.enabled) return null;
      return entry.source.watching?.() ?? null;
    },
    signInWait(source: string): MailSignInWait | null {
      const entry = built.get(source);
      if (!entry || entry.error || !entry.spec.enabled) return null;
      return entry.source.signInWait?.() ?? null;
    },
    async test(source: string): Promise<SourceTest> {
      const start = performance.now();
      const entry = built.get(source);
      if (!entry || entry.error || !entry.spec.enabled) {
        return { ok: false, enabled: false, ms: elapsed(start), steps: [], ...(entry?.error ? { error: entry.error } : {}) };
      }
      if (entry.spec.kind === "webhook") {
        // Whether the server takes posts at all: the route needs TRIGGER_WEBHOOK_ENABLED and a WEBHOOK_TOKEN
        const off = !cfg.webhookEnabled
          ? said("source.webhooks_off_disabled")
          : !cfg.webhookToken
            ? said("source.webhooks_off_token")
            : null;
        const ready: TestStep = { step: "ready", ok: off === null, ms: elapsed(start), path: `/trigger/webhook/${source}`, ...(off ? { error: off } : {}) };
        return { ok: off === null, enabled: true, ms: elapsed(start), steps: [ready], ...(off ? { error: off } : {}) };
      }
      if (!entry.source.test) return { ok: true, enabled: true, ms: elapsed(start), steps: [] };
      const res = await entry.source.test();
      return {
        ok: res.ok,
        enabled: true,
        ...(res.facts ?? {}),
        ...(res.error ? { error: res.error } : {}),
        ms: elapsed(start),
        steps: res.steps,
        ...(res.new_items !== undefined ? { new_items: res.new_items } : {}),
        ...(res.waiting !== undefined ? { waiting: res.waiting } : {}),
      };
    },
    async backfill(source: string, since: string): Promise<void> {
      const entry = built.get(source);
      if (!entry || !(entry.source instanceof MailTriggerSource)) throw new ManualInputError(said("source.not_mailbox", { name: source }));
      if (!entry.spec.enabled || entry.error) throw new ManualInputError(said("source.not_ready", { name: source, reason: entry.error ?? said("source.switched_off") }));
      await entry.source.backfill(since);
    },
    async enqueueManual(source: string, input: ManualInput): Promise<string> {
      const entry = built.get(source);
      if (!entry || entry.spec.kind !== "manual") throw new ManualInputError(said("source.not_manual", { name: source }));
      if (!entry.spec.enabled || entry.error) throw new ManualInputError(said("source.not_ready", { name: source, reason: entry.error ?? said("source.switched_off") }));
      if (!manualQueue) throw new ManualInputError(said("source.manual_needs_db"));
      return manualQueue.enqueue(source, input);
    },
    inboundTargets(address: string): string[] {
      const wanted = normalizeAddress(address);
      if (!wanted) return [];
      const out: string[] = [];
      for (const b of built.values()) {
        if (b.spec.kind !== "smtp" || !b.spec.enabled || b.error || !(b.source instanceof SmtpSource)) continue;
        if (b.source.address === wanted) out.push(b.spec.name);
      }
      return out;
    },
    mailverseSource(name: string): MailverseSource | "off" | { broken: Text | null } | null {
      const entry = built.get(name);
      if (!entry || entry.spec.kind !== "mailverse") return null;
      if (!entry.spec.enabled) return "off";
      return entry.source instanceof MailverseSource && !entry.error ? entry.source : { broken: entry.error ?? null };
    },
    refresh,
    resolveMail(sourceName: string): MailAdapter {
      return built.get(sourceName)?.mail ?? new NoMailboxAdapter(sourceName);
    },
    notion(sourceName: string): NotionHandle | undefined {
      const entry = built.get(sourceName);
      if (!entry || entry.spec.kind !== "notion" || !entry.spec.enabled || entry.error) return undefined;
      return entry.source instanceof NotionTriggerSource ? entry.source : undefined;
    },
    primaryMail(): MailAdapter | undefined {
      // A mailbox: a source of kind smtp or mailverse has an adapter for its actions, but no mailbox
      for (const b of built.values()) if (b.mail && b.mail.mode !== "none") return b.mail;
      return undefined;
    },
    async disposeAll(): Promise<void> {
      for (const b of built.values()) await dispose(b);
      built.clear();
    },
  };
}
