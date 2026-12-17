// The website's build: a copy of the hand-written pages in site/ plus the docs as pages, each also
// as Markdown, the search index, sitemap.xml, llms.txt and llms-full.txt, all in one folder for GitHub Pages. Counts
// on the pages (operations, chapters, the version) come from the sources, so they cannot go stale. The build needs
// nothing from the network and no other package: Markdown goes through the reader the web UI uses.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { slugOf } from "../core/handbook.js";
import { inlineText, parseInline, parseMarkdown, type Inline } from "../core/markdown.js";
import {
  absoluteLink,
  collectDocs,
  firstSentence,
  lastCommit,
  LANGS,
  LICENSE_MD,
  partnerOf,
  prefix,
  REPO,
  resolveLink,
  rewriteMarkdownLinks,
  SITE,
  WORDS,
  type DocPage,
  type Lang,
} from "./docs.js";
import { breadcrumbLd, docsPage, head, LEGAL, UI, type Crumb, type SideEntry } from "./layout.js";
import { escapeHtml, inlineCode, renderInline, renderPieces, Slugger, type Heading, type Piece, type SectionText } from "./render.js";
import { darkSvg } from "./svg.js";

export interface BuildOptions {
  /** The repository */
  root: string;
  /** The folder for the site; emptied first */
  out: string;
}

export interface SearchEntry {
  url: string;
  title: string;
  /** The page an entry belongs to */
  page: string;
  /** The page's group in the side bar */
  group: string;
  /** 1 for a page, 2 for a part of it */
  level: number;
  text: string;
}

export interface SitePage {
  /** The canonical address's path: /docs/handbook/runs/ */
  path: string;
  /** The file, relative to the output folder */
  file: string;
  /** Built from a document (true) or written by hand in site/ (false) */
  generated: boolean;
}

export interface BuildResult {
  version: string;
  operations: number;
  chapters: number;
  /** Every HTML page that belongs in the sitemap */
  pages: SitePage[];
  docs: DocPage[];
  /** The Markdown twins, as paths on the site */
  markdown: string[];
}

/** An operation of the API's catalog (docs/API.md between the catalog markers) */
interface Operation {
  name: string;
  method: string;
  path: string;
  tool: string;
  effect: string;
  description: Inline[];
}

const CATALOG = /<!--\s*catalog:start\s*-->([\s\S]*?)<!--\s*catalog:end\s*-->/;
/** Text for the search: per page and part at most this much */
const SEARCH_TEXT = 500;
const CHANGELOG_TEXT = 160;
const OPERATION_TEXT = 300;

