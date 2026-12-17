// One run in detail: what it
// is (subject, source, model with its effort, start and duration), its turns
// as steps, where it is right now, its tokens, cost and cache share, and its
// activity turn by turn in lists that fold, filtered by All, Model, Tools,
// Policy and Approvals. A row opens the event in detail: its kind with the
// class of its tool, its arguments and what the model got
// back, blacked out and cut as runs.export gives them. At the foot what
// the run's state allows: a message into it and cancelling while it runs,
// approve or deny while it waits, a new try or the export once it ended.
//
// A sandbox's accesses through the egress proxy are rows of their
// own: the request, its status and which variables went in, in the UI's
// language (egress-rows.ts); a blocked host is a refusal of the policy.
//
// A run that delegated shows its threads as a
// tree above the activity: the run at the root, t1, t2, … below it with title,
// borrowed agent or "inline", status and figures. Picking a thread shows its
// rows alone, turn by turn of its own; the root shows the whole run again.
//
// Beside the table on a wide screen the run is a pane of its own (the table
// narrows); narrower it is a sheet at the end. The view only renders here; the
// state and its loading live in runs.ts.

import { define, html } from "hybrids";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { toast } from "./toast.js";
import { clockTime, dateOnly, dateTime, locale, num, pct, t, usd } from "./i18n/index.js";
import { localDetail } from "./row-lines.js";
import type { EventRow, RunRow, ThreadRow, WaitRow } from "./api.js";
import { isOpen, runState } from "./run-state.js";
import { cost, duration, runNo, span } from "./runs-table.js";
import type { MessageKey } from "./i18n/index.js";
import { EGRESS_TOOL, egressFacts, egressLine, egressNote, egressOf, egressTitle } from "./egress-rows.js";

export type ActivityTab = "all" | "model" | "tools" | "policy" | "approvals";
export const ACTIVITY_TABS: readonly ActivityTab[] = ["all", "model", "tools", "policy", "approvals"];

/** An event as runs.export shows it: its data blacked out and cut */
export interface ShownEvent {
  seq: number;
  ts: string;
  type: string;
  thread_id: string;
  data: unknown;
}

/** A thread's rows as the run's pane shows them once it is picked in the tree */
export interface ThreadView {
  thread: string;
  events: EventRow[];
  /** Its rows are still being read (runs.events) */
  loading: boolean;
}

/** What the views of a run need from the host (runs.ts keeps the state) */
export interface RunViewHost extends HTMLElement {
  detail?: { run: RunRow; events: EventRow[]; more_before?: boolean; threads?: ThreadRow[] };
  /** The thread picked in the tree: "" for the whole run, else t1, t2, … */
  thread: string;
  /** The picked thread's rows */
  threadView?: ThreadView;
  pickThread(thread: string): Promise<void>;
  tab: ActivityTab;
  /** The row whose event is open, its index in the run's rows; -1 none */
  eventAt: number;
  /** That event as runs.export gives it; null while it loads or when it could not be read */
  eventData: ShownEvent | null;
  eventLoading: boolean;
  openEvent(index: number): Promise<void>;
  /** Whether the run's own stream is connected; null before it opened */
  live: boolean | null;
  waits: WaitRow[];
}

const MODEL_TOOLS = new Set(["agent.turn", "agent.thinking", "agent.finish"]);

/** How long since a moment, counting on every second while it shows (a running run: "for 0:38 min") */
interface SinceHost extends HTMLElement {
  since: string;
  tick: number;
}
define<SinceHost>({
  tag: "ah-since",
  since: "",
  tick: {
    value: 0,
    connect: (host) => {
      const timer = setInterval(() => {
        host.tick += 1;
      }, 1000);
      return () => clearInterval(timer);
    },
  },
  render: (host) => html`${host.tick >= 0 && host.since ? span(Date.now() - Date.parse(host.since)) : ""}`,
});

/**
 * The rows the sheet shows, one per event: a model answer with a thinking
 * summary shows as the thinking (its usage is in the event);
 * so "event 7 of 11" counts what the list shows
 */
export function visibleRows(events: EventRow[]): EventRow[] {
  const thought = new Set(events.filter((e) => e.tool === "agent.thinking" && e.seq !== undefined).map((e) => e.seq));
  return events.filter((e) => !(e.tool === "agent.turn" && e.seq !== undefined && thought.has(e.seq)));
}

const isModelRow = (e: EventRow): boolean => e.tool === "agent.turn" || e.tool === "agent.thinking";

