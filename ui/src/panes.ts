// Panes: GlassKit's split surface (.glass-split__pane)
// side by side below the page's head, each with a head over a line and a body; and
// the tile of a thing, its icon on a tint of its kind's colour.

import { define, html } from "hybrids";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { locale, t } from "./i18n/index.js";

export type Tone = "k1" | "k2" | "k3" | "k4" | "k5";

/** A source kind's colour: mailbox blue, webhook teal, schedule violet, demo mailbox orange, manual runs pink */
export function kindTone(kind: string): Tone {
  switch (kind) {
    case "webhook":
      return "k2";
    case "cron":
      return "k3";
    case "fake":
      return "k4";
    case "manual":
      return "k5";
    // Five tones for six kinds: Notion shares the demo mailbox's, which a working setup rarely has
    case "notion":
      return "k4";
    default:
      return "k1";
  }
}

/** An icon on its tile; with a slot, for a list row's leading place */
export function tile(svg: unknown, tone: Tone, slot = "") {
  return slot
    ? html`<span class="${`e-ico e-ico--${tone}`}" slot="${slot}" aria-hidden="true">${svg}</span>`
    : html`<span class="${`e-ico e-ico--${tone}`}" aria-hidden="true">${svg}</span>`;
}

/** One pane: its head over a line (none for null), its body below (a list without the body's padding), and a foot that stays at its bottom (a pager) */
export function pane(head: unknown, body: unknown, opts: { list?: boolean; label?: string; cls?: string; foot?: unknown } = {}) {
  return html`<section class="${`glass-split__pane e-pane${opts.list ? " e-pane--list" : ""} ${opts.cls ?? ""}`}" aria-label="${opts.label ?? ""}">
    ${head === null ? "" : html`<header class="glass-split__head e-pane-head">${head}</header>`}
    <div class="${opts.list ? "glass-split__body e-pane-list" : "glass-split__body e-pane-body"}">${body}</div>
    ${opts.foot ? html`<footer class="glass-split__foot e-pane-foot">${opts.foot}</footer>` : ""}
  </section>`;
}

// ---------- The line about a thing in the head of its pane ----------
// A skill bundle's description (up to 1024 characters), an agent's, a vault's, a webhook's: a row of its own
// below the head's first row, over the head's whole width (also under the actions) rather than a narrow column
// beside them, two lines at most; "Show more" shows the rest, and only where there is more (ergando.css,
// .e-pane-head > ah-about).

/** The lines the text shows while folded; ergando.css clamps .e-about-text to as many */
const FOLDED_LINES = 2;
let abouts = 0;

interface AboutHost extends HTMLElement {
  /** The text; another one starts folded */
  text: string;
  /** Whether all of it shows */
  open: boolean;
  /** Whether it needs more lines than it shows folded, at the width it has now: only then the button shows */
  more: boolean;
  /** The UI's language: the button's words follow it */
  locale: string;
  /** The text's id, which the button names as what it opens and closes */
  uid: string;
}

/** Whether the text needs more than the folded lines: after each render, on every change of its size and of the language */
function measure(host: AboutHost): void {
  const text = host.querySelector<HTMLElement>(".e-about-text");
  // Not laid out (the list's page on a phone shows instead): what it knew stays until it shows again
  if (!text || text.clientWidth === 0) return;
  const line = parseFloat(getComputedStyle(text).lineHeight);
  if (!(line > 0)) return;
  // Folded or open, scrollHeight is the height of the whole text
  const more = text.scrollHeight > Math.ceil(line * FOLDED_LINES) + 1;
  if (host.more !== more) host.more = more;
  // Where all of it fits now, it starts folded again once it no longer does
  if (!more && host.open) host.open = false;
}

