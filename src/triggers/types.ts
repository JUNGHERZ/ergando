// Trigger plugin layer: every data source (IMAP mailbox, webhook, Notion,
// schedules …) is a plugin that delivers normalized items to the
// core. Matching, idempotency, fast path, agent rail, policy and audit
// operate on these items independently of the source — the core stays small.

import { createHmac, randomBytes } from "node:crypto";
import type { MailAttachment, MailSignInWait } from "../core/types.js";
import { itemId } from "../core/ids.js";
import type { Text } from "../i18n/said.js";
import type { SenderAuth } from "./sender-auth.js";

/** Generalized payload of an IncomingItem (modeled closely on mail, plus free-form meta). */
export interface PayloadEnvelope {
  /** Sender/originator (mail: From; webhook: source system); empty if not applicable */
  from: string;
  to: string[];
  /** Subject/title (webhook: e.g. event name) */
  subject: string;
  /** ISO-8601 */
  date: string;
  /** Text content (mail body, webhook payload as text) */
  bodyText: string;
  /** Already "done"? (mail: \Seen flag; webhook: always false) */
  seen: boolean;
  attachments: MailAttachment[];
  /** Source-specific extensions (Notion: pageId/databaseId; webhook: path/headers …).
   *  They end up in the prompt as a marked extra data block and reach the tools via
   *  ctx.item.meta. */
  meta: Record<string, string>;
}

/** An item the core processes: a mail, a webhook post, a Notion page, a schedule's occurrence or a manual run */
export interface IncomingItem {
  /** Source that delivered the item (registry name) */
  source: string;
  /** Item kind: "email" | "webhook" | "cron" | "notion" | "manual" */
  kind: string;
  /** Stable, source-qualified ID (basis for idempotency), built with itemId() */
  id: string;
  /** Original ID of the mail in the mailbox — the mail adapter works with it (email items only) */
  mailId?: string;
  /** Logical storage location/folder within the source (mail: mailbox folder; webhook: path) */
  folder: string;
  /** IMAP UID in the source folder (email items from real mailboxes only;
   *  needed for move/markSeen/forward) */
  mailUid?: number;
  /** The folder's UIDVALIDITY when the UID was read: an action checks it before using the UID */
  mailUidValidity?: number;
  /** The original message as it came, RFC822 in Base64 (real mailboxes): a forward sends it unchanged */
  raw?: string;
  /**
   * The conversation the item belongs to: a mail's own Message-ID
   * first, then those it answers (In-Reply-To, References). A trigger with
   * `delivery: join_running` puts the item into an open run of the same
   * conversation instead of making a new one.
   */
  thread?: string[];
  /**
   * Sender authentication: only a mail that came over Ergando's
   * own SMTP receiver or Mailverse carries it — Ergando checked it, or Mailverse
   * did. A trigger's `match.sender_auth` reads it; never set from the mail itself.
   */
  auth?: SenderAuth;
  payload: PayloadEnvelope;
}

/**
 * What routing needs of an item: who it is for and what a trigger's match looks
 * at — without its text or attachments, so the router can decide from a small
 * record (the inbox keeps it beside the item).
 */
export interface ItemHead {
  id: string;
  source: string;
  kind: string;
  folder: string;
  from: string;
  subject: string;
  seen: boolean;
  /** Number of attachments */
  attachments: number;
  /** The agent a manual item is meant for (agents.run), or an occurrence of a self-made schedule */
  addressee?: string;
  /** The trigger an occurrence of a self-made schedule is meant for: the one whose run made it */
  trigger?: string;
  /** The conversation it belongs to (IncomingItem.thread) */
  thread?: string[];
  /** Sender authentication of a mail over SMTP or Mailverse (IncomingItem.auth); absent on every other item */
  auth?: SenderAuth;
}

export function headOf(item: IncomingItem): ItemHead {
  const addressee = item.kind === "manual" || item.kind === "schedule" ? item.payload.meta.agent : undefined;
  const trigger = item.kind === "schedule" ? item.payload.meta.trigger : undefined;
  return {
    id: item.id,
    source: item.source,
    kind: item.kind,
    folder: item.folder,
    from: item.payload.from,
    subject: item.payload.subject,
    seen: item.payload.seen,
    attachments: item.payload.attachments.length,
    ...(addressee !== undefined ? { addressee } : {}),
    ...(trigger !== undefined ? { trigger } : {}),
    ...(item.thread && item.thread.length > 0 ? { thread: item.thread } : {}),
    ...(item.auth ? { auth: item.auth } : {}),
  };
}

/** A Message-ID as compared: without the angle brackets and spaces around it; empty when there is none */
export function bareMessageId(id: string | undefined): string {
  return (id ?? "").trim().replace(/^<+/, "").replace(/>+$/, "").trim();
}