/** The rows the activity shows, one per event (see visibleRows): the picked thread's, else the run's */
export function shownRows(host: RunViewHost): EventRow[] {
  const v = host.threadView;
  return visibleRows(host.thread && v?.thread === host.thread ? v.events : (host.detail?.events ?? []));
}

/** Whose model answers open the turns of the rows shown: the run's own (main), or the picked thread's */
export function turnOwner(host: Pick<RunViewHost, "thread">): string {
  return host.thread || "main";
}

/** Which tab a row belongs to (besides All) */
function tabOf(e: EventRow): ActivityTab {
  // A question to a human and its answer stand with the approvals
  if (e.type === "approval.requested" || e.type === "approval.decided" || e.type === "question.asked" || e.type === "question.answered" || e.type === "escalation.resolved" || e.denied) return "approvals";
  if (e.policy) return "policy";
  if (MODEL_TOOLS.has(e.tool)) return "model";
  return "tools";
}

/** The rows of a tab: All has every row, Policy and Approvals their own, Model the model's, Tools the calls */
function inTab(e: EventRow, tab: ActivityTab): boolean {
  if (tab === "all") return true;
  const own = tabOf(e);
  // A refused or denied call is a tool call too
  return own === tab || (tab === "tools" && (own === "policy" || own === "approvals") && !e.type?.startsWith("approval.") && !e.type?.startsWith("question.") && e.type !== "escalation.resolved");
}

export function counts(events: EventRow[]): Record<ActivityTab, number> {
  const out: Record<ActivityTab, number> = { all: events.length, model: 0, tools: 0, policy: 0, approvals: 0 };
  for (const e of events) {
    for (const tab of ACTIVITY_TABS) {
      // The tools count calls: a command's output in pieces and the results show there without counting
      if (tab === "tools" && NOT_CALLS.has(e.tool)) continue;
      if (tab !== "all" && inTab(e, tab)) out[tab]++;
    }
  }
  return out;
}

/** Rows that are no call of their own: a command's output, the results of the run, a network access */
const NOT_CALLS = new Set(["sandbox.output", "run.artifacts", EGRESS_TOOL]);

export interface Turn {
  /** 0: before the first model turn (or a run without a model) */
  n: number;
  items: Array<{ e: EventRow; i: number }>;
}

/**
 * The run's rows turn by turn: a model answer opens a turn, the calls of that
 * turn follow it. A turn's number comes from its row where the row has one
 * (since 0.4.6), so older rows left out of the 200 shown do not shift them;
 * rows before the first shown turn belong to the turn before it.
 * The answers of `owner` open the turns: the run's own (main), or with a thread
 * picked that thread's, whose turns are its own.
 */
export function turns(events: EventRow[], owner = "main"): Turn[] {
  const out: Turn[] = [];
  let current: Turn | undefined;
  let n = 0;
  let lastSeq: number | undefined;
  events.forEach((e, i) => {
    // A model answer opens its turn once, whichever of its rows comes first; one of a thread the run delegated to
    // stays in the turn that delegated, its own turn numbers are the thread's
    if (isModelRow(e) && (e.thread_id ?? "main") === owner && (e.seq === undefined || e.seq !== lastSeq)) {
      lastSeq = e.seq;
      n = typeof e.turn === "number" ? e.turn : n + 1;
      current = { n, items: [] };
      out.push(current);
    } else if (!current) {
      current = { n: 0, items: [] };
      out.push(current);
    }
    current.items.push({ e, i });
  });
  const lead = out[0];
  const firstTurn = out.find((x) => x.n > 0);
  if (lead && lead.n === 0 && firstTurn && firstTurn.n > 1) lead.n = firstTurn.n - 1;
  return out;
}

/** The verb of a step for the tools Ergando has; another tool by the last part of its name */
const STEP_WORDS: Record<string, MessageKey> = {
  "mail.forward": "run.step_forward",
  "mail.move": "run.step_move",
  "mail.mark_seen": "run.step_mark",
  "mail.list_attachments": "run.step_read",
  "storage.save_attachments": "run.step_file",
  "storage.save_text_file": "run.step_save",
  "notify.escalate": "run.step_escalate",
  "notify.log": "run.step_note",
  "wait.timer": "run.step_wait",
  "wait.until": "run.step_wait",
  "wait.event": "run.step_wait",
  "human.ask": "run.step_ask",
  "sandbox.exec": "run.step_exec",
  "sandbox.files": "run.step_files",
  "sandbox.upload": "run.step_upload",
  "sandbox.download": "run.step_download",
  // A turn that delegated: its first row is the beginning of a thread
  "agent.delegate": "run.step_delegate",
  "agent.thread": "run.step_delegate",
};


