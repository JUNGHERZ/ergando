// Redacting a memory version beyond the memory: the logs of the runs that
// read the version with memory.read, and of the run that wrote it, keep the
// content in tool results, tool calls and model answers. Each of them gets
// the redaction's marker in its place:
// - the data block of a memory.read result that returned this version (also
//   when the content was cut there), in the result and in what the model got;
// - the content of a memory.write call that wrote it (by its hash; a call cut
//   in the log from where its content begins);
// - in free text: every passage of at least VERBATIM_MIN characters
//   the text shares with the content, as it stands or JSON-escaped, and every
//   string the person named in `also` (short secrets the passage rule misses).
//   Free text is what a run wrote or read: model answers and the input of their
//   tool calls, tool calls and results, the run's result, a thread's result,
//   messages into the run, errors, escalations, sandbox output, the run's detail
//   and the rows beside its events; outside the log the webhook deliveries of
//   these runs and the assistant's conversations (src/core/memory-redactions.ts).
// - The structural events a resumed run reads back keep the exact rules only
//   (the data block, the write by its hash, the whole content verbatim): its
//   snapshot with the request frame and frozen rights, its input, approvals,
//   waits, questions, the batch a turn went into, schedules and the start of a
//   thread. A passage cut out there would change what an approval covered or
//   what the run's requests begin with.
// A model's signed thinking stays as it is: it goes back to the model when the
// run resumes, and a changed one would end the run. What a model wrote about
// the content in its own words, fragments shorter than VERBATIM_MIN characters
// not named in `also`, other files, mails it sent and what a running run still
// holds in its conversation are not reached.
//
// The passages are found in linear time: the content's windows of VERBATIM_MIN
// characters (as it is, in NFC and JSON-escaped) stand in a hash table under a
// rolling hash, every hit is checked against the content itself, and each text
// is read once; overlapping hits become one range, and each range one marker.
// A marker already in a text is never looked into, so scrubbing twice changes
// nothing more.

import type { StoredEvent } from "./run-log.js";
import { memoryPath, sha256 } from "./memory.js";

/** The shortest passage a free text shares with the content that is replaced; in structural events the shortest whole content */
export const VERBATIM_MIN = 16;
/** Literal strings a redaction removes besides the passages (`also`): at most this many, each this long */
export const REDACT_ALSO_MAX = 20;
export const REDACT_ALSO_MIN_CHARS = 6;
export const REDACT_ALSO_MAX_CHARS = 500;
/** JSON text up to this size is looked into */
const JSON_TEXT_MAX = 4 * 1024 * 1024;
/** Deeper than this, a value is not looked into */
const MAX_DEPTH = 64;

/** One redacted version, and what takes its place */
export interface RedactTarget {
  store: string;
  path: string;
  version: number;
  /** The version's hash as it was */
  sha256: string;
  /** Its content as text, null when it was no UTF-8 text (or is gone: a version redacted already) */
  text: string | null;
  marker: string;
  /** Literal strings that go too, wherever the passages go; never stored, never logged */
  also?: readonly string[];
}

/** Text when it is UTF-8 without NUL; else null */
export function contentText(content: Buffer): string | null {
  if (content.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return null;
  }
}

/** A string as it stands inside a JSON string literal */
const jsonEscaped = (s: string): string => JSON.stringify(s).slice(1, -1);

// ---------- The passages: a rolling hash over windows of VERBATIM_MIN characters ----------

const W = VERBATIM_MIN;
/** The hash's multiplier (odd), and its power for the character that leaves the window */
const B = 0x01000193;
const B_OUT = (() => {
  let p = 1;
  for (let k = 1; k < W; k++) p = Math.imul(p, B);
  return p;
})();

function hashAt(s: string, at: number): number {
  let h = 0;
  for (let k = 0; k < W; k++) h = (Math.imul(h, B) + s.charCodeAt(at + k)) | 0;
  return h;
}

const roll = (h: number, out: number, inc: number): number => (Math.imul((h - Math.imul(out, B_OUT)) | 0, B) + inc) | 0;

