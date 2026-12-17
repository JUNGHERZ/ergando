// The pages of the website's docs, read from the repository: the handbook (docs/handbook/<lang>),
// the technical docs (docs/<NAME>.md and docs/<NAME>.de.md), the API reference (docs/API.md), the changelog and
// SKILL.md. Each page has an address under /docs/ (German under /de/docs/), a twin in Markdown at the same address
// plus .md, and knows its partner in the other language. Links between the documents become site addresses with
// their anchors; links to code lead to the file on GitHub.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { CHAPTER_ID, HANDBOOK_ORDER, parseChapter } from "../core/handbook.js";
import { inlineText, parseInline, parseMarkdown, type Block } from "../core/markdown.js";

export type Lang = "en" | "de";
export const LANGS: readonly Lang[] = ["en", "de"];
export const SITE = "https://ergando.dev";
export const REPO = "https://github.com/JUNGHERZ/ergando";
export const LICENSE_MD = `${REPO}/blob/main/LICENSE.md`;

export type Kind = "overview" | "handbook-index" | "handbook" | "reference" | "api" | "changelog" | "skill";
export type Group = "handbook" | "reference" | "project";

export interface DocPage {
  /** The same in both languages: "overview", "handbook", "handbook/runs", "reference/runtime", "api", "changelog", "skill" */
  key: string;
  lang: Lang;
  kind: Kind;
  group: Group | null;
  /** The address, with a slash at the end: /docs/handbook/runs/ */
  url: string;
  /** The Markdown twin: /docs/handbook/runs.md */
  mdUrl: string;
  /** The file it is built from, relative to the repository; null for the overview pages */
  source: string | null;
  /** The page's heading */
  title: string;
  /** Its name in the side bar, the breadcrumbs and the search */
  navTitle: string;
  /** For <title>, Open Graph and the JSON-LD */
  headTitle: string;
  /** One paragraph: the meta description, llms.txt and the cards on the overview pages */
  description: string;
  /** The intro shown under the heading (Markdown); empty when the document starts with a section */
  lead: string;
  /** The document below its heading and lead, as Markdown */
  body: string;
  /** Section ids from the Markdown ("## Title {#id}"), in order; the handbook's chapters only */
  sectionIds: string[];
}

interface Reference {
  slug: string;
  file: string;
  nav: Record<Lang, string>;
  /** For a document that starts with a section rather than a paragraph that sums it up */
  description?: Record<Lang, string>;
}

/** The technical docs, in the order of the side bar (the API reference follows them) */
export const REFERENCE: readonly Reference[] = [
  {
    slug: "architecture",
    file: "ARCHITECTURE",
    nav: { en: "Architecture", de: "Architektur" },
    description: {
      en: "How Ergando is built: the core and the sandbox runner, the registry of agents and sources, the engine, tools and guardrails, and the ways to run it.",
      de: "Wie Ergando gebaut ist: Kern und Sandbox-Runner, die Registry der Agenten und Quellen, Engine, Werkzeuge und Leitplanken und die Betriebsarten.",
    },
  },
  { slug: "concepts", file: "CONCEPTS", nav: { en: "Concepts in depth", de: "Konzepte im Detail" } },
  { slug: "runtime", file: "RUNTIME", nav: { en: "Runtime", de: "Laufzeit" } },
  { slug: "operations", file: "OPERATIONS", nav: { en: "Operations", de: "Betrieb" } },
  { slug: "configuration", file: "CONFIGURATION", nav: { en: "Configuration", de: "Konfiguration" } },
  { slug: "secrets", file: "SECRETS", nav: { en: "Secrets", de: "Geheimnisse" } },
  { slug: "mcp", file: "MCP", nav: { en: "MCP", de: "MCP" } },
  { slug: "ui", file: "UI", nav: { en: "Web UI", de: "Weboberfläche" } },
  { slug: "remote-cli", file: "REMOTE-CLI", nav: { en: "Remote CLI reference", de: "Remote-CLI im Detail" } },
];

