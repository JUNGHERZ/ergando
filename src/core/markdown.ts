// A small Markdown reader for the handbook and the docs, with no dependency and no DOM: it turns a
// chapter into blocks and inline pieces. The web UI (ui/src/handbook.ts and ui/src/assistant.ts, through
// ui/src/markdown.ts) builds them with Hybrids templates, whose values are always text; the website build
// (src/site/render.ts) writes them as escaped HTML. The Markdown is never handed to innerHTML: a tag in a chapter
// shows as the text it is.
//
// Blocks: headings, paragraphs, bullet and numbered lists (nested, tight or loose), pipe tables, fenced code,
// quotes and rules. Inline: code, bold, italic and links; the page decides what a link may do. Anything else
// (HTML, images, footnotes) stays text. Kept free of imports and of Node, so the browser bundle can use it as well.

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] };

export type Align = "" | "left" | "center" | "right";

export type Block =
  | { t: "heading"; level: number; c: Inline[] }
  | { t: "paragraph"; c: Inline[] }
  /** tight: the items' paragraphs stand without a paragraph of their own (no blank line between the items) */
  | { t: "list"; ordered: boolean; start: number; tight: boolean; items: Block[][] }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { t: "code"; lang: string; text: string }
  | { t: "quote"; c: Block[] }
  | { t: "rule" };

const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
const BULLET = /^( {0,3})([-*+])(?:([ \t]+)(.*))?$/;
const ORDERED = /^( {0,3})(\d{1,9})([.)])(?:([ \t]+)(.*))?$/;
const DELIMITER_CELL = /^:?-+:?$/;
const PUNCT = /^[!-/:-@[-`{-~]$/;
const WORD = /[\p{L}\p{N}]/u;
const SPACE = /\s/;

const blank = (line: string): boolean => line.trim() === "";
const indentOf = (line: string): number => line.length - line.trimStart().length;

/** Tabs at a line's start as four spaces each: indents then count in columns */
function expandTabs(line: string): string {
  const m = /^[ \t]*/.exec(line)![0];
  return m.includes("\t") ? m.replace(/\t/g, "    ") + line.slice(m.length) : line;
}

interface Marker {
  ordered: boolean;
  /** "-", "*", "+" for a bullet; "." or ")" after a number */
  mark: string;
  start: number;
  indent: number;
  /** Where the item's content starts: lines indented this far belong to it */
  content: number;
  rest: string;
}

function marker(line: string): Marker | null {
  const b = BULLET.exec(line);
  if (b) {
    if (RULE.test(line)) return null;
    const spaces = b[3] ?? "";
    const width = b[1]!.length + 1;
    return { ordered: false, mark: b[2]!, start: 1, indent: b[1]!.length, content: width + (spaces.length > 4 || !spaces ? 1 : spaces.length), rest: spaces.length > 4 ? `${spaces.slice(1)}${b[4] ?? ""}` : (b[4] ?? "") };
  }
  const o = ORDERED.exec(line);
  if (o) {
    const spaces = o[4] ?? "";
    const width = o[1]!.length + o[2]!.length + 1;
    return { ordered: true, mark: o[3]!, start: Number(o[2]), indent: o[1]!.length, content: width + (spaces.length > 4 || !spaces ? 1 : spaces.length), rest: spaces.length > 4 ? `${spaces.slice(1)}${o[5] ?? ""}` : (o[5] ?? "") };
  }
  return null;
}

/** The cells of a table row: split at pipes that are neither escaped nor inside a code span */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" && s[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (c === "`") {
      const run = runOf(s, i, "`");
      const close = closingRun(s, i + run, "`", run);
      const end = close >= 0 ? close + run : i + run;
      cell += s.slice(i, end);
      i = end - 1;
    } else if (c === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += c;
  }
  cells.push(cell.trim());
  return cells;
}

function delimiterRow(line: string | undefined): Align[] | null {
  if (line === undefined || !line.includes("-")) return null;
  const cells = splitRow(line);
  if (!cells.every((c) => DELIMITER_CELL.test(c))) return null;
  return cells.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
}

/** A table starts here: a row with a pipe, then a row of delimiters with as many cells */
function tableAt(lines: readonly string[], i: number): Align[] | null {
  const head = lines[i];
  if (head === undefined || !head.includes("|")) return null;
  const align = delimiterRow(lines[i + 1]);
  return align && align.length === splitRow(head).length ? align : null;
}

