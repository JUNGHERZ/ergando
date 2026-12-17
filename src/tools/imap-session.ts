// The IMAP session of a mailbox source: the one owner of its
// connection. Every IMAP command of the source goes through here, strictly one
// after the other, so no two commands ever share the connection — ImapFlow
// keeps a mailbox selected per connection, and a command in the middle of
// another (a move inside a fetch loop) blocks or acts on the wrong mailbox.
//
// - Two queues: actions (move, mark as read, the source of a forward) go
//   before collecting (folder state, new mails), so a run does not wait for a
//   long collect. A task is one command or a few short ones (open the folder,
//   search, fetch one batch): a page of mails is many tasks, so an action
//   waits for one batch at most, never for a whole page.
// - Every task has a deadline: 60 s, and a fetch of whole mails more by its
//   size (src/tools/mail-imap.ts sets it). One that runs out, or whose
//   connection breaks, leaves the connection in an unknown state: the session
//   closes it, the task fails, and the next one connects anew. A command never
//   runs on a connection that was closed or replaced.
// - Only one connect at a time (the queue is the lock). A connect that fails
//   makes the next attempt wait (1 s, 2 s … up to 30 s); commands in between
//   fail at once with that message instead of piling up.
// - The server's TLS certificate is checked unless the source says otherwise
//   (tls_verify: false); an invalid one fails with a clear message.
//
// - A second connection waits for news (`watch`): it opens the
//   source's folder read-only and sits in IDLE there (RFC 2177), and when the
//   server reports new mail it asks for a pass, a little later so that a burst
//   of mails asks once. It never runs a command of the queues and never
//   collects: the pass does that on the first connection, as before. Its own
//   connection, because actions must not wait for IDLE to end, the watched
//   folder stays selected while actions select others, and a provider that
//   drops quiet connections only cuts the watch, not a run. The IDLE is
//   renewed every 4 minutes with a NOOP (well within the 29 minutes of RFC
//   2177, and before ImapFlow's own 5-minute watchdog), which also shows that
//   the server still answers; one that does not, or a connection that breaks,
//   is made anew with the same wait as above (1 s, 2 s … 30 s). Without IDLE in
//   the server's capabilities the watch ends at once: only the poll interval
//   collects.
// - A sign-in the server refuses (a wrong password, a locked account) makes
//   the watch wait longer: 1 minute, then 2; after the third refusal in a row
//   it signs in no more, so that it never adds to the attempts a provider
//   counts towards a lockout. The poll interval goes on and reports its own
//   failure. A changed source or credential builds a new session (src/triggers),
//   and one that signs in on the connection of the queues shows the credential
//   works again: then the watch tries once more, the waits doubling on (4, 8 …
//   at most 30 minutes after its last refusal).
// - The connection of the queues waits as long after a refused
//   sign-in: 1 minute after the first, then 2, 4 … at most 30 minutes after
//   the last refusal, instead of signing in with every pass. Commands in
//   between fail at once and say so (the server's words and when it tries
//   again); `signInWait()` names the state for sources.get, and `retrySignIn()`
//   ends the wait (a test of the source that signed in). A refusal for now
//   (RFC 5530: UNAVAILABLE …) and a connection that breaks keep the short waits.
// - A refusal for now is also known by its words when the server
//   gives no such code: too many connections at once (Gmail:
//   "NO [ALERT] Too many simultaneous connections"), "try again later", a
//   mailbox the provider has not reached yet (Microsoft 365: "User is
//   authenticated but not connected"); words about the password or the account
//   never count as for now. A refusal without a code that names the credential
//   ("NO LOGIN failed.", as Microsoft 365 says it for a wrong password and at
//   times for a hiccup of its own) stays a refusal, but a run's action may sign
//   in once more in its wait: only the second refusal in a row holds the
//   actions too.
//
// No one but this session talks to ImapFlow (src/tools/mail-imap.ts builds it).

import { said, SaidError, type Said } from "../i18n/said.js";
import type { MailSignInWait, MailWatchState } from "../core/types.js";

/** Which of a session's connections a client is: the one of the queues, or the one that waits for news */
export type ImapRole = "command" | "watch";