export const WORDS = {
  en: {
    docs: "Docs",
    handbook: "Handbook",
    reference: "Reference",
    project: "Project",
    api: "API reference",
    changelog: "Changelog",
    skill: "Skill for assistants",
    handbookTitle: (t: string) => `${t} · Ergando Handbook`,
    docsTitle: (t: string) => `${t} · Ergando Docs`,
    overviewTitle: "Ergando Docs: handbook, reference and API",
    handbookIndexTitle: "Ergando Handbook",
    overviewLead: (chapters: number, operations: number) =>
      `Everything about Ergando in one place: the handbook with ${chapters} chapters on working with it, the technical reference, the API with its ${operations} operations, the changelog and the skill for assistants. Built from the repository on every release, in English and German, and every page also as Markdown.`,
    handbookLead: (chapters: number) =>
      `The handbook shows how to work with Ergando, from signing in and a first agent to runs, sources, the vault, the sandbox and the assistant. ${chapters} chapters, in English and German; every Ergando server also offers them as MCP resources.`,
    skillDescription:
      "SKILL.md teaches Claude and other assistants to operate an Ergando server safely: check the connection, build an agent from a request, dry-run it with its costs and switch it on only after the user agrees.",
    changelogDescription: "What changed in every version of Ergando, newest first, in the Keep a Changelog format.",
    apiDescription: (operations: number) =>
      `All ${operations} operations of Ergando's API from one command catalog, each a REST route, an MCP tool and a remote-CLI command: authentication, errors, effects and the input of every operation.`,
  },
  de: {
    docs: "Doku",
    handbook: "Handbuch",
    reference: "Referenz",
    project: "Projekt",
    api: "API-Referenz",
    changelog: "Changelog",
    skill: "Skill für Assistenten",
    handbookTitle: (t: string) => `${t} · Ergando-Handbuch`,
    docsTitle: (t: string) => `${t} · Ergando-Doku`,
    overviewTitle: "Ergando-Doku: Handbuch, Referenz und API",
    handbookIndexTitle: "Ergando-Handbuch",
    overviewLead: (chapters: number, operations: number) =>
      `Alles zu Ergando an einem Ort: das Handbuch mit ${chapters} Kapiteln zur Bedienung, die technische Referenz, die API mit ihren ${operations} Operationen, das Changelog und der Skill für Assistenten. Bei jedem Release aus dem Repository gebaut, auf Deutsch und Englisch, und jede Seite auch als Markdown.`,
    handbookLead: (chapters: number) =>
      `Das Handbuch zeigt, wie du mit Ergando arbeitest, von der Anmeldung und dem ersten Agenten bis zu Läufen, Quellen, Tresor, Sandbox und Assistent. ${chapters} Kapitel auf Deutsch und Englisch; jeder Ergando-Server bietet sie auch als MCP-Ressourcen an.`,
    skillDescription: "Bringt Claude und anderen Assistenten bei, einen Ergando-Server sicher zu bedienen: Verbindung prüfen, aus einer Bitte einen Agenten bauen, im Trockenlauf mit seinen Kosten prüfen und erst nach Zustimmung einschalten.",
    changelogDescription: "Was sich in jeder Version von Ergando geändert hat, das Neueste zuerst.",
    apiDescription: (operations: number) =>
      `Alle ${operations} Operationen der API von Ergando aus einem Befehlskatalog, jede als REST-Route, MCP-Werkzeug und Befehl der Remote-CLI: Anmeldung, Fehler, Wirkung und die Eingaben jeder Operation.`,
  },
} as const;

/** The site's prefix for a language: "" or "/de" */
export const prefix = (lang: Lang): string => (lang === "en" ? "" : "/de");

/** /docs/handbook/runs/ → /docs/handbook/runs.md, /docs/ → /docs.md */
export const mdUrlOf = (url: string): string => `${url.replace(/\/$/, "")}.md`;

export function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The first paragraph of Markdown as plain text */
export function plain(markdown: string): string {
  return inlineText(parseInline(markdown)).replace(/\s+/g, " ").trim();
}