function sameWindow(a: string, ai: number, b: string, bi: number): boolean {
  for (let k = 0; k < W; k++) if (a.charCodeAt(ai + k) !== b.charCodeAt(bi + k)) return false;
  return true;
}

/** A range of a text to replace; `escaped` when it was found in a JSON-escaped form only */
interface Range {
  start: number;
  end: number;
  escaped: boolean;
}

/**
 * The content's windows in each form it can stand in a text (as it is, in NFC, and JSON-escaped), each distinct
 * window once, in an open-addressing table: keys the rolling hash, the slot names the form and position, so a hit
 * is checked against the content and a collision costs nothing but a probe
 */
class PassageIndex {
  private readonly forms: string[];
  /** Forms from here on are JSON-escaped */
  private readonly firstEscaped: number;
  private readonly keys: Int32Array;
  /** Position + 1 in its form; 0 is an empty slot */
  private readonly pos: Int32Array;
  private readonly form: Uint8Array;
  private readonly shift: number;
  private readonly mask: number;

  constructor(content: string) {
    const raw = [...new Set([content, content.normalize("NFC")])];
    const escaped = [...new Set(raw.map(jsonEscaped))].filter((f) => !raw.includes(f));
    this.forms = [...raw, ...escaped];
    this.firstEscaped = raw.length;
    const windows = this.forms.reduce((n, f) => n + Math.max(0, f.length - W + 1), 0);
    let bits = 4;
    while (1 << bits < windows * 2 && bits < 30) bits++;
    this.shift = 32 - bits;
    this.mask = (1 << bits) - 1;
    this.keys = new Int32Array(1 << bits);
    this.pos = new Int32Array(1 << bits);
    this.form = new Uint8Array(1 << bits);
    this.forms.forEach((f, i) => {
      if (f.length < W) return;
      let h = hashAt(f, 0);
      for (let p = 0; ; p++) {
        this.insert(h, i, p);
        if (p + W >= f.length) break;
        h = roll(h, f.charCodeAt(p), f.charCodeAt(p + W));
      }
    });
  }

  private slot(h: number): number {
    return Math.imul(h, 0x9e3779b1) >>> this.shift;
  }

  private insert(h: number, f: number, p: number): void {
    let s = this.slot(h);
    while (this.pos[s] !== 0) {
      // The same window elsewhere in the content (or in an earlier form): one entry is enough
      if (this.keys[s] === h && sameWindow(this.forms[this.form[s]!]!, this.pos[s]! - 1, this.forms[f]!, p)) return;
      s = (s + 1) & this.mask;
    }
    this.keys[s] = h;
    this.pos[s] = p + 1;
    this.form[s] = f;
  }

  /** The form a text's window at `at` stands in, or -1 */
  private find(h: number, text: string, at: number): number {
    let s = this.slot(h);
    while (this.pos[s] !== 0) {
      if (this.keys[s] === h && sameWindow(this.forms[this.form[s]!]!, this.pos[s]! - 1, text, at)) return this.form[s]!;
      s = (s + 1) & this.mask;
    }
    return -1;
  }

  /** The text's passages shared with the content, overlapping hits merged, in one pass */
  ranges(text: string): Range[] {
    const out: Range[] = [];
    if (text.length < W) return out;
    let h = hashAt(text, 0);
    for (let i = 0; ; i++) {
      const f = this.find(h, text, i);
      if (f >= 0) {
        const escaped = f >= this.firstEscaped;
        const last = out[out.length - 1];
        if (last && i <= last.end) {
          last.end = i + W;
          if (escaped) last.escaped = true;
        } else out.push({ start: i, end: i + W, escaped });
      }
      if (i + W >= text.length) break;
      h = roll(h, text.charCodeAt(i), text.charCodeAt(i + W));
    }
    return out;
  }
}

/** The length of the JSON escape sequence beginning at k (a backslash not itself escaped), or 0 */
function escapeAt(text: string, k: number): number {
  if (text.charCodeAt(k) !== 92) return 0;
  let run = 0;
  for (let j = k; j >= 0 && text.charCodeAt(j) === 92; j--) run++;
  if (run % 2 === 0) return 0;
  return text.charCodeAt(k + 1) === 117 ? 6 : 2;
}