/** Whether a line begins a block of its own, and so ends a paragraph */
function startsBlock(lines: readonly string[], i: number): boolean {
  const line = lines[i]!;
  if (FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || tableAt(lines, i)) return true;
  const m = marker(line);
  // A numbered list breaks into a paragraph only from 1, an empty item never (as CommonMark has it)
  return m !== null && m.rest.trim() !== "" && (!m.ordered || m.start === 1);
}

interface Parsed {
  blocks: Block[];
  /** A blank line stood between two of the blocks: a list item made of them is loose */
  gaps: boolean;
}

function parseLines(lines: readonly string[]): Parsed {
  const blocks: Block[] = [];
  let gaps = false;
  let blankBefore = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (blank(line)) {
      blankBefore = blocks.length > 0;
      i++;
      continue;
    }
    if (blankBefore) gaps = true;
    blankBefore = false;

    const fence = FENCE.exec(line);
    if (fence) {
      const indent = fence[1]!.length;
      const mark = fence[2]!;
      const close = new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}[ \\t]*$`);
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const l = lines[i]!;
        if (close.test(l)) {
          i++;
          break;
        }
        body.push(l.slice(Math.min(indent, indentOf(l))));
        i++;
      }
      blocks.push({ t: "code", lang: fence[3] ?? "", text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ t: "heading", level: heading[1]!.length, c: parseInline(heading[2] ?? "") });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ t: "rule" });
      i++;
      continue;
    }

    const align = tableAt(lines, i);
    if (align) {
      const head = splitRow(line);
      const rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && !blank(lines[i]!) && lines[i]!.includes("|") && !FENCE.test(lines[i]!)) {
        const cells = splitRow(lines[i]!);
        // As many cells as the head: missing ones empty, extra ones dropped (as GitHub does)
        rows.push(head.map((_, k) => parseInline(cells[k] ?? "")));
        i++;
      }
      blocks.push({ t: "table", align, head: head.map((h) => parseInline(h)), rows });
      continue;
    }

    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && !blank(lines[i]!)) {
        const q = QUOTE.exec(lines[i]!);
        // A line without ">" continues the quote's paragraph (lazily), unless it starts a block
        if (!q && startsBlock(lines, i)) break;
        inner.push(q ? q[1]! : lines[i]!);
        i++;
      }
      blocks.push({ t: "quote", c: parseLines(inner).blocks });
      continue;
    }

    const first = marker(line);
    if (first) {
      const list = parseList(lines, i, first);
      blocks.push(list.block);
      i = list.next;
      continue;
    }

    // A paragraph: up to a blank line or the start of another block
    const text: string[] = [line.trim()];
    i++;
    while (i < lines.length && !blank(lines[i]!) && !startsBlock(lines, i)) {
      text.push(lines[i]!.trim());
      i++;
    }
    blocks.push({ t: "paragraph", c: parseInline(text.join("\n")) });
  }
  return { blocks, gaps };
}

function sameList(a: Marker, b: Marker): boolean {
  return a.ordered === b.ordered && a.mark === b.mark;
}

function parseList(lines: readonly string[], from: number, first: Marker): { block: Block; next: number } {
  const items: Block[][] = [];
  let tight = true;
  let i = from;
  while (i < lines.length) {
    const m = marker(lines[i]!);
    if (!m || !sameList(first, m) || m.indent >= first.content) break;
    const body: string[] = [m.rest];
    i++;
    while (i < lines.length) {
      const line = lines[i]!;
      if (blank(line)) {
        body.push("");
        i++;
        continue;
      }
      if (indentOf(line) >= m.content) {
        body.push(line.slice(m.content));
        i++;
        continue;
      }
      // Not indented enough: a lazy line of the item's paragraph, or the end of the item
      const last = body[body.length - 1];
      if (last !== undefined && last.trim() !== "" && !startsBlock(lines, i) && !marker(line)) {
        body.push(line.trim());
        i++;
        continue;
      }
      break;
    }
    let trailing = 0;
    while (body.length > 1 && body[body.length - 1] === "") {
      body.pop();
      trailing++;
    }
    const parsed = parseLines(body);
    items.push(parsed.blocks);
    if (parsed.gaps) tight = false;
    const next = i < lines.length ? marker(lines[i]!) : null;
    const goesOn = next !== null && sameList(first, next) && next.indent < first.content;
    // A blank line before the next item makes the list loose; after the last one it belongs to what follows
    if (trailing > 0 && goesOn) tight = false;
    if (!goesOn) i -= trailing;
  }
  return { block: { t: "list", ordered: first.ordered, start: first.start, tight, items }, next: i };
}

/** A chapter as blocks */
export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n").map(expandTabs);
  return parseLines(lines).blocks;
}

// ---------- Inline ----------

function runOf(s: string, at: number, ch: string): number {
  let n = 0;
  while (s[at + n] === ch) n++;
  return n;
}

/** Where a run of exactly `n` of `ch` starts after `from`, or -1 */
function closingRun(s: string, from: number, ch: string, n: number): number {
  let i = from;
  while (i < s.length) {
    if (s[i] === ch) {
      const run = runOf(s, i, ch);
      if (run === n) return i;
      i += run;
    } else i++;
  }
  return -1;
}

/** Past a code span that starts at `at` (or one character on, where none closes) */
function skipCode(s: string, at: number): number {
  const run = runOf(s, at, "`");
  const close = closingRun(s, at + run, "`", run);
  return close >= 0 ? close + run : at + run;
}

