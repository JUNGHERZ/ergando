// Markdown to HTML for the website: the blocks and inline pieces of the shared reader
// (src/core/markdown.ts), written as HTML in which every piece of text is escaped. Nothing in a document reaches the
// page as markup: a tag in the Markdown shows as the text it is, as in the web UI. Links go through the page's
// resolver, which turns links between documents into site addresses; headings get ids from the page.

import { inlineText, type Align, type Block, type Inline } from "../core/markdown.js";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text for HTML, in content and in attribute values */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/**
 * GitHub's heading anchors, so a link that works on GitHub (`RUNTIME.md#the-scheduler-and-the-worker-pool`) works
 * on the website too: lower case, everything but letters, marks, numbers, "_", "-" and spaces taken out, each space
 * a hyphen; a repeated slug gets -1, -2 and so on, counted per document.
 */
export class Slugger {
  private readonly seen = new Map<string, number>();

  slug(text: string): string {
    const base = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replace(/ /g, "-");
    let slug = base;
    while (this.seen.has(slug)) {
      const n = this.seen.get(base)! + 1;
      this.seen.set(base, n);
      slug = `${base}-${n}`;
    }
    this.seen.set(slug, 0);
    return slug;
  }

  /** An id that is taken already, so a slug never repeats it */
  reserve(id: string): void {
    if (!this.seen.has(id)) this.seen.set(id, 0);
  }

  /** The id itself if it is free, else with -1, -2 … */
  unique(id: string): string {
    let candidate = id;
    for (let n = 1; this.seen.has(candidate); n++) candidate = `${id}-${n}`;
    this.seen.set(candidate, 0);
    return candidate;
  }
}

export interface Heading {
  level: number;
  id: string;
  /** The heading's words, without marks */
  text: string;
}

/** A part of the page between two headings of level 2, as plain text (for the search) */
export interface SectionText {
  /** The heading's id; "" for the text before the first heading */
  id: string;
  title: string;
  text: string;
}

export interface RenderOptions {
  /** Where a link leads: an address for the page, or null to show the link's words without a link */
  link(href: string): string | null;
  /** The id of a heading (level 2 and deeper; the title is the page's own) */
  headingId(level: number, text: string): string;
  /** The accessible name of the "#" link beside a heading, given the heading's words */
  anchorLabel(text: string): string;
}

/** HTML made elsewhere (the API's operation cards), placed among the blocks; `text` goes to the search */
export interface RawPiece {
  t: "raw";
  html: string;
  text: string;
}

export type Piece = Block | RawPiece;

export interface Rendered {
  html: string;
  headings: Heading[];
  sections: SectionText[];
}

/** A box-drawing diagram: drawn with one monospaced system font, so its lines meet (the web font lacks them) */
const BOX_DRAWING = /[─-╿▀-▟]/;
/** A word in inline code longer than this may break anywhere, everything shorter stays whole */
const LONG_WORD = 28;

function alignClass(align: Align | undefined): string {
  return align === "center" ? ' class="al-c"' : align === "right" ? ' class="al-r"' : "";
}

/** Inline code: kept whole per word, so `ergando runs list --status failed` breaks only between words */
export function inlineCode(code: string): string {
  const words = code.split(" ");
  if (words.length === 1) {
    return code.length > LONG_WORD ? `<code class="ic long">${escapeHtml(code)}</code>` : `<code class="ic nw">${escapeHtml(code)}</code>`;
  }
  const long = words.some((w) => w.length > LONG_WORD);
  const html = words.map((w) => (w === "" ? "" : w.length > LONG_WORD ? escapeHtml(w) : `<span class="nw">${escapeHtml(w)}</span>`)).join(" ");
  return `<code class="ic${long ? " long" : ""}">${html}</code>`;
}

export function renderInline(nodes: readonly Inline[], options: Pick<RenderOptions, "link">): string {
  return nodes
    .map((n) => {
      switch (n.t) {
        case "text":
          return escapeHtml(n.v);
        case "code":
          return inlineCode(n.v);
        case "strong":
          return `<strong>${renderInline(n.c, options)}</strong>`;
        case "em":
          return `<em>${renderInline(n.c, options)}</em>`;
        case "link": {
          const inner = renderInline(n.c, options);
          const href = options.link(n.href);
          return href === null ? inner : `<a href="${escapeHtml(href)}">${inner}</a>`;
        }
      }
    })
    .join("");
}

