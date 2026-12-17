// The website: built from the repository as it is into a temporary folder, then read the way a
// browser, a crawler and an assistant read it. Every internal link and anchor holds, every page has its title,
// description, canonical address and language partner, the sitemap and llms.txt name every page, nothing is loaded
// from another origin, each head sets the theme before the first paint, and the counts come from the sources.

import { strict as assert } from "node:assert";
import test, { after } from "node:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { OPERATIONS } from "../api/operations.js";
import { HANDBOOK_ORDER } from "../core/handbook.js";
import { parseMarkdown } from "../core/markdown.js";
import { buildSite, pageMeta, type BuildResult } from "../site/build.js";
import { resolveLink, SITE } from "../site/docs.js";
import { THEME_SCRIPT } from "../site/layout.js";
import { escapeHtml, renderPieces } from "../site/render.js";
import { darkSvg, UnknownColorError } from "../site/svg.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const OUT = mkdtempSync(join(tmpdir(), "ergando-site-"));
after(() => rmSync(OUT, { recursive: true, force: true }));

let built: BuildResult | null = null;
const site = (): BuildResult => (built ??= buildSite({ root: ROOT, out: join(OUT, "_site") }));
const out = (): string => (site(), join(OUT, "_site"));

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}
const htmlFiles = (): string[] => walk(out()).filter((f) => f.endsWith(".html"));
const read = (file: string): string => readFileSync(file, "utf8");
const urlPath = (file: string): string => `/${relative(out(), file).split(sep).join("/")}`.replace(/index\.html$/, "");

