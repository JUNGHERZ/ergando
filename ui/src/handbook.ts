// The handbook in the web UI. The "?" in the head of each place opens the chapter for that place
// and tab in a sheet at the end, scrolled to its section, without leaving the place (ah-handbook-sheet); a link to
// another chapter opens that one in the same sheet, and "Open in the handbook" leads to the handbook's own page
// (ah-handbook-page): the search and the chapters on the left, the chapter on the right, on a phone one after the
// other. Chapters come from handbook.list, handbook.get and handbook.search in the UI's language; one that exists
// only in the other language comes in that one and says so. The Markdown is read by ui/src/markdown.ts and built
// here from Hybrids templates, whose values are text: nothing of a chapter ever goes through innerHTML.

import { define, html } from "hybrids";
import { api, type HandbookChapter, type HandbookChapterInfo, type HandbookHit } from "./api.js";
import { icon } from "./icons.js";
import { backToList, openOnPhone, pane, phonePage } from "./panes.js";
import { toast } from "./toast.js";
import { locale, t } from "./i18n/index.js";
import { chapterLink, inlineText, markdownText, parseMarkdown, snippet, type Align, type Block, type Inline } from "./markdown.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The address of a chapter (and section) as a link holds it: opened in a new tab, the frame shows it on the page */
export function chapterHref(chapter: string, section = ""): string {
  return `?place=handbook&chapter=${encodeURIComponent(chapter)}${section ? `&section=${encodeURIComponent(section)}` : ""}`;
}

/** The tile of a chapter: the icon of its place where it has one */
const CHAPTER_ICONS: Record<string, keyof typeof icon> = {
  "getting-started": "play",
  overview: "home",
  agents: "agents",
  runs: "runs",
  sources: "mail",
  skills: "file",
  vault: "lock",
  memory: "book",
  sandbox: "box",
  connections: "plug",
  "remote-cli": "term",
  "claude-code": "cpu",
  concepts: "list",
  assistant: "spark",
};

function chapterTile(id: string, slot = "") {
  const svg = icon[CHAPTER_ICONS[id] ?? "book"]();
  return slot
    ? html`<span class="e-ico e-hb-ico" slot="${slot}" aria-hidden="true">${svg}</span>`
    : html`<span class="e-ico e-hb-ico" aria-hidden="true">${svg}</span>`;
}

/** A chapter in a language other than the UI's says which: "Bisher nur auf Englisch" */
function otherLanguage(lang: string): string {
  if (lang === locale()) return "";
  let name = lang;
  try {
    name = new Intl.DisplayNames([locale()], { type: "language" }).of(lang) ?? lang;
  } catch {
    // the code it is
  }
  return t("hb.other_lang", { lang: name });
}

// ---------- A chapter as Hybrids templates ----------

interface Prose<H extends HTMLElement> {
  doc: HandbookChapter;
  /** The id of a section's heading in the page: the sheet and the page each have their own */
  anchor: (section: string) => string;
  /** A link to a chapter (and section) was chosen */
  follow: (host: H, chapter: string, section: string) => void;
  /** Shown after the chapter's first paragraph (the page's contents) */
  afterLead?: unknown;
}

const parsed = new WeakMap<HandbookChapter, Block[]>();

/** The chapter's blocks without its title (the sheet and the pane show it), read once per loaded chapter */
function blocksOf(doc: HandbookChapter): Block[] {
  let blocks = parsed.get(doc);
  if (!blocks) {
    blocks = parseMarkdown(doc.markdown);
    if (blocks[0]?.t === "heading" && blocks[0].level === 1) blocks = blocks.slice(1);
    parsed.set(doc, blocks);
  }
  return blocks;
}

/** A plain click on a link opens it here; with a modifier key (a new tab, a window) the browser takes it */
function plainClick(e: Event): boolean {
  const m = e as MouseEvent;
  return !(m.button > 0 || m.metaKey || m.ctrlKey || m.shiftKey || m.altKey);
}