/** How many Message-IDs of a conversation an item keeps (a long References line is cut from the oldest end) */
const MAX_THREAD_IDS = 50;

/**
 * The Message-IDs in a header value: every <…> in it (In-Reply-To may name
 * several, or carry a comment such as "<a@x> (Kunde)"); the bare value when
 * it has none
 */
function idsIn(value: string | undefined): string[] {
  if (!value) return [];
  const tokens = value.match(/<[^<>\s]+>/g);
  return tokens && tokens.length > 0 ? tokens : [value];
}

/** A mail's conversation: its own Message-ID, then In-Reply-To and References (newest first), each once */
export function threadOf(msg: { id: string; inReplyTo?: string; references?: string[] }): string[] {
  const refs = (msg.references ?? []).flatMap(idsIn).reverse();
  const ids = [msg.id, ...idsIn(msg.inReplyTo), ...refs].map(bareMessageId).filter((id) => id.length > 0 && id.length <= 998);
  return [...new Set(ids)].slice(0, MAX_THREAD_IDS);
}

// ---------- Source instances (from the registry — "sources are data") ----------

export type SourceKind = "imap" | "fake" | "webhook" | "cron" | "manual" | "smtp" | "mailverse" | "notion";

/**
 * A loaded, validated and resolved source instance.
 * params already contains ENV-resolved values (secrets are NEVER logged —
 * describe() redacts them).
 */
export interface SourceSpec {
  name: string;
  kind: SourceKind;
  enabled: boolean;
  /** Plugin-specific parameters (validated, ENV-resolved) */
  params: Record<string, unknown>;
  /** Origin (file path) for error messages/logs */
  file: string;
  /** When the registry entry was created: a source deleted and created anew is a new
   *  source, and state kept per source (a schedule's position) starts over */
  since?: string;
}

/** Per-process key: secret hashes in fingerprints mean nothing outside this process. */
const FINGERPRINT_KEY = randomBytes(32);

/**
 * Fingerprint of a spec for hot-reload comparisons. Secret values enter only as
 * a keyed hash: a changed secret (e.g. another ${env:…} reference) rebuilds the
 * source, and the fingerprint itself never contains the secret.
 */
export function specFingerprint(spec: SourceSpec): string {
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec.params)) {
    if (/pass|token|secret|key/i.test(k)) {
      safe[k] = `hmac:${createHmac("sha256", FINGERPRINT_KEY).update(JSON.stringify(v ?? null)).digest("hex")}`;
    } else safe[k] = v;
  }
  return JSON.stringify({ name: spec.name, kind: spec.kind, enabled: spec.enabled, since: spec.since ?? null, params: safe });
}

/** What a pass tells the sources it collects from. */
export interface CollectContext {
  /** The agents planned in this pass */
  agents?: ReadonlySet<string>;
  /** Every agent that exists (not in the trash): items for any other agent are taken and dropped */
  known?: ReadonlySet<string>;
  /** When `known` was read (ISO): an item queued later may be for an agent created since, and waits */
  knownAt?: string;
}

/**
 * One step of a source's test (sources.test) with its duration:
 * `connect` the connection and sign-in, `folder` the folder opened read-only,
 * `new` what the next pass would bring, `schedule` a cron expression and its
 * next time, `queue` the manual entries waiting, `ready` whether the server
 * takes a webhook's posts (or a Mailverse endpoint's), `listen` whether
 * Ergando's SMTP receiver listens and the address a source of kind smtp has,
 * `access` a Notion database or data source opened with the integration's
 * token. Beside these, what the step found (a folder's mails,
 * its UIDVALIDITY, the mark it counted from).
 */
export interface TestStep {
  step: "connect" | "folder" | "new" | "schedule" | "queue" | "ready" | "listen" | "access";
  ok: boolean;
  ms: number;
  /** Why it failed: said in the caller's language by sources.test */
  error?: Text;
  [fact: string]: unknown;
}

/**
 * What a source's test found: its steps, how many items the next pass would bring (at most what one pass takes;
 * null: not known) and how many wait in all
 */
export interface SourceTestResult {
  ok: boolean;
  steps: TestStep[];
  new_items?: number | null;
  waiting?: number | null;
  /** The failed step's message */
  error?: Text;
  /** Further facts of the source (a mailbox's folder and UIDVALIDITY) */
  facts?: Record<string, unknown>;
}

/**
 * Where a source stands (sources.get): a mailbox's high-water mark
 * in its folder (with a backfill still running), a schedule's position (the
 * last occurrence handed out, or when it began) and its next time.
 */