/** What the session and the mailbox use of an IMAP client: ImapFlow, or a test's stand-in */
export interface ImapClient {
  readonly usable: boolean;
  /**
   * The selected folder; `exists` is its number of mails (sources.test), `highestModseq` its
   * HIGHESTMODSEQ once CONDSTORE is enabled (RFC 7162), `noModseq` a folder that keeps none
   */
  readonly mailbox: false | { path: string; uidValidity: bigint | number; uidNext: number; exists?: number; highestModseq?: bigint; noModseq?: boolean };
  /** What the server offers (ImapFlow: names in capitals, IMAP4rev1 and IMAP4rev2 as written) */
  readonly capabilities?: Map<string, unknown>;
  /** What ENABLE switched on after the login (ImapFlow asks for CONDSTORE where the server offers it) */
  readonly enabled?: Set<string>;
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  /** "exists": the selected folder holds another number of mails ({ path, count, prevCount }) */
  on(event: "close" | "error" | "exists", listener: (...args: unknown[]) => void): unknown;
  /** IDLE on the selected folder; resolves once it ended (a command broke it, the server ended it, the connection went) */
  idle(): Promise<unknown>;
  /** NOOP; during IDLE, ImapFlow ends the IDLE first */
  noop(): Promise<unknown>;
  mailboxOpen(path: string | string[], options?: { readOnly?: boolean }): Promise<unknown>;
  mailboxCreate(path: string | string[]): Promise<unknown>;
  search(query: Record<string, unknown>, options?: { uid?: boolean }): Promise<number[] | false>;
  fetchAll(
    range: string | number[],
    query: Record<string, unknown>,
    options?: { uid?: boolean },
  ): Promise<Array<{ uid: number; size?: number; source?: Buffer; flags?: Set<string>; envelope?: { messageId?: string } }>>;
  messageMove(range: string | number[], destination: string | string[], options?: { uid?: boolean }): Promise<{ uidValidity?: bigint; uidMap?: Map<number, number> } | false>;
  messageFlagsAdd(range: string | number[], flags: string[], options?: { uid?: boolean }): Promise<boolean>;
}

export type ImapCommandKind = "action" | "collect";

export interface ImapSessionOptions {
  /** host:port, for messages */
  label: string;
  /** Deadline of one task, and of connecting (default 60 s) */
  timeoutMs?: number;
  /** Tests: how often the watch connection renews its IDLE (default 4 min) */
  renewMs?: number;
  /** Tests: how long news waits before it asks for a pass, so that a burst of mails asks once (default 2 s) */
  settleMs?: number;
  /** Tests: the first wait after a refused sign-in, of the watch and of the queues (default 1 min; it doubles, at most 30 min) */
  authRetryMs?: number;
  /** Tests: the clock of the waits after a refused sign-in or a failed connect (default Date.now) */
  now?: () => number;
}

/**
 * Where the watch connection of a source stands (sources.get): waiting
 * for news in IDLE, or not, since when, and why not: `connecting` (it is being
 * made), `failed` (it could not be made or it broke: `error` says why,
 * `retry_at` when it tries again), `auth_failed` (the server refused its
 * sign-in three times in a row: `error` says why, and it signs in no more
 * until a poll signs in or the source changes), `unsupported` (the server
 * offers no IDLE).
 */
export type ImapWatchState = MailWatchState;

/**
 * The connection of the queues after the server refused its sign-in (sources.get): how many times in a
 * row, since when (the first of them), why (the server's words), and when it signs in again
 */
export type ImapSignInWait = MailSignInWait;

export interface ImapTaskOptions {
  /** This task's deadline instead of the session's: a fetch of big mails needs longer */
  timeoutMs?: number;
}

interface Task {
  kind: ImapCommandKind;
  fn: (client: ImapClient) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  timeoutMs: number;
}

/** A command ran out of its time */
export class ImapTimeout extends SaidError {
  constructor(label: string, ms: number) {
    super(said("imap.timeout", { label, seconds: Math.round(ms / 1000) }));
    this.name = "ImapTimeout";
  }
}

/** The connection is gone, or cannot be made right now */
export class ImapUnavailable extends SaidError {
  constructor(text: Said) {
    super(text);
    this.name = "ImapUnavailable";
  }
}

