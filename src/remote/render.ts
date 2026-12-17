// The rendering of an answer for people, for every operation
// without a renderer of its own: `key  value` lines, lists of flat objects as
// aligned columns, nested objects indented, long text shortened with a note
// that --json shows everything. --json prints the answer as it is instead.
// Characters a terminal would act on (escape sequences, bidi overrides) come
// out as escapes, keys included.

import pc from "picocolors";
import { t } from "./i18n/index.js";
import { visibleDeep } from "./visible.js";

export interface RenderOptions {
  /** Characters per line (the terminal's width, else 120) */
  width: number;
}

interface State {
  width: number;
  /** Something was shortened: the note at the end says so */
  cut: boolean;
}

type Obj = Record<string, unknown>;

/** Deeper than this, an object is one line of JSON */
const MAX_DEPTH = 5;
/** The widest a table cell gets */
const CELL_MAX = 40;
/** Lines of a text inside an answer; a text at its top is shown whole */
const NESTED_TEXT_LINES = 12;
/** Lines a long single-line value wraps into before it is cut */
const WRAP_LINES = 3;
const KEY_MAX = 22;

function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isScalar(value: unknown): boolean {
  return value === null || typeof value === "number" || typeof value === "boolean" || (typeof value === "string" && !value.includes("\n"));
}

/** Fits on one line: a scalar, an empty list or object, a list of scalars */
function isInline(value: unknown): boolean {
  if (isScalar(value)) return true;
  if (Array.isArray(value)) return value.every(isScalar);
  return isObj(value) && Object.keys(value).length === 0;
}

const ISO_MS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d+(Z|[+-]\d{2}:\d{2})$/;

function scalarText(value: unknown): string {
  if (value === null || value === undefined) return "–";
  if (typeof value === "boolean") return value ? t("render.yes") : t("render.no");
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    if (value === "") return '""';
    // Milliseconds of a timestamp say nothing to a reader
    return value.replace(ISO_MS, "$1$2");
  }
  return JSON.stringify(value);
}

function inlineText(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? t("render.none") : value.map(scalarText).join(", ");
  if (isObj(value)) return "{}";
  return scalarText(value);
}

