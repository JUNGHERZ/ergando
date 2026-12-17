// The overview, the start page. Four figures on top, below them three
// columns: what waits for a human and the daily budget of each agent; the
// status of this week's runs; the runs per day of the month. Every figure
// opens the filtered list of runs. The figures come from system.metrics alone
// (today, the last hours, this week, the days of the month, in
// the browser's time zone, the cache hit rate and the daily budgets), the
// lists from the runs waiting for an approval or asleep and escalations.list;
// what runs now from the live stream. Today, the week and the month go by the local calendar, as the
// "Today" filter of the runs list; only the daily budget resets at 00:00 UTC.

import { define, dispatch, html } from "hybrids";
import { icon } from "./icons.js";
import { asking } from "./question.js";
import { dateTime, num, pct, t, usd } from "./i18n/index.js";
import { api, type AgentMetrics, type BudgetRow, type Escalation, type Metrics, type RunRow, type RunsSummary, type Stats, type SummaryBucket } from "./api.js";
import type { RunChip } from "./runs.js";
import type { FilterKey } from "./runs-table.js";
import { agentState } from "./views.js";
import { runState } from "./run-state.js";
import { tile } from "./panes.js";
import { monthLabels } from "./month-words.js";

/** The number of the newest load per view and kind: an answer to an older one is dropped */
const loads = new WeakMap<HTMLElement, Record<string, number>>();
function ticket(host: HTMLElement, kind: string): () => boolean {
  const all = loads.get(host) ?? {};
  const n = (all[kind] ?? 0) + 1;
  all[kind] = n;
  loads.set(host, all);
  return () => loads.get(host)?.[kind] === n;
}

/** What the overview asks the shell to open: the agents, or a part of the runs with a filter */
export interface Goto {
  place: "runs" | "agents";
  tab?: "list" | "waiting";
  chip?: RunChip;
  /** A day of the month (YYYY-MM-DD, local): the runs started that day */
  day?: string;
  /** A run to open beside the list (a sleeping one) */
  run?: string;
  /** A status the list narrows to (a month's entry: its own runs; the week's open runs) */
  status?: FilterKey;
}

/** The browser's time zone: hours and days of the figures go by it */
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
/** The hours the columns in the first figure show */
const HOURS = 8;
const STATUSES = ["ok", "escalated", "error", "open"] as const;
type Status = (typeof STATUSES)[number];
/** The filter of the runs list that shows a status; finished runs have none of their own, open ones narrow "All" to the runs that have not ended */
const CHIP: Record<Status, RunChip> = { ok: "all", escalated: "escalated", error: "error", open: "all" };

function startOfDay(d = new Date()): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function startOfMonth(): Date {
  const d = startOfDay();
  d.setDate(1);
  return d;
}

