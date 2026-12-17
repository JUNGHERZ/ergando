// IMAP adapter: a real mailbox via imapflow (collecting, moving, marking as
// read) plus forwarding via nodemailer (SMTP, the original as an RFC822
// attachment).
//
// Design decisions:
// - One ImapSession per source owns the connection (src/tools/imap-session.ts):
//   every command waits for the one before, actions go before collecting, each
//   has a deadline, and a broken connection is made anew by the next command.
//   No other code talks to ImapFlow.
// - Collecting fetches with fetchAll in small batches, never inside a fetch()
//   loop (a command in the middle of one blocks itself), and with BODY.PEEK:
//   merely collecting does not mark a mail as read. Sizes come first: a batch
//   holds at most 10 mails and 8 MB (a bigger mail goes alone), each batch is
//   a task of its own whose deadline grows with its bytes, and a page stops at
//   16 MB (the rest comes with the next pass), so a backlog of big mails
//   neither runs out of time nor fills the memory. Every task checks the
//   folder's UIDVALIDITY right after selecting it, before it downloads.
// - A mail the server refuses to hand out ends the page right before it
//   (`stuck`); the source decides how often it tries again. Only when the
//   server hands out another mail of the page does the refusal count as one
//   about that mail: a server that refuses every mail (a quota, an outage)
//   fails the pass instead, and no mail is passed over.
// - A mail knows where it lies: folder, the folder's UIDVALIDITY and its UID.
//   Before every UID action the session checks that the UID still names the
//   same mail (UIDVALIDITY and Message-ID) and otherwise finds it by its
//   Message-ID; after a move the new UID comes from the server's UID map
//   (UIDPLUS), or from a search by Message-ID in the target folder. SEARCH
//   HEADER matches any part of the field, so every hit is checked by its
//   envelope, and two mails with the same Message-ID mean no action.
// - A forward sends the original as it was collected (kept with the item), so
//   it needs no IMAP command and works even after someone moved the mail.
// - The server's TLS certificate is checked; tls_verify: false in the source
//   turns that off for a server with a certificate of its own. Without TLS
//   from the start (port 143) the connection goes over to TLS with STARTTLS
//   before the login, or there is no login: a man in the middle could remove
//   the server's offer. starttls: false is the explicit way to plain text.
// - The session can wait for news on a connection of its own (IMAP
//   IDLE, `watch`), and with CONDSTORE (RFC 7162) a collect that finds the
//   folder's UIDNEXT and HIGHESTMODSEQ as the last pass that took everything
//   left them skips its search: nothing came and nothing changed. Only there:
//   a backfill page reads a range it has not read yet, and the check before
//   an action (UIDVALIDITY and Message-ID) stays as it is, since the first
//   action of a run changes the folder anyway.

import { ImapFlow, type ImapFlowOptions } from "imapflow";
import { smtpSender, type SmtpSender } from "./smtp-send.js";
import { forwardOriginal, parseRawMail } from "./mail-raw.js";
import type { FolderSeen, MailAdapter, MailLocation, MailMessage, MailServerOffers, MailSignInWait, MailWatchState, StuckMail } from "../core/types.js";
import { ImapSession, isCommandRefused, offersCondstore, offersIdle, type ImapClient, type ImapRole } from "./imap-session.js";

export interface ImapAdapterConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  tls: boolean;
  /** Check the server's certificate (default true); false only for a server with a certificate of its own */
  tlsVerify?: boolean;
  /** Without tls: STARTTLS before the login, required (default true); false only for a server without any TLS */
  starttls?: boolean;
  /** SMTP options for forwarding (default: deriving them from the IMAP values is NOT reliable) */
  smtp?: { host: string; port: number; user: string; password: string; tls: boolean; from: string };
}

export interface ImapAdapterOptions {
  /** Tests: a stand-in for ImapFlow (for the connection of the queues, or the one that waits for news) */
  client?: (role: ImapRole) => ImapClient;
  /** Deadline of one IMAP command (default 60 s) */
  timeoutMs?: number;
  /** Tests: what sends a forward (default: SMTP from the config, src/tools/smtp-send.ts) */
  send?: SmtpSender;
  /** Tests: how often the watch renews its IDLE, how long news waits before it asks for a pass, the first wait after a refused sign-in */
  renewMs?: number;
  settleMs?: number;
  authRetryMs?: number;
}