define<AboutHost>({
  tag: "ah-about",
  text: {
    value: "",
    observe: (host, value, last) => {
      if (last !== undefined && value !== last) host.open = false;
    },
  },
  open: false,
  more: {
    value: false,
    connect: (host) => {
      // A wider or narrower pane, and the page that shows again on a phone. Measured in the next frame: the button
      // that comes or goes resizes the host once more, which the observer may not report in the same round
      let frame = 0;
      const observer = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => measure(host));
      });
      observer.observe(host);
      return () => {
        cancelAnimationFrame(frame);
        observer.disconnect();
      };
    },
  },
  locale: {
    value: "",
    connect: (host) => {
      const update = (): void => {
        host.locale = locale();
      };
      update();
      window.addEventListener("locale-changed", update);
      return () => window.removeEventListener("locale-changed", update);
    },
  },
  uid: { value: () => `e-about-${++abouts}` },
  render: {
    value: (host) =>
      html`<p class="${host.open ? "e-about-text e-about-text--open" : "e-about-text"}" id="${host.uid}">${host.text}</p>
        ${host.more
          ? html`<button
              class="e-more"
              type="button"
              aria-expanded="${host.open ? "true" : "false"}"
              aria-controls="${host.uid}"
              data-locale="${host.locale}"
              onclick=${(h: AboutHost) => {
                h.open = !h.open;
              }}
              >${host.open ? t("common.show_less") : t("common.show_more")}</button
            >`
          : ""}`,
    observe: (host) => measure(host),
  },
});

/** The line about a thing as the last part of its pane's head (see ah-about above); none without a text */
export function about(text: string | undefined) {
  return text ? html`<ah-about text="${text}"></ah-about>` : "";
}

// ---------- The phone's pages: a detail is a page of its own ----------
// Below 900px a view with a list shows the list, or the thing opened from it with a way back, in turn; wider the
// panes stand side by side. A view keeps `paged` (opened on a phone) and sets data-page on its panes.

/** What the phone shows: the list, or the opened thing (also when there is nothing to list, for its empty state) */
export function phonePage(host: { paged: boolean }, items: number): "list" | "detail" {
  return items === 0 || host.paged ? "detail" : "list";
}

/** A click on an entry of the list pane opens its page on a phone; put on the panes */
export function openOnPhone(host: HTMLElement & { paged: boolean }, e: Event): void {
  const target = e.target as Element | null;
  if (target?.closest?.(".e-pane--list glk-list-item")) host.paged = true;
}

/**
 * The way back from the opened thing to the list, first in its head; shown on a phone only. `back` replaces the
 * plain way back where the page holds something to end first (a new source not created yet).
 */
export function backToList<H extends HTMLElement & { paged: boolean }>(label: string, back?: (h: H) => void) {
  return tip(
    label,
    html`<glk-button
      slot="trigger"
      class="e-phone-only"
      aria-label="${label}"
      variant="tertiary"
      size="sm icon"
      onclick=${(h: H) => {
        if (back) back(h);
        else h.paged = false;
      }}
      >${icon.left()}</glk-button
    >`,
  );
}

/** Where the phone's pages turn (ergando.css: data-page counts below 901px) */
const PHONE = "(max-width: 900px)";

/**
 * The focus when a phone page turns: the list or the page it held is gone from view, and
 * the focus with it. Opened, it goes to the page's heading (it names what opened); back on the list, to the entry
 * that was open, else to the list's first control. The `observe` of a view's `paged`; wider nothing turns.
 */
export function pageFocus(host: HTMLElement, paged: boolean, last: boolean | undefined): void {
  if (last === undefined || paged === last || !window.matchMedia(PHONE).matches) return;
  // After the render that turned the page, and after GlassKit's elements laid themselves out; a sheet or dialog
  // that turned it ("Next", "Discard") gives the focus back to its opener as it goes, so the page waits for it
  requestAnimationFrame(() => afterDialogs(host, () => focusPage(host)));
}

/** Runs `then` once the sheets and dialogs of the view that are closing are gone (glk-closed), at the latest after a second */
function afterDialogs(host: HTMLElement, then: () => void): void {
  const closing = Array.from(host.querySelectorAll<HTMLElement>("glk-sheet, glk-modal")).filter(
    (el) => !el.hasAttribute("open") && Boolean(el.shadowRoot?.querySelector("dialog")?.open),
  );
  let left = closing.length;
  if (left === 0) {
    then();
    return;
  }
  let done = false;
  const go = (): void => {
    if (done) return;
    done = true;
    then();
  };
  for (const el of closing) el.addEventListener("glk-closed", () => --left === 0 && go(), { once: true });
  setTimeout(go, 1000);
}

/**
 * The focus onto what the next render shows, once the view's closing sheets and dialogs are gone: after a
 * decision or an answer its buttons go with the state they belonged to, and the focus would fall to the page.
 * `pick` finds the element then; a heading takes the focus only when given it (tabindex -1). Where the keyboard
 * went on outside the view meanwhile, it stays.
 */