function inline<H extends HTMLElement>(nodes: readonly Inline[], o: Prose<H>): unknown[] {
  return nodes.map((n) => {
    switch (n.t) {
      case "text":
        return n.v;
      case "code":
        return html`<code>${n.v}</code>`;
      case "strong":
        return html`<strong>${inline(n.c, o)}</strong>`;
      case "em":
        return html`<em>${inline(n.c, o)}</em>`;
      case "link": {
        // Only a link between chapters leads somewhere; any other address stays its text
        const to = chapterLink(n.href, o.doc.id);
        if (!to) return inline(n.c, o);
        return html`<a
          class="e-hb-link"
          href="${chapterHref(to.chapter, to.section)}"
          data-to="${to.section ? `${to.chapter}#${to.section}` : to.chapter}"
          onclick=${(h: H, e: Event) => {
            if (!plainClick(e)) return;
            e.preventDefault();
            o.follow(h, to.chapter, to.section);
          }}
          >${inline(n.c, o)}</a
        >`;
      }
    }
  });
}

const alignClass = (a: Align | undefined): string => (a === "right" ? "glass-table__num" : a === "center" ? "e-hb-center" : "");

/**
 * GlassKit's table as everywhere in the UI. Where it is too narrow for its columns each row becomes a card: two
 * columns hold out to 380px, three (an operation with its CLI command) to 560px, more to 680px; so in the sheet a
 * table of two columns stays a table, on a phone every one is cards. A cell's content is one piece (a card lays out
 * its children side by side).
 */
function table<H extends HTMLElement>(b: Extract<Block, { t: "table" }>, o: Prose<H>) {
  const below = b.head.length <= 2 ? "380px" : b.head.length === 3 ? "560px" : "680px";
  return html`<glk-table class="e-hb-table" list-below="${below}">
    <table>
      <thead>
        <tr>
          ${b.head.map((c, k) => html`<th class="${alignClass(b.align[k])}">${inline(c, o)}</th>`)}
        </tr>
      </thead>
      <tbody>
        ${b.rows.map((r) => html`<tr>${r.map((c, k) => html`<td class="${alignClass(b.align[k])}"><span class="e-hb-cell">${inline(c, o)}</span></td>`)}</tr>`)}
      </tbody>
    </table>
  </glk-table>`;
}

/** A fenced block in glk-code, with its copy button in the UI's language; a shell's commands are "Terminal" */
function code(b: Extract<Block, { t: "code" }>) {
  const lang = b.lang.toLowerCase();
  const caption = /^(bash|sh|shell|zsh|console)$/.test(lang) ? t("hb.terminal") : lang ? lang.toUpperCase() : "";
  return html`<glk-code class="e-hb-code" caption="${caption}" copy copy-label="${t("hb.copy")}" copied-label="${t("hb.copied")}" language="${lang}" text="${b.text}"></glk-code>`;
}

function list<H extends HTMLElement>(b: Extract<Block, { t: "list" }>, o: Prose<H>) {
  // A tight list holds its paragraphs as plain lines, a loose one as paragraphs
  const items = b.items.map((item) => html`<li>${item.map((x) => block(x, o, b.tight))}</li>`);
  return b.ordered ? html`<ol start="${b.start}">${items}</ol>` : html`<ul>${items}</ul>`;
}

/** A block inside the chapter; `##` stands for a section and goes through section(), deeper headings one level down */
function block<H extends HTMLElement>(b: Block, o: Prose<H>, tight = false): unknown {
  switch (b.t) {
    case "heading":
      return b.level <= 2 ? html`<h3>${inline(b.c, o)}</h3>` : b.level === 3 ? html`<h4>${inline(b.c, o)}</h4>` : html`<h5>${inline(b.c, o)}</h5>`;
    case "paragraph":
      return tight ? inline(b.c, o) : html`<p>${inline(b.c, o)}</p>`;
    case "list":
      return list(b, o);
    case "table":
      return table(b, o);
    case "code":
      return code(b);
    case "quote":
      return html`<blockquote>${b.c.map((x) => block(x, o))}</blockquote>`;
    case "rule":
      return html`<hr />`;
  }
}

/**
 * The chapter as it reads: its first paragraph as the lead, then the sections. Every `##` heading carries its
 * section's id (from `sections`, in their order), so the sheet and the page scroll to it and links point at it.
 */
export function chapterBody<H extends HTMLElement>(o: Prose<H>) {
  const blocks = blocksOf(o.doc);
  let n = 0;
  let lead = true;
  const parts = blocks.map((b) => {
    if (b.t === "heading" && b.level === 2) {
      lead = false;
      const title = inlineText(b.c).trim();
      const at = o.doc.sections[n];
      const s = at && at.title === title ? at : (o.doc.sections.find((x) => x.title === title) ?? at);
      n++;
      return s
        ? html`<h3 class="e-hb-section" id="${o.anchor(s.id)}" data-section="${s.id}" tabindex="-1">${inline(b.c, o)}</h3>`
        : html`<h3>${inline(b.c, o)}</h3>`;
    }
    if (lead && b.t === "paragraph") {
      lead = false;
      return html`<p class="e-hb-lead">${inline(b.c, o)}</p>${o.afterLead ?? ""}`;
    }
    return block(b, o);
  });
  return html`<article class="glass-prose e-hb-prose" lang="${o.doc.lang}" data-chapter="${o.doc.id}" tabindex="-1">${parts}</article>`;
}

// ---------- Scrolling to a section ----------

const nextFrame = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

/** The box that scrolls around an element: a sheet's body, a pane's body, or none (the window) */
function scroller(el: Element): HTMLElement | null {
  let node: Element | null = el;
  for (let guard = 0; node && guard < 60; guard++) {
    const up: Element | null = node.assignedSlot ?? node.parentElement ?? ((node.parentNode as ShadowRoot | null)?.host ?? null);
    if (!up) return null;
    const y = getComputedStyle(up).overflowY;
    if ((y === "auto" || y === "scroll") && up.scrollHeight > up.clientHeight) return up as HTMLElement;
    node = up;
  }
  return null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Two frames, or a moment where none come (a tab in the background) */
function settled(): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const go = (): void => {
      if (!done) resolve();
      done = true;
    };
    requestAnimationFrame(() => requestAnimationFrame(go));
    setTimeout(go, 80);
  });
}

/**
 * Once the chapter is drawn: its section at the top of what scrolls, or the chapter's start (on a phone the window's).
 * The tables and code blocks above it take their size first; if one still grows (a table turning into cards), the
 * section is put back once, unless the reader has started to scroll. With `focus` (a link was followed, the link is
 * gone) the keyboard and a screen reader go on at the section, or at the chapter.
 */
async function reveal(host: HTMLElement, anchor: string, chapter: string, opts: { window?: boolean; focus?: boolean } = {}): Promise<void> {
  let article: HTMLElement | null = null;
  for (let k = 0; k < 60 && !article; k++) {
    article = host.querySelector<HTMLElement>(`article.e-hb-prose[data-chapter="${CSS.escape(chapter)}"]`);
    if (!article) await nextFrame();
  }
  if (!article) return;
  await settled();
  const heading = anchor ? host.querySelector<HTMLElement>(`#${CSS.escape(anchor)}`) : null;
  if (!heading) {
    const box = scroller(article);
    if (box) box.scrollTop = 0;
    else if (opts.window) globalThis.scrollTo({ top: 0 });
    if (opts.focus) article.focus({ preventScroll: true });
    return;
  }
  heading.scrollIntoView({ block: "start", inline: "nearest" });
  if (opts.focus) heading.focus({ preventScroll: true });
  const top = heading.getBoundingClientRect().top;
  let reading = false;
  const stop = (): void => {
    reading = true;
  };
  const events = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
  for (const ev of events) addEventListener(ev, stop, { passive: true, capture: true });
  await sleep(250);
  for (const ev of events) removeEventListener(ev, stop, { capture: true });
  if (!reading && heading.isConnected && Math.abs(heading.getBoundingClientRect().top - top) > 2) heading.scrollIntoView({ block: "start", inline: "nearest" });
}

/** The chosen chapter's entry in view in the list beside it, by scrolling the list alone (never the window) */
function showInList(host: HTMLElement, chapter: string): void {
  const item = host.querySelector(`glk-list-item.e-hb-chapter[data-chapter="${CSS.escape(chapter)}"]`);
  // On a phone the list is not shown beside the chapter
  if (!item || item.getClientRects().length === 0) return;
  const box = scroller(item);
  if (!box) return;
  const r = item.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - (b.height - r.height) / 2;
}

// ---------- The sheet: a chapter beside the place ----------

interface Visit {
  chapter: string;
  section: string;
  title: string;
}

export interface HandbookSheet extends HTMLElement {
  locale: string;
  open: boolean;
  /** The chapter shown and the section it was opened at */
  chapter: string;
  section: string;
  doc?: HandbookChapter;
  error: string;
  /** The chapters left by a link, the latest last: "back" returns to it */
  trail: Visit[];
  /** Opens the sheet at a chapter and section */
  show(chapter: string, section?: string): void;
}

/** Each host's latest load: an answer to an older one is dropped */
const loads = new WeakMap<HTMLElement, number>();
/** The UI's language a host's chapter was asked in (its own `lang` may be the other one, and still be the answer) */
const askedIn = new WeakMap<HTMLElement, string>();

/** The chapter for a sheet or the page, from what it holds when that is still it */
async function loadChapter(host: HTMLElement & { doc?: HandbookChapter; error: string }, chapter: string): Promise<HandbookChapter | null> {
  const mine = (loads.get(host) ?? 0) + 1;
  loads.set(host, mine);
  const lang = locale();
  if (host.doc && host.doc.id === chapter && askedIn.get(host) === lang) {
    host.error = "";
    return host.doc;
  }
  try {
    const { chapter: doc } = await api.handbookChapter(chapter, lang);
    if (loads.get(host) !== mine) return null;
    askedIn.set(host, lang);
    host.error = "";
    host.doc = doc;
    return doc;
  } catch (err) {
    if (loads.get(host) !== mine) return null;
    host.error = message(err);
    return null;
  }
}

const SHEET_ANCHOR = (section: string): string => `hb-sheet-${section}`;

/** The sheet at a chapter and section; the keyboard goes on there (the "?", a link, "back" are gone or behind it) */
async function sheetGo(host: HandbookSheet, chapter: string, section: string): Promise<void> {
  host.chapter = chapter;
  host.section = section;
  const doc = await loadChapter(host, chapter);
  if (doc && host.chapter === chapter) await reveal(host, section ? SHEET_ANCHOR(section) : "", chapter, { focus: true });
}

function sheetFollow(host: HandbookSheet, chapter: string, section: string): void {
  if (host.doc) host.trail = [...host.trail, { chapter: host.chapter, section: host.section, title: host.doc.title }];
  void sheetGo(host, chapter, section);
}

function sheetBody(host: HandbookSheet) {
  if (host.error) return html`<glk-status tone="warning">${host.error}</glk-status>`;
  const doc = host.doc;
  if (!doc || doc.id !== host.chapter) return html`<glk-status tone="info" size="sm">${t("hb.loading")}</glk-status>`;
  const note = otherLanguage(doc.lang);
  return html`${note ? html`<glk-status class="e-hb-note" tone="info" size="sm">${note}</glk-status>` : ""}${chapterBody<HandbookSheet>({
    doc,
    anchor: SHEET_ANCHOR,
    follow: sheetFollow,
  })}`;
}

export const HandbookSheetView = define<HandbookSheet>({
  tag: "ah-handbook-sheet",
  locale: {
    value: "",
    observe: (host, value, last) => {
      // Another language: the chapter shown comes again in it
      if (last === undefined || value === last || !host.open || !host.chapter) return;
      host.doc = undefined;
      void sheetGo(host, host.chapter, host.section);
    },
  },
  open: false,
  chapter: "",
  section: "",
  doc: undefined,
  error: "",
  trail: { value: [] as Visit[] },
  show: (host) => (chapter: string, section = "") => {
    host.trail = [];
    host.open = true;
    void sheetGo(host, chapter, section);
  },
  render: (host) => {
    const back = host.trail[host.trail.length - 1];
    return html`<glk-sheet
      class="e-hb-sheet"
      close-label="${t("common.close")}"
      placement="end"
      dismissible
      initial-focus="panel"
      title="${host.doc && host.doc.id === host.chapter ? host.doc.title : t("hb.title")}"
      open="${host.open}"
      data-chapter="${host.chapter}"
      onglk-close=${(h: HandbookSheet) => {
        h.open = false;
      }}
    >
      <span slot="eyebrow">${t("hb.title")}</span>
      ${sheetBody(host)}
      ${back
        ? html`<glk-button
            slot="actions"
            variant="tertiary"
            aria-label="${t("hb.back_to", { title: back.title })}"
            onclick=${(h: HandbookSheet) => {
              const to = h.trail[h.trail.length - 1];
              if (!to) return;
              h.trail = h.trail.slice(0, -1);
              void sheetGo(h, to.chapter, to.section);
            }}
            >${icon.left()} ${back.title}</glk-button
          >`
        : ""}
      <glk-button
        slot="actions"
        variant="secondary"
        disabled="${!host.chapter}"
        onclick=${(h: HandbookSheet) => {
          h.open = false;
          h.dispatchEvent(new CustomEvent("handbook-page", { bubbles: true, composed: true, detail: { chapter: h.chapter, section: h.section } }));
        }}
        >${icon.book()} ${t("hb.open_page")}</glk-button
      >
    </glk-sheet>`;
  },
});

// ---------- The page: every chapter, the search, one chapter beside them ----------

interface PageHost extends HTMLElement {
  locale: string;
  /** What the frame asks to open: "chapter#section|stamp" (from the sheet, a link, an address) */
  at: string;
  /** Opened from the list on a phone: the chapter is the page */
  paged: boolean;
  chapters: HandbookChapterInfo[];
  loaded: boolean;
  listError: string;
  /** The chapter shown and the section it was opened at */
  chapter: string;
  section: string;
  doc?: HandbookChapter;
  error: string;
  query: string;
  /** The hits of the search; null while there is none */
  hits: HandbookHit[] | null;
  /** Shows a chapter at a section; with `focus` the keyboard goes on there (a link was followed), else it stays in the list */
  open(chapter: string, section?: string, focus?: boolean): Promise<void>;
}

const PAGE_ANCHOR = (section: string): string => `hb-page-${section}`;

/** The search waits for a pause in typing */
const typing = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
const searches = new WeakMap<HTMLElement, number>();

async function loadList(host: PageHost): Promise<void> {
  try {
    const { chapters } = await api.handbook(locale());
    host.chapters = chapters;
    host.listError = "";
    host.dispatchEvent(new CustomEvent("place-count", { detail: chapters.length }));
    // Wide, a chapter always stands beside the list: the first one until another is chosen
    if (!host.chapter && chapters[0]) void host.open(chapters[0].id);
  } catch (err) {
    host.listError = message(err);
  } finally {
    host.loaded = true;
  }
}

/** On a phone the list gives way to the chapter it opens: the keyboard goes on in the chapter. Wide it stays in the list */
const listGoes = (): boolean => matchMedia("(max-width: 900px)").matches;

/** The words of a search, as the server splits them: for the snippet around the first */
const wordsOf = (query: string): string[] => query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);

async function search(host: PageHost): Promise<void> {
  const query = host.query.trim();
  if (wordsOf(query).length === 0) {
    host.hits = null;
    return;
  }
  const mine = (searches.get(host) ?? 0) + 1;
  searches.set(host, mine);
  try {
    const { hits } = await api.handbookSearch(query, locale());
    if (searches.get(host) === mine) host.hits = hits;
  } catch (err) {
    if (searches.get(host) === mine) toast(message(err), "error");
  }
}

function searchField(host: PageHost) {
  return html`<glk-search
    class="e-hb-search"
    label="${t("hb.search")}"
    placeholder="${t("hb.search")}"
    value="${host.query}"
    onglk-input=${(h: PageHost, e: CustomEvent<{ value: string }>) => {
      h.query = e.detail.value;
      clearTimeout(typing.get(h));
      typing.set(
        h,
        setTimeout(() => void search(h), 200),
      );
    }}
    onkeydown=${(h: PageHost, e: KeyboardEvent) => {
      // Enter opens the best hit
      const first = h.hits?.[0];
      if (e.key !== "Enter" || !first) return;
      h.paged = true;
      void h.open(first.chapter, first.section ?? "", listGoes());
    }}
  ></glk-search>`;
}

function listBody(host: PageHost) {
  const lang = locale();
  if (host.hits !== null) {
    if (host.hits.length === 0) return html`<p class="e-pad ah-muted">${t("hb.no_hits", { query: host.query.trim() })}</p>`;
    const words = wordsOf(host.query);
    return html`<glk-list bare header="${t("hb.hits", { count: host.hits.length })}" aria-label="${t("hb.hits", { count: host.hits.length })}">
      ${host.hits.map(
        (hit) => html`<glk-list-item
          interactive
          wrap
          class="e-hb-hit"
          data-to="${hit.section ? `${hit.chapter}#${hit.section}` : hit.chapter}"
          selected="${host.chapter === hit.chapter && host.section === (hit.section ?? "")}"
          title="${hit.section ? `${hit.chapter_title} · ${hit.section_title}` : hit.chapter_title}"
          subtitle="${snippet(markdownText(hit.text), words, 150)}"
          onclick=${(h: PageHost) => void h.open(hit.chapter, hit.section ?? "", listGoes())}
          >${chapterTile(hit.chapter, "leading")}</glk-list-item
        >`.key(`${hit.chapter}#${hit.section ?? ""}`),
      )}
    </glk-list>`;
  }
  if (host.listError) return html`<p class="e-pad"><glk-status tone="warning" size="sm">${t("hb.failed", { error: host.listError })}</glk-status></p>`;
  if (!host.loaded) return html`<p class="e-pad ah-muted">${t("hb.loading")}</p>`;
  return html`<glk-list bare aria-label="${t("hb.chapters")}">
    ${host.chapters.map(
      (c) => html`<glk-list-item
        interactive
        wrap
        class="e-hb-chapter"
        data-chapter="${c.id}"
        selected="${host.chapter === c.id}"
        title="${c.title}"
        subtitle="${c.summary}"
        onclick=${(h: PageHost) => void h.open(c.id, "", listGoes())}
        >${chapterTile(c.id, "leading")}${c.lang !== lang ? html`<glk-badge slot="title-trailing" size="sm">${c.lang.toUpperCase()}</glk-badge>` : ""}</glk-list-item
      >`.key(c.id),
    )}
  </glk-list>`;
}

/** The sections of the chapter as links, below its first paragraph */
function contents(host: PageHost, doc: HandbookChapter) {
  if (doc.sections.length < 2) return "";
  return html`<nav class="e-hb-toc" aria-label="${t("hb.contents")}">
    <span class="e-hb-toc-label">${t("hb.contents")}</span>
    ${doc.sections.map(
      (s) => html`<a
        class="e-hb-link"
        href="${chapterHref(doc.id, s.id)}"
        data-to="${`${doc.id}#${s.id}`}"
        onclick=${(h: PageHost, e: Event) => {
          if (!plainClick(e)) return;
          e.preventDefault();
          void h.open(doc.id, s.id, true);
        }}
        >${s.title}</a
      >`,
    )}
  </nav>`;
}

function detail(host: PageHost) {
  if (host.loaded && !host.listError && host.chapters.length === 0) {
    return pane(null, html`<glk-empty title="${t("hb.none")}" text="${t("hb.none_text")}">${icon.book()}</glk-empty>`, { label: t("hb.title") });
  }
  const doc = host.doc && host.doc.id === host.chapter ? host.doc : undefined;
  const note = doc ? otherLanguage(doc.lang) : "";
  const head = html`${backToList<PageHost>(t("common.back_list"))}${chapterTile(host.chapter)}
    <div class="e-pane-id">
      <h2 class="e-pane-title">${doc?.title ?? host.chapters.find((c) => c.id === host.chapter)?.title ?? t("hb.title")}</h2>
      ${note ? html`<span class="e-pane-sub">${note}</span>` : ""}
    </div>`;
  const body = host.error
    ? html`<glk-status tone="warning">${host.error}</glk-status>`
    : doc
      ? chapterBody<PageHost>({
          doc,
          anchor: PAGE_ANCHOR,
          follow: (h, chapter, section) => void h.open(chapter, section, true),
          afterLead: contents(host, doc),
        })
      : html`<glk-status tone="info" size="sm">${t("hb.loading")}</glk-status>`;
  return pane(head, body, { label: doc?.title ?? t("hb.title"), cls: "e-hb-detail" });
}

export const HandbookPageView = define<PageHost>({
  tag: "ah-handbook-page",
  locale: {
    value: "",
    observe: (host, value, last) => {
      // Another language: the list, the chapter and the hits come again in it
      if (last === undefined || value === last) return;
      void loadList(host);
      if (host.chapter) {
        host.doc = undefined;
        void host.open(host.chapter, host.section);
      }
      void search(host);
    },
  },
  at: {
    value: "",
    observe: (host, value, last) => {
      if (value === last || !value) return;
      const [target = ""] = value.split("|");
      const [chapter = "", section = ""] = target.split("#");
      if (!chapter) return;
      host.paged = true;
      // The chapter asked for, and in the list beside it (wide) its entry in view
      void host.open(chapter, section, true).then(() => showInList(host, chapter));
    },
  },
  paged: false,
  chapters: {
    value: [] as HandbookChapterInfo[],
    connect: (host) => {
      void loadList(host as PageHost);
    },
  },
  loaded: false,
  listError: "",
  chapter: "",
  section: "",
  doc: undefined,
  error: "",
  query: "",
  hits: { value: null as HandbookHit[] | null },
  open: (host) => async (chapter: string, section = "", focus = false) => {
    host.chapter = chapter;
    host.section = section;
    const doc = await loadChapter(host, chapter);
    if (doc && host.chapter === chapter) await reveal(host, section ? PAGE_ANCHOR(section) : "", chapter, { window: true, focus });
  },
  render: (host) => html`<div
    class="e-panes e-panes--two e-panes--handbook"
    data-locale="${host.locale}"
    data-page="${phonePage(host, host.loaded ? host.chapters.length : 1)}"
    onclick=${openOnPhone}
  >
    ${pane(searchField(host), listBody(host), { list: true, label: t("hb.chapters") })} ${detail(host)}
  </div>`,
});
