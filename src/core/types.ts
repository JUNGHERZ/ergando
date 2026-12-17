// Core types of the harness.
// Deliberately kept close to Anthropic's types: ToolDefinition corresponds 1:1 to the
// format that can later also be exposed as an MCP tool or function schema.

import type { MemoryStore } from "./memory.js";
import type { ActivityRow } from "./run-log.js";
import type { SandboxAccess } from "../sandbox/run.js";
import type { NewSchedule, ScheduleCreatedData, ScheduleRow } from "./schedule.js";
import type { Said } from "../i18n/said.js";
import type { RowLine } from "./row-lines.js";

export interface MailAttachment {
  filename: string;
  contentType: string;
  size: number;
  /** base64-encoded content (in the fake adapter; with the real adapter from IMAP/Graph) */
  content: string;
}

export interface MailMessage {
  id: string;
  folder: string;
  from: string;
  to: string[];
  subject: string;
  /** ISO-8601 */
  date: string;
  bodyText: string;
  seen: boolean;
  attachments: MailAttachment[];
  /** IMAP: UID in the source folder (optional — allows move/markSeen without a new search) */
  uid?: number;
  /** IMAP: the folder's UIDVALIDITY when the UID was read: a UID action checks it first */
  uidvalidity?: number;
  /** IMAP: the original message as it came (RFC822, Base64): a forward sends it unchanged */
  raw?: string;
  /** The Message-ID this mail answers (In-Reply-To), for the conversation it belongs to */
  inReplyTo?: string;
  /** The Message-IDs of the conversation before it (References), oldest first */
  references?: string[];
}

/** Where a mail lies after an action moved it: its folder, and there its UID if the server said */
export interface MailLocation {
  folder: string;
  uid?: number;
  uidvalidity?: number;
}

/** A mail the server would not hand out (it refused the fetch): a page ends right before it */
export interface StuckMail {
  uid: number;
  /** The server's answer */
  reason: string;
}

/** A folder as a collect found it: its UIDNEXT, and with CONDSTORE its HIGHESTMODSEQ (a 63-bit number as a string) */
export interface FolderSeen {
  uidnext: number;
  modseq?: string;
}

/** What a mail server offers that Ergando uses beyond IMAP4rev1 (sources.test) */
export interface MailServerOffers {
  idle: boolean;
  condstore: boolean;
}

/**
 * Where a mailbox's wait for news stands: in IDLE, or not, since when,
 * and why not (`connecting`, `failed` with `error` and `retry_at`,
 * `auth_failed` with `error`: the server refused its sign-in again and again,
 * or `unsupported`: the server offers no IDLE)
 */
export interface MailWatchState {
  mode: "idle" | "polling";
  since: string;
  reason?: "connecting" | "failed" | "auth_failed" | "unsupported";
  error?: Said;
  retry_at?: string;
}

/**
 * The connection of an IMAP mailbox's passes and actions after the server refused its sign-in (since 0.11.7): how
 * many times in a row, the first and the last refusal, why (the server's words), and when it signs in again (null:
 * with the next command). It waits 1 minute after the first refusal, then 2, 4 … at most 30.
 */
export interface MailSignInWait {
  refused: number;
  since: string;
  last_at: string;
  error: Said;
  retry_at: string | null;
}

// ---------- Policy for tools ----------

/** What a tool may do in a run: the job's effective policy (src/registry/narrow.ts). */
export interface ToolPolicy {
  /** The only addresses mail.forward may ever send to */
  forward_recipients?: string[];
  /** Folders below the storage root that storage.* may write to */
  allowed_paths?: string[];
  /** Memory stores the run may read, and those it may write */
  memory?: Array<{ store: string; access: "read" | "write" }>;
  /** Where notion.* may read and write: `item` and names of Notion sources; absent: `item` */
  notion_targets?: string[];
  /** Internal: effective tool allowlist set by the runner */
  _allowedTools?: string[];
}

// ---------- Runs & Events ----------

/** The result of one action, and of a run in those terms (the run's own states: src/core/run-log.ts) */
export type EventStatus = "ok" | "skipped" | "escalated" | "error" | "cancelled" | "waiting" | "sleeping";

export interface RunResult {
  status: EventStatus;
  /** The run's activity, one row per action (the view of its events) */
  events: ActivityRow[];
  /** The run it wrote; absent when there was none (the item was not for the job, or already handled) */
  runId?: string;
}

// ---------- Tool layer ----------

export interface ToolParameterSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
}

/**
 * A tool call's class: `none` changes nothing outside (reading, waiting), `idempotent` changes
 * something and may run again when a run resumes, `at_most_once` changes something and never runs twice.
 * The effect executor runs a call by it, and the run's log names it with the call.
 */