/** The language line at the top of a technical document ("**🇬🇧 English** · [🇩🇪 Deutsch](X.de.md)") */
const LANGUAGE_LINE = /^\s*(?:\*\*)?\[?🇬🇧[^\n]*🇩🇪[^\n]*\n+/u;

/**
 * A document's title, intro paragraph and the rest: the first "# " line is the title, a paragraph right after it the
 * lead, everything after that the body. A heading inside a code block is text.
 */
export function splitDocument(markdown: string): { title: string; lead: string; body: string } {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let fence = false;
  let titleAt = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i]!)) fence = !fence;
    if (!fence && /^#\s+/.test(lines[i]!)) {
      titleAt = i;
      break;
    }
  }
  const title = titleAt >= 0 ? lines[titleAt]!.replace(/^#\s+/, "").replace(/\s+#+\s*$/, "").trim() : "";
  const after = lines.slice(titleAt + 1).join("\n").replace(/^\s*\n/, "");
  // The first block ends at the first blank line; the rest stays exactly as written (code keeps its blank lines)
  const gap = /\n[ \t]*\n/.exec(after);
  const first = (gap ? after.slice(0, gap.index) : after).trim();
  const isProse = first !== "" && !/^(?:[-*+]\s|\d+[.)]\s|\||>|```|~~~|#|<!--)/.test(first);
  if (!isProse) return { title, lead: "", body: after.trim() };
  return { title, lead: first, body: gap ? after.slice(gap.index + gap[0].length).trim() : "" };
}

/** The first paragraph of prose in Markdown blocks, as plain text (for a description) */
function firstProse(blocks: readonly Block[]): string {
  for (const b of blocks) if (b.t === "paragraph") return inlineText(b.c).replace(/\s+/g, " ").trim();
  return "";
}

/**
 * Text split into sentences, nothing left out: a sentence ends at ".", "!" or "?" followed by a space and a capital
 * letter, a digit or an opening mark, or by the end; "ARCHITECTURE.md" or "e.g. the" stay inside their sentence.
 */
export function sentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  const end = /[.!?]+["'”)\]]*(?=\s|$)/g;
  for (let m = end.exec(text); m; m = end.exec(text)) {
    const after = m.index + m[0].length;
    const rest = text.slice(after);
    if (rest.trim() === "" || /^\s+[\p{Lu}\d"„“'(\[`]/u.test(rest)) {
      out.push(text.slice(start, after).trim());
      start = after;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** A description of reasonable length: whole sentences up to about 300 characters, else cut at a word */
export function shorten(text: string, max = 300): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  let out = "";
  for (const s of sentences(clean)) {
    if (`${out} ${s}`.trim().length > max) break;
    out = `${out} ${s}`.trim();
  }
  if (out.length >= 80) return out;
  const cut = clean.lastIndexOf(" ", max - 2);
  return `${clean.slice(0, cut > 0 ? cut : max - 2)} …`;
}

/** The first sentence, for llms.txt */
export function firstSentence(text: string): string {
  return sentences(text.replace(/\s+/g, " ").trim())[0] ?? "";
}

export interface DocsInput {
  root: string;
  /** Operations in the catalog and the version, for the overview's lead */
  operations: number;
}