/** The index of the bracket or parenthesis that closes the one at `at`, skipping code spans and escapes */
function closingBracket(s: string, at: number, open: string, close: string): number {
  let depth = 0;
  let i = at;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`" && open === "[") {
      i = skipCode(s, i);
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** `[label](href "title")` at `at`: its label, its address and where it ends */
function linkAt(s: string, at: number): { label: string; href: string; end: number } | null {
  const close = closingBracket(s, at, "[", "]");
  if (close < 0 || s[close + 1] !== "(") return null;
  const end = closingBracket(s, close + 1, "(", ")");
  if (end < 0) return null;
  let dest = s.slice(close + 2, end).trim();
  if (dest.startsWith("<")) {
    const gt = dest.indexOf(">");
    dest = gt > 0 ? dest.slice(1, gt) : dest.slice(1);
  } else dest = dest.split(/\s+/)[0] ?? "";
  return { label: s.slice(at + 1, close), href: dest, end: end + 1 };
}

/** The closing delimiter of an emphasis opened at `from` with `delim` ("**", "*", "__" or "_"), or -1 */
function closingDelim(s: string, from: number, delim: string): number {
  const ch = delim[0]!;
  let i = from;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") {
      i = skipCode(s, i);
      continue;
    }
    if (c === "[") {
      // A link is one piece: its label and address hold no delimiter of the text around it
      const link = linkAt(s, i);
      if (link) {
        i = link.end;
        continue;
      }
    }
    if (c === ch) {
      const run = runOf(s, i, ch);
      const before = s[i - 1] ?? " ";
      const after = s[i + run] ?? " ";
      const closes = !SPACE.test(before) && (ch !== "_" || !WORD.test(after));
      if (closes && i > from) {
        if (delim.length === 2 && run >= 2) return i + run - 2;
        if (delim.length === 1 && run === 1) return i;
      }
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntity(name: string): string | null {
  if (name.startsWith("#x") || name.startsWith("#X")) {
    const n = Number.parseInt(name.slice(2), 16);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : null;
  }
  if (name.startsWith("#")) {
    const n = Number.parseInt(name.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : null;
  }
  return ENTITIES[name] ?? null;
}

/** A line of Markdown as inline pieces; a line break inside a paragraph is a space */
export function parseInline(source: string): Inline[] {
  const s = source.replace(/[ \t]*\n[ \t]*/g, " ");
  const out: Inline[] = [];
  let text = "";
  const push = (): void => {
    if (text) out.push({ t: "text", v: text });
    text = "";
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\" && i + 1 < s.length && PUNCT.test(s[i + 1]!)) {
      text += s[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const run = runOf(s, i, "`");
      const close = closingRun(s, i + run, "`", run);
      if (close >= 0) {
        push();
        let v = s.slice(i + run, close);
        if (v.length > 2 && v.startsWith(" ") && v.endsWith(" ") && v.trim() !== "") v = v.slice(1, -1);
        out.push({ t: "code", v });
        i = close + run;
        continue;
      }
      text += s.slice(i, i + run);
      i += run;
      continue;
    }
    if (c === "!" && s[i + 1] === "[") {
      // An image shows its description, never the picture
      const link = linkAt(s, i + 1);
      if (link) {
        out.push(...(text ? [{ t: "text" as const, v: text }] : []), ...parseInline(link.label));
        text = "";
        i = link.end;
        continue;
      }
    }
    if (c === "[") {
      const link = linkAt(s, i);
      if (link) {
        push();
        out.push({ t: "link", href: link.href, c: parseInline(link.label) });
        i = link.end;
        continue;
      }
    }
    if (c === "<") {
      // An autolink <https://…> is its address, as text
      const auto = /^<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*)>/i.exec(s.slice(i));
      if (auto) {
        text += auto[1];
        i += auto[0].length;
        continue;
      }
    }
    if (c === "&") {
      const entity = /^&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-z]{2,6});/.exec(s.slice(i));
      const decoded = entity ? decodeEntity(entity[1]!) : null;
      if (entity && decoded !== null) {
        text += decoded;
        i += entity[0].length;
        continue;
      }
    }
    if (c === "*" || c === "_") {
      const run = runOf(s, i, c);
      const before = s[i - 1] ?? " ";
      const after = s[i + run] ?? " ";
      // An opening delimiter stands before a word; "_" not inside one (snake_case stays as it is)
      const opens = !SPACE.test(after) && (c !== "_" || !WORD.test(before));
      if (opens && run >= 2) {
        const end = closingDelim(s, i + 2, c + c);
        if (end > i + 2) {
          push();
          out.push({ t: "strong", c: parseInline(s.slice(i + 2, end)) });
          i = end + 2;
          continue;
        }
      }
      if (opens && run === 1) {
        const end = closingDelim(s, i + 1, c);
        if (end > i + 1) {
          push();
          out.push({ t: "em", c: parseInline(s.slice(i + 1, end)) });
          i = end + 1;
          continue;
        }
      }
      text += s.slice(i, i + run);
      i += run;
      continue;
    }
    text += c;
    i++;
  }
  push();
  return out;
}