/** A range widened so that it never splits an escape sequence or a surrogate pair */
function widened(text: string, r: Range): Range {
  let { start, end } = r;
  for (let k = start - 1; k >= Math.max(0, start - 5); k--) {
    const len = escapeAt(text, k);
    if (len > 0) {
      if (k + len > start) start = k;
      break;
    }
  }
  for (let k = end - 1; k >= Math.max(0, end - 5); k--) {
    const len = escapeAt(text, k);
    if (len > 0) {
      if (k + len > end) end = Math.min(text.length, k + len);
      break;
    }
  }
  const high = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
  const low = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
  if (start > 0 && low(text.charCodeAt(start)) && high(text.charCodeAt(start - 1))) start--;
  if (end < text.length && high(text.charCodeAt(end - 1)) && low(text.charCodeAt(end))) end++;
  return { start, end, escaped: r.escaped };
}

/** A redaction's target, ready for every text it rewrites: the content's passages indexed once */
export interface Scrubber {
  readonly target: RedactTarget;
  /** A free text with every passage it shares with the content and every `also` string replaced by the marker */
  free(text: string): string;
}

/** The target's scrubber; a target without text (redacted already, or not text) knows only `also` */
export function scrubberOf(target: RedactTarget): Scrubber {
  const index = target.text !== null && target.text.length >= W ? new PassageIndex(target.text) : null;
  const marker = target.marker;
  const escMarker = jsonEscaped(marker);
  const markers = [...new Set([marker, escMarker])].filter((m) => m.length > 0);
  // Each `also` string as it is, in NFC and JSON-escaped; an escaped form that differs gets the escaped marker
  const also: Array<{ text: string; escaped: boolean }> = [];
  for (const raw of target.also ?? []) {
    if (raw.length === 0) continue;
    const plain = [...new Set([raw, raw.normalize("NFC")])];
    for (const p of plain) also.push({ text: p, escaped: false });
    for (const e of new Set(plain.map(jsonEscaped))) if (!plain.includes(e)) also.push({ text: e, escaped: true });
  }
  const shortest = also.reduce((n, a) => Math.min(n, a.text.length), Infinity);

  const segment = (s: string): string => {
    if (s.length === 0) return s;
    const found: Range[] = index ? index.ranges(s) : [];
    for (const a of also) {
      for (let at = s.indexOf(a.text); at >= 0; at = s.indexOf(a.text, at + 1)) found.push({ start: at, end: at + a.text.length, escaped: a.escaped });
    }
    if (found.length === 0) return s;
    const merged: Range[] = [];
    for (const r of found.map((x) => widened(s, x)).sort((x, y) => x.start - y.start)) {
      const last = merged[merged.length - 1];
      if (last && r.start <= last.end) {
        last.end = Math.max(last.end, r.end);
        if (r.escaped) last.escaped = true;
      } else merged.push({ ...r });
    }
    let out = "";
    let at = 0;
    for (const r of merged) {
      out += s.slice(at, r.start) + (r.escaped ? escMarker : marker);
      at = r.end;
    }
    return out + s.slice(at);
  };

  return {
    target,
    free(text: string): string {
      if (text.length < W && text.length < shortest) return text;
      if (!index && also.length === 0) return text;
      // A marker already there stays as it is: the text around it is scrubbed piece by piece
      const zones: Array<[number, number]> = [];
      for (const m of markers) for (let at = text.indexOf(m); at >= 0; at = text.indexOf(m, at + m.length)) zones.push([at, at + m.length]);
      if (zones.length === 0) return segment(text);
      zones.sort((x, y) => x[0] - y[0]);
      let out = "";
      let at = 0;
      for (const [a, b] of zones) {
        if (a < at) continue;
        out += segment(text.slice(at, a)) + text.slice(a, b);
        at = b;
      }
      return out + segment(text.slice(at));
    },
  };
}

// ---------- The exact rules ----------

/** The head line a memory.read result begins with for this version */
const headOf = (t: RedactTarget): string => `${t.store}/${t.path} · Version ${t.version} · `;