/** A block as plain text, for the search */
export function blockText(block: Block): string {
  switch (block.t) {
    case "heading":
    case "paragraph":
      return inlineText(block.c);
    case "list":
      return block.items.map((item) => item.map(blockText).join(" ")).join(" ");
    case "table":
      return [block.head, ...block.rows].map((row) => row.map((cell) => inlineText(cell)).join(" ")).join(" ");
    case "code":
      return block.text;
    case "quote":
      return block.c.map(blockText).join(" ");
    case "rule":
      return "";
  }
}

function renderBlock(block: Block, options: RenderOptions, headings: Heading[], tight: boolean): string {
  switch (block.t) {
    case "heading": {
      const text = inlineText(block.c).replace(/\s+/g, " ").trim();
      const level = Math.min(6, Math.max(2, block.level));
      const id = options.headingId(level, text);
      headings.push({ level, id, text });
      const label = escapeHtml(options.anchorLabel(text));
      return `<h${level} id="${escapeHtml(id)}">${renderInline(block.c, options)}<a class="ha" href="#${escapeHtml(id)}" aria-label="${label}">#</a></h${level}>`;
    }
    case "paragraph":
      return tight ? renderInline(block.c, options) : `<p>${renderInline(block.c, options)}</p>`;
    case "list": {
      const tag = block.ordered ? "ol" : "ul";
      const start = block.ordered && block.start !== 1 ? ` start="${block.start}"` : "";
      const loose = block.tight ? "" : ' class="loose"';
      const items = block.items.map((item) => `<li>${item.map((b) => renderBlock(b, options, headings, block.tight)).join("\n")}</li>`).join("\n");
      return `<${tag}${start}${loose}>\n${items}\n</${tag}>`;
    }
    case "table": {
      const head = block.head.map((cell, i) => `<th scope="col"${alignClass(block.align[i])}>${renderInline(cell, options)}</th>`).join("");
      const rows = block.rows
        .map((row) => `<tr>${block.head.map((_, i) => `<td${alignClass(block.align[i])}>${renderInline(row[i] ?? [], options)}</td>`).join("")}</tr>`)
        .join("\n");
      return `<div class="tw"><table>\n<thead><tr>${head}</tr></thead>\n<tbody>\n${rows}\n</tbody>\n</table></div>`;
    }
    case "code": {
      const lang = block.lang.replace(/[^\w+-]/g, "");
      const diagram = BOX_DRAWING.test(block.text) ? ' class="diagram"' : "";
      return `<pre${diagram}><code${lang ? ` class="language-${lang}"` : ""}>${escapeHtml(block.text)}</code></pre>`;
    }
    case "quote":
      return `<blockquote>\n${block.c.map((b) => renderBlock(b, options, headings, false)).join("\n")}\n</blockquote>`;
    case "rule":
      return "<hr>";
  }
}

/**
 * Blocks as HTML: each heading of level 2 opens a <section> that holds everything up to the next one. Returns the
 * headings (for "On this page") and the text of each section (for the search).
 */
export function renderPieces(pieces: readonly Piece[], options: RenderOptions): Rendered {
  const headings: Heading[] = [];
  const sections: SectionText[] = [{ id: "", title: "", text: "" }];
  const out: string[] = [];
  let open = false;
  for (const piece of pieces) {
    const section = sections[sections.length - 1]!;
    if (piece.t === "raw") {
      out.push(piece.html);
      section.text += ` ${piece.text}`;
      continue;
    }
    if (piece.t === "heading" && piece.level <= 2) {
      if (open) out.push("</section>");
      const html = renderBlock(piece, options, headings, false);
      const h = headings[headings.length - 1]!;
      out.push("<section>", html);
      open = true;
      sections.push({ id: h.id, title: h.text, text: "" });
      continue;
    }
    out.push(renderBlock(piece, options, headings, false));
    section.text += ` ${blockText(piece)}`;
  }
  if (open) out.push("</section>");
  for (const s of sections) s.text = s.text.replace(/\s+/g, " ").trim();
  return { html: out.join("\n"), headings, sections: sections.filter((s) => s.id !== "" || s.text !== "") };
}