/** Node's codes for a certificate the client does not trust */
const CERT_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "CERT_SIGNATURE_FAILURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function codeOf(err: unknown): string {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return String(e?.code ?? e?.cause?.code ?? "");
}

/** A certificate the server showed and the client did not trust */
export function isCertificateError(err: unknown): boolean {
  if (CERT_CODES.has(codeOf(err))) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /self[- ]signed certificate|unable to verify the first certificate|certificate has expired|Hostname\/IP does not match certificate/i.test(message);
}

/**
 * The server answered the command with NO or BAD (it refused this command, the
 * connection is fine): e.g. a mail it cannot hand out right now. Not a timeout,
 * not a broken connection.
 */
export function isCommandRefused(err: unknown): boolean {
  if (err instanceof ImapTimeout || err instanceof ImapUnavailable) return false;
  const e = err as { responseStatus?: unknown; responseText?: unknown } | null;
  return e?.responseStatus === "NO" || e?.responseStatus === "BAD" || (typeof e?.responseText === "string" && !connectionBroke(err));
}

/** An error that means the connection is no longer good */
function connectionBroke(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /NoConnection|EConnectionClosed|Connection not available|socket|ECONNRESET|EPIPE|ETIMEDOUT|closed/i.test(message) || codeOf(err) === "NoConnection";
}

/** Response codes of a refused sign-in that say the server cannot check it right now (RFC 5530): it may work in a minute */
const TEMPORARY_REFUSALS = new Set(["UNAVAILABLE", "INUSE", "LIMIT", "SERVERBUG"]);
/** Response codes that say the server refused the credential or the account itself (RFC 5530) */
const CREDENTIAL_REFUSALS = new Set(["AUTHENTICATIONFAILED", "AUTHORIZATIONFAILED", "EXPIRED", "PRIVACYREQUIRED", "CONTACTADMIN", "NOPERM"]);
/**
 * Words of a refusal for now without such a code, also behind [ALERT]: too many connections at once
 * (Gmail: "Too many simultaneous connections"), a server that asks to try again later, one that is busy, a mailbox the
 * provider has not reached yet (Microsoft 365: "User is authenticated but not connected")
 */
const TEMPORARY_WORDS = /too many (?:simultaneous |concurrent |open |parallel )?(?:connections|sessions)|connection limit|maximum number of (?:simultaneous |concurrent )?(?:connections|sessions)|try again later|temporarily unavailable|server (?:is )?busy|authenticated but not connected/i;
/** Words about the password or the account: never a refusal for now, even beside "try again later" */
const ACCOUNT_WORDS = /password|credential|invalid|locked|blocked|disabled|suspended|login failures|(?:login|sign-?in|authentication) attempts/i;

/**
 * How the server refused a sign-in: ImapFlow marks a LOGIN or AUTHENTICATE that failed, and a login
 * it could not even try (no password, LOGINDISABLED), with `authenticationFailed`.
 * - `refused`: a code of RFC 5530 that names the credential (AUTHENTICATIONFAILED …), or words about the password or
 *   the account
 * - `for_now`: a code that says it cannot check it right now (UNAVAILABLE …), or words that say so without a code
 *   (too many connections, try again later)
 * - `unclear`: neither ("NO LOGIN failed."): a refusal, but the first one in a row lets a run's action try once more
 * - null: no refusal at all, a connection that broke while signing in (ImapFlow marks that too)
 */
export function refusalOf(err: unknown): "refused" | "for_now" | "unclear" | null {
  const e = err as { authenticationFailed?: unknown; serverResponseCode?: unknown; responseText?: unknown; response?: unknown } | null;
  if (e?.authenticationFailed !== true || connectionBroke(err)) return null;
  const message = err instanceof Error ? err.message : String(err);
  if (/Already logged out/i.test(message)) return null;
  const code = typeof e.serverResponseCode === "string" ? e.serverResponseCode.toUpperCase() : "";
  if (CREDENTIAL_REFUSALS.has(code)) return "refused";
  if (TEMPORARY_REFUSALS.has(code)) return "for_now";
  const words = [e.responseText, e.response, message].filter((x): x is string => typeof x === "string").join(" ");
  if (ACCOUNT_WORDS.test(words)) return "refused";
  if (TEMPORARY_WORDS.test(words)) return "for_now";
  return "unclear";
}