/** The step a turn stands for: its first call, else the network when it only reached out, else the answer */
export function stepLabel(turn: Turn): string {
  const call = turn.items.find(({ e }) => !MODEL_TOOLS.has(e.tool) && !NOT_CALLS.has(e.tool) && e.tool.includes("."));
  if (!call) return turn.items.some(({ e }) => e.tool === EGRESS_TOOL) ? t("run.step_network") : t("run.step_answer");
  const word = STEP_WORDS[call.e.tool];
  return word ? t(word) : (call.e.tool.split(".").pop() ?? call.e.tool);
}

/** The turns as steps, the newest at most eight, and the end once the run has ended */
function steps(r: RunRow, list: Turn[]) {
  const shown = list.filter((x) => x.n > 0).slice(-8);
  if (shown.length === 0) return "";
  const open = isOpen(runState(r));
  const items = shown.map((x, k) => ({ label: stepLabel(x), state: open && k === shown.length - 1 ? "current" : "done" }));
  if (!open) items.push({ label: t(`run.end_${runState(r)}` as MessageKey), state: "done" });
  return html`<glk-steps class="e-run-steps" label="${t("run.steps")}" done-label="${t("run.step_done")}" steps="${JSON.stringify(items)}"></glk-steps>`;
}

/** Where a running run is now: its turn, its tool, since when */
function nowLine(r: RunRow, list: Turn[]) {
  if (r.status !== "running" || !r.current) return "";
  const turn = list.filter((x) => x.n > 0).at(-1)?.n ?? 0;
  return html`<div class="e-run-now">${icon.runs()}<span
      ><b>${t("run.turn_n", { n: Math.max(1, turn) })}</b>${r.current.tool ? html` · <span class="e-mono">${r.current.tool}</span>` : ""} · ${t("run.since")} <ah-since since="${r.current.since}"></ah-since></span
    ></div>`;
}

function figure(value: string, label: string) {
  return html`<div class="glass-figure-line"><span class="glass-figure-line__value">${value}</span><span class="glass-figure-line__label">${label}</span></div>`;
}

/** Tokens, cost and the share read from the cache */
function costs(r: RunRow) {
  const tokens = (r.tokens_in ?? 0) + (r.tokens_out ?? 0);
  const read = r.cache_read ?? 0;
  const input = (r.tokens_in ?? 0) + read;
  const share = r.cache_read !== undefined && input > 0 ? read / input : null;
  return html`<div class="e-run-costs">
    <div class="e-stack-xs">
      ${figure(tokens > 0 ? num(tokens) : "–", t("run.tokens"))}
      ${tokens > 0 ? html`<span class="e-hint">${t("runs.tokens_split", { in: num(r.tokens_in ?? 0), out: num(r.tokens_out ?? 0) })}</span>` : ""}
    </div>
    <div class="e-stack-xs">${figure(cost(r), t("run.cost"))}</div>
    <div class="e-stack-xs">
      ${figure(share === null ? "–" : pct(share), t("run.cache"))}
      ${share === null ? "" : html`<glk-meter size="sm" tone="success" label="${t("run.cache_meter")}" value="${Math.round(share * 100)}"></glk-meter>`}
    </div>
  </div>`;
}

/** The end of a run as the sheet says it: escalated, failed or cancelled with its reason */
function endLine(r: RunRow) {
  const state = runState(r);
  if (!r.detail || state === "ok" || isOpen(state)) return "";
  const tone = state === "escalated" ? "warning" : state === "cancelled" || state === "skipped" ? "info" : "error";
  const word = t(`runs.st_${state}` as MessageKey);
  // In the UI's language where Ergando wrote the end (since 0.11.9: cancelled and by whom, skipped, given up)
  const detail = localDetail(locale(), { detail: r.detail, line: r.detail_line });
  return html`<glk-status tone="${tone}" size="sm"><b>${word.charAt(0).toUpperCase()}${word.slice(1)}:</b> ${detail}</glk-status>`;
}

function rowIcon(e: EventRow) {
  if (MODEL_TOOLS.has(e.tool)) return icon.cpu("leading");
  if (e.tool === "run.message") return icon.message("leading");
  if (e.tool === "human.ask") return icon.help("leading");
  // Self-scheduled runs: the tools and what the log says of a schedule
  if (e.tool === "schedule" || e.tool.startsWith("schedule.")) return icon.clock("leading");
  if (e.status === "waiting" || e.tool === "wait" || e.type === "wait.extended") return icon.clock("leading");
  if (e.type === "escalation.resolved") return icon.check("leading");
  if (e.status === "escalated") return icon.esc("leading");
  if (e.tool === "run.artifacts") return icon.file("leading");
  if (e.tool === EGRESS_TOOL) return icon.globe("leading");
  return icon.term("leading");
}