function cut(text: string, max: number, st: State): string {
  if (text.length <= max) return text;
  st.cut = true;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

/** Word-wraps one line into at most `maxLines` lines of `width`, the last one cut. */
function wrap(text: string, width: number, maxLines: number, st: State): string[] {
  if (text.length <= width) return [text];
  const lines: string[] = [];
  let rest = text;
  while (rest.length > width && lines.length < maxLines - 1) {
    let at = rest.lastIndexOf(" ", width);
    if (at < width / 2) at = width;
    lines.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  lines.push(cut(rest, width, st));
  return lines;
}

function textBlock(text: string, indent: number, maxLines: number, out: string[], st: State): void {
  const pad = " ".repeat(indent);
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const shown = lines.slice(0, maxLines);
  for (const line of shown) out.push(pad + (maxLines === Infinity ? line : cut(line, Math.max(20, st.width - indent), st)));
  if (lines.length > shown.length) {
    st.cut = true;
    out.push(pad + pc.dim(t("render.more_lines", { count: lines.length - shown.length })));
  }
}

/** Columns that say what a row is come first when they exist; the rest keeps the server's order. */
const FIRST_COLUMNS = ["no", "id", "run_id", "name", "path", "status", "outcome", "state", "kind", "type", "agent", "version", "enabled", "description"];

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** A table cell: like a value, but an empty text stays empty */
function cellText(value: unknown): string {
  return value === undefined || value === "" ? "" : inlineText(value);
}

/** Rows of objects as aligned columns, or null when they have nothing flat to show. */
function table(rows: Obj[], indent: number, st: State): string[] | null {
  const keys: string[] = [];
  for (const row of rows) for (const key of Object.keys(row)) if (!keys.includes(key)) keys.push(key);
  // Flat columns that say something in at least one row
  const flat = keys.filter((key) => rows.every((row) => row[key] === undefined || isInline(row[key])) && rows.some((row) => !isEmpty(row[key])));
  if (flat.length === 0) return null;
  const rank = (key: string): number => {
    const i = FIRST_COLUMNS.indexOf(key);
    return i < 0 ? FIRST_COLUMNS.length : i;
  };
  const cols = [...flat].sort((a, b) => rank(a) - rank(b) || flat.indexOf(a) - flat.indexOf(b));
  const texts = rows.map((row) => cols.map((key) => cellText(row[key])));
  const natural = cols.map((key, i) => Math.max(key.length, ...texts.map((c) => (c[i] ?? "").length)));
  // Each column at most CELL_MAX wide; as many as fit the width, the ones that say what a row is first
  const widths = natural.map((w) => Math.min(w, CELL_MAX));
  let shown = 0;
  let used = indent;
  for (const w of widths) {
    const next = used + (shown > 0 ? 2 : 0) + w;
    if (next > st.width && shown > 0) break;
    used = next;
    shown++;
  }
  // The last column shown takes what room is left (a description reads better whole)
  const last = shown - 1;
  const room = st.width - (used - (widths[last] ?? 0));
  widths[last] = Math.max(widths[last] ?? 0, Math.min(natural[last] ?? 0, room));
  const cells = texts.map((row) => row.map((text, i) => (i < shown ? cut(text, Math.max(1, widths[i] ?? CELL_MAX), st) : text)));
  const pad = " ".repeat(indent);
  const line = (parts: string[]): string =>
    pad +
    parts
      .slice(0, shown)
      .map((part, i) => (i === shown - 1 ? part : part.padEnd(widths[i] ?? 0)))
      .join("  ");
  const out = [pc.dim(line(cols)), ...cells.map(line)];
  // Fields left out that hold something: nested ones and columns beyond the width
  const visible = new Set(cols.slice(0, shown));
  const hidden = keys.filter((key) => !visible.has(key) && rows.some((row) => !isEmpty(row[key]))).length;
  if (hidden > 0) out.push(pad + pc.dim(t("render.more_fields", { count: hidden })));
  return out;
}

function renderArray(items: unknown[], indent: number, depth: number, out: string[], st: State): void {
  const pad = " ".repeat(indent);
  if (items.length === 0) {
    out.push(pad + t("render.none"));
    return;
  }
  if (items.every(isObj)) {
    const rows = table(items, indent, st);
    if (rows) {
      out.push(...rows);
      return;
    }
  }
  for (const item of items) {
    if (isObj(item)) {
      const lines: string[] = [];
      renderObject(item, indent + 2, depth, lines, st);
      if (lines.length === 0) out.push(`${pad}· {}`);
      else {
        lines[0] = `${pad}· ${(lines[0] ?? "").slice(indent + 2)}`;
        out.push(...lines);
      }
    } else if (typeof item === "string" && item.includes("\n")) {
      out.push(`${pad}·`);
      textBlock(item, indent + 2, NESTED_TEXT_LINES, out, st);
    } else if (Array.isArray(item) && !isInline(item)) {
      out.push(`${pad}· ${cut(JSON.stringify(item), Math.max(20, st.width - indent - 2), st)}`);
    } else out.push(`${pad}· ${cut(inlineText(item), Math.max(20, st.width - indent - 2), st)}`);
  }
}

function renderObject(obj: Obj, indent: number, depth: number, out: string[], st: State): void {
  const pad = " ".repeat(indent);
  const entries = Object.entries(obj).filter(([, value]) => value !== undefined);
  const keyWidth = Math.min(KEY_MAX, Math.max(0, ...entries.filter(([, v]) => isInline(v)).map(([k]) => k.length)));
  for (const [key, value] of entries) {
    if (isInline(value)) {
      const room = Math.max(30, st.width - indent - keyWidth - 2);
      const lines = wrap(inlineText(value), room, WRAP_LINES, st);
      out.push(`${pad}${pc.dim(key.padEnd(keyWidth))}  ${lines[0] ?? ""}`);
      for (const more of lines.slice(1)) out.push(`${pad}${" ".repeat(keyWidth)}  ${more}`);
      continue;
    }
    // A section: at the top an empty line before it, so the answer reads in blocks
    if (depth === 0 && out.length > 0 && out[out.length - 1] !== "") out.push("");
    if (typeof value === "string") {
      out.push(`${pad}${pc.dim(key)}`);
      textBlock(value, indent + 2, depth === 0 ? Infinity : NESTED_TEXT_LINES, out, st);
    } else if (Array.isArray(value)) {
      out.push(`${pad}${pc.dim(`${key} (${value.length})`)}`);
      renderArray(value, indent + 2, depth + 1, out, st);
    } else if (isObj(value)) {
      out.push(`${pad}${pc.dim(key)}`);
      if (depth + 1 >= MAX_DEPTH) out.push(`${pad}  ${cut(JSON.stringify(value), Math.max(20, st.width - indent - 2), st)}`);
      else renderObject(value, indent + 2, depth + 1, out, st);
    }
    if (depth === 0) out.push("");
  }
  while (depth === 0 && out[out.length - 1] === "") out.pop();
}

/** An answer as lines for people. */
export function render(raw: unknown, opts: RenderOptions): string[] {
  const st: State = { width: Math.max(40, opts.width), cut: false };
  const out: string[] = [];
  // Before anything is measured: an escape is wider than the character it shows
  const value = visibleDeep(raw);
  if (isObj(value)) renderObject(value, 0, 0, out, st);
  else if (Array.isArray(value)) renderArray(value, 0, 1, out, st);
  else if (typeof value === "string") textBlock(value, 0, Infinity, out, st);
  else out.push(inlineText(value));
  if (st.cut) out.push(pc.dim(t("render.cut_note")));
  return out;
}