export type SourceMark =
  | {
      kind: "mailbox";
      folder: string;
      uidvalidity: number;
      last_uid: number;
      started_at: string;
      checked_at: string | null;
      backfill?: { since: string; after: number; upto: number };
      /** With CONDSTORE: the folder's UIDNEXT and HIGHESTMODSEQ when a pass last took everything above the mark */
      uidnext?: number;
      modseq?: string;
    }
  | { kind: "schedule"; position: string; next: string | null; timezone: string }
  /** A Notion source: the pages in its filter at the last look, those delivered, those still to deliver, those skipped */
  | { kind: "notion"; data_source: string; in_filter: number; delivered: number; waiting: number; checked_at: string; skipped?: Array<{ page: string; failure: string; at: string }> };

/**
 * How a mailbox learns of new mail (sources.get): `idle` — it waits for
 * news with IMAP IDLE, and a new mail wakes a pass within seconds; `polling` —
 * the poll interval collects. Why it polls: `off` (idle: false in the source),
 * `stopped` (no daemon waits: the CLI, or the daemon stopping), `connecting`,
 * `failed` (the watch connection could not be made or broke; `error`, next
 * attempt at `retry_at`), `auth_failed` (the server refused the watch
 * connection's sign-in three times in a row; `error`; it signs in no more until
 * the source or its credential changes, or a poll signs in), `unsupported` (the
 * server offers no IDLE). `since` is when it went into this mode.
 */
export interface SourceWatch {
  mode: "idle" | "polling";
  since: string;
  reason?: "off" | "stopped" | "connecting" | "failed" | "auth_failed" | "unsupported";
  error?: Text;
  retry_at?: string;
}

export interface TriggerSource {
  /** Registry name (e.g. "imap", "fake-mailbox", "webhook") */
  name: string;
  /** Plugin type (e.g. "imap", "fake", "webhook", "notion") */
  kind: string;
  /** Short description for CLI/UI, said in the caller's language */
  description: Text;
  /** Collect all items that can currently be processed (one call per loop pass) */
  collect(ctx?: CollectContext): Promise<IncomingItem[]>;
  /**
   * The items collected are in the inbox now: only then does a source
   * move on — a schedule sets its position, the manual queue lets go of its
   * entries. A crash before this call loses nothing; the next pass collects the
   * same items again, and the inbox keeps each of them once.
   */
  commit?(ids: readonly string[]): Promise<void>;
  /**
   * The items collected did not get into the inbox (the pass failed), or were only looked at: a source that holds
   * what it collected for its pass (the manual queue claims its entries) lets go of it, so the next pass takes it at
   * once instead of after the hold has run out.
   */
  release?(ids: readonly string[]): Promise<void>;
  /** Where the source stands (sources.get), read only; null before its first pass */
  mark?(): Promise<SourceMark | null>;
  /** A test that changes nothing (sources.test): no mark moves, nothing goes into the inbox */
  test?(): Promise<SourceTestResult>;
  /** Waits for news by itself (a mailbox with IMAP IDLE); `onNews` asks for a pass for this source */
  watch?(onNews: () => void): void;
  /** Stops waiting for news */
  unwatch?(): Promise<void>;
  /** How it learns of new mail (sources.get); undefined for a source that cannot wait for news */
  watching?(): SourceWatch | undefined;
  /** An IMAP mailbox's passes after the server refused their sign-in; null while their last one went through */
  signInWait?(): MailSignInWait | null;
  /** Release resources (connections etc.). Idempotent. */
  dispose(): Promise<void>;
}

/** Milliseconds since `start` (performance.now()), whole */
export function elapsed(start: number): number {
  return Math.max(0, Math.round(performance.now() - start));
}

/** Helper: MailMessage → IncomingItem (source-neutral for the core). */
export function mailToItem(source: string, folder: string, msg: {
  id: string;
  from: string;
  to: string[];
  subject: string;
  date: string;
  bodyText: string;
  seen: boolean;
  attachments: { filename: string; contentType: string; size: number; content: string }[];
  uid?: number;
  uidvalidity?: number;
  raw?: string;
  inReplyTo?: string;
  references?: string[];
}): IncomingItem {
  const thread = threadOf(msg);
  return {
    source,
    kind: "email",
    id: itemId("email", source, msg.id),
    mailId: msg.id,
    folder,
    ...(msg.uid !== undefined ? { mailUid: msg.uid } : {}),
    ...(msg.uidvalidity !== undefined ? { mailUidValidity: msg.uidvalidity } : {}),
    ...(msg.raw !== undefined ? { raw: msg.raw } : {}),
    ...(thread.length > 0 ? { thread } : {}),
    payload: {
      from: msg.from,
      to: msg.to,
      subject: msg.subject,
      date: msg.date,
      bodyText: msg.bodyText,
      seen: msg.seen,
      attachments: msg.attachments,
      meta: {},
    },
  };
}