/**
 * The rows that still wait, by their index: a row of a wait (an approval, a question, a sleep, a batch)
 * says "waits" only while the run waits and no later row of its thread came after it but another one of the wait or
 * its extension; after the decision, the answer or the waking (the run is queued again) it is a row of the past, with
 * its time
 */
function stillWaiting(r: RunRow | undefined, events: EventRow[]): Set<number> {
  const waiting = new Set<number>();
  if (!r || r.ts_end || (r.status !== "waiting_approval" && r.status !== "waiting")) return waiting;
  const moved = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    const thread = e.thread_id ?? "main";
    if (e.status === "waiting") {
      if (!moved.has(thread)) waiting.add(i);
    } else if (e.type !== "wait.extended") moved.add(thread);
  }
  return waiting;
}

function rowBadge(e: EventRow, waits: boolean) {
  // A command's output is no outcome: stderr is no error, its title says which stream it is
  if (e.tool === "sandbox.output") return html`<span slot="trailing" class="e-hint e-nowrap">${clockTime(e.ts)}</span>`;
  if (e.policy) return html`<glk-badge slot="trailing" variant="error">${t("run.refused")}</glk-badge>`;
  if (e.denied) return html`<glk-badge slot="trailing" variant="error">${t("run.denied")}</glk-badge>`;
  if (e.simulated) return html`<glk-badge slot="trailing">${t("run.simulated")}</glk-badge>`;
  if (e.status === "error") return html`<glk-badge slot="trailing" variant="error">${egressOf(e)?.status ?? t("run.error")}</glk-badge>`;
  if (e.status === "escalated") return html`<glk-badge slot="trailing" variant="warning">${t("runs.st_escalated")}</glk-badge>`;
  if (e.status === "waiting") return waits ? html`<glk-badge slot="trailing" variant="warning">${t("run.waits")}</glk-badge>` : html`<span slot="trailing" class="e-hint e-nowrap">${clockTime(e.ts)}</span>`;
  // A thread ended by cancelling the run
  if (e.status === "cancelled") return html`<glk-badge slot="trailing">${t("runs.st_cancelled")}</glk-badge>`;
  // An access through the egress proxy: the answer's status where it has one
  const status = egressOf(e)?.status;
  if (status !== undefined) return html`<span slot="trailing" class="e-hint e-nowrap">${status} · ${clockTime(e.ts)}</span>`;
  return html`<span slot="trailing" class="e-hint e-nowrap">${MODEL_TOOLS.has(e.tool) ? clockTime(e.ts) : `ok · ${clockTime(e.ts)}`}</span>`;
}

/**
 * A row's line in the list: an access through the egress proxy in the UI's language, a row with a line (since 0.11.7)
 * in it too, else the log's words
 */
function rowLine(e: EventRow): string {
  return e.tool === EGRESS_TOOL ? egressLine(e) : localDetail(locale(), e);
}

/** What the policy refused, as the line under a turn and the event say it */
function refusal(e: EventRow): string {
  return e.tool === EGRESS_TOOL ? `${egressTitle(e)} · ${egressLine(e)}` : localDetail(locale(), e);
}

/** A row's title as the list shows it: the model's turn and thinking in words, a call by its tool */
export function rowTitle(e: EventRow): string {
  if (e.tool === "agent.turn") return t("run.model_turn");
  if (e.tool === "agent.thinking") return t("run.model_thinks");
  if (e.tool === "agent.finish") return t("run.model_done");
  if (e.tool === "sandbox.output") return t(e.status === "error" ? "run.output_err" : "run.output");
  if (e.tool === "run.artifacts") return t("run.results");
  if (e.type === "schedule.created" || e.type === "schedule.cancelled") return t(e.type === "schedule.created" ? "run.schedule_created" : "run.schedule_cancelled");
  if (e.tool === EGRESS_TOOL) return egressTitle(e);
  return e.tool;
}

/**
 * The activity turn by turn, in lists that fold, each counting its rows; with a thread picked
 * its rows alone, in its own turns, and the head names it
 */