export type ToolClass = "none" | "idempotent" | "at_most_once";

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolParameterSchema;
  /** `write`: changes a mailbox or the storage; in a dry run it only reports what it would do */
  effect?: "read" | "write";
  /**
   * How a changing tool may be repeated when a run resumes after a crash:
   * `idempotent` (moving, marking as read, a file with a fixed name) runs
   * again; `at_most_once` (sending) never runs twice — begun and not known to be
   * done, the run escalates instead. Default for `write`: idempotent.
   */
  delivery?: "idempotent" | "at_most_once";
  /**
   * For `at_most_once`: the lock that makes the action unique across runs and
   * agents, e.g. `forward:<item>:<recipient>`; a second call with the same lock
   * does not run.
   */
  lock?: (args: Record<string, unknown>, ctx: ToolContext) => string | undefined;
  /** The delivery class decided per call (sandbox.exec: at most once when the sandbox has a network) */
  deliveryFor?: (args: Record<string, unknown>, ctx: ToolContext) => "idempotent" | "at_most_once";
  /** How long one call may take before the run's lease stops renewing (default 5 min) */
  deadlineMs?: (args: Record<string, unknown>) => number;
}

/**
 * Result of a tool. Tools write nothing to the log themselves: the runner
 * records each call exactly once, with its arguments and this result.
 * `need_human: true` means a human has to decide — the runner then creates the
 * escalation (reason: `summary` or `error`) and ends the run.
 */
export type ToolResult =
  | {
      ok: true;
      summary: string;
      need_human?: boolean;
      /** In a dry run: what the tool would have done; nothing happened */
      simulated?: boolean;
      /** mail.move: where the mail lies now (kept in the log, so a resumed run finds it there) */
      location?: MailLocation;
      /** The summary's words, or its head, as a code for the run's rows (since 0.11.7); never sent to the model */
      line?: RowLine;
    }
  | {
      ok: false;
      error: string;
      need_human?: boolean;
      /** The action may have happened (a send cut off during or after DATA): it is never repeated */
      uncertain?: boolean;
      /** A human said no to the call (policy.approval): it did not run */
      denied?: boolean;
      /** The policy refused the call (a tool not allowed, a recipient not pinned, a path outside the allowed roots): it did not run */
      policy?: boolean;
      /** The error's words, or their head, as a code for the run's rows (since 0.11.7); never sent to the model */
      line?: RowLine;
    };

/**
 * A tool's result as its model reads it (JSON): without the line for the rows, so what the model gets stays exactly
 * what it got before lines came (since 0.11.7)
 */
export function modelJson(out: ToolResult): string {
  const { line: _line, ...rest } = out;
  return JSON.stringify(rest);
}

/** What a tool knows about the run. It can read from it, but log nothing. */
export interface ToolContext {
  runId: string;
  /** Agent and trigger of the run, e.g. `buchhaltung/rechnungen` */
  jobName: string;
  messageId: string;
  message: MailMessage;
  policy: ToolPolicy;
  /** Mail adapter of the item's source (routing across multiple mailboxes) */
  mail: MailAdapter;
  /** Name of the source instance that delivered the item */
  sourceName: string;
  /** The item's kind and its source's facts (a Notion item's page_id) */
  item?: { kind: string; meta: Readonly<Record<string, string>> };
  /** Dry run: tools check everything as usual but change nothing */
  dryRun?: boolean;
  /** The run's sandbox; absent where a run has none */
  sandbox?: SandboxAccess;
  /** The agent of the run, as a memory version names it */
  agent?: string;
  /** The memory; absent where a process has none */
  memory?: MemoryStore;
  /** Aborted when the run is cancelled or loses its lease: a sandbox command ends at once */
  signal?: AbortSignal;
  /** A command's output as it comes: the runner writes it into the run's log */
  output?: (stream: "stdout" | "stderr", text: string) => void;
  /** The call at work, set by the runner before each call: a tool that keeps something per call (schedule.create) */
  callId?: string;
  /** The thread of the run the call belongs to; absent for the run's own calls */
  thread?: string;
  /** Self-scheduled runs: what schedule.* may do in this run; absent outside a run */
  schedules?: ScheduleAccess;
  /** Cleans what a sandbox tool answers of the run's token for the egress proxy */
  scrub?: (text: string) => string;
}

/**
 * What the schedule tools may do in a run (self-scheduled runs), set by the
 * runner: its agent and trigger, its limits as its rights hold now, and the
 * store with the run's epoch, so what they write goes into the run's log.
 */