function read(root: string, rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

/** Every docs page in both languages, in the order of the side bar */
export function collectDocs(input: DocsInput): DocPage[] {
  const { root } = input;
  const pages: DocPage[] = [];
  const chapterIds = (lang: Lang): string[] => {
    const dir = join(root, "docs", "handbook", lang);
    if (!existsSync(dir)) return [];
    const ids = readdirSync(dir)
      .filter((f) => f.endsWith(".md") && CHAPTER_ID.test(f.slice(0, -3)))
      .map((f) => f.slice(0, -3));
    const rank = (id: string): number => {
      const i = (HANDBOOK_ORDER as readonly string[]).indexOf(id);
      return i < 0 ? HANDBOOK_ORDER.length : i;
    };
    return ids.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  };

  for (const lang of LANGS) {
    const w = WORDS[lang];
    const base = `${prefix(lang)}/docs/`;
    const chapters = chapterIds(lang);

    // The handbook
    const chapterPages: DocPage[] = chapters.map((id) => {
      const source = `docs/handbook/${lang}/${id}.md`;
      const parsed = parseChapter(id, lang, read(root, source));
      const doc = splitDocument(parsed.markdown);
      const url = `${base}handbook/${id}/`;
      return {
        key: `handbook/${id}`,
        lang,
        kind: "handbook",
        group: "handbook",
        url,
        mdUrl: mdUrlOf(url),
        source,
        title: parsed.title,
        navTitle: parsed.title,
        headTitle: w.handbookTitle(parsed.title),
        description: shorten(parsed.summary || plain(doc.lead)),
        lead: doc.lead,
        body: doc.body,
        sectionIds: parsed.sections.map((s) => s.id),
      };
    });

    // The technical docs and the API reference
    const referencePages: DocPage[] = [];
    for (const ref of [...REFERENCE, { slug: "api", file: "API", nav: { en: w.api, de: w.api } as Record<Lang, string> } as Reference]) {
      const source = `docs/${ref.file}${lang === "en" ? "" : ".de"}.md`;
      if (!existsSync(join(root, source))) continue;
      const text = read(root, source).replace(LANGUAGE_LINE, "");
      const doc = splitDocument(text);
      const title = doc.title.replace(/\s+[—–-]\s+Ergando$/u, "");
      const url = `${base}${ref.slug}/`;
      const nav = ref.slug === "api" ? w.api : ref.nav[lang];
      referencePages.push({
        key: ref.slug === "api" ? "api" : `reference/${ref.slug}`,
        lang,
        kind: ref.slug === "api" ? "api" : "reference",
        group: "reference",
        url,
        mdUrl: mdUrlOf(url),
        source,
        title,
        navTitle: nav,
        headTitle: w.docsTitle(nav),
        // The API page's description comes from the operations: it says what the page holds
        description: shorten(
          ref.slug === "api"
            ? w.apiDescription(input.operations)
            : (ref.description?.[lang] ?? (plain(doc.lead) || firstProse(parseMarkdown(doc.body)))),
        ),
        lead: doc.lead,
        body: doc.body,
        sectionIds: [],
      });
    }

    // The changelog and the skill, in English only
    const projectPages: DocPage[] = [];
    if (lang === "en") {
      const changelog = splitDocument(read(root, "CHANGELOG.md"));
      projectPages.push({
        key: "changelog",
        lang,
        kind: "changelog",
        group: "project",
        url: "/docs/changelog/",
        mdUrl: "/docs/changelog.md",
        source: "CHANGELOG.md",
        title: changelog.title || "Changelog",
        navTitle: w.changelog,
        headTitle: "Changelog · Ergando",
        description: w.changelogDescription,
        lead: changelog.lead,
        body: changelog.body,
        sectionIds: [],
      });
      const skillSource = read(root, "SKILL.md");
      const front = /^---\n([\s\S]*?)\n---\n/.exec(skillSource);
      const skill = splitDocument(front ? skillSource.slice(front[0].length) : skillSource);
      projectPages.push({
        key: "skill",
        lang,
        kind: "skill",
        group: "project",
        url: "/docs/skill/",
        mdUrl: "/docs/skill.md",
        source: "SKILL.md",
        title: w.skill,
        navTitle: w.skill,
        headTitle: `${w.skill} · Ergando`,
        description: w.skillDescription,
        // The front matter's description is written for models; people read the shorter one
        lead: w.skillDescription,
        // The skill's own first paragraph stays: it is what an assistant reads first
        body: [skill.lead, skill.body].filter(Boolean).join("\n\n"),
        sectionIds: [],
      });
    }

    pages.push({
      key: "overview",
      lang,
      kind: "overview",
      group: null,
      url: base,
      mdUrl: mdUrlOf(base),
      source: null,
      title: w.docs,
      navTitle: w.docs,
      headTitle: w.overviewTitle,
      description: shorten(w.overviewLead(chapters.length, input.operations)),
      lead: w.overviewLead(chapters.length, input.operations),
      body: "",
      sectionIds: [],
    });
    pages.push({
      key: "handbook",
      lang,
      kind: "handbook-index",
      group: "handbook",
      url: `${base}handbook/`,
      mdUrl: mdUrlOf(`${base}handbook/`),
      source: null,
      title: w.handbook,
      navTitle: w.handbook,
      headTitle: w.handbookIndexTitle,
      description: shorten(w.handbookLead(chapters.length)),
      lead: w.handbookLead(chapters.length),
      body: "",
      sectionIds: [],
    });
    pages.push(...chapterPages, ...referencePages, ...projectPages);
  }
  return pages;
}

/** The page in the other language, if there is one */
export function partnerOf(pages: readonly DocPage[], page: DocPage): DocPage | null {
  return pages.find((p) => p.key === page.key && p.lang !== page.lang) ?? null;
}

// ---------- Links ----------

export interface LinkTarget {
  /** A site path such as /docs/runtime/#anchor, or an absolute address */
  href: string;
  /** A page of the site, with the anchor it points to ("" for none) */
  page?: DocPage;
  anchor?: string;
}

/**
 * Where a link in the document `from` (a path relative to the repository) leads: another document becomes its
 * page on the site, any other file of the repository its view on GitHub, an address with a scheme stays as it is.
 * Null for a link that must not be a link (another scheme, or a path outside the repository).
 */
export function resolveLink(root: string, pages: readonly DocPage[], from: string, href: string): LinkTarget | null {
  const raw = href.trim();
  if (raw === "") return null;
  if (/^(?:https?:|mailto:)/i.test(raw)) return { href: raw };
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  if (raw.startsWith("#")) {
    const here = pages.find((p) => p.source === from);
    return { href: raw, page: here, anchor: safeDecode(raw.slice(1)) };
  }
  const hashAt = raw.indexOf("#");
  const path = (hashAt >= 0 ? raw.slice(0, hashAt) : raw).replace(/\?.*$/, "");
  const anchor = hashAt >= 0 ? raw.slice(hashAt + 1) : "";
  const target = path.startsWith("/") ? posix.normalize(path.slice(1)) : posix.normalize(posix.join(posix.dirname(from), path));
  if (target.startsWith("..") || target === "") return null;
  const page = pages.find((p) => p.source === target);
  if (page) return { href: `${page.url}${anchor ? `#${anchor}` : ""}`, page, anchor: safeDecode(anchor) };
  const full = join(root, target);
  const directory = existsSync(full) && statSync(full).isDirectory();
  return { href: `${REPO}/${directory ? "tree" : "blob"}/main/${target.replace(/\/$/, "")}${anchor ? `#${anchor}` : ""}` };
}

/**
 * A document's link as a full address: a docs page on the site (with its anchor), another file of the repository on
 * GitHub, an address as it is, an anchor of the same document as it is; null for what leads nowhere (another scheme, a
 * path out of the repository). For the Markdown twins and for the Markdown of the npm package.
 */
export function absoluteLink(root: string, pages: readonly DocPage[], from: string, href: string): string | null {
  const target = resolveLink(root, pages, from, href);
  if (!target) return null;
  if (target.page) return `${SITE}${target.page.url}${target.anchor ? `#${encodeURI(target.anchor)}` : ""}`;
  return target.href;
}

/** Links in Markdown (outside code) rewritten by a function; for the Markdown twins and llms-full.txt */
export function rewriteMarkdownLinks(markdown: string, rewrite: (href: string) => string): string {
  const lines = markdown.split("\n");
  let fence = false;
  return lines
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fence = !fence;
        return line;
      }
      if (fence) return line;
      // Code spans stay as they are: split them off, rewrite the rest
      return line
        .split(/(`+[^`]*`+)/)
        .map((part, i) => (i % 2 === 1 ? part : part.replace(/\]\(([^()\s]+)((?:\s+"[^"]*")?)\)/g, (_m, target: string, title: string) => `](${rewrite(target)}${title})`)))
        .join("");
    })
    .join("\n");
}

// ---------- Dates ----------

/** The time of the last commit that touched a file, ISO 8601; null without git or without a commit */
export function lastCommit(root: string, rel: string): string | null {
  try {
    const out = execFileSync("git", ["log", "-1", "--format=%cI", "--", rel], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || null;
  } catch {
    return null;
  }
}