export function activity<H extends RunViewHost>(host: H, events: EventRow[]) {
  const tabs = counts(events);
  const options = ACTIVITY_TABS.map((v) => ({ value: v, label: t(`run.tab_${v}` as MessageKey), badge: tabs[v] }));
  const list = turns(events, turnOwner(host))
    .map((turn) => ({ turn, items: turn.items.filter(({ e }) => inTab(e, host.tab)) }))
    .filter((x) => x.items.length > 0);
  const loading = Boolean(host.thread && host.threadView?.thread === host.thread && host.threadView.loading);
  const waits = stillWaiting(host.detail?.run, events);
  return html`<div class="ah-rowflex ah-between e-run-acthead">
      <h3 class="e-pane-title">${host.thread ? t("run.activity_thread", { thread: host.thread }) : t("runs.activity")}</h3>
      <glk-segmented
        size="sm"
        overflow="scroll"
        label="${t("run.filter")}"
        value="${host.tab}"
        options="${JSON.stringify(options)}"
        onglk-change=${(h: H, e: CustomEvent<{ value: ActivityTab }>) => {
          h.tab = e.detail.value;
        }}
      ></glk-segmented>
    </div>
    ${!host.thread && host.detail?.more_before ? html`<p class="e-hint">${t("runs.more_before", { count: events.length })}</p>` : ""}
    ${loading ? html`<glk-status tone="info" size="sm">${t("runs.loading")}</glk-status>` : ""}
    ${list.map(
      ({ turn, items }) => html`<glk-list collapsible header="${turn.n > 0 ? t("run.turn_n", { n: turn.n }) : events.some(isModelRow) ? t("runs.before_model") : t("runs.steps")}" class="e-run-turn">
        ${items.map(
          ({ e, i }) => html`<glk-list-item
            interactive
            wrap
            data-seq="${e.seq ?? ""}"
            title="${rowTitle(e)}"
            subtitle="${rowLine(e)}"
            onglk-click=${(h: H) => void h.openEvent(i)}
            >${rowIcon(e)}${rowBadge(e, waits.has(i))}</glk-list-item
          >`,
        )}
      </glk-list>
      ${items
        .filter(({ e }) => e.policy)
        .map(({ e }) => html`<glk-status tone="error" size="sm"><b>${t("run.policy")}:</b> ${refusal(e)}</glk-status>`)}`,
    )}
    ${events.length === 0 && !loading ? html`<p class="ah-muted">${t("runs.no_events")}</p>` : ""}
    ${list.length === 0 && events.length > 0 ? html`<p class="ah-muted">${t("run.tab_empty")}</p>` : ""}`;
}

// ---------- The run's threads ----------

/** A thread's status in the tree: the badge and word of the table's status parts ("Done", "Running") */
const THREAD_STATUS: Record<ThreadRow["status"], { variant: string; key: MessageKey }> = {
  running: { variant: "primary", key: "runs.part_running" },
  succeeded: { variant: "success", key: "runs.part_ok" },
  failed: { variant: "error", key: "runs.part_failed" },
  escalated: { variant: "warning", key: "runs.part_escalated" },
  cancelled: { variant: "", key: "runs.part_cancelled" },
};

/** A thread as its row names it: t1 · its title */
function threadLabel(x: ThreadRow): string {
  return x.title ? `${x.id} · ${x.title}` : x.id;
}

/** Words kept together, a middle dot between them: a line of a thread's figures wraps only there */
function figureLine(parts: string[]) {
  return html`<span class="e-thread-line">${parts.map((p, i) => html`${i > 0 ? " · " : ""}<span class="e-nowrap">${p}</span>`)}</span>`;
}

/** What a thread did, in two lines: whose role (the agent it borrows, or inline) and its turns; its tokens and cost */
function threadFigures(x: ThreadRow) {
  const tokens = x.tokens_in + x.tokens_out;
  return html`${figureLine([x.agent ?? t("run.thread_inline"), t("run.thread_turns", { count: x.turns })])}${figureLine([
    t("run.thread_tokens", { count: tokens, tokens: num(tokens) }),
    x.cost_usd === null ? "–" : usd(x.cost_usd),
  ])}`;
}

/**
 * The run's threads as a tree: the run at the root with its turns, each thread below it with its title,
 * status and figures. Picking one shows its rows alone in the activity, and the export takes only it; the root shows the
 * whole run. None before the run delegated.
 */
