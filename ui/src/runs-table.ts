// The list of runs: its columns, which a
// device shows, hides and orders in the sheet "Columns" (kept in localStorage,
// not on the server: it is how the list looks, not data, so MCP has none of it);
// the summary row over all runs of the filter from runs.summary, each column with
// the smallest mark that carries its answer (a second header row);
// and the parts of the status distribution, each of which becomes a filter.

import { html } from "hybrids";
import { icon } from "./icons.js";
import { compact, dateTime, dec, num, pct, t, usd } from "./i18n/index.js";
import type { RunRow, RunsSummary } from "./api.js";
import type { MessageKey } from "./i18n/index.js";

export type ColKey = "nr" | "status" | "source" | "subject" | "start" | "duration" | "turns" | "tokens" | "cost" | "version" | "threads" | "cache";
/** All columns in their first order; the first one names the rows and always stays */
export const COLS: readonly ColKey[] = ["nr", "status", "source", "subject", "start", "duration", "turns", "tokens", "cost", "version", "threads", "cache"];
/**
 * Hidden until a device shows them: the threads and the cache share, and the version, so that the table
 * fits 1440 px without scrolling sideways
 */
const HIDDEN_FIRST: readonly ColKey[] = ["version", "threads", "cache"];
/** Beside an open run the table keeps these (number and agent, status, subject, duration, cost) */
const BESIDE_RUN: readonly ColKey[] = ["nr", "status", "subject", "duration", "cost"];
/** The columns that sort, and what runs.list sorts by for each */
export const SORTS: Partial<Record<ColKey, "start" | "duration" | "cost">> = { nr: "start", start: "start", duration: "duration", cost: "cost" };
const NUMERIC: ReadonlySet<ColKey> = new Set(["duration", "turns", "tokens", "cost", "threads", "cache"]);

export type Density = "compact" | "normal" | "high";
export interface ColPrefs {
  order: ColKey[];
  hidden: ColKey[];
  density: Density;
  pageSize: number;
}

const PREFS_KEY = "ergando.runs.columns";

export function defaultPrefs(): ColPrefs {
  return { order: [...COLS], hidden: [...HIDDEN_FIRST], density: "normal", pageSize: 50 };
}

/** The device's choice; anything unknown or missing falls back to the first order */
export function loadPrefs(): ColPrefs {
  const base = defaultPrefs();
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null") as Partial<ColPrefs> | null;
    if (!raw || typeof raw !== "object") return base;
    const known = (list: unknown): ColKey[] => (Array.isArray(list) ? list.filter((k): k is ColKey => COLS.includes(k as ColKey)) : []);
    const order = known(raw.order);
    // Columns a newer version brought in go after the column before them in the first order ("Threads" after
    // "Version"); one that is hidden at first stays hidden on a device that never saw it
    const fresh: ColKey[] = [];
    COLS.forEach((k, i) => {
      if (order.includes(k)) return;
      const before = COLS.slice(0, i).reverse().find((x) => order.includes(x));
      order.splice(before ? order.indexOf(before) + 1 : order.length, 0, k);
      fresh.push(k);
    });
    const first = order.indexOf("nr");
    if (first > 0) order.splice(first, 1), order.unshift("nr");
    return {
      order,
      hidden: [...new Set([...known(raw.hidden), ...fresh.filter((k) => HIDDEN_FIRST.includes(k))])].filter((k) => k !== "nr"),
      density: raw.density === "compact" || raw.density === "high" ? raw.density : "normal",
      pageSize: raw.pageSize === 25 || raw.pageSize === 100 ? raw.pageSize : 50,
    };
  } catch {
    return base;
  }
}

export function savePrefs(p: ColPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // a private window keeps the choice until the tab closes
  }
}

/** The columns the table shows: the device's, and beside an open run only those that still fit */
export function shownCols(p: ColPrefs, beside: boolean): ColKey[] {
  const visible = p.order.filter((k) => !p.hidden.includes(k));
  return beside ? visible.filter((k) => BESIDE_RUN.includes(k)) : visible;
}

export function colLabel(k: ColKey): string {
  return t(`runs.col_${k}` as MessageKey);
}

export const DENSITY_PADDING: Record<Density, string> = { compact: "5px 10px", normal: "9px 10px", high: "14px 10px" };