/** Lines that are only an HTML comment (outside code): they are notes for whoever edits the file */
export function stripComments(markdown: string): string {
  let fence = false;
  return markdown
    .split("\n")
    .filter((line) => {
      if (/^\s*(```|~~~)/.test(line)) fence = !fence;
      return fence || !/^\s*<!--.*-->\s*$/.test(line);
    })
    .join("\n");
}

function parseCatalog(markdown: string): { head: string[]; ops: Operation[] } {
  const m = CATALOG.exec(markdown);
  const table = m ? parseMarkdown(stripComments(m[1]!)).find((b) => b.t === "table") : undefined;
  if (!table || table.t !== "table") return { head: [], ops: [] };
  const cell = (row: Inline[][], i: number): string => inlineText(row[i] ?? []).trim();
  return {
    head: table.head.map((c) => inlineText(c).trim()),
    ops: table.rows.map((row) => ({
      name: cell(row, 0),
      method: cell(row, 1),
      path: cell(row, 2),
      tool: cell(row, 3),
      effect: cell(row, 4),
      description: row[5] ?? [],
    })),
  };
}

/** How many operations the API has: the rows of its catalog */
export function countOperations(apiMarkdown: string): number {
  return parseCatalog(apiMarkdown).ops.length;
}

function effectClass(effect: string): string {
  const e = effect.toLowerCase();
  if (/^(?:deletes|löscht)/.test(e)) return " e-delete";
  if (/^(?:changes|ändert)/.test(e)) return " e-write";
  return "";
}

function write(out: string, path: string, content: string): void {
  const file = join(out, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** The file of a page address: /docs/ → docs/index.html */
const fileOf = (url: string): string => `${url.replace(/^\//, "")}index.html`;

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

const newest = (dates: readonly (string | null)[]): string | null =>
  dates.filter((d): d is string => d !== null).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;

export function buildSite(options: BuildOptions): BuildResult {
  const root = resolve(options.root);
  const out = resolve(options.out);
  if (root === out || root.startsWith(out + sep) || out.startsWith(join(root, "site") + sep) || out.startsWith(join(root, "docs") + sep)) {
    throw new Error(`The site cannot be built into ${out}: it would replace the sources`);
  }
  rmSync(out, { recursive: true, force: true });
  cpSync(join(root, "site"), out, { recursive: true });

  const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
  const apiMarkdown = readFileSync(join(root, "docs", "API.md"), "utf8");
  const operations = countOperations(apiMarkdown);
  const docs = collectDocs({ root, operations });
  const chapters = docs.filter((p) => p.kind === "handbook" && p.lang === "en").length;
  const dates = new Map<string, string | null>();
  const dateOf = (rel: string): string | null => {
    if (!dates.has(rel)) dates.set(rel, lastCommit(root, rel));
    return dates.get(rel) ?? null;
  };
  const updatedOf = (page: DocPage): string | null => {
    if (page.source) return dateOf(page.source);
    const sources = docs.filter((p) => p.lang === page.lang && p.source && (page.kind === "overview" || p.kind === "handbook")).map((p) => p.source!);
    return newest(sources.map(dateOf));
  };

  // ----- The hand-written pages: counts and version from the sources -----
  for (const file of walk(out).filter((f) => f.endsWith(".html"))) {
    const html = readFileSync(file, "utf8");
    const filled = html
      .replace(/(<span data-fill="operations">)[^<]*(<\/span>)/g, `$1${operations}$2`)
      .replace(/(<span data-fill="chapters">)[^<]*(<\/span>)/g, `$1${chapters}$2`)
      .replace(/(<span data-fill="version">)[^<]*(<\/span>)/g, `$1${escapeHtml(version)}$2`)
      .replace(/("softwareVersion":\s*")[^"]*(")/g, `$1${version}$2`);
    if (filled !== html) writeFileSync(file, filled);
  }

  // ----- The architecture pictures, light and dark -----
  for (const [source, name] of [
    ["ergando-architecture.svg", "ergando-architecture"],
    ["ergando-architektur.svg", "ergando-architektur"],
  ] as const) {
    const svg = readFileSync(join(root, "docs", "assets", source), "utf8");
    write(out, `assets/img/${name}.svg`, svg);
    write(out, `assets/img/${name}-dark.svg`, darkSvg(svg));
  }

  // ----- The docs -----
  const markdown: string[] = [];
  const search: Record<Lang, SearchEntry[]> = { en: [], de: [] };
  const groupName = (page: DocPage): string => {
    const w = WORDS[page.lang];
    return page.group === "handbook" ? w.handbook : page.group === "reference" ? w.reference : page.group === "project" ? w.project : w.docs;
  };

  for (const page of docs) {
    const partner = partnerOf(docs, page);
    const t = UI[page.lang];
    const otherLang: Lang = page.lang === "en" ? "de" : "en";
    const link = (href: string): string | null => resolveLink(root, docs, page.source ?? "", href)?.href ?? null;
    const crumbs = crumbsOf(page);
    const updated = updatedOf(page);

    // The page's content
    let body: { html: string; headings: Heading[]; sections: SectionText[]; toc: Heading[] };
    let extraSearch: SearchEntry[] = [];
    if (page.kind === "overview" || page.kind === "handbook-index") {
      body = indexBody(page, docs);
    } else {
      const ids = headingIds(page);
      const pieces: Piece[] = [];
      if (page.kind === "api") {
        const m = CATALOG.exec(page.body);
        const before = m ? page.body.slice(0, m.index) : page.body;
        const after = m ? page.body.slice(m.index + m[0].length) : "";
        const catalog = parseCatalog(page.body);
        pieces.push(...parseMarkdown(stripComments(before)));
        if (catalog.ops.length) {
          const cards = catalog.ops.map((op) => opCard(op, catalog.head, page.lang, link));
          pieces.push({ t: "raw", html: `<div class="ops">\n${cards.join("\n")}\n</div>`, text: catalog.ops.map((op) => op.name).join(" ") });
          extraSearch = catalog.ops.map((op) => ({
            url: `${page.url}#${op.name}`,
            title: op.name,
            page: page.navTitle,
            group: groupName(page),
            level: 2,
            text: `${op.method} ${op.path} · ${op.tool} · ${inlineText(op.description)}`.slice(0, OPERATION_TEXT),
          }));
        }
        pieces.push(...parseMarkdown(stripComments(after)));
      } else if (page.kind === "changelog") {
        // "## [0.9.1] – 2026-12-16": the brackets are Keep a Changelog's link labels, without a link they are noise
        pieces.push(...parseMarkdown(stripComments(page.body).replace(/^(##\s+)\[([^\]\n]+)\]/gm, "$1$2")));
      } else {
        pieces.push(...parseMarkdown(stripComments(page.body)));
      }
      const rendered = renderPieces(pieces, { link, headingId: ids.id, anchorLabel: t.anchor });
      ids.done();
      body = { ...rendered, toc: rendered.headings.filter((h) => h.level === 2) };
    }

    const leadHtml = page.lead ? renderInline(parseInline(page.lead.replace(/\s*\n\s*/g, " ")), { link }) : "";
    const jsonLd = docLd(page, crumbs, updated, version, partner);
    const headHtml = head({
      lang: page.lang,
      title: page.headTitle,
      description: page.description,
      path: page.url,
      partner: partner?.url ?? null,
      markdown: page.mdUrl,
      ogType: page.kind === "overview" || page.kind === "handbook-index" ? "website" : "article",
      jsonLd,
    });
    const html = docsPage({
      page,
      frame: { lang: page.lang, path: page.url, otherPath: partner?.url ?? `${prefix(otherLang)}/docs/`, side: sideOf(page.lang, docs) },
      crumbs,
      leadHtml,
      bodyHtml: body.html,
      toc: body.toc,
      updated,
      version,
      pager: pagerOf(page, docs),
      headHtml,
    });
    write(out, fileOf(page.url), html);

    // The Markdown twin
    write(out, page.mdUrl, markdownTwin(root, docs, page));
    markdown.push(page.mdUrl);

    // The search
    const group = groupName(page);
    const entries: SearchEntry[] = [
      { url: page.url, title: page.navTitle, page: page.navTitle, group, level: 1, text: page.description.slice(0, SEARCH_TEXT) },
    ];
    for (const s of body.sections) {
      if (!s.id) continue;
      if (page.kind === "changelog" && !/^v\d|^unreleased$/.test(s.id)) continue;
      entries.push({
        url: `${page.url}#${s.id}`,
        title: s.title,
        page: page.navTitle,
        group,
        level: 2,
        text: s.text.slice(0, page.kind === "changelog" ? CHANGELOG_TEXT : SEARCH_TEXT),
      });
    }
    entries.push(...extraSearch);
    search[page.lang].push(...entries);
    // The English-only pages are found from the German docs too
    if (!partner && page.lang === "en" && (page.kind === "changelog" || page.kind === "skill")) {
      search.de.push(...entries.map((e) => ({ ...e, group: WORDS.de.project, page: page.kind === "changelog" ? WORDS.de.changelog : WORDS.de.skill })));
    }
  }

  // The license pages belong in the search as well
  for (const lang of LANGS) {
    const path = LEGAL[lang].license;
    const file = join(out, fileOf(path));
    if (!existsSync(file)) continue;
    const meta = pageMeta(readFileSync(file, "utf8"));
    search[lang].push({ url: path, title: meta.h1 || meta.title, page: meta.h1 || meta.title, group: WORDS[lang].project, level: 1, text: meta.description });
  }
  for (const lang of LANGS) write(out, `${prefix(lang)}/search-index.json`, JSON.stringify(search[lang]));

  // ----- Every page with its address: sitemap.xml -----
  const sources = new Map<string, string[]>();
  for (const page of docs) {
    if (page.source) sources.set(page.url, [page.source]);
    else sources.set(page.url, docs.filter((d) => d.lang === page.lang && d.source && (page.kind === "overview" || d.kind === "handbook")).map((d) => d.source!));
  }
  const generated = new Set(docs.map((d) => fileOf(d.url)));
  const pages: SitePage[] = [];
  const sitemap: string[] = [];
  for (const file of walk(out).filter((f) => f.endsWith(".html")).sort()) {
    const rel = relative(out, file).split(sep).join("/");
    const meta = pageMeta(readFileSync(file, "utf8"));
    if (meta.noindex || !meta.canonical) continue;
    const path = meta.canonical.slice(SITE.length);
    pages.push({ path, file: rel, generated: generated.has(rel) });
    const lastmod = newest((sources.get(path) ?? [`site/${rel}`]).map(dateOf));
    sitemap.push(
      [
        "  <url>",
        `    <loc>${escapeHtml(meta.canonical)}</loc>`,
        ...(lastmod ? [`    <lastmod>${lastmod}</lastmod>`] : []),
        ...meta.alternates.map((a) => `    <xhtml:link rel="alternate" hreflang="${a.lang}" href="${escapeHtml(a.href)}"/>`),
        "  </url>",
      ].join("\n"),
    );
  }
  pages.sort((a, b) => (a.path === "/" ? -1 : b.path === "/" ? 1 : a.path.localeCompare(b.path)));
  write(
    out,
    "sitemap.xml",
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${sitemap.join("\n")}\n</urlset>\n`,
  );

  // ----- For assistants: llms.txt and llms-full.txt -----
  write(out, "llms.txt", llmsTxt(docs, version, operations, chapters));
  write(out, "llms-full.txt", llmsFull(root, docs, version));

  return { version, operations, chapters, pages, docs, markdown };
}

// ---------- Parts of a page ----------

/** Ids for the headings of a page: the handbook's own, the changelog's by version, else GitHub's */
function headingIds(page: DocPage): { id: (level: number, text: string) => string; done: () => void } {
  if (page.kind === "handbook") {
    const used = new Slugger();
    for (const id of page.sectionIds) used.reserve(id);
    let next = 0;
    return {
      id: (level, text) => {
        if (level === 2) {
          const id = page.sectionIds[next++];
          if (id === undefined) throw new Error(`${page.source}: a section the handbook does not know: ${text}`);
          return id;
        }
        return used.unique(slugOf(text));
      },
      done: () => {
        if (next !== page.sectionIds.length) throw new Error(`${page.source}: ${page.sectionIds.length} sections, ${next} rendered`);
      },
    };
  }
  if (page.kind === "changelog") {
    const used = new Slugger();
    let section = "";
    return {
      id: (level, text) => {
        if (level === 2) {
          const v = /^\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?/.exec(text);
          section = used.unique(v ? `v${v[1]}` : slugOf(text) || "section");
          return section;
        }
        return used.unique(`${section ? `${section}-` : ""}${slugOf(text) || "part"}`);
      },
      done: () => undefined,
    };
  }
  const slugger = new Slugger();
  slugger.slug(page.title);
  return { id: (_level, text) => slugger.slug(text), done: () => undefined };
}

function opCard(op: Operation, headCells: readonly string[], lang: Lang, link: (href: string) => string | null): string {
  const t = UI[lang];
  const id = escapeHtml(op.name);
  const toolLabel = headCells[3] || "MCP tool";
  return `<div class="op" id="${id}">
<div class="op-head"><h3>${escapeHtml(op.name)}<a class="ha" href="#${id}" aria-label="${escapeHtml(t.anchor(op.name))}">#</a></h3><span class="op-route"><b>${escapeHtml(op.method)}</b>${escapeHtml(op.path)}</span><span class="op-effect${effectClass(op.effect)}">${escapeHtml(op.effect)}</span></div>
<p>${renderInline(op.description, { link })}</p>
<div class="op-tool">${escapeHtml(toolLabel)} ${inlineCode(op.tool)}</div>
</div>`;
}

function crumbsOf(page: DocPage): Crumb[] {
  const w = WORDS[page.lang];
  const p = prefix(page.lang);
  const docs = { name: w.docs, path: `${p}/docs/` };
  switch (page.kind) {
    case "overview":
      return [docs];
    case "handbook-index":
      return [docs, { name: w.handbook, path: page.url }];
    case "handbook":
      return [docs, { name: w.handbook, path: `${p}/docs/handbook/` }, { name: page.navTitle, path: page.url }];
    case "reference":
    case "api":
      return [docs, { name: w.reference, path: `${p}/docs/#reference` }, { name: page.navTitle, path: page.url }];
    default:
      return [docs, { name: w.project, path: `${p}/docs/#project` }, { name: page.navTitle, path: page.url }];
  }
}

function sideOf(lang: Lang, docs: readonly DocPage[]): SideEntry[] {
  const w = WORDS[lang];
  const own = docs.filter((p) => p.lang === lang);
  const project = docs.filter((p) => p.group === "project" && p.lang === "en");
  return [
    { group: w.handbook, items: own.filter((p) => p.kind === "handbook").map((p) => ({ title: p.navTitle, url: p.url })) },
    { group: w.reference, items: own.filter((p) => p.group === "reference").map((p) => ({ title: p.navTitle, url: p.url })) },
    {
      group: w.project,
      items: project.map((p) =>
        lang === "en"
          ? { title: p.navTitle, url: p.url }
          : { title: p.kind === "changelog" ? WORDS.de.changelog : WORDS.de.skill, url: p.url, note: UI.de.english, hreflang: "en" },
      ),
    },
  ];
}

function pagerOf(page: DocPage, docs: readonly DocPage[]): { previous: { title: string; url: string } | null; next: { title: string; url: string } | null } | null {
  const list =
    page.kind === "handbook"
      ? docs.filter((p) => p.lang === page.lang && p.kind === "handbook")
      : page.group === "reference"
        ? docs.filter((p) => p.lang === page.lang && p.group === "reference")
        : null;
  if (!list) return null;
  const i = list.indexOf(page);
  const at = (n: number): { title: string; url: string } | null => {
    const p = list[n];
    return p ? { title: p.navTitle, url: p.url } : null;
  };
  return { previous: at(i - 1), next: at(i + 1) };
}

const ORGANIZATION = { "@type": "Organization", "@id": `${SITE}/#organization`, name: "Jungherz GmbH", url: "https://github.com/JUNGHERZ" };

function docLd(page: DocPage, crumbs: readonly Crumb[], updated: string | null, version: string, partner: DocPage | null): object {
  const url = `${SITE}${page.url}`;
  const index = page.kind === "overview" || page.kind === "handbook-index";
  const main = {
    "@type": index ? "CollectionPage" : "TechArticle",
    "@id": `${url}#${index ? "page" : "article"}`,
    url,
    ...(index ? { name: page.headTitle } : { headline: page.title, name: page.headTitle }),
    description: page.description,
    inLanguage: page.lang,
    ...(updated ? { dateModified: updated } : {}),
    ...(index ? {} : { version, proficiencyLevel: page.kind === "handbook" ? "Beginner" : "Expert" }),
    ...(page.source ? { isBasedOn: `${REPO}/blob/main/${page.source}` } : {}),
    ...(partner ? { [page.lang === "en" ? "workTranslation" : "translationOfWork"]: { "@id": `${SITE}${partner.url}#${index ? "page" : "article"}` } } : {}),
    about: { "@type": "SoftwareApplication", "@id": `${SITE}/#software`, name: "Ergando" },
    author: { "@id": ORGANIZATION["@id"] },
    publisher: { "@id": ORGANIZATION["@id"] },
    breadcrumb: { "@id": `${url}#breadcrumb` },
  };
  return { "@context": "https://schema.org", "@graph": [main, { ...breadcrumbLd(crumbs), "@id": `${url}#breadcrumb` }, ORGANIZATION] };
}

function card(title: string, text: string, url: string, path: string, attrs = ""): string {
  return `<a class="index-card" href="${url}"${attrs}><span class="ix-title">${escapeHtml(title)}</span><span class="ix-text">${escapeHtml(text)}</span><span class="ix-path">${escapeHtml(path)}</span></a>`;
}

const SECTION_WORDS = {
  en: {
    assistants: "For assistants",
    assistantsText: (lang: Lang) =>
      `Every page of these docs is also plain Markdown at its address plus .md, for example ${prefix(lang)}/docs/handbook/runs.md. The file /llms.txt lists them all with a sentence each, and /llms-full.txt holds all English docs in one file. On every Ergando server the handbook is also there over MCP: as resources ergando://handbook/en/<chapter> and through the tool handbook.search.`,
    license: "License in practice",
    licenseText: "What the Functional Source License allows: own use, partners, teaching, vendors, hosting.",
    github: "Source code",
    githubText: "The repository on GitHub, with the issues and the license text.",
    chaptersIntro: "Each chapter in the order of the handbook; the same chapters are on every Ergando server as MCP resources.",
  },
  de: {
    assistants: "Für Assistenten",
    assistantsText: (lang: Lang) =>
      `Jede Seite dieser Doku gibt es auch als reines Markdown unter ihrer Adresse plus .md, etwa ${prefix(lang)}/docs/handbook/runs.md. Die Datei /llms.txt nennt alle mit je einem Satz, /llms-full.txt enthält die ganze englische Doku in einer Datei. Auf jedem Ergando-Server ist das Handbuch auch über MCP da: als Ressourcen ergando://handbook/de/<kapitel> und über das Werkzeug handbook.search.`,
    license: "Lizenz in der Praxis",
    licenseText: "Was die Functional Source License erlaubt: eigener Einsatz, Partner, Lehre, Hersteller, Hosting.",
    github: "Quellcode",
    githubText: "Das Repository auf GitHub, mit den Issues und dem Lizenztext.",
    chaptersIntro: "Alle Kapitel in der Reihenfolge des Handbuchs; dieselben Kapitel liegen auf jedem Ergando-Server als MCP-Ressourcen.",
  },
} as const;

function headingHtml(id: string, text: string, lang: Lang): string {
  return `<h2 id="${id}">${escapeHtml(text)}<a class="ha" href="#${id}" aria-label="${escapeHtml(UI[lang].anchor(text))}">#</a></h2>`;
}

/** The overview of the docs and the handbook's index */
function indexBody(page: DocPage, docs: readonly DocPage[]): { html: string; headings: Heading[]; sections: SectionText[]; toc: Heading[] } {
  const lang = page.lang;
  const w = WORDS[lang];
  const s = SECTION_WORDS[lang];
  const own = docs.filter((p) => p.lang === lang);
  // A card says in one sentence what its page holds; the whole description is the page's own
  const chapterCards = own.filter((p) => p.kind === "handbook").map((p) => card(p.title, firstSentence(p.description), p.url, p.url));
  if (page.kind === "handbook-index") {
    return {
      html: `<p>${escapeHtml(s.chaptersIntro)}</p>\n<div class="index-cards">\n${chapterCards.join("\n")}\n</div>`,
      headings: [],
      sections: [],
      toc: [],
    };
  }
  const reference = own.filter((p) => p.group === "reference").map((p) => card(p.navTitle, firstSentence(p.description), p.url, p.url));
  const project = docs
    .filter((p) => p.group === "project" && p.lang === "en")
    .map((p) =>
      lang === "en"
        ? card(p.navTitle, firstSentence(p.description), p.url, p.url)
        : card(
            p.kind === "changelog" ? WORDS.de.changelog : WORDS.de.skill,
            `${p.kind === "changelog" ? WORDS.de.changelogDescription : WORDS.de.skillDescription} (${UI.de.english})`,
            p.url,
            p.url,
            ' hreflang="en"',
          ),
    );
  project.push(card(s.license, s.licenseText, LEGAL[lang].license, LEGAL[lang].license));
  project.push(card(s.github, s.githubText, REPO, "github.com/JUNGHERZ/ergando"));
  const headings: Heading[] = [
    { level: 2, id: "handbook", text: w.handbook },
    { level: 2, id: "reference", text: w.reference },
    { level: 2, id: "project", text: w.project },
    { level: 2, id: "assistants", text: s.assistants },
  ];
  const html = [
    `<section>\n${headingHtml("handbook", w.handbook, lang)}\n<p>${escapeHtml(w.handbookLead(chapterCards.length))}</p>\n<div class="index-cards">\n${chapterCards.join("\n")}\n</div>\n</section>`,
    `<section>\n${headingHtml("reference", w.reference, lang)}\n<div class="index-cards">\n${reference.join("\n")}\n</div>\n</section>`,
    `<section>\n${headingHtml("project", w.project, lang)}\n<div class="index-cards">\n${project.join("\n")}\n</div>\n</section>`,
    `<section>\n${headingHtml("assistants", s.assistants, lang)}\n<p>${escapeHtml(s.assistantsText(lang))}</p>\n<p><a href="/llms.txt">llms.txt</a> · <a href="/llms-full.txt">llms-full.txt</a> · <a href="${page.mdUrl}">${escapeHtml(page.mdUrl)}</a></p>\n</section>`,
  ].join("\n");
  return {
    html,
    headings,
    sections: [{ id: "assistants", title: s.assistants, text: s.assistantsText(lang) }],
    toc: headings,
  };
}

// ---------- Markdown for assistants ----------

/** A page as Markdown: the document itself, its links as full addresses on the site */
function markdownTwin(root: string, docs: readonly DocPage[], page: DocPage): string {
  const rewrite = (href: string): string => absoluteLink(root, docs, page.source ?? "", href) ?? href;
  if (page.kind === "overview" || page.kind === "handbook-index") return indexMarkdown(page, docs);
  let text: string;
  if (page.kind === "skill") text = readFileSync(join(root, page.source!), "utf8");
  else text = [`# ${page.title}`, page.lead, page.body].filter(Boolean).join("\n\n");
  return `${rewriteMarkdownLinks(stripComments(text).replace(/\n{3,}/g, "\n\n"), rewrite).trim()}\n`;
}

function indexMarkdown(page: DocPage, docs: readonly DocPage[]): string {
  const lang = page.lang;
  const w = WORDS[lang];
  const own = docs.filter((p) => p.lang === lang);
  const line = (p: DocPage, title = p.navTitle): string => `- [${title}](${SITE}${p.mdUrl}): ${p.description}`;
  const chapters = own.filter((p) => p.kind === "handbook").map((p) => line(p, p.title));
  if (page.kind === "handbook-index") return `# ${page.title}\n\n${page.lead}\n\n${chapters.join("\n")}\n`;
  const s = SECTION_WORDS[lang];
  const project = docs.filter((p) => p.group === "project" && p.lang === "en").map((p) => line(p, lang === "en" ? p.navTitle : p.kind === "changelog" ? w.changelog : w.skill));
  return [
    `# ${page.headTitle}`,
    page.lead,
    `## ${w.handbook}`,
    chapters.join("\n"),
    `## ${w.reference}`,
    own
      .filter((p) => p.group === "reference")
      .map((p) => line(p))
      .join("\n"),
    `## ${w.project}`,
    [...project, `- [${s.license}](${SITE}${LEGAL[lang].license}): ${s.licenseText}`, `- [${s.github}](${REPO}): ${s.githubText}`].join("\n"),
    `## ${s.assistants}`,
    s.assistantsText(lang),
  ].join("\n\n") + "\n";
}

function llmsTxt(docs: readonly DocPage[], version: string, operations: number, chapters: number): string {
  const entry = (p: DocPage, title = p.navTitle): string => `- [${title}](${SITE}${p.mdUrl}): ${firstSentence(p.description)}`;
  const en = docs.filter((p) => p.lang === "en");
  const de = docs.filter((p) => p.lang === "de");
  return [
    "# Ergando",
    `> Ergando runs AI agents on your own server: mail, webhooks, Notion databases, files and schedules come in, and agents file, forward, ask or escalate, each in its own sandbox, bound by policy and written to the audit log. MCP-first and self-hosted, a lean alternative to n8n for the "source → a few actions" class of tasks. Fair Source under the Functional Source License (FSL-1.1-ALv2): free for own use, each version becomes Apache 2.0 two years after its release. Version ${version}, ${operations} operations, ${chapters} handbook chapters.`,
    `Every operation is a REST route, an MCP tool and a CLI command from one catalog; the web UI uses the same API. The handbook explains how to work with Ergando, the reference how it works inside. Each link below is the Markdown version of a page; the HTML page is the same address without ".md" and with a trailing slash. The docs exist in English and German; the changelog and the skill only in English. Source code: ${REPO}`,
    "## Docs",
    [entry(en.find((p) => p.kind === "overview")!, "Docs overview"), entry(en.find((p) => p.kind === "handbook-index")!, "Handbook index")].join("\n"),
    "## Handbook",
    en
      .filter((p) => p.kind === "handbook")
      .map((p) => entry(p, p.title))
      .join("\n"),
    "## Reference",
    en
      .filter((p) => p.kind === "reference")
      .map((p) => entry(p))
      .join("\n"),
    "## API",
    en
      .filter((p) => p.kind === "api")
      .map((p) => entry(p))
      .join("\n"),
    "## Project",
    [
      ...en.filter((p) => p.group === "project").map((p) => entry(p)),
      `- [License in practice](${SITE}${LEGAL.en.license}): What the Functional Source License (FSL-1.1-ALv2) allows for Ergando, in plain words: own use, partners, teaching, vendors, hosting.`,
      `- [License text](${LICENSE_MD}): The binding text of the Functional Source License, Version 1.1, Apache 2.0 future license.`,
    ].join("\n"),
    "## Deutsch",
    [
      entry(de.find((p) => p.kind === "overview")!, "Doku-Übersicht"),
      entry(de.find((p) => p.kind === "handbook-index")!, "Handbuch"),
      ...de.filter((p) => p.kind === "handbook").map((p) => entry(p, `Handbuch: ${p.title}`)),
      ...de.filter((p) => p.group === "reference").map((p) => entry(p)),
      `- [Lizenz in der Praxis](${SITE}${LEGAL.de.license}): Was die Functional Source License (FSL-1.1-ALv2) bei Ergando erlaubt, in einfachen Worten.`,
    ].join("\n"),
    "## Optional",
    [`- [llms-full.txt](${SITE}/llms-full.txt): All English docs in one file: handbook, reference, API and skill.`, `- [Sitemap](${SITE}/sitemap.xml): Every page of the website.`].join("\n"),
  ].join("\n\n") + "\n";
}

function llmsFull(root: string, docs: readonly DocPage[], version: string): string {
  const en = docs.filter((p) => p.lang === "en" && p.kind !== "overview" && p.kind !== "handbook-index" && p.kind !== "changelog");
  const order = (p: DocPage): number => (p.kind === "handbook" ? 0 : p.kind === "reference" ? 1 : p.kind === "api" ? 2 : 3);
  const parts = [...en]
    .sort((a, b) => order(a) - order(b))
    .map((p) => `<!-- ${SITE}${p.url} -->\n\n${markdownTwin(root, docs, p).replace(/^---\n[\s\S]*?\n---\n+/, "")}`);
  return [
    `# Ergando ${version}: all English docs`,
    `> The handbook, the technical reference, the API and the skill for assistants in one file, built from the repository (${REPO}) on every release. The changelog is at ${SITE}/docs/changelog.md, the German docs at ${SITE}/de/docs/. Ergando is Fair Source under the Functional Source License (FSL-1.1-ALv2).`,
    ...parts,
  ].join("\n\n");
}

// ---------- Reading built pages ----------

export interface PageMeta {
  title: string;
  h1: string;
  description: string;
  canonical: string | null;
  alternates: { lang: string; href: string }[];
  noindex: boolean;
}

const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? m[1]! : null;
};

const unescape = (text: string): string =>
  text.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? _m);

/** Title, description, canonical address and language partners of a page, read from its head */
export function pageMeta(html: string): PageMeta {
  const headPart = html.slice(0, html.indexOf("</head>") >= 0 ? html.indexOf("</head>") : html.length);
  const links = headPart.match(/<link\s[^>]*>/g) ?? [];
  const metas = headPart.match(/<meta\s[^>]*>/g) ?? [];
  const canonical = links.find((l) => attr(l, "rel") === "canonical");
  const description = metas.find((m) => attr(m, "name") === "description");
  const robots = metas.find((m) => attr(m, "name") === "robots");
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html);
  return {
    title: unescape(/<title>([\s\S]*?)<\/title>/.exec(headPart)?.[1]?.trim() ?? ""),
    h1: h1 ? unescape(h1[1]!.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()) : "",
    description: description ? unescape(attr(description, "content") ?? "") : "",
    canonical: canonical ? attr(canonical, "href") : null,
    alternates: links
      .filter((l) => attr(l, "rel") === "alternate" && attr(l, "hreflang") !== null)
      .map((l) => ({ lang: attr(l, "hreflang")!, href: attr(l, "href") ?? "" })),
    noindex: robots ? /noindex/.test(attr(robots, "content") ?? "") : false,
  };
}