/** A local date as YYYY-MM-DD */
function day(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The four groups of the overview from a summary: done, escalated, failed (also interrupted or cancelled), not ended yet (queued, running, asleep, waiting for a human) */
function groups(s: RunsSummary): Record<Status, number> {
  const st = (k: string): number => s.status[k] ?? 0;
  const escalated = s.outcome.escalated ?? 0;
  return {
    ok: Math.max(0, st("succeeded") - escalated),
    escalated,
    error: st("failed") + st("cancelled"),
    open: st("queued") + st("running") + st("waiting") + st("waiting_approval"),
  };
}

/** The local hour an instant falls in, as runs.summary names it: 2026-12-09T14 */
function hourKey(d: Date): string {
  return `${day(d.toISOString())}T${String(d.getHours()).padStart(2, "0")}`;
}

interface OverviewHost extends HTMLElement {
  locale: string;
  stats?: Stats;
  escalations: Escalation[];
  /** Changes when the stream reports a run or a pass */
  stamp: number;
  /** Runs going on now, from the live stream; -1 without a stream (then system.stats counts) */
  live: number;
  /** Today's runs, this week's, and the runs per hour of the last hours (runs.summary) */
  today?: RunsSummary;
  week?: RunsSummary;
  hours: SummaryBucket[];
  /** runs.summary has answered: no runs is then a figure, not a wait */
  runsLoaded: boolean;
  /** The last try to load them failed */
  runsFailed: boolean;
  /** Input read from the cache out of all input over the last 7 days, all agents (system.metrics); null without such runs, undefined before it answered */
  cacheRate: number | null | undefined;
  /** The runs waiting for an approval or the answer to a question, the first few, and how many wait in all (the frame counts them, as for its badge) */
  approvals: RunRow[];
  approvalsWaiting: number;
  /** The sleeping runs, the first few: they wait for a timer, a watcher or a signal */
  sleeping: RunRow[];
  /** The month the month view shows, with the days its grid covers; null: the current month */
  monthRange: { month: string; from: string; to: string } | null;
  monthDays: SummaryBucket[];
  /** The daily budget of each agent that has one (system.metrics) */
  budgets: BudgetRow[];
  /** The figures per agent over the last 7 days, for the cache hit rate of each (system.metrics) */
  agentFigures: AgentMetrics[];
  /** The runs schedules will start per day of the month in view, from now on (blue, "planned") */
  monthPlanned: Array<{ at: string; runs: number }>;
}

function currentMonth(): NonNullable<OverviewHost["monthRange"]> {
  const first = startOfMonth();
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  return { month: day(first.toISOString()).slice(0, 7), from: day(first.toISOString()), to: day(last.toISOString()) };
}

/** What the month will still start per day: the schedules' runs and what the agents' own schedules deliver (self-scheduled runs) */
function plannedOf(month: Metrics["month"]): Array<{ at: string; runs: number }> {
  const days = new Map<string, number>();
  for (const p of [...(month.planned ?? []), ...(month.planned_self ?? [])]) days.set(p.at, (days.get(p.at) ?? 0) + p.runs);
  return [...days].sort(([a], [b]) => a.localeCompare(b)).map(([at, runs]) => ({ at, runs }));
}

async function loadMonth(host: OverviewHost): Promise<void> {
  const range = host.monthRange ?? currentMonth();
  const current = ticket(host, "month");
  try {
    const m = await api.metrics({ tz: ZONE, hours: HOURS, month: range.month });
    if (current() && (host.monthRange ?? currentMonth()).month === range.month) {
      host.monthDays = m.month.days;
      host.monthPlanned = plannedOf(m.month);
    }
  } catch {
    // The month keeps what it shows until the next try
  }
}

async function load(host: OverviewHost): Promise<void> {
  const range = host.monthRange ?? currentMonth();
  const current = ticket(host, "runs");
  const month = ticket(host, "month");
  try {
    // Every figure from one operation: today, the last HOURS hours, the week, the month in view
    const [m, approvals, sleeping] = await Promise.all([
      api.metrics({ days: 7, tz: ZONE, hours: HOURS, month: range.month }),
      api.runsPage({ status: "waiting_approval", limit: 5 }),
      api.runsPage({ status: "waiting", limit: 5 }),
    ]);
    if (current()) {
      host.today = m.today;
      host.hours = m.hours;
      host.week = m.week;
      host.cacheRate = m.cache.hit_rate;
      host.budgets = m.budgets;
      host.agentFigures = m.agents;
      if (month() && (host.monthRange ?? currentMonth()).month === range.month) {
        host.monthDays = m.month.days;
        host.monthPlanned = plannedOf(m.month);
      }
      host.approvals = approvals.runs;
      // The one that wakes first, first
      host.sleeping = [...sleeping.runs].sort((a, b) => (a.current?.until ?? "").localeCompare(b.current?.until ?? ""));
      host.runsLoaded = true;
      host.runsFailed = false;
    }
  } catch {
    // The figures wait for the next try, and say so
    if (current()) host.runsFailed = true;
  }
}

function goto(host: OverviewHost, detail: Goto): void {
  dispatch(host, "ah-goto", { detail, bubbles: true });
}

/** A figure in a card; the whole card opens what the figure counts */
function kpi(value: string, label: string, open: Goto, extra: unknown = "") {
  // What it counts above, the figure below, then its small picture; all tiles as high as the highest
  return html`<glk-card class="e-kpi" fill>
    <div class="e-kpi-label">${label}</div>
    <button class="e-kpi-link" type="button" aria-label="${t("overview.open_figure", { label, value })}" onclick=${(h: OverviewHost) => goto(h, open)}>
      <span class="ah-statnum">${value}</span>
    </button>
    ${extra}
  </glk-card>`;
}

function waiting(host: OverviewHost) {
  const { escalations, approvals } = host;
  // All that wait, not the five rows read: as the badge of "Runs" counts
  const count = escalations.length + Math.max(host.approvalsWaiting, approvals.length);
  const shown = Math.min(5, approvals.length) + Math.min(escalations.length, Math.max(0, 5 - approvals.length));
  const open = (h: OverviewHost): void => goto(h, { place: "runs", tab: "waiting" });
  return html`<glk-card class="e-overview-waiting" glow="${count > 0}">
    <div class="ah-rowflex ah-between">
      <strong>${t("overview.waiting")}</strong>
      ${count > 0 ? html`<glk-badge variant="warning">${t("overview.waiting_count", { count })}</glk-badge>` : ""}
    </div>
    ${count === 0
      ? html`<p class="ah-muted">${t("overview.nothing_waiting")}</p>`
      : html`<glk-list bare>
            ${approvals.slice(0, 5).map(
              (r) =>
                // The row is the button (one control per row): it opens what waits
                // A run on a question waits for an answer, not for an approval
                html`<glk-list-item
                  interactive
                  title="${r.subject || r.agent}"
                  subtitle="${r.agent} · ${asking(r) ? t("overview.asks") : t("overview.waits_for", { tool: r.current?.tool ?? "–" })}"
                  onglk-click=${open}
                  >${asking(r) ? icon.help("leading") : icon.clock("leading")}${icon.right("trailing")}</glk-list-item
                >`,
            )}
            ${escalations.slice(0, Math.max(0, 5 - approvals.length)).map(
              (e) =>
                html`<glk-list-item interactive title="#${e.id} · ${e.subject}" subtitle="${e.agent || e.skill} · ${e.reason}" onglk-click=${open}
                  >${icon.esc("leading")}${icon.right("trailing")}</glk-list-item
                >`,
            )}
          </glk-list>
          ${count > shown
            ? html`<div class="ah-rowflex ah-gap-top">
                <glk-button size="sm" variant="secondary" onclick=${(h: OverviewHost) => goto(h, { place: "runs", tab: "waiting" })}>${t("overview.to_waiting")}</glk-button>
              </div>`
            : ""}`}
  </glk-card>`;
}

/** What a sleeping run waits for, by its wait tool, and until when */
function sleepsFor(r: RunRow): string {
  const until = r.current?.until ? dateTime(r.current.until) : "–";
  const tool = r.current?.tool ?? "";
  // A turn waiting for its batch
  if (r.current?.step === "batch") return t("overview.sleep_batch", { until });
  return tool === "wait.event" ? t("overview.sleep_signal", { until }) : tool === "wait.until" ? t("overview.sleep_watch", { until }) : t("overview.sleep_timer", { until });
}

/** "Waiting for …": the sleeping runs; a row opens the run, where it can be woken or extended */
function sleepingCard(host: OverviewHost) {
  if (host.sleeping.length === 0) return "";
  return html`<glk-card>
    <div class="ah-rowflex ah-between"><strong>${t("overview.sleeping")}</strong></div>
    <glk-list bare>
      ${host.sleeping.map(
        (r) =>
          html`<glk-list-item
            interactive
            title="${typeof r.no === "number" ? `#${r.no} · ` : ""}${r.agent || r.skill}"
            subtitle="${sleepsFor(r)}"
            onglk-click=${(h: OverviewHost) => goto(h, { place: "runs", tab: "list", run: r.run_id })}
            >${icon.clock("leading")}${icon.right("trailing")}</glk-list-item
          >`,
      )}
    </glk-list>
  </glk-card>`;
}

function budgets(host: OverviewHost) {
  const withBudget = host.budgets;
  return html`<glk-card>
    <div class="ah-rowflex ah-wrap ah-between"><strong>${t("overview.budget")}</strong><span class="ah-muted">${t("overview.budget_reset")}</span></div>
    ${withBudget.length === 0
      ? html`<p class="ah-muted">${t("overview.no_budget")}</p>`
      : html`<div class="e-stack-sm e-budget-list">
          ${withBudget.map((a) => {
            const runs = a.max_runs_per_day;
            const tokens = a.max_tokens_per_day;
            // Turns waiting in batches hold their tokens against the limit until their answer is booked
            const reserved = a.tokens_reserved ?? 0;
            // The share of whichever limit is nearer
            const share = Math.max(runs !== undefined ? a.runs_today / Math.max(runs, 1) : 0, tokens !== undefined ? (a.tokens_today + reserved) / Math.max(tokens, 1) : 0);
            const pct = Math.min(100, Math.round(share * 100));
            const line = [
              runs !== undefined ? t("agents.budget_runs", { used: num(a.runs_today), max: num(runs) }) : "",
              tokens !== undefined ? t("agents.budget_tokens", { used: num(a.tokens_today), max: num(tokens) }) : "",
              tokens !== undefined && reserved > 0 ? t("overview.budget_reserved", { n: num(reserved) }) : "",
            ]
              .filter(Boolean)
              .join(" · ");
            return html`<div class="e-field">
              <div class="e-budget-row">${tile(icon.agents(), "k1")}<strong class="e-budget-name">${a.agent}</strong><span class="ah-muted e-budget-line">${line}</span></div>
              <glk-meter size="sm" value="${pct}" tone="${pct >= 100 ? "error" : pct >= 80 ? "warning" : "success"}" label="${t("overview.budget_of", { name: a.agent })}"></glk-meter>
            </div>`;
          })}
        </div>`}
  </glk-card>`;
}

/** The cache hit rate of each agent over seven days, the agents with the most runs first */
function cacheAgents(host: OverviewHost) {
  const rows = [...host.agentFigures].filter((a) => a.runs > 0).sort((a, b) => b.runs - a.runs || a.agent.localeCompare(b.agent)).slice(0, 6);
  return html`<glk-card>
    <div class="ah-rowflex ah-wrap ah-between"><strong>${t("overview.cache_agents")}</strong><span class="ah-muted">${t("overview.cache_agents_sub")}</span></div>
    ${rows.length === 0
      ? html`<p class="ah-muted">${t("overview.cache_none")}</p>`
      : html`<div class="e-stack-sm">
          ${rows.map((a) => {
            const rate = a.cache_hit_rate;
            return html`<div class="e-cache-row">
              <span class="e-cache-name">${a.agent}</span>
              ${rate === null
                ? html`<span class="ah-muted e-cache-meter">${t("overview.cache_unknown")}</span>`
                : html`<glk-meter class="e-cache-meter" size="sm" value="${Math.round(rate * 100)}" tone="success" label="${t("overview.cache_of", { name: a.agent })}"></glk-meter>`}
              <strong class="e-cache-pct">${rate === null ? "–" : pct(rate)}</strong>
            </div>`;
          })}
        </div>`}
  </glk-card>`;
}

function week(host: OverviewHost) {
  const counts: Record<Status, number> = host.week ? groups(host.week) : { ok: 0, escalated: 0, error: 0, open: 0 };
  const total = host.week?.total ?? 0;
  // The colour follows the status, never its rank; a status at zero keeps its place
  const tone: Record<Status, string> = { ok: "success", escalated: "warning", error: "error", open: "info" };
  const parts = STATUSES.map((s) => ({ label: t(`runs.st_${s}`), value: counts[s], tone: `var(--gl-color-${tone[s]})` }));
  const label = t("overview.week_label", { count: total });
  return html`<glk-card>
    <div class="ah-rowflex ah-wrap ah-between"><strong>${t("overview.week")}</strong><span class="ah-muted">${t("overview.week_runs", { count: total })}</span></div>
    ${!host.runsLoaded
      ? html`<p class="ah-muted">${t("runs.loading")}</p>`
      : total === 0
      ? html`<p class="ah-muted">${t("overview.week_none")}</p>`
      : html`<glk-distribution label="${label}" parts="${JSON.stringify(parts)}"></glk-distribution>
          <glk-distribution
            class="ah-gap-top"
            variant="list"
            interactive
            part-label="${t("overview.week_part")}"
            label="${label}"
            parts="${JSON.stringify(parts)}"
            onglk-part=${(h: OverviewHost, e: CustomEvent<{ index: number }>) => {
              const status = STATUSES[e.detail.index];
              if (status) goto(h, { place: "runs", tab: "list", chip: CHIP[status], ...(status === "open" ? { status: "open" as const } : {}) });
            }}
          ></glk-distribution>`}
  </glk-card>`;
}

function month(host: OverviewHost) {
  // Each entry counts what it opens: plain ends, escalated, failed
  const byDay = new Map<string, { ok: number; escalated: number; error: number }>(host.monthDays.map((b) => [b.at, { ok: b.ok, escalated: b.escalated, error: b.failed }]));
  // The figures alone: the legend in the head names the colours
  const items: Record<string, Array<{ id: string; label: string; tone: string }>> = {};
  for (const [key, c] of byDay) {
    items[key] = [
      ...(c.ok ? [{ id: `${key}-ok`, label: num(c.ok), tone: "success" }] : []),
      ...(c.escalated ? [{ id: `${key}-esc`, label: num(c.escalated), tone: "warning" }] : []),
      ...(c.error ? [{ id: `${key}-err`, label: num(c.error), tone: "error" }] : []),
    ];
  }
  // What the schedules will start, in blue: runs to come, nothing to open yet; the figure alone, as
  // the others (the legend in the head says "blue planned")
  for (const p of host.monthPlanned) {
    items[p.at] = [...(items[p.at] ?? []), { id: `${p.at}-plan`, label: num(p.runs), tone: "info" }];
  }
  return html`<glk-month
    class="e-overview-month"
    month="${(host.monthRange ?? currentMonth()).month}"
    max-items="3"
    list-below="400"
    switch-hidden
    label="${t("overview.month")}"
    items="${JSON.stringify(items)}"
    labels="${monthLabels()}"
    onglk-month=${(h: OverviewHost, e: CustomEvent<{ month: string; from: string; to: string }>) => {
      // Another month: its runs, for the days its grid shows
      h.monthRange = { month: e.detail.month, from: e.detail.from, to: e.detail.to };
      void loadMonth(h);
    }}
    onglk-item=${(h: OverviewHost, e: CustomEvent<{ id: string }>) => {
      // An entry opens the runs of its day with its status
      e.preventDefault();
      const id = e.detail.id;
      // A planned run does not exist yet: its schedule is in the source
      if (id.endsWith("-plan")) return;
      // Exactly the runs it counts: its day and its status
      goto(h, { place: "runs", tab: "list", chip: "all", status: id.endsWith("-esc") ? "escalated" : id.endsWith("-err") ? "failed" : "ok", day: id.slice(0, 10) });
    }}
    ><span slot="meta">${t("overview.month_meta")}</span></glk-month
  >`;
}

export const OverviewView = define<OverviewHost>({
  tag: "ah-view-overview",
  locale: "",
  stats: undefined,
  escalations: { value: [] as Escalation[] },
  stamp: {
    value: 0,
    observe: (host, value, last) => {
      if (last === undefined || value !== last) void load(host as OverviewHost);
    },
  },
  live: -1,
  today: undefined,
  week: undefined,
  hours: { value: [] as SummaryBucket[] },
  runsLoaded: false,
  runsFailed: false,
  cacheRate: { value: undefined as number | null | undefined },
  approvals: { value: [] as RunRow[] },
  approvalsWaiting: 0,
  sleeping: { value: [] as RunRow[] },
  // Not a function as value: Hybrids would take it for a transform of every value set
  monthRange: { value: null as OverviewHost["monthRange"] },
  monthDays: { value: [] as SummaryBucket[] },
  budgets: { value: [] as BudgetRow[] },
  agentFigures: { value: [] as AgentMetrics[] },
  monthPlanned: { value: [] as Array<{ at: string; runs: number }> },
  render: (host) => {
    const { stats } = host;
    // Runs per hour over the last hours, the current one last, in the browser's zone as runs.summary counted them
    const perHour = new Map(host.hours.map((b) => [b.at, b.runs]));
    const hours = Array.from({ length: HOURS }, (_, i) => {
      const d = new Date();
      d.setMinutes(0, 0, 0);
      d.setHours(d.getHours() - (HOURS - 1 - i));
      return perHour.get(hourKey(d)) ?? 0;
    });
    const cache = host.cacheRate === undefined ? "…" : host.cacheRate === null ? "–" : pct(host.cacheRate);
    return html`<div class="e-stack" data-locale="${host.locale}">
      <div class="ah-statgrid">
        ${kpi(
          host.runsLoaded ? num(host.today?.total ?? 0) : "…",
          t("overview.runs_today"),
          { place: "runs", tab: "list", chip: "today" },
          hours.some((n) => n > 0) ? html`<glk-columns class="e-kpi-columns" label="${t("overview.per_hour", { count: HOURS })}" values="${JSON.stringify(hours)}" current="-1"></glk-columns>` : "",
        )}
        ${kpi(host.live >= 0 ? num(host.live) : stats ? num(stats.stats.runsRunning) : "…", t("overview.running"), { place: "runs", tab: "list", chip: "running" })}
        ${kpi(host.runsLoaded ? usd(host.today?.cost_usd.sum ?? 0) : "…", t("overview.cost_today"), { place: "runs", tab: "list", chip: "today" })}
        ${kpi(
          cache,
          t("overview.cache_rate"),
          { place: "agents" },
          typeof host.cacheRate === "number" ? html`<glk-meter class="e-kpi-meter" size="sm" value="${Math.round(host.cacheRate * 100)}" tone="success" label="${t("overview.cache_rate")}"></glk-meter>` : "",
        )}
      </div>
      <div class="e-overview-grid">
        <div class="e-stack">${waiting(host)} ${sleepingCard(host)} ${budgets(host)}</div>
        <div class="e-stack">${week(host)} ${cacheAgents(host)}</div>
        ${month(host)}
      </div>
      ${host.runsFailed ? html`<glk-status tone="warning" size="sm">${t("overview.runs_failed")}</glk-status>` : ""}
    </div>`;
  },
});