// ---------- Text, links and snippets ----------

/** The words of inline pieces, without their marks */
export function inlineText(nodes: readonly Inline[]): string {
  return nodes.map((n) => (n.t === "text" || n.t === "code" ? n.v : inlineText(n.c))).join("");
}

function blockText(b: Block): string {
  switch (b.t) {
    case "heading":
    case "paragraph":
      return inlineText(b.c);
    case "list":
      return b.items.map((item) => item.map(blockText).join(" ")).join(" ");
    case "table":
      return [b.head, ...b.rows].map((row) => row.map(inlineText).join(" · ")).join(" ");
    case "code":
      return b.text;
    case "quote":
      return b.c.map(blockText).join(" ");
    case "rule":
      return "";
  }
}

/** Markdown as plain text, for a hit's snippet */
export function markdownText(source: string): string {
  return parseMarkdown(source)
    .map(blockText)
    .filter((x) => x !== "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** About `size` characters of the text around the first of the words it holds, cut at words, with … where cut */
export function snippet(text: string, words: readonly string[], size = 180): string {
  const lower = text.toLowerCase();
  const found = words
    .map((w) => lower.indexOf(w.toLowerCase()))
    .filter((k) => k >= 0)
    .sort((a, b) => a - b)[0];
  if (text.length <= size) return text;
  let start = found === undefined ? 0 : Math.max(0, found - Math.floor(size / 3));
  if (start > 0) {
    const space = text.indexOf(" ", start);
    start = space >= 0 && space < (found ?? start) ? space + 1 : start;
  }
  let end = Math.min(text.length, start + size);
  if (end < text.length) {
    const space = text.lastIndexOf(" ", end);
    if (space > start + size / 2) end = space;
  }
  return `${start > 0 ? "… " : ""}${text.slice(start, end).trim()}${end < text.length ? " …" : ""}`;
}

const CHAPTER = "[a-z0-9]+(?:-[a-z0-9]+)*";
const CHAPTER_LINK = new RegExp(`^(?:\\./)?(${CHAPTER})\\.md(?:#(${CHAPTER}))?$`);
const SECTION_LINK = new RegExp(`^#(${CHAPTER})$`);

/** A link between chapters ("runs.md#waiting", "#list" within the chapter `here`), or null for any other address */
export function chapterLink(href: string, here: string): { chapter: string; section: string } | null {
  const m = CHAPTER_LINK.exec(href);
  if (m) return { chapter: m[1]!, section: m[2] ?? "" };
  const s = SECTION_LINK.exec(href);
  return s && here ? { chapter: here, section: s[1]! } : null;
}