export interface ScheduleAccess {
  readonly agent: string;
  readonly trigger: string;
  limits(): { max_schedules: number; min_interval_ms: number; max_age_ms: number };
  create(s: NewSchedule, event: ScheduleCreatedData): Promise<{ created: ScheduleRow } | { existing: ScheduleRow } | { full: number }>;
  /** The agent's open schedules, the newest first */
  list(): Promise<ScheduleRow[]>;
  cancel(id: string, callId: string): Promise<{ cancelled: ScheduleRow } | { ended: ScheduleRow } | null>;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<ToolResult>;

export interface RegisteredTool {
  def: ToolDefinition;
  handler: ToolHandler;
}

// ---------- Mail adapter ----------

export interface MailAdapter {
  mode: "fake" | "imap" | "none";
  list(folder: string, unseenOnly: boolean, limit: number): Promise<MailMessage[]>;
  /**
   * A folder's UIDVALIDITY and the next UID it will give: with them a
   * source keeps its high-water mark. Adapters without UIDs leave both out.
   */
  folderState?(folder: string): Promise<{ uidvalidity: number; uidnext: number }>;
  /**
   * The mails with a UID above `afterUid`, oldest first, at most `limit`, with
   * the folder's UIDVALIDITY. With `expect`, a folder renumbered since (another
   * UIDVALIDITY) yields no mails: nothing is downloaded under the new numbers.
   * A page may hold fewer mails than `limit` (it holds a bounded number of
   * bytes); `stuck` names a mail the server would not hand out, and the page
   * ends right before it. `seen` is the folder's state as the page found it
   * (UIDNEXT, with CONDSTORE its HIGHESTMODSEQ), `complete` whether the
   * page holds everything above the mark: given back the next time after a
   * complete page, a folder found just so is not searched (`unchanged`).
   */
  listSince?(
    folder: string,
    afterUid: number,
    limit: number,
    expect?: number,
    seen?: FolderSeen,
  ): Promise<{ uidvalidity: number; mails: MailMessage[]; stuck?: StuckMail; seen?: FolderSeen; complete?: boolean; unchanged?: boolean }>;
  /**
   * One page of older mails (a backfill, a reset): those that came on or after
   * the day of `since` with a UID above `afterUid` up to `uptoUid`, oldest
   * first; mails whose Message-ID `known` names are skipped without being
   * downloaded, and the page holds at most `limit` others (and a bounded
   * number of bytes). `nextUid` is where the next page goes on, or null when
   * the range is done; `expect` and `stuck` as with listSince.
   */
  rescan?(
    folder: string,
    opts: { since: Date; afterUid: number; uptoUid: number; limit: number; known: (messageIds: string[]) => Promise<Set<string>>; expect?: number },
  ): Promise<{ uidvalidity: number; mails: MailMessage[]; nextUid: number | null; stuck?: StuckMail }>;
  /**
   * Connects and signs in now if it has no connection (sources.test times it), and says what the server
   * offers (IMAP: IDLE and CONDSTORE); adapters without a connection leave it out
   */
  connect?(): Promise<void | MailServerOffers>;
  /**
   * Waits for news in a folder on a connection of its own (IMAP IDLE): `onNews` is called a little after the
   * server reported new mail there. Runs until unwatch() or dispose(); adapters that cannot wait leave it out.
   */
  watch?(folder: string, onNews: () => void): void;
  unwatch?(): Promise<void>;
  /** Where the wait for news stands; null while none runs */
  watchState?(): MailWatchState | null;
  /** IMAP: the wait of the passes after refused sign-ins (0.11.7); null while their last sign-in went through */
  signInWait?(): MailSignInWait | null;
  /** IMAP: ends that wait, the credential signed in elsewhere (a test of the source) */
  retrySignIn?(): void;
  /**
   * A look at a folder that changes nothing (sources.test): opened
   * read-only (IMAP: EXAMINE), its number of mails, UIDVALIDITY and the next UID.
   */
  examine?(folder: string): Promise<{ uidvalidity: number; uidnext: number; exists: number }>;
  /**
   * How many mails of a folder have a UID above `afterUid`, counted and not
   * downloaded (sources.test); null when the folder's UIDVALIDITY is no longer
   * `expect` (renumbered).
   */
  countAbove?(folder: string, afterUid: number, expect: number): Promise<number | null>;
  forward(msg: MailMessage, to: string, comment?: string): Promise<void>;
  /** Moves the mail; returns where it lies now (mail.move carries it on, so a later action of the run finds it there). */
  move(msg: MailMessage, toFolder: string): Promise<MailLocation>;
  /**
   * Marks the mail as read. A text instead of nothing says what was done in its
   * place: a mail that came over SMTP or Mailverse lies in no mailbox.
   */
  markSeen(msg: MailMessage): Promise<void | string>;
  /** Release connections (graceful shutdown). Fake: no-op. Idempotent. */
  dispose(): Promise<void>;
}