export function threadTree<H extends RunViewHost>(host: H) {
  const d = host.detail;
  const threads = d?.threads ?? [];
  if (!d || threads.length === 0) return "";
  const r = d.run;
  // A click on a row's figures picks it too: GlassKit leaves the trailing slot to the page (for buttons)
  const pick = (h: H, e: CustomEvent<{ value: string }>): void => {
    // The view draws the choice from its state
    e.preventDefault();
    const value = e.detail.value === "run" ? "" : e.detail.value;
    if (value !== h.thread) void h.pickThread(value);
  };
  return html`<div class="e-run-threads">
    <div class="ah-rowflex ah-between">
      <h3 class="e-pane-title">${t("run.threads")}</h3>
      <glk-badge>${threads.length}</glk-badge>
    </div>
    <glk-tree class="e-thread-tree" label="${t("run.threads_label")}" onglk-tree-select=${pick}>
      <glk-tree-item label="${t("run.thread_root", { agent: r.agent || r.skill })}" value="run" expanded selected="${host.thread === ""}">
        ${icon.runs("icon")}<span slot="trailing" class="e-nowrap" onclick=${(h: H) => h.thread !== "" && void h.pickThread("")}>${t("run.thread_turns", { count: r.turns ?? 0 })}</span>
        ${threads.map((x) => {
          const st = THREAD_STATUS[x.status] ?? THREAD_STATUS.running;
          const id = `e-thread-${r.run_id}-${x.id}`;
          return html`<glk-tree-item label="${threadLabel(x)}" value="${x.id}" selected="${host.thread === x.id}" aria-describedby="${id}">
            ${icon.agents("icon")}
            <span slot="trailing" class="e-thread-trail" id="${id}" onclick=${(h: H) => h.thread !== x.id && void h.pickThread(x.id)}
              ><glk-badge variant="${st.variant}">${t(st.key)}</glk-badge><span class="e-thread-figs">${threadFigures(x)}</span></span
            >
          </glk-tree-item>`.key(x.id);
        })}
      </glk-tree-item>
    </glk-tree>
    <p class="e-hint">${t("run.threads_hint")}</p>
  </div>`;
}

