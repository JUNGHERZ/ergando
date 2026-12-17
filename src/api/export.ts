// The export of a run: its whole log as JSON, to trace what
// happened — the snapshot it began with (agent version, prompt, tools,
// policy), every model turn with its usage and cost, every tool call with its
// arguments and result, the refusals by the policy, approvals, waits and the
// end. What came from outside stands in data blocks and is cut short; secrets
// are blacked out wherever they show: values of fields whose names mean a
// secret, also inside JSON text, and credentials in running text (headers,
// addresses with a password, secret query values, known token forms).
//
// A page holds at most EXPORT_PAGE_BYTES of JSON (always one event at least):
// a client goes on with `after` = last_seq while `more` is true. The events
// are read a few at a time and the page stops at its size, so a run with
// large answers never has all its data in memory at once.

import type { StoredEvent } from "../core/run-log.js";
import type { StateStore } from "../core/store.js";

/** What a data block keeps of its content, and what a value from outside keeps (a watcher's value, a signal's data, an error) */
export const BLOCK_KEEP = 300;
/** A string longer than this keeps its start only (a skill's text in the prompt, a large result) */
export const STRING_KEEP_ABOVE = 64 * 1024;
const STRING_KEEP = 8 * 1024;
/** The JSON a page of an export holds at most */
export const EXPORT_PAGE_BYTES = 2 * 1024 * 1024;
/** Events read at a time while a page fills */
const READ_BATCH = 10;
/** JSON text up to this size is read and blacked out inside */
const JSON_TEXT_MAX = 2 * 1024 * 1024;
/** Deeper than this, a value is not looked into (JSON text from outside can nest without end) */
const MAX_DEPTH = 64;
const TOO_DEEP = "[zu tief verschachtelt]";

/** A secret's place in the export */
export const BLACKED_OUT = "[geschwärzt]";

/**
 * Whether a field's name means a secret: compared without case and
 * separators, so accessToken, refresh_token, dbPassword or aws_secret_access_key
 * are caught; counts of tokens (max_tokens, tokens_in) are not. A part of the
 * name may say it alone: pass, pwd or auth, as in smtp_pass or basic_auth
 * ({auth: {user, pass}} is how mail libraries take it).
 */
export function secretName(key: string): boolean {
  const parts = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (parts.some((p) => p === "pass" || p === "pwd" || p === "auth")) return true;
  const k = parts.join("");
  if (/(password|passwort|passphrase|passcode|passwd|secret|apikey|authorization|cookie|privatekey|credential|sessionkey)/.test(k)) return true;
  return k.includes("token") && !k.includes("tokens");
}

/** A list under a name that counts tokens of the secret kind (refresh_tokens, api_tokens): its texts are secrets too */
function secretList(key: string): boolean {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return k.endsWith("tokens") && !/(max|min|input|output|cache|count|used|total)/.test(k);
}

/**
 * Credentials in running text, each with what stays in front of the blacked-out
 * value. Every rule runs in linear time (a header rule over many line breaks
 * or an address rule over "a.a.a…" must not take seconds) and only on
 * text already cut to its kept length.
 */
