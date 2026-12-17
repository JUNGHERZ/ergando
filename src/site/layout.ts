// The frame of a docs page on the website: the dark top bar with
// search and the light/dark switch, the side bar with all pages, the page with breadcrumbs, "Copy as Markdown" and
// "Edit on GitHub", the list "On this page" and the foot. The head carries what search engines and assistants read:
// title, description, canonical address, the partner in the other language, Open Graph, and JSON-LD.

import { escapeHtml, type Heading } from "./render.js";
import { LICENSE_MD, prefix, REPO, SITE, WORDS, type DocPage, type Lang } from "./docs.js";

/**
 * Sets the chosen theme before the first paint, so nothing flashes; without a choice the system's setting applies.
 * Every page of the site carries exactly this line in its head (a test checks it), the hand-written ones too.
 */
export const THEME_SCRIPT =
  '<script>(function(d){d.classList.add("js");try{var t=localStorage.getItem("ergando-theme");if(t==="light"||t==="dark")d.setAttribute("data-theme",t)}catch(e){}})(document.documentElement)</script>';

export const OG_IMAGE = `${SITE}/assets/og-image.png`;

/** The brand's mark: three hexagons on the tile */
export const LOGO = (size: number): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 96 96" aria-hidden="true"><rect width="96" height="96" rx="22" fill="#1A3D4E"/><polygon points="32.41,19 45.83,26.75 45.83,42.25 32.41,50 18.99,42.25 18.99,26.75" fill="#FFFFFF"/><polygon points="63.59,19 77.01,26.75 77.01,42.25 63.59,50 50.17,42.25 50.17,26.75" fill="#F5A623"/><polygon points="48,46 61.42,53.75 61.42,69.25 48,77 34.58,69.25 34.58,53.75" fill="#FFFFFF"/></svg>`;
const ICON = {
  moon: '<svg class="i-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>',
  sun: '<svg class="i-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"/></svg>',
  github:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.1-1.3-.3-2.5-1-3.5.3-1.2.3-2.4 0-3.5 0 0-1 0-3 1.5-2.6-.5-5.4-.5-8 0C6 2 5 2 5 2c-.3 1.2-.3 2.4 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.4.5-.7 1-.9 1.7-.2.6-.2 1.2-.1 1.8v4"/><path d="M9 18c-4.5 2-5-2-7-2"/></svg>',
  menu: '<svg class="i-open" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg><svg class="i-close" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
};