/** The run's head: which version of its agent, number and agent, its status, whether it is live */
export function runHeadline(r: RunRow, statusBadge: (r: RunRow) => unknown, live: boolean | null) {
  return html`<div class="e-pane-id">
    <span class="e-eyebrow">${typeof r.agent_version === "number" ? t("run.eyebrow", { version: r.agent_version }) : t("run.label")}</span>
    <div class="e-pane-name-row">
      <h2 class="e-pane-name">${runNo(r)} · ${r.agent || r.skill}</h2>
      ${statusBadge(r)}
      ${isOpen(runState(r)) && live !== null
        ? html`<span class="e-live" title="${live ? t("run.live_on") : t("run.live_off")}"><span class="${live ? "e-dot e-dot--on" : "e-dot e-dot--warn"}"></span>${live ? "" : t("run.reconnecting")}</span>`
        : ""}
    </div>
  </div>`;
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** An effort in words, as the form names the levels; another one as the connection gave it */
function effortWord(effort: string): string {
  return (EFFORTS as readonly string[]).includes(effort) ? t(`form.effort_${effort as (typeof EFFORTS)[number]}`) : effort;
}

/** What the run is: subject, source and trigger, model with the effort it ran with and connection, start and duration */
export function runFacts(r: RunRow) {
  return html`<dl class="e-kv">
    <dt>${t("runs.k_subject")}</dt>
    <dd>${r.subject || "–"}</dd>
    <dt>${t("run.k_trigger")}</dt>
    <dd>${r.source || "–"} · ${r.trigger || r.skill}${r.mode === "fast_path" ? ` · ${t("dry.fast_path")}` : ""}</dd>
    <dt>${t("runs.k_model")}</dt>
    <dd>
      ${r.model
        ? html`<span class="e-mono">${r.model}</span>${r.effort ? ` · ${t("run.effort", { level: effortWord(r.effort) })}` : ""} · ${r.provider || t("agents.default_provider")}`
        : t("runs.no_model")}
    </dd>
    <dt>${t("runs.k_start")}</dt>
    <dd>${dateTime(r.ts_start)} · ${r.ts_end || r.status !== "running" ? duration(r) : html`${t("run.running_for")} <ah-since since="${r.ts_start}"></ah-since>`}</dd>
  </dl>`;
}

/** Steps, where it is now, costs and how it ended */
export function runOverview(r: RunRow, events: EventRow[]) {
  const list = turns(events);
  return html`${steps(r, list)} ${nowLine(r, list)} ${endLine(r)} ${costs(r)}`;
}

// ---------- One event in detail ----------

/** What the model got back from a call, as the export shows it */
function resultOf(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const d = data as { content?: unknown; error?: unknown; summary?: unknown };
  if (typeof d.content === "string") {
    try {
      return JSON.stringify(JSON.parse(d.content), null, 2);
    } catch {
      return d.content;
    }
  }
  if (typeof d.error === "string") return d.error;
  return typeof d.summary === "string" ? d.summary : null;
}

/** Back from an event to its run */
export function closeEvent(h: RunViewHost): void {
  const seq = h.detail ? shownRows(h)[h.eventAt]?.seq : undefined;
  h.eventAt = -1;
  h.eventData = null;
  // The keyboard goes on where it was: at the entry that opened the event
  if (seq !== undefined) focusSoon(h, `glk-list-item[data-seq="${seq}"]`);
}

/** Puts the focus on what the next render shows, so it does not fall to the page when the pane under it changes */
export function focusSoon(h: HTMLElement, selector: string): void {
  requestAnimationFrame(() => requestAnimationFrame(() => (h.querySelector(selector) as HTMLElement | null)?.focus()));
}

/** What kind of entry an event is, in words */
function kindOf(type: string | undefined): string {
  switch (type) {
    case "tool.result":
      return t("run.kind_tool");
    case "model.response":
      return t("run.kind_model");
    case "approval.requested":
    case "approval.decided":
      return t("run.kind_approval");
    case "question.asked":
    case "question.answered":
      return t("run.kind_question");
    case "wait.started":
    case "wait.fired":
    case "wait.extended":
      return t("run.kind_wait");
    case "escalation.resolved":
      return t("run.kind_resolution");
    case "run.message":
      return t("run.kind_message");
    // Self-scheduled runs
    case "schedule.created":
    case "schedule.cancelled":
      return t("run.kind_schedule");
    case "sandbox.output":
      return t("run.kind_output");
    case "run.artifacts":
      return t("run.kind_artifacts");
    case "sandbox.egress":
      return t("run.kind_egress");
    case "run.result":
      return t("run.kind_end");
    case "run.escalation":
      return t("run.kind_escalation");
    case "run.error":
      return t("run.kind_error");
    case "notify.result":
      return t("run.kind_notice");
    // A thread the run delegated to begins or ends
    case "thread.started":
    case "thread.ended":
      return t("run.kind_thread");
    default:
      return t("run.kind_entry");
  }
}

/**
 * What kind of entry an event is, with its tool's class where the log names it ("Tool call ·
 * changing · at_most_once", "reading"); otherwise the event's type, as before the log named classes
 */
function kindLine(e: EventRow) {
  if (!e.delivery) return html`${kindOf(e.type)} · <span class="e-mono">${e.type ?? "–"}</span>`;
  if (e.delivery === "none") return html`${kindOf(e.type)} · ${t("run.class_none")}`;
  return html`${kindOf(e.type)} · ${t("run.class_change")} · <span class="e-mono">${e.delivery}</span>`;
}

/** The event's head: which of the run's rows, its turn and thread, its tool and state, back and forth */
export function eventHead<H extends RunViewHost>(host: H, events: EventRow[]) {
  const e = events[host.eventAt];
  if (!e) return "";
  const turn = turns(events, turnOwner(host)).find((x) => x.items.some(({ i }) => i === host.eventAt))?.n ?? 0;
  return html`<div class="e-pane-id">
      <span class="e-eyebrow">${t("run.event_eyebrow", { n: host.eventAt + 1, all: events.length, turn, thread: e.thread_id ?? "main" })}</span>
      <div class="e-pane-name-row">
        <h2 class="e-pane-name e-event-name" tabindex="-1"><span class="e-mono">${rowTitle(e)}</span></h2>
        ${rowBadge(e, stillWaiting(host.detail?.run, events).has(host.eventAt))}
      </div>
    </div>
    <div class="e-pane-actions">
      ${tip(
        t("run.event_prev"),
        html`<glk-button slot="trigger" aria-label="${t("run.event_prev")}" variant="tertiary" size="sm icon" disabled="${host.eventAt <= 0}" onclick=${(h: H) => void h.openEvent(h.eventAt - 1)}
          >${icon.left()}</glk-button
        >`,
      )}
      ${tip(
        t("run.event_next"),
        html`<glk-button slot="trigger" aria-label="${t("run.event_next")}" variant="tertiary" size="sm icon" disabled="${host.eventAt >= events.length - 1}" onclick=${(h: H) => void h.openEvent(h.eventAt + 1)}
          >${icon.right()}</glk-button
        >`,
      )}
      ${tip(t("run.event_back"), html`<glk-button slot="trigger" aria-label="${t("run.event_back")}" variant="tertiary" size="sm icon" onclick=${closeEvent}>${icon.close()}</glk-button>`)}
    </div>`;
}

/** What a human said in the event: a question with its choices and deadline, its answer, a decision's input */
function humanFacts(e: EventRow) {
  const args = e.type === "question.asked" ? (e.args as { question?: unknown; choices?: unknown; deadline?: unknown } | undefined) : undefined;
  const choices = Array.isArray(args?.choices) ? (args.choices as unknown[]).map(String) : [];
  return html`${typeof args?.question === "string" ? html`<dt>${t("run.k_question")}</dt><dd class="e-wrap e-prewrap">${args.question}</dd>` : ""}
  ${choices.length > 0 ? html`<dt>${t("run.k_choices")}</dt><dd class="e-wrap">${choices.join(" · ")}</dd>` : ""}
  ${typeof args?.deadline === "string" ? html`<dt>${t("run.k_deadline")}</dt><dd>${dateOnly(args.deadline)} · ${clockTime(args.deadline)}</dd>` : ""}
  ${e.choice ? html`<dt>${t("run.k_choice")}</dt><dd class="e-wrap">${e.choice}</dd>` : ""}
  ${e.input ? html`<dt>${e.type === "question.answered" ? t("run.k_answer") : t("run.k_input")}</dt><dd class="e-wrap e-prewrap">${e.input}</dd>` : ""}`;
}

/** The event in detail: kind and time, a refusal as such, its arguments and what the model got back */
export function eventBody<H extends RunViewHost>(host: H, events: EventRow[]) {
  const e = events[host.eventAt];
  if (!e) return "";
  const data = host.eventData?.data;
  const call = e.type === "tool.result" || e.type === "approval.requested";
  // A network access says its fields in words; its data follows as for every event
  const net = e.tool === EGRESS_TOOL;
  const args = net ? undefined : ((call && data && typeof data === "object" && "args" in data ? (data as { args?: unknown }).args : undefined) ?? e.args);
  const result = e.type === "tool.result" ? resultOf(data) : null;
  // The key of a call's effect: run and call
  const callId = data && typeof data === "object" && typeof (data as { id?: unknown }).id === "string" ? (data as { id: string }).id : "";
  const runId = host.detail?.run.run_id ?? "";
  return html`<div class="e-stack">
    <dl class="e-kv">
      <dt>${t("run.k_kind")}</dt>
      <dd>${kindLine(e)}</dd>
      <dt>${t("run.k_time")}</dt>
      <dd>${dateOnly(e.ts)} · ${clockTime(e.ts)}</dd>
      ${callId ? html`<dt>${t("run.k_key")}</dt><dd class="e-wrap"><span class="e-mono">${runId}:${callId}</span></dd>` : ""}
      ${net ? egressFacts(e) : ""}
      ${e.policy || (net && !egressNote(e)) ? "" : html`<dt>${t("run.k_detail")}</dt><dd class="e-wrap">${net ? egressNote(e) : rowLine(e) || "–"}</dd>`}
      ${humanFacts(e)}
    </dl>
    ${e.policy ? html`<glk-status tone="error"><b>${t("run.policy")}:</b> ${refusal(e)}</glk-status>` : ""}
    ${args !== undefined && args !== null ? html`<glk-code caption="${t("run.args")}" copy wrap max-height="260px" language="json" text="${JSON.stringify(args, null, 2)}"></glk-code>` : ""}
    ${host.eventLoading ? html`<glk-status tone="info" size="sm">${t("runs.loading")}</glk-status>` : ""}
    ${result !== null ? html`<glk-code caption="${t("run.result")}" copy wrap max-height="320px" text="${result}"></glk-code>` : ""}
    ${!call && data !== undefined && data !== null
      ? html`<glk-code caption="${t("run.data")}" copy wrap max-height="360px" language="json" text="${JSON.stringify(data, null, 2)}"></glk-code>`
      : ""}
    <glk-status tone="info" size="sm">${t("run.redacted")}</glk-status>
  </div>`;
}

/** Copies the event as the export shows it */
export function eventFoot<H extends RunViewHost>(host: H) {
  return html`<glk-button
    variant="tertiary"
    size="sm auto"
    disabled="${!host.eventData}"
    onclick=${(h: H) => {
      if (!h.eventData) return;
      void navigator.clipboard?.writeText(JSON.stringify(h.eventData, null, 2)).then(
        () => toast(t("run.event_copied"), "success"),
        () => undefined,
      );
    }}
    >${icon.copy()} ${t("run.event_copy")}</glk-button
  >`;
}