/** What a sortable list says while an entry is moved (a column, a trigger card), in the page's language (GlassKit speaks English by default) */
export function sortMessages() {
  type At = { label: string; position: number; size: number; container: string };
  return {
    roleDescription: t("runs.sort_role"),
    instructions: t("runs.sort_instructions"),
    pickedUp: ({ label, position, size }: At) => t("runs.sort_picked", { label, position, size }),
    moved: ({ position, size }: At) => t("runs.sort_moved", { position, size }),
    into: ({ container, position, size }: At) => t("runs.sort_into", { container, position, size }),
    onto: ({ container }: At) => t("runs.sort_onto", { container }),
    dropped: ({ label }: At) => t("runs.sort_dropped", { label }),
    cancelled: ({ label, position, size }: At) => t("runs.sort_cancelled", { label, position, size }),
  };
}

// ---------- Cells ----------

/**
 * How long a run took: an ended one from its start to its end, a running one "running". One that waits (for an
 * approval, an answer or a batch, or asleep) how long it ran until it began to wait, as its step says since when
 * ("0:51" beside "Waits for approval"), a queued one "–"
 */
export function duration(r: Pick<RunRow, "ts_start" | "ts_end"> & { status?: string; current?: RunRow["current"] }): string {
  if (r.ts_end) return span(Date.parse(r.ts_end) - Date.parse(r.ts_start));
  if (r.status === undefined || r.status === "running") return t("runs.still_running");
  const since = r.status === "queued" ? undefined : r.current?.since;
  return since ? span(Date.parse(since) - Date.parse(r.ts_start)) : "–";
}

/** A duration in milliseconds as the table shows it: 42 s, 4:12 min */
export function span(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "–";
  const s = Math.round(ms / 1000);
  if (s < 60) return t("runs.seconds", { s });
  if (s < 3600) return t("runs.minutes", { m: Math.floor(s / 60), s: String(s % 60).padStart(2, "0") });
  // Past an hour and a day as such, not as "1441:05 min"
  if (s < 86_400) return t("runs.hours", { h: Math.floor(s / 3600), m: String(Math.floor((s % 3600) / 60)).padStart(2, "0") });
  return t("runs.days", { d: Math.floor(s / 86_400), h: Math.floor((s % 86_400) / 3600) });
}

export function cost(r: RunRow): string {
  if (r.cost_usd === null || r.cost_usd === undefined) return r.mode === "fast_path" ? t("runs.no_model") : "–";
  return usd(r.cost_usd);
}

/** The run's number as people say it: #1042 */
export function runNo(r: Pick<RunRow, "no">): string {
  return typeof r.no === "number" ? `#${r.no}` : "#–";
}

export function isNumeric(k: ColKey): boolean {
  return NUMERIC.has(k);
}

/** One cell of a run's row; the first column (number and agent) is the page's, with its open button */
export function cell(r: RunRow, k: ColKey, badge: (r: RunRow) => unknown) {
  switch (k) {
    case "status":
      return badge(r);
    case "source":
      return html`<span class="ah-muted e-clip e-clip--sm">${r.source || "–"}</span>`;
    case "subject":
      return html`<span class="e-clip">${r.subject}</span>`;
    case "start":
      return html`<span class="ah-muted e-nowrap">${dateTime(r.ts_start)}</span>`;
    case "duration":
      return duration(r);
    case "turns": {
      const turns = r.turns ?? 0;
      return turns === 0 && r.tool_calls === 0 ? "–" : `${num(turns)} · ${num(r.tool_calls)}`;
    }
    case "tokens": {
      const sum = (r.tokens_in ?? 0) + (r.tokens_out ?? 0);
      return sum > 0 ? num(sum) : "–";
    }
    case "cost":
      return cost(r);
    case "version":
      return html`<span class="ah-muted">${r.agent_version ? `v${r.agent_version}` : "–"}</span>`;
    // The threads the run delegated to
    case "threads":
      return r.thread_count ? num(r.thread_count) : "–";
    case "cache": {
      const read = r.cache_read ?? 0;
      const all = (r.tokens_in ?? 0) + read;
      return all > 0 && r.cache_read !== undefined ? pct(read / all) : "–";
    }
    default:
      return "";
  }
}