const unescape = (text: string): string =>
  text.replace(/&(amp|lt|gt|quot|#39);/g, (m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? m);

const idCache = new Map<string, Set<string>>();
function idsOf(file: string): Set<string> {
  let ids = idCache.get(file);
  if (!ids) {
    ids = new Set([...read(file).matchAll(/\sid="([^"]*)"/g)].map((m) => unescape(m[1]!)));
    idCache.set(file, ids);
  }
  return ids;
}

/** The file an address on the site leads to, or null for an address on another origin */
function target(fromFile: string, href: string): { file: string; hash: string } | null {
  const base = `${SITE}${urlPath(fromFile)}`;
  const url = new URL(href, base);
  if (url.origin !== SITE) return null;
  let path = decodeURIComponent(url.pathname);
  if (path.endsWith("/")) path += "index.html";
  return { file: join(out(), path), hash: url.hash ? decodeURIComponent(url.hash.slice(1)) : "" };
}

test("Website: alle Seiten gebaut, die Doku in beiden Sprachen, dazu die Seiten von Hand", () => {
  const { pages, docs } = site();
  const paths = new Set(pages.map((p) => p.path));
  for (const path of ["/", "/de/", "/imprint/", "/de/impressum/", "/privacy/", "/de/datenschutz/", "/license/", "/de/lizenz/", "/docs/", "/de/docs/", "/docs/handbook/", "/de/docs/handbook/", "/docs/api/", "/de/docs/api/", "/docs/changelog/", "/docs/skill/"]) {
    assert.ok(paths.has(path), `${path} fehlt`);
  }
  for (const id of HANDBOOK_ORDER) {
    assert.ok(paths.has(`/docs/handbook/${id}/`), `Kapitel ${id} fehlt`);
    assert.ok(paths.has(`/de/docs/handbook/${id}/`), `Kapitel ${id} fehlt auf Deutsch`);
  }
  for (const topic of ["architecture", "concepts", "runtime", "operations", "configuration", "secrets", "mcp", "ui", "remote-cli"]) {
    assert.ok(paths.has(`/docs/${topic}/`), `/docs/${topic}/ fehlt`);
    assert.ok(paths.has(`/de/docs/${topic}/`), `/de/docs/${topic}/ fehlt`);
  }
  assert.equal(docs.length, pages.filter((p) => p.generated).length);
  assert.equal(docs.filter((d) => d.lang === "en").length, HANDBOOK_ORDER.length + 14);
  assert.equal(docs.filter((d) => d.lang === "de").length, HANDBOOK_ORDER.length + 12);
  assert.ok(existsSync(join(out(), "404.html")));
  assert.equal(read(join(out(), "CNAME")).trim(), "ergando.dev");
  assert.match(read(join(out(), "robots.txt")), /^Sitemap: https:\/\/ergando\.dev\/sitemap\.xml$/m);
});

test("Website: jeder interne Link und jeder Anker führt zu etwas, die Suche auch", () => {
  const broken: string[] = [];
  for (const file of htmlFiles()) {
    const html = read(file);
    const refs = [
      ...[...html.matchAll(/\s(?:href|src|data-search)="([^"]*)"/g)].map((m) => unescape(m[1]!)),
      ...[...html.matchAll(/\ssrcset="([^"]*)"/g)].flatMap((m) => unescape(m[1]!).split(",").map((s) => s.trim().split(/\s+/)[0]!)),
      ...[...html.matchAll(/<meta\s+property="og:(?:image|url)"\s+content="([^"]*)"/g)].map((m) => unescape(m[1]!)),
    ];
    for (const href of refs) {
      if (/^(?:mailto|tel):/.test(href)) continue;
      const t = target(file, href);
      if (!t) continue;
      if (!existsSync(t.file)) {
        broken.push(`${urlPath(file)}: ${href} (keine Datei)`);
        continue;
      }
      if (t.hash && t.file.endsWith(".html") && !idsOf(t.file).has(t.hash)) broken.push(`${urlPath(file)}: ${href} (kein Anker)`);
    }
  }
  for (const index of ["search-index.json", "de/search-index.json"]) {
    const entries = JSON.parse(read(join(out(), index))) as { url: string; title: string; page: string; group: string; level: number; text: string }[];
    assert.ok(entries.length > 100, `${index}: ${entries.length} Einträge`);
    for (const e of entries) {
      assert.ok(e.title && e.page && e.group && (e.level === 1 || e.level === 2), `${index}: ${JSON.stringify(e).slice(0, 120)}`);
      const t = target(join(out(), "index.html"), e.url)!;
      if (!existsSync(t.file) || (t.hash && !idsOf(t.file).has(t.hash))) broken.push(`${index}: ${e.url}`);
    }
  }
  assert.deepEqual(broken, []);
});

test("Website: jede Seite mit Titel, Beschreibung, kanonischer Adresse und ihrem Gegenstück in der anderen Sprache", () => {
  const { pages } = site();
  const metas = new Map(pages.map((p) => [p.path, pageMeta(read(join(out(), p.file)))]));
  const titles = new Set<string>();
  for (const page of pages) {
    const meta = metas.get(page.path)!;
    assert.ok(meta.title.length > 3, `${page.path}: Titel`);
    assert.ok(!titles.has(meta.title), `${page.path}: der Titel „${meta.title}“ ist doppelt`);
    titles.add(meta.title);
    assert.ok(meta.description.length >= 50 && meta.description.length <= 320, `${page.path}: Beschreibung mit ${meta.description.length} Zeichen`);
    assert.equal(meta.canonical, `${SITE}${page.path}`, `${page.path}: kanonische Adresse`);
    const englishOnly = page.path === "/docs/changelog/" || page.path === "/docs/skill/";
    if (englishOnly) {
      assert.deepEqual(meta.alternates, [], `${page.path} gibt es nur auf Englisch`);
      continue;
    }
    const by = Object.fromEntries(meta.alternates.map((a) => [a.lang, a.href]));
    assert.deepEqual(Object.keys(by).sort(), ["de", "en", "x-default"], `${page.path}: hreflang`);
    assert.equal(by[page.path.startsWith("/de/") ? "de" : "en"], meta.canonical, `${page.path}: hreflang nennt die Seite selbst`);
    assert.equal(by["x-default"], by.en, `${page.path}: x-default ist die englische Seite`);
    const partner = (page.path.startsWith("/de/") ? by.en : by.de)!.slice(SITE.length);
    const back = metas.get(partner);
    assert.ok(back, `${page.path}: das Gegenstück ${partner} fehlt`);
    assert.deepEqual(
      Object.fromEntries(back.alternates.map((a) => [a.lang, a.href])),
      by,
      `${page.path} und ${partner} verweisen gegenseitig aufeinander`,
    );
  }
  // The page for missing addresses is not to be indexed
  assert.match(read(join(out(), "404.html")), /<meta name="robots" content="noindex/);
});

test("Website: sitemap.xml nennt jede Seite, llms.txt jede Doku-Seite, und jede Seite der Doku gibt es als Markdown", () => {
  const { pages, docs } = site();
  const sitemap = read(join(out(), "sitemap.xml"));
  const locs = [...sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => unescape(m[1]!));
  assert.deepEqual([...locs].sort(), pages.map((p) => `${SITE}${p.path}`).sort());
  assert.ok(!sitemap.includes("404"), "404 gehört nicht in die Sitemap");
  for (const m of sitemap.matchAll(/<lastmod>([^<]*)<\/lastmod>/g)) assert.ok(!Number.isNaN(Date.parse(m[1]!)), `lastmod ${m[1]}`);
  assert.match(sitemap, /<xhtml:link rel="alternate" hreflang="de" href="https:\/\/ergando\.dev\/de\/lizenz\/"\/>/);

  const llms = read(join(out(), "llms.txt"));
  assert.match(llms, /^# Ergando\n\n> .*Functional Source License \(FSL-1\.1-ALv2\)/);
  for (const page of docs) {
    assert.ok(llms.includes(`(${SITE}${page.mdUrl})`), `llms.txt nennt ${page.mdUrl} nicht`);
    const md = read(join(out(), page.mdUrl));
    assert.match(md, page.kind === "skill" ? /^---\nname: ergando\n/ : /^# \S/, `${page.mdUrl} ist Markdown`);
    const prose = md.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    assert.ok(!/\{#[a-z0-9-]+\}/.test(prose), `${page.mdUrl}: Abschnitts-Ids gehören nicht ins Markdown`);
    assert.ok(!/<!--/.test(prose), `${page.mdUrl}: keine Kommentare`);
    assert.ok(!/\]\((?!https?:|mailto:)[^)]*\)/.test(prose), `${page.mdUrl}: Links sind volle Adressen`);
    // "Copy as Markdown" is a plain link to the twin, so it works without JS
    assert.ok(read(join(out(), page.url, "index.html")).includes(`<a class="pill" href="${page.mdUrl}" type="text/markdown" data-copy-md`), `${page.url}: Als Markdown kopieren`);
  }
  for (const path of ["/license/", "/de/lizenz/"]) assert.ok(llms.includes(`(${SITE}${path})`), `llms.txt nennt ${path}`);
  const full = read(join(out(), "llms-full.txt"));
  for (const page of docs.filter((d) => d.lang === "en" && (d.kind === "handbook" || d.kind === "reference" || d.kind === "api" || d.kind === "skill"))) {
    assert.ok(full.includes(`<!-- ${SITE}${page.url} -->`), `llms-full.txt enthält ${page.url}`);
  }
});

test("Website: nichts wird von einem anderen Ursprung geladen", () => {
  const foreign: string[] = [];
  for (const file of htmlFiles()) {
    const html = read(file);
    const loads = [
      ...[...html.matchAll(/<(?:script|img|source|iframe|video|audio|embed)\s[^>]*\ssrcs?(?:et)?="([^"]*)"/g)].map((m) => m[1]!),
      ...[...html.matchAll(/<link\s[^>]*>/g)].filter((m) => /\srel="(?:stylesheet|preload|modulepreload|icon|apple-touch-icon|manifest|prefetch|preconnect|dns-prefetch)"/.test(m[0])).map((m) => /\shref="([^"]*)"/.exec(m[0])?.[1] ?? ""),
      ...[...html.matchAll(/url\(\s*["']?([^"')]+)/g)].map((m) => m[1]!),
      ...[...html.matchAll(/@import\s+["']([^"']+)/g)].map((m) => m[1]!),
    ];
    for (const href of loads) if (/^(?:[a-z]+:)?\/\//i.test(href) && !href.startsWith(`${SITE}/`)) foreign.push(`${urlPath(file)}: ${href}`);
    assert.ok(!/<script\s[^>]*src="(?!\/assets\/)/.test(html), `${urlPath(file)}: Skripte nur von hier`);
  }
  const css = read(join(out(), "assets", "site.css"));
  for (const m of css.matchAll(/url\(\s*["']?([^"')]+)/g)) if (!m[1]!.startsWith("/assets/") && !m[1]!.startsWith("data:")) foreign.push(`site.css: ${m[1]}`);
  assert.ok(!/@import/.test(css), "site.css lädt nichts nach");
  const js = read(join(out(), "assets", "site.js"));
  assert.ok(!/https?:\/\//.test(js), "site.js nennt keine fremde Adresse");
  assert.deepEqual(foreign, []);
});

test("Website: jede Seite setzt das Farbschema im <head>, vor dem ersten Bild, und erlaubt beide Schemata", () => {
  for (const file of htmlFiles()) {
    const html = read(file);
    const headPart = html.slice(0, html.indexOf("</head>"));
    const at = headPart.indexOf(THEME_SCRIPT);
    assert.ok(at > 0, `${urlPath(file)}: das Skript für das Farbschema fehlt im <head>`);
    assert.ok(at < headPart.indexOf('<link rel="stylesheet"'), `${urlPath(file)}: das Farbschema kommt vor dem Stylesheet`);
    assert.ok(headPart.includes('<meta name="color-scheme" content="light dark">'), `${urlPath(file)}: color-scheme`);
    assert.match(html, /<html lang="(?:en|de)">/, `${urlPath(file)}: Sprache`);
    // Without JS the switch is hidden; with it, it names what it does
    if (html.includes("data-theme-toggle")) assert.match(html, /data-theme-toggle aria-label="(?:Switch to dark mode|Zu dunkel wechseln)"/, `${urlPath(file)}: Schalter`);
  }
});

test("Website: JSON-LD auf jeder Seite lesbar, mit den passenden Typen", () => {
  const { pages, version } = site();
  for (const page of pages) {
    const html = read(join(out(), page.file));
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
    // The imprint and the privacy statement need none; every other page has its own
    if (!/^\/(?:de\/)?(?:imprint|impressum|privacy|datenschutz)\/$/.test(page.path)) assert.ok(blocks.length >= 1, `${page.path}: JSON-LD`);
    const types = blocks.flatMap((b) => ((b["@graph"] as Record<string, unknown>[] | undefined) ?? [b]).map((n) => n["@type"] as string));
    for (const b of blocks) assert.equal(b["@context"], "https://schema.org", `${page.path}: @context`);
    if (page.path === "/" || page.path === "/de/") {
      assert.ok(types.includes("SoftwareApplication") && types.includes("Organization"), `${page.path}: ${types.join(", ")}`);
      const app = blocks.flatMap((b) => (b["@graph"] as Record<string, unknown>[]) ?? [b]).find((n) => n["@type"] === "SoftwareApplication")!;
      assert.equal(app.softwareVersion, version);
      assert.equal(app.license, "https://github.com/JUNGHERZ/ergando/blob/main/LICENSE.md");
    } else if (page.path === "/license/" || page.path === "/de/lizenz/") {
      const faq = blocks.flatMap((b) => (b["@graph"] as Record<string, unknown>[]) ?? [b]).find((n) => n["@type"] === "FAQPage")!;
      const questions = faq.mainEntity as { "@type": string; name: string; acceptedAnswer: { text: string } }[];
      assert.equal(questions.length, 7, `${page.path}: sieben Fragen`);
      for (const q of questions) assert.ok(q["@type"] === "Question" && q.name && q.acceptedAnswer.text, `${page.path}: ${q.name}`);
    } else if (page.generated) {
      assert.ok(types.includes("TechArticle") || types.includes("CollectionPage"), `${page.path}: ${types.join(", ")}`);
      assert.ok(types.includes("BreadcrumbList"), `${page.path}: BreadcrumbList`);
    }
  }
});

test("Website: dieselben Kapitel und Abschnitte des Handbuchs in beiden Sprachen, mit den Ankern aus dem Markdown", () => {
  const { docs } = site();
  const chapters = (lang: "en" | "de") => docs.filter((d) => d.lang === lang && d.kind === "handbook");
  assert.deepEqual(
    chapters("en").map((c) => c.key),
    chapters("de").map((c) => c.key),
  );
  assert.deepEqual(
    chapters("en").map((c) => c.key),
    HANDBOOK_ORDER.map((id) => `handbook/${id}`),
  );
  for (const en of chapters("en")) {
    const de = chapters("de").find((c) => c.key === en.key)!;
    assert.deepEqual(de.sectionIds, en.sectionIds, `${en.key}: Abschnitte`);
    for (const page of [en, de]) {
      const html = read(join(out(), page.url, "index.html"));
      const h2 = [...html.matchAll(/<h2 id="([^"]*)">/g)].map((m) => m[1]!);
      assert.deepEqual(h2, page.sectionIds, `${page.url}: die Abschnitte als Anker`);
    }
  }
  // The API page has a card with an anchor per operation of the catalog, in both languages
  for (const path of ["docs/api/index.html", "de/docs/api/index.html"]) {
    const html = read(join(out(), path));
    for (const op of OPERATIONS) assert.ok(html.includes(`<div class="op" id="${op.name}">`), `${path}: ${op.name}`);
  }
});

test("Website: Zahlen und Version auf den Seiten stammen aus den Quellen", () => {
  const { operations, chapters, version } = site();
  const pkg = JSON.parse(read(join(ROOT, "package.json"))) as { version: string };
  assert.equal(version, pkg.version);
  assert.equal(operations, OPERATIONS.length);
  assert.equal(chapters, HANDBOOK_ORDER.length);
  for (const path of ["index.html", "de/index.html"]) {
    const html = read(join(out(), path));
    assert.match(html, new RegExp(`<span data-fill="operations">${operations}</span>`), `${path}: Operationen`);
    assert.match(html, new RegExp(`<span data-fill="chapters">${chapters}</span>`), `${path}: Kapitel`);
  }
  const llms = read(join(out(), "llms.txt"));
  assert.ok(llms.includes(`Version ${version}, ${operations} operations, ${chapters} handbook chapters`));
});

test("Website: das Architekturbild gibt es hell und dunkel, jede Farbe hat ihr dunkles Gegenstück", () => {
  for (const name of ["ergando-architecture", "ergando-architektur"]) {
    const light = read(join(out(), "assets", "img", `${name}.svg`));
    const dark = read(join(out(), "assets", "img", `${name}-dark.svg`));
    assert.equal(light, read(join(ROOT, "docs", "assets", `${name}.svg`)));
    assert.notEqual(dark, light);
    assert.equal(dark.replace(/#[0-9A-F]{6}/gi, "#"), light.replace(/#[0-9A-F]{6}/gi, "#"), `${name}: nur die Farben ändern sich`);
    assert.ok(!/fill="#FFFFFF"/i.test(dark), `${name}: kein Weiß mehr`);
  }
  assert.throws(() => darkSvg('<svg><rect x="1" width="2" fill="#123456"/></svg>'), UnknownColorError);
  assert.throws(() => darkSvg('<svg><g style="fill:#ABCDEF"></g></svg>'), UnknownColorError);
});

test("Website: Markdown wird vollständig maskiert, fremde Schemata werden keine Links", () => {
  const rendered = renderPieces(parseMarkdown('Text <script>alert(1)</script> & "x"\n\n[click](javascript:alert(1)) [ok](https://example.org/a?b=1&c=2)\n\n```\n<b>bold</b>\n```'), {
    link: (href) => resolveLink(ROOT, [], "docs/X.md", href)?.href ?? null,
    headingId: (_l, t) => t,
    anchorLabel: (t) => t,
  });
  assert.ok(!rendered.html.includes("<script"), rendered.html);
  assert.ok(rendered.html.includes("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;x&quot;"), rendered.html);
  assert.ok(!rendered.html.includes("javascript:"), rendered.html);
  assert.ok(rendered.html.includes('<a href="https://example.org/a?b=1&amp;c=2">ok</a>'), rendered.html);
  assert.ok(rendered.html.includes("&lt;b&gt;bold&lt;/b&gt;"), rendered.html);
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  // Links between documents become pages of the site, links to code its file on GitHub
  const pages = site().docs;
  assert.equal(resolveLink(ROOT, pages, "docs/handbook/en/agents.md", "runs.md#waiting")?.href, "/docs/handbook/runs/#waiting");
  assert.equal(resolveLink(ROOT, pages, "SKILL.md", "docs/RUNTIME.md")?.href, "/docs/runtime/");
  assert.equal(resolveLink(ROOT, pages, "docs/MCP.de.md", "RUNTIME.de.md#x")?.href, "/de/docs/runtime/#x");
  assert.equal(resolveLink(ROOT, pages, "docs/OPERATIONS.md", "../deploy/compose.split.yaml")?.href, "https://github.com/JUNGHERZ/ergando/blob/main/deploy/compose.split.yaml");
  assert.equal(resolveLink(ROOT, pages, "docs/OPERATIONS.md", "../src/")?.href, "https://github.com/JUNGHERZ/ergando/tree/main/src");
  assert.equal(resolveLink(ROOT, pages, "docs/OPERATIONS.md", "../../outside.md"), null);
});
