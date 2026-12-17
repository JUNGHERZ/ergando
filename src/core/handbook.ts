// The handbook: chapters under docs/handbook/<lang>/<chapter>.md, with the same English file names
// in both languages. A chapter is "# Title", one paragraph that sums it up, then sections "## Title {#id}" whose
// ids are the same in both languages: the web UI opens a section by its id, and a test holds the two languages
// together. handbook.list, handbook.get and handbook.search read it over REST, MCP and the remote CLI; MCP clients
// also find the chapters as resources ergando://handbook/<lang>/<chapter>. A chapter missing in one language
// comes in the other, marked by its own `lang`. The files ship in the image (docs/handbook).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locale } from "../i18n/index.js";

export interface HandbookSection {
  id: string;
  title: string;
}

export interface HandbookChapter {
  /** The file name without .md, the same in both languages (`runs`, `getting-started`) */
  id: string;
  lang: Locale;
  title: string;
  /** The first paragraph after the title, as plain text */
  summary: string;
  sections: HandbookSection[];
  /** The chapter as Markdown, the section ids taken out of the headings */
  markdown: string;
}

/** A chapter as read, with its parts: the intro, then one per section with its heading (for the search) */
interface ParsedChapter extends HandbookChapter {
  parts: string[];
}

export interface HandbookHit {
  chapter: string;
  chapter_title: string;
  /** The section's id, null for the part before the first section */
  section: string | null;
  section_title: string;
  lang: Locale;
  /** The section's Markdown, cut at about 1500 characters */
  text: string;
  score: number;
}

/** The order to read the chapters in; chapters not named here follow by name */
export const HANDBOOK_ORDER = [
  "getting-started",
  "overview",
  "agents",
  "runs",
  "sources",
  "skills",
  "vault",
  "memory",
  "sandbox",
  "connections",
  "assistant",
  "remote-cli",
  "claude-code",
  "concepts",
] as const;

export const CHAPTER_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SECTION_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** "## Title {#id}": the id in braces at the end; without one, the title gives it */
const SECTION_LINE = /^##\s+(.+?)\s*(?:\{#([a-z0-9]+(?:-[a-z0-9]+)*)\})?\s*$/;
const LANGS: readonly Locale[] = ["en", "de"];

/** The handbook next to the code: docs/handbook in the repository and in the image */
export function defaultHandbookDir(): string {
  return fileURLToPath(new URL("../../docs/handbook/", import.meta.url));
}

/** An id from a title, for a section without {#id} */
export function slugOf(title: string): string {
  return title
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** Markdown without its marks, for summaries */
export function plainText(markdown: string): string {
  return markdown
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseChapter(id: string, lang: Locale, source: string): ParsedChapter {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const sections: HandbookSection[] = [];
  /** The title line, then the intro, then one part per section (a heading inside a code block is text) */
  const parts: string[][] = [[]];
  let title: string | null = null;
  let fence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (!fence) {
      if (title === null && /^#\s+/.test(line)) {
        title = line.replace(/^#\s+/, "").trim();
        continue;
      }
      const m = SECTION_LINE.exec(line);
      if (m) {
        const heading = m[1]!.trim();
        const sid = m[2] ?? slugOf(heading);
        sections.push({ id: SECTION_ID.test(sid) ? sid : slugOf(sid), title: heading });
        parts.push([`## ${heading}`]);
        continue;
      }
    }
    parts[parts.length - 1]!.push(line);
  }
  const texts = parts.map((p) => p.join("\n").trim());
  const name = title ?? id;
  const markdown = [`# ${name}`, ...texts.filter((t) => t !== "")].join("\n\n") + "\n";
  // The summary: the first block of prose of the intro
  const block = texts[0]!
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .find((b) => b !== "" && !/^(?:[-*+]\s|\d+\.\s|\||>|```|#)/.test(b));
  return { id, lang, title: name, summary: block ? plainText(block) : "", sections, markdown, parts: texts };
}

const rank = (id: string): number => {
  const i = (HANDBOOK_ORDER as readonly string[]).indexOf(id);
  return i === -1 ? HANDBOOK_ORDER.length : i;
};
const byOrder = (a: { id: string }, b: { id: string }): number => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id);

export class Handbook {
  private readonly cache = new Map<Locale, { stamp: string; chapters: ParsedChapter[] }>();

  constructor(readonly dir: string = defaultHandbookDir()) {}

  /** The chapters written in one language, read anew when a file changed */
  private own(lang: Locale): ParsedChapter[] {
    const dir = join(this.dir, lang);
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".md") && CHAPTER_ID.test(f.slice(0, -3)))
      .sort();
    const stamp = files.map((f) => `${f}:${statSync(join(dir, f)).mtimeMs}`).join("|");
    const cached = this.cache.get(lang);
    if (cached && cached.stamp === stamp) return cached.chapters;
    const chapters = files.map((f) => parseChapter(f.slice(0, -3), lang, readFileSync(join(dir, f), "utf8"))).sort(byOrder);
    this.cache.set(lang, { stamp, chapters });
    return chapters;
  }

  /** All chapters in the language; one written only in the other language comes in that one */
  chapters(lang: Locale): ParsedChapter[] {
    const own = this.own(lang);
    const have = new Set(own.map((c) => c.id));
    const others = LANGS.filter((l) => l !== lang).flatMap((l) => this.own(l).filter((c) => !have.has(c.id)));
    return [...own, ...others].sort(byOrder);
  }

  chapter(lang: Locale, id: string): ParsedChapter | null {
    if (!CHAPTER_ID.test(id)) return null;
    return this.chapters(lang).find((c) => c.id === id) ?? null;
  }

  /** The sections that hold every word of the query, the best first: words in a heading count double */
  search(lang: Locale, query: string, limit = 8): HandbookHit[] {
    const words = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2))].slice(0, 12);
    if (words.length === 0) return [];
    const hits: HandbookHit[] = [];
    for (const c of this.chapters(lang)) {
      c.parts.forEach((part, i) => {
        const section = i === 0 ? null : (c.sections[i - 1] ?? null);
        const heading = section ? section.title : c.title;
        // The chapter's title belongs to its intro, a section's heading starts its part
        const haystack = (i === 0 ? `${c.title}\n${part}` : part).toLowerCase();
        if (!words.every((w) => haystack.includes(w))) return;
        const head = heading.toLowerCase();
        const score = words.reduce((sum, w) => sum + (head.includes(w) ? 2 : 0) + (haystack.split(w).length - 1), 0);
        const body = part.replace(/^## .*\n?/, "").trim();
        hits.push({
          chapter: c.id,
          chapter_title: c.title,
          section: section ? section.id : null,
          section_title: heading,
          lang: c.lang,
          text: body.length > 1500 ? `${body.slice(0, 1500)} …` : body,
          score,
        });
      });
    }
    return hits.sort((a, b) => b.score - a.score || rank(a.chapter) - rank(b.chapter)).slice(0, limit);
  }
}

let shared: Handbook | null = null;

/** The handbook of this process: HANDBOOK_DIR, or docs/handbook next to the code */
export function handbook(): Handbook {
  shared ??= new Handbook(process.env.HANDBOOK_DIR || defaultHandbookDir());
  return shared;
}

/** For tests: another folder, or back to the default */
export function useHandbookDir(dir?: string): void {
  shared = dir ? new Handbook(dir) : null;
}