// ---------- Status: the parts of the distribution, each a filter ----------

export type StatusKey = "ok" | "running" | "approval" | "question" | "escalated" | "failed" | "cancelled" | "sleeping" | "queued" | "skipped";
/** A status the list can narrow to: a part of the distribution, or every run that has not ended yet ("open", as the overview's week counts them) */
export type FilterKey = StatusKey | "open";

/** A part's filter as runs.list takes it */
export type StatusQuery = { status?: string; outcome?: string; step?: "approval" | "question" };

/**
 * Colour follows the status, never its rank: done green, running blue, approval yellow, escalated pink,
 * error red, cancelled grey. A run that waits for the answer to a question waits in waiting_approval too: it is a part
 * of its own, "Waits for an answer", in the yellow of what waits for a human
 */
const STATUS_PARTS: ReadonlyArray<{ key: StatusKey; tone: string; query: StatusQuery }> = [
  { key: "ok", tone: "var(--gl-color-success-on-surface)", query: { status: "succeeded", outcome: "none" } },
  { key: "running", tone: "var(--gl-palette-1)", query: { status: "running" } },
  { key: "approval", tone: "var(--gl-color-warning-on-surface)", query: { status: "waiting_approval", step: "approval" } },
  { key: "question", tone: "var(--gl-color-warning-on-surface)", query: { status: "waiting_approval", step: "question" } },
  { key: "escalated", tone: "var(--gl-palette-3)", query: { outcome: "escalated" } },
  { key: "failed", tone: "var(--gl-color-error-on-surface)", query: { status: "failed" } },
  { key: "cancelled", tone: "var(--gl-figure-muted)", query: { status: "cancelled" } },
  { key: "sleeping", tone: "var(--gl-palette-2)", query: { status: "waiting" } },
  { key: "queued", tone: "var(--gl-figure-muted)", query: { status: "queued" } },
  { key: "skipped", tone: "var(--gl-figure-muted)", query: { outcome: "skipped" } },
];

export function statusQuery(key: FilterKey): StatusQuery {
  if (key === "open") return { status: "queued,running,waiting,waiting_approval" };
  return STATUS_PARTS.find((p) => p.key === key)?.query ?? {};
}

export function statusLabel(key: FilterKey): string {
  return t(`runs.part_${key}` as MessageKey);
}

/**
 * The runs of a summary by status as the table names them: a plain end, and an end with an outcome apart; the runs in
 * waiting_approval by their step, approval or question (a server without steps counts them all as approvals)
 */
export function statusCounts(s: RunsSummary): Record<StatusKey, number> {
  const st = s.status;
  const oc = s.outcome;
  return {
    ok: Math.max(0, (st.succeeded ?? 0) - (oc.escalated ?? 0) - (oc.skipped ?? 0)),
    running: st.running ?? 0,
    approval: s.steps ? (s.steps.approval ?? 0) : (st.waiting_approval ?? 0),
    question: s.steps?.question ?? 0,
    escalated: oc.escalated ?? 0,
    failed: st.failed ?? 0,
    cancelled: st.cancelled ?? 0,
    sleeping: st.waiting ?? 0,
    queued: st.queued ?? 0,
    skipped: oc.skipped ?? 0,
  };
}

/** The parts the distribution draws (those that occur, in their fixed order), with the key each stands for */
export function statusParts(s: RunsSummary): Array<{ key: StatusKey; label: string; value: number; tone: string }> {
  const counts = statusCounts(s);
  return STATUS_PARTS.filter((p) => counts[p.key] > 0).map((p) => ({ key: p.key, label: statusLabel(p.key), value: counts[p.key], tone: p.tone }));
}

// ---------- The summary row ----------

/** ISO week of a day as the server writes it: 2026-W50 */
function isoWeek(d: Date): string {
  const day = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const wd = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - wd);
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** The runs of the last twelve weeks, oldest first, this week last */
export function lastWeeks(s: RunsSummary, now = new Date()): { values: number[]; labels: string[] } {
  const per = new Map(s.weeks.map((w) => [w.week, w.runs]));
  const labels: string[] = [];
  const values: number[] = [];
  for (let i = 11; i >= 0; i--) {
    const key = isoWeek(new Date(now.getTime() - i * 7 * 86_400_000));
    labels.push(key.replace(/^\d{4}-W/, "W"));
    values.push(per.get(key) ?? 0);
  }
  return { values, labels };
}