/**
 * The server refused the sign-in: see refusalOf. Not a connection that broke while signing in, nor a refusal
 * for now (RFC 5530: UNAVAILABLE …, or its words without a code: too many connections, try again later)
 */
export function isAuthFailure(err: unknown): boolean {
  const kind = refusalOf(err);
  return kind === "refused" || kind === "unclear";
}

/** What the server said when it refused a sign-in, on one line: its response code and text, or ImapFlow's own words */
function refusedWhy(err: unknown): string {
  const e = err as { responseText?: unknown; response?: unknown; serverResponseCode?: unknown } | null;
  const text = [e?.responseText, e?.response, err instanceof Error ? err.message : String(err)].find((x): x is string => typeof x === "string" && x.trim().length > 0) ?? "";
  const code = typeof e?.serverResponseCode === "string" && /^[A-Z][A-Z0-9.-]*$/i.test(e.serverResponseCode) ? `[${e.serverResponseCode.toUpperCase()}] ` : "";
  const line = `${code}${text.replace(/\s+/g, " ").trim()}`;
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** Whether the server offers IDLE: named in its capabilities, or as part of IMAP4rev2 once that is on (as ImapFlow decides) */
export function offersIdle(client: Pick<ImapClient, "capabilities" | "enabled">): boolean {
  const caps = client.capabilities;
  if (!caps) return false;
  if (caps.has("IDLE")) return true;
  return client.enabled?.has("IMAP4REV2") === true || (caps.has("IMAP4rev2") && !caps.has("IMAP4rev1"));
}

/** Whether the server offers CONDSTORE (RFC 7162) */
export function offersCondstore(client: Pick<ImapClient, "capabilities">): boolean {
  return client.capabilities?.has("CONDSTORE") === true;
}

/** A report of new mail: the folder holds more mails than before */
function isNews(data: unknown): boolean {
  const d = data as { count?: unknown; prevCount?: unknown } | null;
  if (typeof d?.count !== "number") return false;
  return typeof d.prevCount !== "number" || d.count > d.prevCount;
}

const DEFAULT_TIMEOUT = 60_000;
const MAX_BACKOFF = 30_000;
/** The watch connection renews its IDLE this often: well within RFC 2177's 29 minutes, before ImapFlow's 5-minute watchdog */
export const IDLE_RENEW_MS = 4 * 60_000;
/** News waits this long before it asks for a pass: a burst of mails asks once */
const SETTLE_MS = 2_000;
/** An IDLE the server ends by itself sooner than this, three times in a row, counts as a failure: no tight loop */
const IDLE_MIN_MS = 1_000;
/** After a refused sign-in the watch waits this long, doubling with each refusal in a row, at most AUTH_BACKOFF_MAX */
const AUTH_BACKOFF = 60_000;
const AUTH_BACKOFF_MAX = 30 * 60_000;
/** Refused sign-ins in a row after which the watch signs in no more of itself */
export const AUTH_STOP_AFTER = 3;

/** The wait after the `refused`-th refused sign-in in a row: `first`, doubling with each, at most 30 minutes */
export function authWaitMs(refused: number, first = AUTH_BACKOFF): number {
  return Math.min(AUTH_BACKOFF_MAX, first * 2 ** Math.max(0, refused - 1));
}

/** The watch of a folder: its connection, its state, and how it is stopped */
interface Watch {
  folder: string | string[];
  onNews: () => void;
  stopped: boolean;
  client: ImapClient | null;
  state: ImapWatchState;
  /** Why the last attempt failed */
  error?: Said;
  /** UIDNEXT at the last opening of the folder: mail that came while no watch connection stood shows in it */
  uidNext?: number;
  /** A renewal went through on the current connection: after it breaks, the wait starts over */
  renewed: boolean;
  /** Set while news waits to ask for a pass */
  settle: NodeJS.Timeout | null;
  /** Ends a wait before the next attempt early */
  resume: (() => void) | null;
  /** Sign-ins the server refused since the last one that went through, and when it refused the last */
  refused: number;
  refusedAt: number;
  /** Set while the watch waits after refused sign-ins: a sign-in of the queues' connection ends the wait */
  wake: (() => void) | null;
  done: Promise<void>;
}

export class ImapSession {
  private client: ImapClient | null = null;
  private readonly actions: Task[] = [];
  private readonly collects: Task[] = [];
  private pumping = false;
  private closed = false;
  /** After a failed connect: no new attempt before this time */
  private retryAt = 0;
  private failures = 0;
  /** Sign-ins of the queues' connection the server refused in a row, the first and the last of them, and why */
  private refused = 0;
  private refusedSince = 0;
  private refusedAt = 0;
  private refusedReason = "";
  /** The last refusal named no credential ("LOGIN failed."): a run's action may sign in once more in its wait */
  private refusedUnclear = false;
  private readonly timeoutMs: number;
  /** The watch for news on a connection of its own; null while none runs */
  private watcher: Watch | null = null;

  constructor(
    private readonly make: (role: ImapRole) => ImapClient,
    private readonly opts: ImapSessionOptions,
  ) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT;
  }

  /** The deadline of a task that sets none */
  get deadline(): number {
    return this.timeoutMs;
  }

  /** The clock of the waits after refused sign-ins and failed connects */
  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** Runs `fn` with the connection once every task before it is done; actions go before collecting. */
  run<T>(kind: ImapCommandKind, fn: (client: ImapClient) => Promise<T>, opts: ImapTaskOptions = {}): Promise<T> {
    if (this.closed) return Promise.reject(this.ended());
    return new Promise<T>((resolve, reject) => {
      (kind === "action" ? this.actions : this.collects).push({ kind, fn, resolve: resolve as (v: unknown) => void, reject, timeoutMs: opts.timeoutMs ?? this.timeoutMs });
      void this.pump();
    });
  }

  /** Ends the session: waiting tasks fail, the connection logs out (also one still being made), and so does a watch. */
  async close(): Promise<void> {
    this.closed = true;
    for (const task of [...this.actions.splice(0), ...this.collects.splice(0)]) task.reject(this.ended());
    const client = this.client;
    this.client = null;
    await Promise.all([client ? release(client) : undefined, this.unwatch()]);
  }

  /**
   * Waits for news in `folder` on a connection of its own: `onNews` is
   * called a little after the server reported new mail there (a burst of mails
   * calls once). At most one watch per session; it runs until unwatch() or
   * close(), or ends by itself when the server offers no IDLE.
   */
  watch(folder: string | string[], onNews: () => void): void {
    if (this.closed || this.watcher) return;
    const w: Watch = {
      folder,
      onNews,
      stopped: false,
      client: null,
      state: { mode: "polling", reason: "connecting", since: new Date().toISOString() },
      renewed: false,
      settle: null,
      resume: null,
      refused: 0,
      refusedAt: 0,
      wake: null,
      done: Promise.resolve(),
    };
    this.watcher = w;
    w.done = this.watchLoop(w);
  }

  /** Ends the watch: its connection logs out (LOGOUT ends the IDLE first), or is closed after 3 s */
  async unwatch(): Promise<void> {
    const w = this.watcher;
    if (!w) return;
    this.watcher = null;
    w.stopped = true;
    if (w.settle) clearTimeout(w.settle);
    w.settle = null;
    w.resume?.();
    const client = w.client;
    w.client = null;
    if (client) await release(client);
    await w.done;
  }

  /** Where the watch stands; null while none runs */
  watchState(): ImapWatchState | null {
    return this.watcher ? { ...this.watcher.state } : null;
  }

  /** The connection of the queues after refused sign-ins; null while the last sign-in went through */
  signInWait(): ImapSignInWait | null {
    if (this.refused === 0) return null;
    return {
      refused: this.refused,
      since: new Date(this.refusedSince).toISOString(),
      last_at: new Date(this.refusedAt).toISOString(),
      error: said("imap.auth_failed", { label: this.opts.label, reason: this.refusedReason }),
      retry_at: this.retryAt > this.now() ? new Date(this.retryAt).toISOString() : null,
    };
  }

  /**
   * Begins anew after refused sign-ins: the credential just signed in elsewhere (a test of the source), so
   * the next command signs in at once, and a watch that waits after refusals tries again too
   */
  retrySignIn(): void {
    if (this.refused > 0) {
      this.refused = 0;
      this.refusedReason = "";
      this.refusedUnclear = false;
      this.retryAt = 0;
      this.failures = 0;
    }
    const w = this.watcher;
    if (w && w.refused > 0) {
      w.refused = 0;
      // Out of its long wait or its rest: it signs in at once
      w.wake?.();
      w.resume?.();
    }
  }

  private ended(): ImapUnavailable {
    return new ImapUnavailable(said("imap.ended", { label: this.opts.label }));
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const task = this.actions.shift() ?? this.collects.shift();
        if (!task) break;
        await this.execute(task);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async execute(task: Task): Promise<void> {
    let client: ImapClient;
    try {
      client = await this.connection(task.kind);
    } catch (err) {
      task.reject(err);
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ImapTimeout(this.opts.label, task.timeoutMs)), task.timeoutMs);
    });
    try {
      task.resolve(await Promise.race([task.fn(client), deadline]));
    } catch (err) {
      // Out of time, or the connection broke: its state is unknown, so it goes
      if (err instanceof ImapTimeout || connectionBroke(err) || !client.usable) this.drop(client);
      task.reject(err);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The connection, made anew when there is none; only ever called from the queue, so one connect at a time. `kind`:
   * a run's action may sign in once more in the wait after one refusal that named no credential
   */
  private async connection(kind: ImapCommandKind): Promise<ImapClient> {
    const current = this.client;
    if (current?.usable) return current;
    if (current) this.drop(current);
    const wait = this.retryAt - this.now();
    const oneMore = kind === "action" && this.refused === 1 && this.refusedUnclear && this.failures === 0;
    if (wait > 0 && !oneMore) {
      // After refused sign-ins: the server's words, how often, and when it signs in again
      if (this.refused > 0 && this.failures === 0) {
        throw new ImapUnavailable(said("imap.auth_wait", { label: this.opts.label, count: this.refused, reason: this.refusedReason, minutes: Math.max(1, Math.ceil(wait / 60_000)) }));
      }
      throw new ImapUnavailable(said("imap.retry_in", { label: this.opts.label, seconds: Math.ceil(wait / 1000) }));
    }
    const client = this.make("command");
    // ImapFlow reports a broken connection with "close" (an "error" comes first); from then on it is not used
    client.on("close", () => {
      if (this.client === client) this.client = null;
    });
    client.on("error", () => {
      // the "close" that follows does the work; an unhandled "error" would end the process
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.connect(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ImapTimeout(this.opts.label, this.timeoutMs)), this.timeoutMs);
        }),
      ]);
    } catch (err) {
      try {
        client.close();
      } catch {
        // never connected
      }
      const refusal = refusalOf(err);
      if (refusal === "refused" || refusal === "unclear") {
        // Refused: the long waits of the watch, not a sign-in with every pass
        const now = this.now();
        if (this.refused === 0) this.refusedSince = now;
        this.refused++;
        this.refusedAt = now;
        this.refusedReason = refusedWhy(err);
        this.refusedUnclear = refusal === "unclear";
        this.failures = 0;
        this.retryAt = now + authWaitMs(this.refused, this.opts.authRetryMs ?? AUTH_BACKOFF);
      } else {
        // A connection that broke, or a refusal for now (too many connections): the short waits. One more try of an
        // action in the wait after a refusal never shortens that wait
        this.failures++;
        this.retryAt = Math.max(this.retryAt, this.now() + Math.min(MAX_BACKOFF, 1_000 * 2 ** (this.failures - 1)));
      }
      throw this.connectError(err);
    } finally {
      clearTimeout(timer);
    }
    this.failures = 0;
    this.retryAt = 0;
    this.refused = 0;
    this.refusedReason = "";
    this.refusedUnclear = false;
    // Signed in: a watch that stopped after refused sign-ins may try the credential again
    this.watcher?.wake?.();
    if (this.closed) {
      // Closed while connecting: close() saw no connection, so this one is logged out here
      await release(client);
      throw this.ended();
    }
    this.client = client;
    return client;
  }

  private drop(client: ImapClient): void {
    if (this.client === client) this.client = null;
    try {
      client.close();
    } catch {
      // already closed
    }
  }

  private connectError(err: unknown): ImapUnavailable {
    const reason = err instanceof Error ? err.message : String(err);
    // A refused sign-in in the server's words, not ImapFlow's "Command failed"; one for now (too many
    // connections) as a connection that failed, in the server's words as well
    const refusal = refusalOf(err);
    if (refusal === "for_now") return new ImapUnavailable(said("imap.connect_failed", { label: this.opts.label, reason: refusedWhy(err) }));
    if (refusal) return new ImapUnavailable(said("imap.auth_failed", { label: this.opts.label, reason: refusedWhy(err) }));
    if (isCertificateError(err)) {
      return new ImapUnavailable(said("imap.bad_certificate", { label: this.opts.label, reason }));
    }
    if ((err as { tlsFailed?: unknown } | null)?.tlsFailed === true || /does not support STARTTLS/i.test(reason)) {
      return new ImapUnavailable(said("imap.no_starttls", { label: this.opts.label }));
    }
    return new ImapUnavailable(said("imap.connect_failed", { label: this.opts.label, reason }));
  }

  // ---------- The watch for news ----------

  /**
   * Connects, opens the folder read-only and waits in IDLE, renewing it; after
   * a failure it waits as the queues do (1 s, 2 s … 30 s) and connects anew.
   * The wait starts over once a renewal went through: a connection the server
   * drops right after the login does not make it connect every second. A
   * refused sign-in waits 1 minute, then 2, and after the third in a row the
   * watch waits until the queues' connection signs in (then 4, 8 … 30 minutes
   * after the last refusal) or the watch ends.
   */
  private async watchLoop(w: Watch): Promise<void> {
    let failures = 0;
    const authRetry = this.opts.authRetryMs ?? AUTH_BACKOFF;
    while (!w.stopped) {
      if (w.refused >= AUTH_STOP_AFTER) {
        // No sign-in of its own with a credential the server keeps refusing: the poll interval collects and says why
        this.watchStatus(w, "polling", { reason: "auth_failed", ...(w.error ? { error: w.error } : {}) });
        await this.held(w);
        if (w.stopped) break;
      }
      const afterRefusal = w.refused > 0 ? w.refusedAt + authWaitMs(w.refused, authRetry) - this.now() : 0;
      const wait = Math.max(afterRefusal, failures > 0 ? Math.min(MAX_BACKOFF, 1_000 * 2 ** (failures - 1)) : 0);
      if (wait > 0) {
        this.watchStatus(w, "polling", { reason: "failed", ...(w.error ? { error: w.error } : {}), retry_at: new Date(this.now() + wait).toISOString() });
        await this.pause(w, wait);
        if (w.stopped) break;
      }
      this.watchStatus(w, "polling", { reason: "connecting" });
      const client = this.make("watch");
      w.client = client;
      w.renewed = false;
      client.on("error", () => {
        // the "close" that follows ends the IDLE; an unhandled "error" would end the process
      });
      client.on("exists", (data: unknown) => {
        if (w.client === client && isNews(data)) this.news(w);
      });
      try {
        await this.within(client.connect());
        w.refused = 0;
        if (w.stopped) break;
        if (!offersIdle(client)) {
          // No IDLE: only the poll interval collects; a changed source tries again
          this.watchStatus(w, "polling", { reason: "unsupported" });
          break;
        }
        await this.within(client.mailboxOpen(w.folder, { readOnly: true }));
        if (w.stopped) break;
        this.opened(w, client);
        this.watchStatus(w, "idle", {});
        await this.idleLoop(w, client);
        if (w.stopped) break;
        throw new SaidError(said("imap.watch_lost", { label: this.opts.label }));
      } catch (err) {
        if (w.stopped) break;
        if (isAuthFailure(err)) {
          // Refused: the long waits, not the short ones of a connection that broke
          w.refused++;
          w.refusedAt = this.now();
          failures = 0;
        } else failures = w.renewed ? 1 : failures + 1;
        w.error = err instanceof SaidError ? err.said : this.connectError(err).said;
        // Its state is unknown: closed, not logged out
        if (w.client === client) w.client = null;
        try {
          client.close();
        } catch {
          // already closed
        }
      } finally {
        // Done with it (stopped, or no IDLE): logged out; unwatch() takes one it still waits on
        if (w.client === client) {
          w.client = null;
          await release(client);
        }
      }
    }
  }

  /**
   * IDLE until the connection goes or the watch stops, renewed every few
   * minutes with a NOOP that must come back within the deadline (one that went
   * through marks the connection as good); throws when one does not come back
   * or the server keeps ending IDLE at once.
   */
  private async idleLoop(w: Watch, client: ImapClient): Promise<void> {
    let quick = 0;
    for (;;) {
      const began = Date.now();
      const idling = client.idle().then(
        () => "ended" as const,
        () => "ended" as const,
      );
      let timer: NodeJS.Timeout | undefined;
      const due = new Promise<"renew">((resolve) => {
        timer = setTimeout(() => resolve("renew"), this.opts.renewMs ?? IDLE_RENEW_MS);
      });
      const first = await Promise.race([idling, due]);
      clearTimeout(timer);
      if (w.stopped || !client.usable) return;
      if (first === "renew") {
        // The NOOP ends the IDLE (ImapFlow sends DONE and waits for its answer) and shows the server still answers
        await this.within(Promise.all([client.noop(), idling]));
        if (client.usable) w.renewed = true;
        quick = 0;
      } else if (Date.now() - began < IDLE_MIN_MS) {
        // The server ended the IDLE by itself, at once: again, but not in a tight loop
        if (++quick >= 3) throw new SaidError(said("imap.idle_ended", { label: this.opts.label }));
        await this.pause(w, IDLE_MIN_MS);
      } else quick = 0;
      if (w.stopped || !client.usable) return;
    }
  }

  /** After the folder was opened: mail that came while no watch connection stood (UIDNEXT grew) is news too */
  private opened(w: Watch, client: ImapClient): void {
    const box = client.mailbox;
    if (!box) return;
    const next = Number(box.uidNext);
    if (w.uidNext !== undefined && next > w.uidNext) this.news(w);
    w.uidNext = next;
  }

  /** New mail was reported: a pass is asked for a little later, once for a burst */
  private news(w: Watch): void {
    if (w.stopped || w.settle) return;
    w.settle = setTimeout(() => {
      w.settle = null;
      if (w.stopped) return;
      try {
        w.onNews();
      } catch (err) {
        console.error(`[imap] ${this.opts.label}: Durchlauf nach neuer Post nicht angestoßen: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, this.opts.settleMs ?? SETTLE_MS);
  }

  private watchStatus(w: Watch, mode: ImapWatchState["mode"], extra: Omit<ImapWatchState, "mode" | "since">): void {
    // `since` counts from when the mode changed, not from every attempt
    const since = w.state.mode === mode ? w.state.since : new Date().toISOString();
    w.state = { mode, since, ...extra };
  }

  /** Waits after refused sign-ins until the queues' connection signs in, or the watch stops */
  private held(w: Watch): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        if (w.resume === done) w.resume = null;
        if (w.wake === done) w.wake = null;
        resolve();
      };
      w.resume = done;
      w.wake = done;
    });
  }

  /** Waits, unless the watch stops first */
  private pause(w: Watch, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        if (w.resume === done) w.resume = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      w.resume = done;
    });
  }

  /** A step of the watch with the session's deadline */
  private async within<T>(p: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ImapTimeout(this.opts.label, this.timeoutMs)), this.timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Logs a connection out, or closes it when the server does not answer within 3 s (or it never connected) */
async function release(client: ImapClient): Promise<void> {
  if (!client.usable) {
    try {
      client.close();
    } catch {
      // the connection is gone already
    }
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.logout(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("logout timeout")), 3_000);
      }),
    ]);
  } catch {
    try {
      client.close();
    } catch {
      // the connection is gone already
    }
  } finally {
    clearTimeout(timer);
  }
}