/** A memory.read result's text with the body of its data block replaced; null when it is not this version's */
function readBlock(text: string, t: RedactTarget): string | null {
  if (!text.startsWith(headOf(t))) return null;
  const start = text.indexOf("\n=== DATENBLOCK ");
  if (start < 0) return null;
  const idStart = start + "\n=== DATENBLOCK ".length;
  const id = text.slice(idStart, text.indexOf(" ", idStart));
  const bodyStart = text.indexOf("\n", idStart);
  if (!id || bodyStart < 0) return null;
  const endMark = `\n=== ENDE DATENBLOCK ${id} ===`;
  const end = text.indexOf(endMark, bodyStart);
  // A result cut before its block ended (the run's last detail): everything after the head goes
  if (end < 0) return `${text.slice(0, bodyStart + 1)}${t.marker}`;
  const body = text.slice(bodyStart + 1, end);
  return body === t.marker ? null : `${text.slice(0, bodyStart + 1)}${t.marker}${text.slice(end)}`;
}

/** Whether these are the arguments of a call that wrote this file */
function namesFile(args: Record<string, unknown>, t: RedactTarget): boolean {
  if (typeof args["store"] !== "string" || args["store"].trim() !== t.store) return false;
  try {
    return memoryPath(args["path"]) === t.path;
  } catch {
    return false;
  }
}