// "tokens" counts (max-tokens: 64000), "token" is one
const NAMES = "(?:token(?!s)|secret|api-?key|auth|password|passwd|passphrase|cookie|private-?key|access-?key|credential)";
const CREDENTIALS: ReadonlyArray<[RegExp, string]> = [
  // The HTTP client's refusal of a header names the whole value, line breaks and all: everything between the
  // quotes goes, not only the part before a line break. Linear: [^"]* stops at
  // the next quote, and the next refusal begins after one
  [/(Headers\.(?:append|set): ")[^"]*(" is an invalid header value)/g, `$1${BLACKED_OUT}$2`],
  // Authorization: Bearer …, basic …; a word of plain letters after it is prose ("basic information")
  [/\b(bearer|basic)[ \t]+(?=[A-Za-z]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${BLACKED_OUT}`],
  // Lines naming a secret: headers (Authorization:, X-Auth-Token:, Private-Token:, Cookie:) and YAML (password: …)
  [new RegExp(`^([ \\t]*[A-Za-z0-9-]{0,40}${NAMES}[A-Za-z0-9-]{0,40}[ \\t]*:[ \\t]*)[^\\n]+$`, "gim"), `$1${BLACKED_OUT}`],
  // Assignments naming a secret: DATABASE_PASSWORD=…, aws_secret_access_key = …, ?access_token=…&
  [
    new RegExp(`\\b([A-Za-z0-9_.-]{0,40}${NAMES.replace(/-\?/g, "[_-]?")}[A-Za-z0-9_.-]{0,40}[ \\t]*=[ \\t]*)("[^"\\n]*"|'[^'\\n]*'|[^\\s"'&;,]+)`, "gi"),
    `$1${BLACKED_OUT}`,
  ],
  // An address with a password: postgres://admin:pw@host
  [/\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:@/]{1,200}):([^\s@/]{1,200})@/gi, `$1:${BLACKED_OUT}@`],
  // Known token forms: Ergando's own, webhook secrets, common API keys, JSON web tokens
  [/\b(erg_|whsec_|sk-ant-|sk-|xox[abp]-|ghp_|github_pat_)[A-Za-z0-9_-]{16,}/g, `$1${BLACKED_OUT}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, BLACKED_OUT],
];

function cut(text: string, keep: number): string {
  return `${text.slice(0, keep)}… [gekürzt, ${text.length} Zeichen]`;
}

/** What the rules see beyond a cut: a credential across it is blacked out whole before the text is cut */
const CUT_MARGIN = 1024;

/**
 * A text cut to `keep`, its kept part blacked out first, with a margin past the
 * cut (cut first, a password across the cut would lose its last
 * characters, no rule would know it any more, and the rest would go out)
 */
function keepRedacted(text: string, keep: number): string {
  let head = text.slice(0, keep + CUT_MARGIN);
  for (const [pattern, replacement] of CREDENTIALS) head = head.replace(pattern, replacement);
  return `${head.slice(0, keep)}… [gekürzt, ${text.length} Zeichen]`;
}

const BLOCK_START = "=== DATENBLOCK ";
const BLOCK_END = "=== ENDE DATENBLOCK ";

/**
 * The text with the content of each data block cut short, in plain text or
 * inside JSON text (where its line breaks are written \n). One pass from the
 * front with indexOf, so a text full of unclosed headers costs no more than
 * reading it once.
 */
export function cutBlocks(text: string): string {
  if (!text.includes(BLOCK_START)) return text;
  let out = "";
  let at = 0;
  for (;;) {
    const head = text.indexOf(BLOCK_START, at);
    if (head < 0) break;
    const idStart = head + BLOCK_START.length;
    const idEnd = text.indexOf(" ", idStart);
    const close = idEnd < 0 ? -1 : text.indexOf("===", idEnd);
    if (close < 0) break;
    let body = close + 3;
    if (text.startsWith("\n", body)) body += 1;
    else if (text.startsWith("\\n", body)) body += 2;
    else {
      out += text.slice(at, body);
      at = body;
      continue;
    }
    const id = text.slice(idStart, idEnd);
    const endMark = `${BLOCK_END}${id} ===`;
    const end = text.indexOf(endMark, body);
    if (end < 0) {
      // A block without its end: everything after the header came from outside
      const rest = text.slice(body);
      out += text.slice(at, body) + (rest.length > BLOCK_KEEP ? keepRedacted(rest, BLOCK_KEEP) : rest);
      return out;
    }
    let bodyEnd = end;
    if (text.startsWith("\\n", end - 2)) bodyEnd = end - 2;
    else if (text[end - 1] === "\n") bodyEnd = end - 1;
    const content = text.slice(body, bodyEnd);
    out += text.slice(at, body) + (content.length > BLOCK_KEEP ? keepRedacted(content, BLOCK_KEEP) : content) + text.slice(bodyEnd, end + endMark.length);
    at = end + endMark.length;
  }
  return out + text.slice(at);
}

/** A text as the export shows it: data blocks cut, credentials blacked out, JSON inside it read and blacked out too */
function redactText(text: string, depth: number): string {
  const trimmed = text.trim();
  let out: string | undefined;
  if (trimmed.length <= JSON_TEXT_MAX && ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
    try {
      out = JSON.stringify(redactAt(JSON.parse(trimmed) as unknown, depth + 1));
    } catch {
      // Not JSON after all: as text
    }
  }
  if (out !== undefined) return out.length > STRING_KEEP_ABOVE ? cut(out, STRING_KEEP) : out;
  // The rules never see more than the kept part and a margin past it (linear), and a credential
  // across the cut is blacked out whole before it is cut
  let plain = cutBlocks(text);
  if (plain.length > STRING_KEEP_ABOVE) return keepRedacted(plain, STRING_KEEP);
  for (const [pattern, replacement] of CREDENTIALS) plain = plain.replace(pattern, replacement);
  return plain;
}

function redactAt(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return TOO_DEEP;
  if (typeof value === "string") return redactText(value, depth);
  if (Array.isArray(value)) return value.map((v) => redactAt(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (secretName(key) && typeof v === "string") out[key] = v === "" ? v : BLACKED_OUT;
      else if ((secretName(key) || secretList(key)) && Array.isArray(v)) out[key] = v.map((x) => (typeof x === "string" && x !== "" ? BLACKED_OUT : redactAt(x, depth + 2)));
      else out[key] = redactAt(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * A value as the export shows it: a text (or a list of texts) under a name
 * that means a secret is blacked out; numbers and objects stay (a count is no
 * secret, an object is looked into, so a JSON schema's property named
 * password stays a schema); every text has its data blocks cut and its
 * credentials blacked out, and JSON text is read and blacked out inside.
 */
export function redact(value: unknown): unknown {
  return redactAt(value, 0);
}

export interface ExportedEvent {
  seq: number;
  ts: string;
  type: StoredEvent["type"];
  thread_id: string;
  data: unknown;
}

/** One event as the export shows it; what a wait saw outside is cut like a data block */
export function exportEvent(ev: StoredEvent): ExportedEvent {
  let data = ev.data;
  if (ev.type === "wait.fired" && data && typeof data === "object") {
    const d = { ...(data as Record<string, unknown>) };
    for (const key of ["observed", "error"]) {
      const v = d[key];
      if (typeof v === "string" && v.length > BLOCK_KEEP) d[key] = cut(v, BLOCK_KEEP);
    }
    data = d;
  }
  return { seq: ev.seq, ts: ev.ts, type: ev.type, thread_id: ev.thread_id, data: redact(data) };
}

/**
 * One page of a run's export: its events after `after` in order, read a few
 * at a time, up to `limit` events and EXPORT_PAGE_BYTES (one event always),
 * and whether more follow.
 */
export async function exportPage(
  store: Pick<StateStore, "eventsAfter">,
  runId: string,
  after: number,
  limit: number,
  /** Only the events of this thread: main, or t1, t2, … */
  thread?: string,
): Promise<{ events: ExportedEvent[]; more: boolean }> {
  const out: ExportedEvent[] = [];
  let bytes = 0;
  let from = after;
  for (;;) {
    const batch = await store.eventsAfter(runId, from, READ_BATCH, { data: "all", ...(thread !== undefined ? { thread } : {}) });
    for (const ev of batch) {
      if (out.length >= limit) return { events: out, more: true };
      const shown = exportEvent(ev);
      const size = Buffer.byteLength(JSON.stringify(shown), "utf8");
      if (out.length > 0 && bytes + size > EXPORT_PAGE_BYTES) return { events: out, more: true };
      out.push(shown);
      bytes += size;
      from = ev.seq;
    }
    if (batch.length < READ_BATCH) return { events: out, more: false };
  }
}