export const UI = {
  en: {
    skip: "Skip to content",
    home: "Ergando, home",
    docsNav: "Docs",
    search: "Search the docs",
    searchResults: "Results",
    nothing: "Nothing found",
    dark: "Switch to dark mode",
    light: "Switch to light mode",
    open: "Open the menu",
    close: "Close the menu",
    other: "Deutsch",
    otherShort: "DE",
    otherLang: "de",
    api: "API",
    changelog: "Changelog",
    copy: "Copy as Markdown",
    copied: "Copied",
    copyFailed: "Could not copy",
    edit: "Edit on GitHub",
    updated: "Updated",
    version: "version",
    onThisPage: "On this page",
    anchor: (t: string) => `Link to ${t}`,
    previous: "Previous",
    next: "Next",
    pager: "Pages",
    breadcrumb: "Breadcrumb",
    assistant: "For your assistant",
    resource: "This chapter is also an MCP resource of every Ergando server:",
    asMarkdown: "This page as Markdown:",
    allDocs: "All docs in one file:",
    builtFrom: (src: string) => `Built from <code>${escapeHtml(src)}</code> on every release`,
    builtFromRepo: "Built from the repository on every release",
    imprint: "Imprint",
    privacy: "Privacy",
    license: "License",
    footLinks: "Site",
    english: "",
    date: (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Berlin" }),
  },
  de: {
    skip: "Zum Inhalt springen",
    home: "Ergando, zur Startseite",
    docsNav: "Doku",
    search: "Doku durchsuchen",
    searchResults: "Treffer",
    nothing: "Nichts gefunden",
    dark: "Zu dunkel wechseln",
    light: "Zu hell wechseln",
    open: "Menü öffnen",
    close: "Menü schließen",
    other: "English",
    otherShort: "EN",
    otherLang: "en",
    api: "API",
    changelog: "Changelog",
    copy: "Als Markdown kopieren",
    copied: "Kopiert",
    copyFailed: "Kopieren ging nicht",
    edit: "Auf GitHub bearbeiten",
    updated: "Aktualisiert am",
    version: "Version",
    onThisPage: "Auf dieser Seite",
    anchor: (t: string) => `Link zu ${t}`,
    previous: "Zurück",
    next: "Weiter",
    pager: "Seiten",
    breadcrumb: "Brotkrumen",
    assistant: "Für deinen Assistenten",
    resource: "Dieses Kapitel ist auch eine MCP-Ressource jedes Ergando-Servers:",
    asMarkdown: "Diese Seite als Markdown:",
    allDocs: "Die ganze Doku in einer Datei (Englisch):",
    builtFrom: (src: string) => `Bei jedem Release aus <code>${escapeHtml(src)}</code> gebaut`,
    builtFromRepo: "Bei jedem Release aus dem Repository gebaut",
    imprint: "Impressum",
    privacy: "Datenschutz",
    license: "Lizenz",
    footLinks: "Website",
    english: "Englisch",
    date: (iso: string) => new Date(iso).toLocaleDateString("de-DE", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Berlin" }),
  },
} as const;

export const LEGAL: Record<Lang, { imprint: string; privacy: string; license: string }> = {
  en: { imprint: "/imprint/", privacy: "/privacy/", license: "/license/" },
  de: { imprint: "/de/impressum/", privacy: "/de/datenschutz/", license: "/de/lizenz/" },
};

export interface HeadInput {
  lang: Lang;
  title: string;
  description: string;
  /** The page's path on the site */
  path: string;
  /** The page's partner: path in the other language, or null */
  partner: string | null;
  /** The Markdown twin's path, if there is one */
  markdown?: string;
  ogType?: string;
  jsonLd: object;
}

/** <head> of a generated page */
export function head(h: HeadInput): string {
  const url = `${SITE}${h.path}`;
  const en = h.lang === "en" ? h.path : h.partner;
  const de = h.lang === "de" ? h.path : h.partner;
  const alternates =
    h.partner !== null
      ? [
          `<link rel="alternate" hreflang="en" href="${SITE}${en}">`,
          `<link rel="alternate" hreflang="de" href="${SITE}${de}">`,
          `<link rel="alternate" hreflang="x-default" href="${SITE}${en}">`,
        ]
      : [];
  const json = JSON.stringify(h.jsonLd, null, 2).replace(/</g, "\\u003c");
  return [
    "<!doctype html>",
    `<html lang="${h.lang}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    THEME_SCRIPT,
    `<title>${escapeHtml(h.title)}</title>`,
    `<meta name="description" content="${escapeHtml(h.description)}">`,
    `<link rel="canonical" href="${url}">`,
    ...alternates,
    ...(h.markdown ? [`<link rel="alternate" type="text/markdown" href="${h.markdown}">`] : []),
    '<link rel="alternate" type="text/plain" title="llms.txt" href="/llms.txt">',
    '<meta name="theme-color" content="#0E2530">',
    '<link rel="icon" href="/favicon.ico" sizes="32x32">',
    '<link rel="icon" href="/assets/img/ergando-favicon.svg" type="image/svg+xml">',
    '<link rel="apple-touch-icon" href="/assets/img/apple-touch-icon.png">',
    '<link rel="preload" href="/assets/fonts/inter-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin>',
    '<link rel="preload" href="/assets/fonts/inter-latin-600-normal.woff2" as="font" type="font/woff2" crossorigin>',
    '<link rel="preload" href="/assets/fonts/sora-latin-600-normal.woff2" as="font" type="font/woff2" crossorigin>',
    '<link rel="stylesheet" href="/assets/site.css">',
    '<script src="/assets/site.js" defer></script>',
    `<meta property="og:type" content="${h.ogType ?? "article"}">`,
    '<meta property="og:site_name" content="Ergando">',
    `<meta property="og:locale" content="${h.lang === "en" ? "en_US" : "de_DE"}">`,
    ...(h.partner !== null ? [`<meta property="og:locale:alternate" content="${h.lang === "en" ? "de_DE" : "en_US"}">`] : []),
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:title" content="${escapeHtml(h.title)}">`,
    `<meta property="og:description" content="${escapeHtml(h.description)}">`,
    `<meta property="og:image" content="${OG_IMAGE}">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${escapeHtml(h.title)}">`,
    `<meta name="twitter:description" content="${escapeHtml(h.description)}">`,
    `<meta name="twitter:image" content="${OG_IMAGE}">`,
    `<script type="application/ld+json">\n${json}\n</script>`,
    "</head>",
  ].join("\n");
}

export interface Crumb {
  name: string;
  path: string;
}

export function breadcrumbLd(crumbs: readonly Crumb[]): object {
  return {
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({ "@type": "ListItem", position: i + 1, name: c.name, item: `${SITE}${c.path}` })),
  };
}

function searchBox(lang: Lang, id: string): string {
  const t = UI[lang];
  const index = `${prefix(lang)}/search-index.json`;
  return `<div class="docs-search" role="search" id="${id}" data-search="${index}" data-empty="${escapeHtml(t.nothing)}">
<label class="search-box">${ICON.search}<span class="sr-only">${escapeHtml(t.search)}</span><input type="search" placeholder="${escapeHtml(t.search)}" autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${id}-list"><kbd aria-hidden="true">/</kbd></label>
<ul class="search-results" id="${id}-list" role="listbox" aria-label="${escapeHtml(t.searchResults)}" hidden></ul>
</div>`;
}

export interface SideEntry {
  group: string;
  items: { title: string; url: string; note?: string; hreflang?: string }[];
}

function sideList(entries: readonly SideEntry[], current: string, cls: string): string {
  return entries
    .map(
      (g) =>
        `<p class="${cls}">${escapeHtml(g.group)}</p>\n<ul class="side-list">\n${g.items
          .map(
            (i) =>
              `<li><a href="${i.url}"${i.hreflang ? ` hreflang="${i.hreflang}"` : ""}${i.url === current ? ' aria-current="page"' : ""}>${escapeHtml(i.title)}${i.note ? ` <span class="lang-note">${escapeHtml(i.note)}</span>` : ""}</a></li>`,
          )
          .join("\n")}\n</ul>`,
    )
    .join("\n");
}

export interface FrameInput {
  lang: Lang;
  /** The page's path, for the side bar's mark */
  path: string;
  /** Where "Deutsch"/"English" leads: the partner, or the other language's docs */
  otherPath: string;
  side: readonly SideEntry[];
}

/** The top bar of the docs pages */
export function docsHeader(f: FrameInput): string {
  const t = UI[f.lang];
  const p = prefix(f.lang);
  const w = WORDS[f.lang];
  return `<a class="skip" href="#main">${escapeHtml(t.skip)}</a>
<header class="docs-head dark">
<nav class="docs-nav" aria-label="${escapeHtml(t.docsNav)}">
<a class="brand" href="${p}/" aria-label="${escapeHtml(t.home)}">${LOGO(34)}<span class="wordmark">ergando</span></a>
<a class="badge-docs" href="${p}/docs/">${escapeHtml(w.docs)}</a>
${searchBox(f.lang, "search-top")}
<div class="docs-links">
<a class="dl-section" href="${p}/docs/handbook/">${escapeHtml(w.handbook)}</a>
<a class="dl-section" href="${p}/docs/#reference">${escapeHtml(w.reference)}</a>
<a class="dl-section" href="${p}/docs/api/">${escapeHtml(t.api)}</a>
<a class="dl-section" href="/docs/changelog/"${f.lang === "de" ? ' hreflang="en"' : ""}>${escapeHtml(t.changelog)}</a>
<button type="button" class="theme-toggle" data-theme-toggle aria-label="${t.dark}" title="${t.dark}" data-label-dark="${t.dark}" data-label-light="${t.light}">${ICON.moon}${ICON.sun}</button>
<a class="lang" href="${f.otherPath}" hreflang="${t.otherLang}" lang="${t.otherLang}" aria-label="${t.other}"><span class="lang-long">${t.other}</span><span class="lang-short">${t.otherShort}</span></a>
<a class="nav-gh" href="${REPO}">${ICON.github}<span class="gh-text">GitHub</span></a>
<details class="menu">
<summary aria-label="${t.open}" data-label-open="${t.open}" data-label-close="${t.close}">${ICON.menu}</summary>
<div class="menu-panel">
${searchBox(f.lang, "search-menu")}
${sideList(f.side, f.path, "menu-group")}
<hr>
<a href="${p}/docs/">${escapeHtml(w.docs)}</a>
<a href="${REPO}">GitHub</a>
<a href="${f.otherPath}" hreflang="${t.otherLang}" lang="${t.otherLang}">${t.other}</a>
</div>
</details>
</div>
</nav>
</header>`;
}

export function docsSidebar(f: FrameInput): string {
  return `<nav class="docs-side" aria-label="${escapeHtml(UI[f.lang].docsNav)}">\n${sideList(f.side, f.path, "side-group")}\n</nav>`;
}

export function docsFooter(lang: Lang, source: string | null): string {
  const t = UI[lang];
  const legal = LEGAL[lang];
  return `<footer class="docs-foot dark">
<div class="docs-foot-in">
<span>${source ? t.builtFrom(source) : escapeHtml(t.builtFromRepo)}</span>
<nav class="docs-foot-links" aria-label="${escapeHtml(t.footLinks)}"><a href="${legal.imprint}">${t.imprint}</a><a href="${legal.privacy}">${t.privacy}</a><a href="${legal.license}">${t.license}</a><a href="/llms.txt">llms.txt</a><a href="/sitemap.xml">Sitemap</a></nav>
</div>
</footer>`;
}

export function tocList(headings: readonly Heading[]): string {
  return headings.map((h) => `<li><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`).join("\n");
}

export interface PageInput {
  page: DocPage;
  frame: FrameInput;
  crumbs: readonly Crumb[];
  /** The lead under the heading, as HTML */
  leadHtml: string;
  bodyHtml: string;
  toc: readonly Heading[];
  /** When the source last changed (ISO), for "Updated …" */
  updated: string | null;
  version: string;
  pager: { previous: { title: string; url: string } | null; next: { title: string; url: string } | null } | null;
  /** The head, built by the caller */
  headHtml: string;
}

/** A whole docs page */
export function docsPage(i: PageInput): string {
  const { page } = i;
  const t = UI[page.lang];
  const crumbs = i.crumbs
    .map((c, n) => (n === i.crumbs.length - 1 ? `<li aria-current="page">${escapeHtml(c.name)}</li>` : `<li><a href="${c.path}">${escapeHtml(c.name)}</a></li>`))
    .join("");
  const meta = [i.updated ? `${t.updated} ${escapeHtml(t.date(i.updated))}` : "", `${t.version} ${escapeHtml(i.version)}`].filter(Boolean).join(" · ");
  const edit = page.source ? `<a class="pill" href="${REPO}/edit/main/${page.source}">${escapeHtml(t.edit)}</a>\n` : "";
  const toc = i.toc.length
    ? `<details class="toc-inline"><summary>${escapeHtml(t.onThisPage)}</summary><ul class="toc">\n${tocList(i.toc)}\n</ul></details>\n`
    : "";
  const pager = i.pager
    ? `<nav class="pager" aria-label="${escapeHtml(t.pager)}">${
        i.pager.previous ? `<a class="pg-prev" href="${i.pager.previous.url}"><span class="pg-label">${t.previous}</span><span class="pg-title">← ${escapeHtml(i.pager.previous.title)}</span></a>` : ""
      }${i.pager.next ? `<a class="pg-next" href="${i.pager.next.url}"><span class="pg-label">${t.next}</span><span class="pg-title">${escapeHtml(i.pager.next.title)} →</span></a>` : ""}</nav>`
    : "";
  const assistant =
    page.kind === "handbook"
      ? `<p>${escapeHtml(t.resource)}</p>\n<code>ergando://handbook/${page.lang}/${escapeHtml(page.key.slice("handbook/".length))}</code>`
      : `<p>${escapeHtml(t.asMarkdown)} <a href="${page.mdUrl}">${escapeHtml(page.mdUrl)}</a></p>`;
  return `${i.headHtml}
<body class="docs-body">
${docsHeader(i.frame)}
<div class="docs-grid">
${docsSidebar(i.frame)}
<main id="main" class="docs-main">
<nav class="crumbs" aria-label="${escapeHtml(t.breadcrumb)}"><ol>${crumbs}</ol></nav>
<h1 class="doc-title">${escapeHtml(page.title)}</h1>
${i.leadHtml ? `<p class="doc-lead">${i.leadHtml}</p>\n` : ""}<div class="doc-actions">
<a class="pill" href="${page.mdUrl}" type="text/markdown" data-copy-md data-copied="${escapeHtml(t.copied)}" data-copy-failed="${escapeHtml(t.copyFailed)}">${ICON.copy}${escapeHtml(t.copy)}</a>
${edit}<span class="doc-meta">${meta}</span>
<span class="copy-state" role="status" aria-live="polite"></span>
</div>
${toc}<div class="prose">
${i.bodyHtml}
</div>
${pager}
</main>
<aside class="docs-toc" aria-label="${escapeHtml(t.onThisPage)}">
${i.toc.length ? `<p class="side-group toc-title">${escapeHtml(t.onThisPage)}</p>\n<ul class="toc">\n${tocList(i.toc)}\n</ul>\n` : ""}<div class="assist">
<p class="assist-title">${escapeHtml(t.assistant)}</p>
${assistant}
<p>${escapeHtml(t.allDocs)} <a href="/llms-full.txt">llms-full.txt</a></p>
</div>
</aside>
</div>
${docsFooter(page.lang, page.source)}
</body>
</html>
`;
}

export { LICENSE_MD };