/** The arguments of a memory.write that wrote this version, with its content replaced; null for others */
function writeArgs(args: Record<string, unknown>, t: RedactTarget): Record<string, unknown> | null {
  if (typeof args["content"] === "string") {
    if (!namesFile(args, t) || sha256(Buffer.from(args["content"], "utf8")) !== t.sha256) return null;
    return { ...args, content: t.marker };
  }
  // Arguments the log keeps cut (more than 8000 characters): the excerpt from where the content begins goes
  if (args["_gekuerzt"] === true && typeof args["auszug"] === "string" && t.text !== null) {
    const escaped = jsonEscaped(t.text);
    const probe = escaped.slice(0, Math.min(escaped.length, 64));
    const at = probe.length >= 8 ? args["auszug"].indexOf(probe) : -1;
    if (at < 0) return null;
    return { ...args, auszug: `${args["auszug"].slice(0, at)}${jsonEscaped(t.marker)}` };
  }
  return null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The events a resumed run reads back as they are (its snapshot, input, approvals, waits, questions, the batch of a
 * turn, schedules, a thread's start): only the exact rules there, never the passages. A batch's result is free text:
 * it is the model's answer, which the run's model.response holds as well.
 */
const STRUCTURAL: ReadonlySet<string> = new Set([
  "run.snapshot",
  "run.input",
  "approval.requested",
  "approval.decided",
  "wait.started",
  "wait.fired",
  "wait.extended",
  "question.asked",
  "question.answered",
  "model.batched",
  "schedule.created",
  "schedule.cancelled",
  "thread.started",
]);

/** How a text is scrubbed: free text by the passages and `also`, a structural event by the exact rules */
interface Rules {
  s: Scrubber;
  free: boolean;
}

/**
 * Every text of a value scrubbed, JSON text looked into; `changed` is called when anything changed. Signed thinking
 * blocks are left as they are.
 */
function deep(value: unknown, r: Rules, changed: () => void, depth = 0): unknown {
  if (depth > MAX_DEPTH) return value;
  if (typeof value === "string") return text(value, r, changed, depth);
  if (Array.isArray(value)) {
    let any = false;
    const out = value.map((v) => deep(v, r, () => (any = true), depth + 1));
    if (!any) return value;
    changed();
    return out;
  }
  if (!isRecord(value)) return value;
  if (value["type"] === "thinking" || value["type"] === "redacted_thinking") return value;
  let any = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = deep(v, r, () => (any = true), depth + 1);
  if (!any) return value;
  changed();
  return out;
}

function text(value: string, r: Rules, changed: () => void, depth: number): string {
  const t = r.s.target;
  let next = value;
  const block = readBlock(next, t);
  if (block !== null) next = block;
  let json = false;
  const trimmed = next.trimStart();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && next.length <= JSON_TEXT_MAX) {
    try {
      const parsed = JSON.parse(next) as unknown;
      json = true;
      let inner = false;
      const out = deep(parsed, r, () => (inner = true), depth + 1);
      if (inner) next = JSON.stringify(out);
    } catch {
      // Not JSON: plain text
    }
  }
  if (r.free) {
    // JSON text was scrubbed string by string above
    if (!json) next = r.s.free(next);
  } else if (t.text !== null && t.text.length >= VERBATIM_MIN && next.includes(t.text)) next = next.split(t.text).join(t.marker);
  if (next !== value) changed();
  return next;
}

/** A free text (JSON text looked into) scrubbed by the passages and `also`: for texts outside the run logs */
export function scrubFree(value: string, s: Scrubber): string {
  return text(value, { s, free: true }, () => undefined, 0);
}

/** The arguments of tool calls in an event that wrote this version, replaced (tool.call, tool.result, model.response, approvals) */
function writeCalls(ev: StoredEvent, data: Record<string, unknown>, t: RedactTarget, changed: () => void): Record<string, unknown> {
  let out = data;
  const set = (key: string, value: unknown): void => {
    out = { ...out, [key]: value };
    changed();
  };
  const name = typeof data["name"] === "string" ? data["name"] : typeof data["tool"] === "string" ? data["tool"] : "";
  if ((ev.type === "tool.call" || ev.type === "tool.result" || ev.type === "approval.requested" || ev.type === "run.escalation") && name === "memory.write" && isRecord(data["args"])) {
    const args = writeArgs(data["args"], t);
    if (args) set("args", args);
  }
  if (ev.type === "model.response") {
    if (Array.isArray(data["tool_calls"])) {
      let any = false;
      const calls = data["tool_calls"].map((c: unknown) => {
        if (!isRecord(c) || c["name"] !== "memory.write" || !isRecord(c["args"])) return c;
        const args = writeArgs(c["args"], t);
        if (!args) return c;
        any = true;
        return { ...c, args };
      });
      if (any) set("tool_calls", calls);
    }
    if (Array.isArray(data["content"])) {
      let any = false;
      const blocks = data["content"].map((b: unknown) => {
        if (!isRecord(b) || b["type"] !== "tool_use" || typeof b["name"] !== "string" || b["name"].replace(/__/g, ".") !== "memory.write" || !isRecord(b["input"])) return b;
        const input = writeArgs(b["input"], t);
        if (!input) return b;
        any = true;
        return { ...b, input };
      });
      if (any) set("content", blocks);
    }
  }
  return out;
}

/** An event's data with this version's content replaced, or undefined when it holds none of it */
export function scrubEvent(ev: StoredEvent, s: Scrubber): unknown {
  if (!isRecord(ev.data)) return undefined;
  let changed = false;
  const mark = (): void => {
    changed = true;
  };
  const calls = writeCalls(ev, ev.data, s.target, mark);
  const out = deep(calls, { s, free: !STRUCTURAL.has(ev.type) }, mark);
  return changed ? out : undefined;
}

/** A run's last detail (at most 500 characters) with this version's content replaced, or undefined */
export function scrubDetail(detail: string, s: Scrubber): string | undefined {
  const t = s.target;
  let next = s.free(readBlock(detail, t) ?? detail);
  if (t.text !== null && t.text.length >= VERBATIM_MIN && !next.includes(t.text)) {
    // The detail is cut: a content that begins in it and runs past its end goes from where it begins
    const probe = t.text.slice(0, 64);
    const at = probe.length >= VERBATIM_MIN ? next.indexOf(probe) : -1;
    if (at >= 0 && t.text.startsWith(next.slice(at))) next = `${next.slice(0, at)}${t.marker}`;
  }
  return next !== detail ? next : undefined;
}

/** A webhook delivery's payload (JSON text) scrubbed as free text, or undefined when nothing changed */
export function scrubPayload(payload: string, s: Scrubber): string | undefined {
  const next = scrubFree(payload, s);
  return next !== payload ? next : undefined;
}