/** How many mails one fetch of whole mails takes at most, and how many bytes (a bigger mail goes alone) */
const FETCH_BATCH = 10;
const FETCH_BYTES = 8 * 1024 * 1024;
/** The mail sources one page holds at most (always at least one mail): the rest comes with the next pass */
const PAGE_BYTES = 16 * 1024 * 1024;
/** A fetch of whole mails gets this much more time per byte: it may come in at 100 KB/s */
const SLOWEST_RATE = 100 * 1024;
/** Envelopes and sizes per fetch, and at most this many examined per page of a rescan: a long stretch the inbox has cannot hold up a pass */
const ENVELOPE_BATCH = 50;
const RESCAN_EXAMINE = 500;

/** What a page knows of a mail before it downloads it */
interface Head {
  uid: number;
  size: number;
  messageId?: string;
}

/** The Message-ID of the mail is not in the folder */
class MailGone extends Error {}

/** A Message-ID without its angle brackets and surrounding space */
function bareId(id: string | undefined): string {
  return (id ?? "").trim().replace(/^<|>$/g, "");
}

/** Heads in batches of at most FETCH_BATCH mails and FETCH_BYTES bytes, in order; a bigger mail is a batch of its own */
function batches(heads: Head[]): Head[][] {
  const out: Head[][] = [];
  let batch: Head[] = [];
  let bytes = 0;
  for (const h of heads) {
    if (batch.length > 0 && (batch.length >= FETCH_BATCH || bytes + h.size > FETCH_BYTES)) {
      out.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(h);
    bytes += h.size;
  }
  if (batch.length > 0) out.push(batch);
  return out;
}

/**
 * The selected folder's UIDNEXT, and with CONDSTORE its HIGHESTMODSEQ (as a
 * string: a 63-bit number) — not for a folder that keeps none (NOMODSEQ)
 */
function seenOf(client: ImapClient): FolderSeen | null {
  const box = client.mailbox;
  // A server that names no UIDNEXT (RFC 3501 requires it) is searched every time
  if (!box || !Number.isSafeInteger(Number(box.uidNext)) || Number(box.uidNext) < 1) return null;
  const modseq = offersCondstore(client) && !box.noModseq && typeof box.highestModseq === "bigint" && box.highestModseq > 0n ? box.highestModseq.toString() : undefined;
  return { uidnext: Number(box.uidNext), ...(modseq !== undefined ? { modseq } : {}) };
}

/** Whether the folder is as the last pass that took everything left it: the same UIDNEXT and HIGHESTMODSEQ (both known) */
function unchanged(now: FolderSeen | null, before: FolderSeen | undefined): boolean {
  return now !== null && before?.modseq !== undefined && now.modseq !== undefined && now.uidnext === before.uidnext && now.modseq === before.modseq;
}

/** What the server said when it refused a command */
function refusal(err: unknown): string {
  const text = (err as { responseText?: unknown } | null)?.responseText;
  if (typeof text === "string" && text.length > 0) return text;
  return err instanceof Error ? err.message : String(err);
}

/** The options of the ImapFlow connection to a mailbox */
export function imapFlowOptions(cfg: ImapAdapterConfig): ImapFlowOptions {
  return {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.tls,
    auth: { user: cfg.user, pass: cfg.password },
    logger: false,
    // The certificate is checked unless the source turned it off on purpose
    tls: { rejectUnauthorized: cfg.tlsVerify !== false },
    // Without TLS from the start: STARTTLS before the login, or no login (true), or plain text on purpose (false)
    ...(cfg.tls ? {} : { doSTARTTLS: cfg.starttls !== false }),
  };
}

export class ImapMailAdapter implements MailAdapter {
  mode = "imap" as const;

  private readonly session: ImapSession;
  private readonly sendOverride: SmtpSender | undefined;

  constructor(
    private cfg: ImapAdapterConfig,
    opts: ImapAdapterOptions = {},
  ) {
    // The watch connection runs its IDLE itself (src/tools/imap-session.ts): no automatic IDLE beside it
    const make = opts.client ?? ((role: ImapRole): ImapClient => new ImapFlow({ ...imapFlowOptions(cfg), ...(role === "watch" ? { disableAutoIdle: true } : {}) }) as unknown as ImapClient);
    this.session = new ImapSession(make, {
      label: `${cfg.host}:${cfg.port}`,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.renewMs !== undefined ? { renewMs: opts.renewMs } : {}),
      ...(opts.settleMs !== undefined ? { settleMs: opts.settleMs } : {}),
      ...(opts.authRetryMs !== undefined ? { authRetryMs: opts.authRetryMs } : {}),
    });
    this.sendOverride = opts.send;
  }

  // ---------- Waiting for news ----------

  watch(folder: string, onNews: () => void): void {
    this.session.watch(this.toMailboxPath(folder), onNews);
  }

  async unwatch(): Promise<void> {
    await this.session.unwatch();
  }

  watchState(): MailWatchState | null {
    return this.session.watchState();
  }

  /** The passes' wait after refused sign-ins */
  signInWait(): MailSignInWait | null {
    return this.session.signInWait();
  }

  retrySignIn(): void {
    this.session.retrySignIn();
  }

  // ---------- Collecting ----------

  async list(folder: string, unseenOnly: boolean, limit: number): Promise<MailMessage[]> {
    const first = await this.session.run("collect", async (client) => {
      const uidvalidity = await this.open(client, folder);
      const found = (await client.search(unseenOnly ? { seen: false } : { all: true }, { uid: true })) || [];
      // The newest `limit` mails (highest UIDs)
      const uids = [...found].sort((a, b) => a - b).slice(-limit);
      return { uidvalidity, heads: await this.heads(client, uids, false) };
    });
    return (await this.download(folder, first.uidvalidity, first.heads)).mails;
  }

  async folderState(folder: string): Promise<{ uidvalidity: number; uidnext: number }> {
    return this.session.run("collect", async (client) => {
      await client.mailboxOpen(this.toMailboxPath(folder));
      const box = client.mailbox;
      if (!box) throw new Error(`IMAP-Ordner ${folder} ist nicht geöffnet`);
      return { uidvalidity: Number(box.uidValidity), uidnext: Number(box.uidNext) };
    });
  }

  // ---------- Testing (sources.test): read-only, nothing downloaded ----------

  async connect(): Promise<MailServerOffers> {
    // The first task of a session connects and signs in; this one only reads what the server offers
    return this.session.run("collect", async (client) => ({ idle: offersIdle(client), condstore: offersCondstore(client) }));
  }

  async examine(folder: string): Promise<{ uidvalidity: number; uidnext: number; exists: number }> {
    return this.session.run("collect", async (client) => {
      // EXAMINE: a test changes nothing in the mailbox, not even the \Recent flags
      await client.mailboxOpen(this.toMailboxPath(folder), { readOnly: true });
      const box = client.mailbox;
      if (!box) throw new Error(`IMAP-Ordner ${folder} ist nicht geöffnet`);
      return { uidvalidity: Number(box.uidValidity), uidnext: Number(box.uidNext), exists: Number(box.exists ?? 0) };
    });
  }

  async countAbove(folder: string, afterUid: number, expect: number): Promise<number | null> {
    return this.session.run("collect", async (client) => {
      await client.mailboxOpen(this.toMailboxPath(folder), { readOnly: true });
      if (this.uidValidity(client, folder) !== expect) return null;
      // "n:*" always holds the highest UID, also one at or below n: filter it out
      const found = (await client.search({ uid: `${afterUid + 1}:*` }, { uid: true })) || [];
      return found.filter((u) => u > afterUid).length;
    });
  }

  async listSince(
    folder: string,
    afterUid: number,
    limit: number,
    expect?: number,
    seen?: FolderSeen,
  ): Promise<{ uidvalidity: number; mails: MailMessage[]; stuck?: StuckMail; seen?: FolderSeen; complete?: boolean; unchanged?: boolean }> {
    const first = await this.session.run("collect", async (client) => {
      const uidvalidity = await this.open(client, folder);
      const now = seenOf(client);
      // Renumbered: nothing is downloaded under the new numbers, the source handles the reset first
      if (expect !== undefined && uidvalidity !== expect) return { uidvalidity, heads: [] as Head[], now: null, all: false, same: false };
      // CONDSTORE: nothing came and nothing changed since the last pass that took everything — no search, no fetch
      if (unchanged(now, seen)) return { uidvalidity, heads: [] as Head[], now, all: true, same: true };
      // "n:*" always holds the highest UID, also one at or below n: filter it out
      const found = (await client.search({ uid: `${afterUid + 1}:*` }, { uid: true })) || [];
      const above = [...found].filter((u) => u > afterUid).sort((a, b) => a - b);
      const uids = above.slice(0, limit);
      return { uidvalidity, heads: await this.heads(client, uids, false), now, all: above.length <= limit, same: false };
    });
    const page = await this.download(folder, first.uidvalidity, first.heads);
    return {
      uidvalidity: first.uidvalidity,
      mails: page.mails,
      ...(page.stuck ? { stuck: page.stuck } : {}),
      ...(first.now ? { seen: first.now } : {}),
      // Everything above the mark is in this page: the next pass that finds the folder so has nothing to do
      complete: first.all && page.complete && !page.stuck,
      ...(first.same ? { unchanged: true } : {}),
    };
  }

  async rescan(
    folder: string,
    opts: { since: Date; afterUid: number; uptoUid: number; limit: number; known: (messageIds: string[]) => Promise<Set<string>>; expect?: number },
  ): Promise<{ uidvalidity: number; mails: MailMessage[]; nextUid: number | null; stuck?: StuckMail }> {
    const first = await this.session.run("collect", async (client) => {
      const uidvalidity = await this.open(client, folder);
      if ((opts.expect !== undefined && uidvalidity !== opts.expect) || opts.uptoUid <= opts.afterUid) return { uidvalidity, candidates: [] as number[], renumbered: opts.expect !== undefined && uidvalidity !== opts.expect };
      // The server finds the candidates: only mails since that day, within the range, never the whole folder
      const found = (await client.search({ since: opts.since, uid: `${opts.afterUid + 1}:${opts.uptoUid}` }, { uid: true })) || [];
      return { uidvalidity, candidates: [...found].filter((u) => u > opts.afterUid && u <= opts.uptoUid).sort((a, b) => a - b), renumbered: false };
    });
    const { uidvalidity, candidates } = first;
    if (first.renumbered) return { uidvalidity, mails: [], nextUid: opts.afterUid };
    const fresh: Head[] = [];
    let examined = 0;
    let last = opts.afterUid;
    let stopped = false;
    for (let i = 0; i < candidates.length && !stopped; i += ENVELOPE_BATCH) {
      const chunk = candidates.slice(i, i + ENVELOPE_BATCH);
      // The envelope tells the Message-ID: what the inbox has is not downloaded again
      const heads = await this.session.run("collect", async (client) => ((await this.open(client, folder)) === uidvalidity ? this.heads(client, chunk, true) : null));
      // Renumbered in between: the page ends here, the next pass sees the reset
      if (heads === null) break;
      // Asked outside the session: the connection does not wait for the database
      const have = await opts.known(heads.map((h) => h.messageId ?? "").filter((id) => id.length > 0));
      for (const uid of chunk) {
        if (fresh.length >= opts.limit || examined >= RESCAN_EXAMINE) {
          stopped = true;
          break;
        }
        examined++;
        last = uid;
        const head = heads.find((h) => h.uid === uid);
        // Gone between the search and the fetch: passed over, the page goes on
        if (!head) continue;
        if (head.messageId && have.has(head.messageId)) continue;
        fresh.push(head);
      }
    }
    const page = await this.download(folder, uidvalidity, fresh);
    // Done is decided by the search, never by how many mails a page brought
    const done = last >= (candidates[candidates.length - 1] ?? opts.afterUid);
    let nextUid: number | null;
    if (page.stuck) nextUid = page.stuck.uid - 1;
    else if (page.complete) nextUid = done ? null : last;
    else nextUid = page.through ?? opts.afterUid;
    return { uidvalidity, mails: page.mails, nextUid, ...(page.stuck ? { stuck: page.stuck } : {}) };
  }

  /** Selects the folder and returns its UIDVALIDITY, read right after the SELECT */
  private async open(client: ImapClient, folder: string): Promise<number> {
    await client.mailboxOpen(this.toMailboxPath(folder));
    return this.uidValidity(client, folder);
  }

  /** Sizes (and with `envelope` the Message-IDs) of these UIDs in the selected folder, in UID order; a UID gone meanwhile is missing */
  private async heads(client: ImapClient, uids: number[], envelope: boolean): Promise<Head[]> {
    const out: Head[] = [];
    for (let i = 0; i < uids.length; i += ENVELOPE_BATCH) {
      const got = await client.fetchAll(uids.slice(i, i + ENVELOPE_BATCH), { uid: true, size: true, ...(envelope ? { envelope: true } : {}) }, { uid: true });
      for (const m of got) out.push({ uid: m.uid, size: m.size ?? 0, ...(m.envelope?.messageId ? { messageId: m.envelope.messageId } : {}) });
    }
    return out.sort((a, b) => a.uid - b.uid);
  }

  /**
   * Downloads the mails of these heads, oldest first, one batch per task, as
   * long as the page has room. Ends early with what it has when the folder was
   * renumbered meanwhile, when the server refuses a mail (`stuck`: the page
   * ends right before it), or when the connection fails after the first batch
   * (that error comes again with the next pass). `through` is the last UID the
   * page dealt with, `complete` whether it dealt with all heads.
   */
  private async download(folder: string, uidvalidity: number, heads: Head[]): Promise<{ mails: MailMessage[]; through: number | null; complete: boolean; stuck?: StuckMail }> {
    const mails: MailMessage[] = [];
    const queue = batches(heads);
    let bytes = 0;
    let through: number | null = null;
    while (queue.length > 0) {
      const batch = queue[0]!;
      const size = batch.reduce((n, h) => n + h.size, 0);
      // The page is full: the rest comes with the next pass
      if (through !== null && bytes + size > PAGE_BYTES) break;
      let got: Awaited<ReturnType<ImapClient["fetchAll"]>> | null;
      try {
        got = await this.session.run(
          "collect",
          async (client) => ((await this.open(client, folder)) === uidvalidity ? client.fetchAll(batch.map((h) => h.uid), { envelope: true, source: true, flags: true, uid: true }, { uid: true }) : null),
          { timeoutMs: this.session.deadline + Math.ceil((size / SLOWEST_RATE) * 1_000) },
        );
      } catch (err) {
        if (isCommandRefused(err)) {
          // One mail the server will not hand out spoils its batch: then one at a time, up to that mail
          const [only] = batch;
          if (batch.length === 1 && only) {
            // Only another mail the server does hand out shows that it refuses this one, not every mail (a quota, an outage)
            if (through === null && !(await this.servesAnother(folder, uidvalidity, queue.slice(1).flat(), only.uid))) throw err;
            return { mails, through, complete: false, stuck: { uid: only.uid, reason: refusal(err) } };
          }
          queue.splice(0, 1, ...batch.map((h) => [h]));
          continue;
        }
        if (through !== null) break;
        throw err;
      }
      if (got === null) break;
      queue.shift();
      // Parsed outside the session: actions need not wait for it
      for (const m of got) {
        if (m.source) mails.push(await this.parseToMessage(folder, uidvalidity, m.uid, m.source, m.flags ?? new Set<string>()));
      }
      bytes += size;
      through = batch[batch.length - 1]!.uid;
    }
    return { mails: mails.sort((a, b) => (a.uid ?? 0) - (b.uid ?? 0)), through, complete: queue.length === 0 };
  }

  /**
   * Whether the server hands out the start of another mail: then a refusal is about
   * that one mail, not every mail (a quota, an outage). It tries the next few mails
   * of the page; with none left (the refused mail is the last unknown one, as at the
   * end of a backfill) the mails right before and after it in the folder, so the
   * refusal counts there too.
   */
  private servesAnother(folder: string, uidvalidity: number, rest: Head[], refused: number): Promise<boolean> {
    return this.session.run("collect", async (client) => {
      if ((await this.open(client, folder)) !== uidvalidity) return false;
      let probes = rest.slice(0, 3).map((h) => h.uid);
      if (probes.length === 0) {
        const below = refused > 1 ? await client.search({ uid: `${Math.max(1, refused - 1000)}:${refused - 1}` }, { uid: true }) : [];
        const above = await client.search({ uid: `${refused + 1}:*` }, { uid: true });
        const before = Array.isArray(below) ? below.filter((u) => u < refused).sort((a, b) => b - a)[0] : undefined;
        const after = Array.isArray(above) ? above.filter((u) => u > refused).sort((a, b) => a - b)[0] : undefined;
        probes = [before, after].filter((u): u is number => u !== undefined);
      }
      for (const uid of probes) {
        try {
          const [m] = await client.fetchAll([uid], { uid: true, source: { start: 0, maxLength: 1024 } }, { uid: true });
          if (m?.source) return true;
        } catch (err) {
          if (!isCommandRefused(err)) throw err;
        }
      }
      return false;
    });
  }

  // ---------- Actions ----------

  async move(msg: MailMessage, toFolder: string): Promise<MailLocation> {
    return this.session.run("action", async (client) => {
      const target = this.toMailboxPath(toFolder);
      // The target folder exists or is made (a parallel create counts as made)
      const exists = await client.mailboxOpen(target, { readOnly: true }).then(
        () => true,
        () => false,
      );
      if (!exists) await client.mailboxCreate(target).catch(() => undefined);
      const id = bareId(msg.id);
      const searchable = id.length > 0 && !id.startsWith("sha1-");
      let uid: number;
      try {
        uid = await this.locate(client, msg);
      } catch (err) {
        // Moved already (a run that resumes after its move): found in the target, the move is done
        if (err instanceof MailGone && searchable) {
          await client.mailboxOpen(target);
          const there = await this.withMessageId(client, id);
          const [only] = there;
          if (only !== undefined) return there.length === 1 ? { folder: toFolder, uid: only, uidvalidity: this.uidValidity(client, toFolder) } : { folder: toFolder };
        }
        throw err;
      }
      const res = await client.messageMove([uid], target, { uid: true });
      const moved = res ? res.uidMap?.get(uid) : undefined;
      if (moved !== undefined) {
        return { folder: toFolder, uid: moved, ...(res && res.uidValidity !== undefined ? { uidvalidity: Number(res.uidValidity) } : {}) };
      }
      // Without UIDPLUS: find it by its Message-ID in the target folder (only if that names one mail)
      await client.mailboxOpen(target);
      const uidvalidity = this.uidValidity(client, toFolder);
      const hits = searchable ? await this.withMessageId(client, id) : [];
      const [only] = hits;
      return hits.length === 1 && only !== undefined ? { folder: toFolder, uid: only, uidvalidity } : { folder: toFolder };
    });
  }

  async markSeen(msg: MailMessage): Promise<void> {
    await this.session.run("action", async (client) => {
      const uid = await this.locate(client, msg);
      await client.messageFlagsAdd([uid], ["\\Seen"], { uid: true });
    });
  }

  async forward(msg: MailMessage, to: string, comment?: string): Promise<void> {
    const smtp = this.cfg.smtp;
    if (!smtp?.host) {
      throw new Error("mail.forward: SMTP ist nicht konfiguriert (SMTP_HOST fehlt) — Weiterleitung im IMAP-Modus braucht einen SMTP-Zugang.");
    }
    // The original as it was collected; only an older item without it is read from the mailbox again
    const source = msg.raw ? Buffer.from(msg.raw, "base64") : await this.fetchRawSource(msg);
    const send = this.sendOverride ?? smtpSender({ host: smtp.host, port: smtp.port, tls: smtp.tls, user: smtp.user, password: smtp.password });
    await forwardOriginal(send, { from: smtp.from || smtp.user || this.cfg.user, to, msg, source, comment });
  }

  async dispose(): Promise<void> {
    await this.session.close();
  }

  // ---------- Helpers ----------

  /**
   * The mail's UID in its folder, checked: the UID read with the mail still
   * names it (same UIDVALIDITY, same Message-ID), or the folder is searched for
   * its Message-ID — another agent may have moved it, a server reset renumbers.
   */
  private async locate(client: ImapClient, msg: MailMessage): Promise<number> {
    await client.mailboxOpen(this.toMailboxPath(msg.folder));
    const uidvalidity = this.uidValidity(client, msg.folder);
    const id = bareId(msg.id);
    // An ID from the checksum (no Message-ID of its own) cannot be searched for: the UID is all there is
    const searchable = id.length > 0 && !id.startsWith("sha1-");
    if (msg.uid !== undefined && (msg.uidvalidity === undefined || msg.uidvalidity === uidvalidity)) {
      const [hit] = await client.fetchAll([msg.uid], { envelope: true, uid: true }, { uid: true });
      if (hit && (!searchable || bareId(hit.envelope?.messageId) === id)) return msg.uid;
    }
    if (searchable) {
      const hits = await this.withMessageId(client, id);
      const [only] = hits;
      if (hits.length === 1 && only !== undefined) return only;
      if (hits.length > 1) {
        throw new Error(`Im Ordner ${msg.folder} liegen ${hits.length} Mails mit der Message-ID der Mail „${msg.subject}“; welche gemeint ist, ist unklar, also handelt Ergando nicht.`);
      }
    }
    throw new MailGone(`Die Mail „${msg.subject}“ ist nicht mehr im Ordner ${msg.folder}.`);
  }

  /**
   * The UIDs, in the selected folder, of the mails whose Message-ID is exactly
   * `id`. SEARCH HEADER matches any part of the field ("123@shop" also finds
   * "4123@shop"), so every hit is checked by its envelope; searched with the
   * angle brackets, then without them (a header written without).
   */
  private async withMessageId(client: ImapClient, id: string): Promise<number[]> {
    for (const needle of [`<${id}>`, id]) {
      const hits = (await client.search({ header: { "message-id": needle } }, { uid: true })) || [];
      if (hits.length === 0) continue;
      const exact: number[] = [];
      for (let i = 0; i < hits.length; i += ENVELOPE_BATCH) {
        const heads = await client.fetchAll(hits.slice(i, i + ENVELOPE_BATCH), { envelope: true, uid: true }, { uid: true });
        for (const h of heads) if (bareId(h.envelope?.messageId) === id) exact.push(h.uid);
      }
      return exact.sort((a, b) => a - b);
    }
    return [];
  }

  private uidValidity(client: ImapClient, folder: string): number {
    const box = client.mailbox;
    if (!box) throw new Error(`IMAP-Ordner ${folder} ist nicht geöffnet`);
    return Number(box.uidValidity);
  }

  /**
   * Bring a folder path from triggers ("Archiv/Buchhaltung") into the server form.
   * imapflow accepts string[] and joins it with the server delimiter — so servers
   * with "." (Dovecot, for example) and "/" both work.
   */
  private toMailboxPath(folder: string): string | string[] {
    return folder.includes("/") ? folder.split("/") : folder;
  }

  /** The raw source from the mailbox, for an item collected before 0.3.5 (it has none kept). */
  private async fetchRawSource(msg: MailMessage): Promise<Buffer> {
    return this.session.run("action", async (client) => {
      const uid = await this.locate(client, msg);
      const [m] = await client.fetchAll([uid], { source: true, uid: true }, { uid: true });
      if (!m?.source) throw new MailGone(`Die Mail „${msg.subject}“ ist nicht mehr im Ordner ${msg.folder}.`);
      return m.source;
    });
  }

  private parseToMessage(folder: string, uidvalidity: number, uid: number, source: Buffer, flags: Set<string>): Promise<MailMessage> {
    return parseRawMail(source, { folder, uid, uidvalidity, seen: flags?.has("\\Seen") ?? false });
  }
}