export function focusLater(host: HTMLElement, pick: () => HTMLElement | null | undefined): void {
  requestAnimationFrame(() =>
    requestAnimationFrame(() =>
      afterDialogs(host, () => {
        const active = document.activeElement;
        if (active && active !== document.body && !host.contains(active)) return;
        const el = pick();
        if (!el) return;
        if (/^h[1-6]$/.test(el.localName)) el.tabIndex = -1;
        el.focus();
      }),
    ),
  );
}

/** The focus onto the page the phone shows now: an opened page's heading, else the entry that was open */
function focusPage(host: HTMLElement): void {
  const panes = host.querySelector(".e-panes");
  if (!panes) return;
  // Nothing to list shows the opened page's place even on the way back (its empty state with its action)
  if (panes.getAttribute("data-page") === "detail") {
    const page = panes.querySelector<HTMLElement>(":scope > .e-pane:not(.e-pane--list)");
    const heading = page?.querySelector<HTMLElement>(".e-pane-name, .e-pane-title");
    if (heading) {
      // A heading takes the focus only when given it (tabindex -1): the keyboard does not stop at it otherwise
      heading.tabIndex = -1;
      heading.focus();
    } else page?.querySelector<HTMLElement>("glk-button")?.focus();
    return;
  }
  const list = panes.querySelector<HTMLElement>(":scope > .e-pane--list");
  const entry = list?.querySelector<HTMLElement>("glk-list-item[selected], glk-tree-item[selected]");
  if (entry) entry.focus();
  else list?.querySelector<HTMLElement>("glk-button, glk-list-item, glk-tree-item")?.focus();
}

/**
 * An error inside a modal sheet or dialog: while a modal is open the rest of the page is inert,
 * and a screen reader does not hear the toast; an alert inside the sheet it hears. "" shows nothing.
 */
export function sheetError(message: string) {
  return message ? html`<glk-status class="e-sheet-error" tone="error" size="sm" role="alert">${message}</glk-status>` : "";
}

/** Filter chips with their counts over a list (GlassKit's interactive badges) */
export function chips<H extends HTMLElement, V extends string>(
  label: string,
  value: V,
  options: Array<{ value: V; label: string; count?: number }>,
  pick: (h: H, v: V) => void,
) {
  return html`<div class="e-chips" role="group" aria-label="${label}">
    ${options.map(
      (o) => html`<glk-badge interactive selected="${o.value === value}" onglk-click=${(h: H) => pick(h, o.value)}
        >${o.label}${o.count ? html`<span class="e-chip-count">${o.count}</span>` : ""}</glk-badge
      >`,
    )}
  </div>`;
}

/** The group chips over a list of sources, MCP servers, vaults or memory stores: only with more than one group; "" shows every group */
export function groupChips<H extends HTMLElement>(
  groups: ReadonlyArray<{ id: string; name: string }>,
  items: ReadonlyArray<{ group?: string }>,
  value: string,
  pick: (h: H, group: string) => void,
) {
  if (groups.length < 2) return "";
  const count = (id: string) => items.filter((x) => (x.group ?? "default") === id).length;
  return html`<div class="e-pane-chips">
    ${chips<H, string>(t("groups.label"), value, [{ value: "", label: t("groups.all"), count: items.length }, ...groups.map((g) => ({ value: g.id, label: g.name, count: count(g.id) }))], pick)}
  </div>`;
}

/** The group of a saved MCP server, vault or memory store: only with more than one group; another choice moves it at once (groups.move) */
export function groupMove<H extends HTMLElement>(groups: ReadonlyArray<{ id: string; name: string }>, current: string | undefined, move: (h: H, group: string) => void) {
  if (groups.length < 2) return "";
  return html`<div class="e-field">
    <glk-select label="${t("groups.label")}" value="${current ?? "default"}" onglk-change=${(h: H, e: CustomEvent<{ value: string }>) => move(h, e.detail.value)}>
      ${groups.map((g) => html`<option value="${g.id}">${g.name}</option>`)}
    </glk-select>
    <span class="e-hint">${t("groups.thing_hint")}</span>
  </div>`;
}

/** Whether a thing lies in the group the chips chose ("" is every group) */
export function inGroup(value: string): (x: { group?: string }) => boolean {
  return (x) => value === "" || (x.group ?? "default") === value;
}

/** A part of a form: its title over a line, its fields below */
export function section(title: string, body: unknown) {
  return html`<section class="e-sec">
    <h3 class="e-sec-title">${title}</h3>
    ${body}
  </section>`;
}