function figure(value: string, label: string) {
  return html`<div class="glass-figure-line"><span class="glass-figure-line__value">${value}</span><span class="glass-figure-line__label">${label}</span></div>`;
}

/** Whether the statuses stand open as a list in their popover, and how the page keeps it */
export interface StatusListState<H> {
  open: boolean;
  set(h: H, open: boolean): void;
}

/**
 * One cell of the summary row: what the column says over all runs of the
 * filter. `today` is the count of the filter's runs started today; a click on
 * a part of the status distribution calls `pick` with its status. The share
 * under the distribution opens all statuses as a list in a popover, each row a
 * filter too; the list is drawn only while the popover is open.
 */
export function summaryCell<H extends HTMLElement>(k: ColKey, s: RunsSummary | undefined, today: number | undefined, pick: (h: H, key: StatusKey) => void, list?: StatusListState<H>) {
  if (!s) return "";
  switch (k) {
    case "nr": {
      const w = lastWeeks(s);
      return html`<div class="e-sumcell">
        <glk-columns class="e-sum-columns" label="${t("runs.sum_weeks")}" values="${JSON.stringify(w.values)}" period-labels="${JSON.stringify(w.labels)}" current="-1"></glk-columns>
        ${figure(num(w.values[w.values.length - 1] ?? 0), t("runs.sum_this_week"))}
      </div>`;
    }
    case "status": {
      const parts = statusParts(s);
      const ok = statusCounts(s).ok;
      const shown = JSON.stringify(parts.map((p) => ({ label: p.label, value: p.value, tone: p.tone })));
      const choose = (h: H, e: CustomEvent<{ index: number }>) => {
        const part = parts[e.detail.index];
        if (!part) return;
        // The list in the popover closes as its part becomes the filter
        ((e.currentTarget as HTMLElement).closest("glk-popover") as (HTMLElement & { close?: () => void }) | null)?.close?.();
        pick(h, part.key);
      };
      const share = s.total > 0 ? figure(pct(ok / s.total), t("runs.sum_ok")) : "";
      return html`<div class="e-sumcell">
        <glk-distribution class="e-sum-dist" interactive label="${t("runs.sum_status", { count: s.total })}" part-label="${t("runs.sum_part")}" parts="${shown}" onglk-part=${choose}></glk-distribution>
        ${s.total > 0 && list
          ? html`<glk-popover
              class="e-sum-pop"
              placement="bottom"
              onglk-open=${(h: H) => list.set(h, true)}
              onglk-close=${(h: H) => list.set(h, false)}
            >
              <button slot="trigger" type="button" class="e-sum-open" aria-label="${t("runs.sum_open", { share: pct(ok / s.total) })}">${share}</button>
              ${list.open
                ? html`<div class="e-sum-popbody">
                    <div class="ah-rowflex ah-between">
                      <strong>${t("runs.col_status")}</strong>
                      <span class="ah-muted">${t("runs.sum_pop_sub", { count: s.total })}</span>
                    </div>
                    <glk-distribution
                      variant="list"
                      interactive
                      label="${t("runs.sum_status", { count: s.total })}"
                      part-label="${t("runs.sum_part")}"
                      parts="${shown}"
                      onglk-part=${choose}
                    ></glk-distribution>
                  </div>`
                : ""}
            </glk-popover>`
          : share}
      </div>`;
    }
    case "source":
      return figure(num(s.sources), t("runs.sum_sources", { count: s.sources }));
    case "start":
      return today === undefined ? "" : figure(num(today), t("runs.sum_today"));
    case "duration":
      return s.duration_ms.mean === null ? "" : figure(`Ø ${span(s.duration_ms.mean)}`, "");
    case "turns":
      return s.turns.mean === null && s.tool_calls.mean === null ? "" : figure(`Ø ${s.turns.mean === null ? "–" : dec(s.turns.mean)} · ${s.tool_calls.mean === null ? "–" : dec(s.tool_calls.mean)}`, "");
    case "tokens":
      return s.tokens.runs === 0 ? "" : figure(`Σ ${compact(s.tokens.sum)}`, "");
    case "cost":
      return s.cost_usd.runs === 0
        ? ""
        : html`<div class="e-sumcell e-sumcell--end">${figure(usd(s.cost_usd.sum, 2), "Σ")}${s.cost_usd.mean === null ? "" : figure(usd(s.cost_usd.mean), "Ø")}</div>`;
    default:
      return "";
  }
}

// ---------- The sheet "Columns" ----------

export interface ColumnsSheetHost extends HTMLElement {
  colsOpen: boolean;
  prefs: ColPrefs;
}

function setPrefs(host: ColumnsSheetHost, next: ColPrefs): void {
  host.prefs = next;
  savePrefs(next);
}

/** Show and hide columns, order them by dragging, choose the row height; the first column stays */
export function columnsSheet<H extends ColumnsSheetHost>(host: H) {
  const p = host.prefs;
  const shown = p.order.filter((k) => !p.hidden.includes(k)).length;
  const densities = (["compact", "normal", "high"] as const).map((d) => ({ value: d, label: t(`runs.density_${d}`) }));
  return html`<glk-sheet close-label="${t("common.close")}"
    placement="end"
    modeless
    dismissible
    title="${t("runs.cols_title")}"
    open="${host.colsOpen}"
    onglk-close=${(h: H) => {
      h.colsOpen = false;
    }}
  >
    <span slot="subtitle">${t("runs.cols_sub", { shown, all: p.order.length })}</span>
    <div class="e-stack">
      <div class="e-field">
        <span class="e-label">${t("runs.density")}</span>
        <glk-segmented
          full
          overflow="scroll"
          label="${t("runs.density")}"
          value="${p.density}"
          options="${JSON.stringify(densities)}"
          onglk-change=${(h: H, e: CustomEvent<{ value: Density }>) => setPrefs(h, { ...h.prefs, density: e.detail.value })}
        ></glk-segmented>
      </div>
      <div class="e-field">
        <span class="e-label">${t("runs.cols_drag")}</span>
        <glk-list
          sortable
          handle="start"
          messages="${sortMessages()}"
          aria-label="${t("runs.cols_title")}"
          onglk-sort=${(h: H, e: CustomEvent<{ from: { index: number }; to: { index: number } }>) => {
            // The page orders from its state: the element leaves the DOM to the render
            e.preventDefault();
            const order = [...h.prefs.order];
            const [moved] = order.splice(e.detail.from.index, 1);
            if (!moved || moved === "nr") return;
            // Nothing goes before the first column
            order.splice(Math.max(1, e.detail.to.index), 0, moved);
            setPrefs(h, { ...h.prefs, order });
          }}
        >
          ${p.order.map(
            (k) => html`<glk-list-item title="${colLabel(k)}" subtitle="${k === "nr" ? t("runs.cols_fixed") : ""}" no-drag="${k === "nr"}">
              ${k === "nr" ? "" : icon.grip("handle")}
              <glk-toggle
                slot="trailing"
                label="${t("runs.cols_show", { col: colLabel(k) })}"
                label-hidden
                checked="${!p.hidden.includes(k)}"
                disabled="${k === "nr"}"
                onglk-change=${(h: H, e: CustomEvent<{ checked: boolean }>) => {
                  const hidden = e.detail.checked ? h.prefs.hidden.filter((x) => x !== k) : [...new Set([...h.prefs.hidden, k])];
                  setPrefs(h, { ...h.prefs, hidden });
                }}
              ></glk-toggle>
            </glk-list-item>`.key(k),
          )}
        </glk-list>
      </div>
    </div>
    <glk-button
      slot="actions"
      variant="tertiary"
      onclick=${(h: H) => {
        const d = defaultPrefs();
        setPrefs(h, { ...d, pageSize: h.prefs.pageSize });
      }}
      >${t("runs.cols_reset")}</glk-button
    >
    <glk-button
      slot="actions"
      variant="primary"
      onclick=${(h: H) => {
        h.colsOpen = false;
      }}
      >${t("runs.cols_done")}</glk-button
    >
  </glk-sheet>`;
}
