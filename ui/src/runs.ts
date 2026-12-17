// The runs: a table of the runs with filter chips and their exact counts
// (runs.summary), a summary row over all runs of the filter, columns a device
// chooses, orders and sorts, pages through a pager, and rows to choose for
// cancelling or exporting several runs at once. A click on a row opens the run
// in a sheet at the end, modeless, so the table stays usable. The sheet shows
// what the run worked on, with which model and at what cost (US dollars, as the
// price tables), and its activity turn by turn; a tool call opens its arguments.
//
// Every load carries a number, and only the answer to the newest one counts:
// a slow answer for an earlier filter never lands under a later one. The
// filter lives in the shell (which passes it in as `chip` and hears of every
// change), so the overview can open the runs with one and coming back keeps it.

import { define, dispatch, html } from "hybrids";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { toast } from "./toast.js";
import { dateOnly, dateTime, num, t } from "./i18n/index.js";
import { api, type EventRow, type RunDetail, type RunQuery, type RunRow, type RunsSummary, type WaitRow } from "./api.js";
import {
  activity,
  closeEvent,
  eventBody,
  eventFoot,
  eventHead,
  focusSoon,
  rowTitle,
  runFacts,
  runHeadline,
  runOverview,
  shownRows,
  threadTree,
  turnOwner,
  turns,
  visibleRows,
  type ActivityTab,
  type ShownEvent,
  type ThreadView,
} from "./run-sheet.js";
import { followRunStream, type StreamHandle } from "./stream.js";
import "./artifacts.js";
import { isOpen, runState, type RunState } from "./run-state.js";
import { asking, questionBlock, questionOf, stateWord } from "./question.js";
import { chips as filterChips, focusLater, pane, sheetError } from "./panes.js";
import { sentenceChips, sentenceNote, sentenceQuery, type AppliedSentence } from "./assistant.js";
import { whoText } from "./versions.js";
import {
  cell,
  colLabel,
  columnsSheet,
  cost,
  DENSITY_PADDING,
  duration,
  isNumeric,
  loadPrefs,
  runNo,
  savePrefs,
  shownCols,
  SORTS,
  statusLabel,
  statusQuery,
  summaryCell,
  type ColKey,
  type ColPrefs,
  type StatusKey,
  type FilterKey,
  type StatusListState,
} from "./runs-table.js";

export type RunChip = "all" | "today" | "running" | "approval" | "question" | "escalated" | "error";
/** How often the counts and the summary row are read again while runs come in: each is an aggregation over the filter's runs */
const SUMMARY_EVERY_MS = 4_000;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function startOfToday(): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

const STATE_VARIANT: Record<RunState, string> = {
  queued: "",
  running: "primary",
  waiting: "warning",
  sleeping: "",
  ok: "success",
  escalated: "warning",
  skipped: "",
  error: "error",
  interrupted: "error",
  cancelled: "",
};

export function statusBadge(r: { status: string; outcome?: string | null; current?: { step?: string } | null }) {
  // A run on a question waits for an answer, not for an approval; one without hurry for its batch: the words of every
  // list of runs (stateWord)
  return html`<glk-badge variant="${STATE_VARIANT[runState(r)]}">${stateWord(r)}</glk-badge>`;
}

/** The number of the newest load per view and kind: an answer to an older one is dropped */
const loads = new WeakMap<HTMLElement, Record<string, number>>();
function ticket(host: HTMLElement, kind: string): () => boolean {
  const all = loads.get(host) ?? {};
  const n = (all[kind] ?? 0) + 1;
  all[kind] = n;
  loads.set(host, all);
  return () => loads.get(host)?.[kind] === n;
}

interface RunsHost extends HTMLElement {
  locale: string;
  /** Changes when the stream reports a run or a pass: the list loads again */
  stamp: number;
  /** The filter shown; set by the shell or a click on a chip */
  chip: RunChip;
  /** A status picked in the summary row's distribution: it filters instead of the chip */
  status: FilterKey | "";
  /** A day (YYYY-MM-DD, local) the runs started on: from a day of the overview's month */
  day: string;
  /** An agent's runs, and with it one of its triggers: from a node of the process graph */
  agent: string;
  trigger: string;
  /** "Filter with a sentence": the filter assistant.filter made of a sentence, under the chip */
  sentence: AppliedSentence | null;
  /** The column the table sorts by and which way */
  sortKey: string;
  sortDir: "ascending" | "descending";
  /** Filter, order and page size the rows belong to */
  rowsKey: string;
  rows: RunRow[];
  /** The page shown, from 1, and where each page known so far begins (cursors of runs.list) */
  page: number;
  cursors: string[];
  loading: boolean;
  /** The runs of the filter added up (runs.summary), and how many of them started today */
  summary?: RunsSummary;
  today?: number;
  /** The counts on the chips, over all runs */
  counts: Partial<Record<RunChip, number>>;
  /** Columns, row height and page size of this device (sheet "Columns") */
  prefs: ColPrefs;
  /** A narrow window: the rows are cards, with the short choice of columns */
  narrow: boolean;
  colsOpen: boolean;
  /** The statuses of the summary row stand open as a list */
  statusList: boolean;
  /** The runs chosen in the table, and the question before cancelling them */
  selected: string[];
  confirmBulk: boolean;
  bulkBusy: boolean;
  cancelSelected(): Promise<void>;
  exportSelected(): Promise<void>;
  openId: string;
  detail?: RunDetail;
  /** The thread picked in the run's tree: "" for the whole run, else t1, t2, … */
  thread: string;
  /** The picked thread's rows: its history from runs.events, then its live rows from the run's stream with the thread */
  threadView?: ThreadView;
  pickThread(thread: string): Promise<void>;
  tab: ActivityTab;
  /** The row whose event is open, its index in the run's rows; -1 none */
  eventAt: number;
  eventData: ShownEvent | null;
  eventLoading: boolean;
  openEvent(index: number): Promise<void>;
  /** Whether the open run's own stream is connected; null before it opened */
  live: boolean | null;
  /** With the rail: the run as a pane beside the table, or across the whole width */
  wide: boolean;
  full: boolean;
  exporting: boolean;
  /** The run's whole log, or with a thread only that thread's */
  exportRun(id: string, thread?: string): Promise<void>;
  /** A new try is being asked for */
  retrying: boolean;
  retry(id: string): Promise<void>;
  /** A decision on an approval is being sent */
  deciding: boolean;
  decide(id: string, decision: "approve" | "deny"): Promise<void>;
  /** The answer being written to the open run's question, and one being sent */
  answerText: string;
  answering: boolean;
  answer(id: string, choice?: string): Promise<void>;
  /** The question before cancelling is open */
  confirmCancel: boolean;
  cancelling: boolean;
  cancel(id: string): Promise<void>;
  /** The waits of the open run, when it sleeps (runs.waits) */
  waits: WaitRow[];
  /** A sleeping run is being woken (runs.wake) */
  waking: boolean;
  /** "Extend" a sleeping run: its wake-up later by a span (runs.extend) */
  extending: boolean;
  extend(id: string, by: string): Promise<void>;
  /** "Resolve the escalation" of an escalated run: a dialog with a note */
  confirmResolve: boolean;
  resolveNote: string;
  resolving: boolean;
  /** Why the resolution failed, as an alert inside its dialog: beside a modal the toast is not heard */
  resolveError: string;
  resolveEscalation(id: number): Promise<void>;
  /** A run to open, from the inbox: "<run id>|<stamp>" */
  reveal: string;
  wake(id: string): Promise<void>;
  /** The message being written to the open run (runs.message) */
  messageText: string;
  sending: boolean;
  sendMessage(id: string): Promise<void>;
  /** first: the first page of the filter shown; page: the page asked for; refresh: the page shown again (the first one) and the figures */
  load(kind?: "first" | "page" | "refresh", page?: number): Promise<void>;
  open(id: string): Promise<void>;
}

function chipQuery(chip: RunChip): RunQuery {
  if (chip === "today") return { since: startOfToday() };
  if (chip === "running") return { status: "running" };
  // Both wait in waiting_approval: for an approval, or for the answer to a question
  if (chip === "approval") return { status: "waiting_approval", step: "approval" };
  if (chip === "question") return { status: "waiting_approval", step: "question" };
  if (chip === "escalated") return { outcome: "escalated" };
  // Failed, also one cut off by the end of the process
  if (chip === "error") return { status: "failed" };
  return {};
}

/** The filter of the list as runs.list and runs.summary take it: a status picked in the summary row, else the chip */
function filterOf(host: RunsHost): RunQuery {
  // The status narrows what the chip shows: its distribution counted the chip's runs; a day narrows both. A
  // sentence's filter lies under them all: a chip, a status, a day or an agent of the graph of its own field wins
  return { ...sentenceQuery(host.sentence), ...chipQuery(host.chip), ...(host.status ? statusQuery(host.status) : {}), ...dayQuery(host.day), ...agentQuery(host) };
}

/** An agent and one of its triggers, as runs.list takes them (a trigger's id is its agent's own) */
function agentQuery(host: RunsHost): RunQuery {
  if (!host.agent) return {};
  return { agent: host.agent, ...(host.trigger ? { trigger: host.trigger } : {}) };
}

/** The local day YYYY-MM-DD as runs.list takes it: from its midnight to the next */
function dayQuery(day: string): RunQuery {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return {};
  const from = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const to = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1);
  return { since: from.toISOString(), until: to.toISOString() };
}

function sortOf(host: RunsHost): Pick<RunQuery, "sort" | "direction"> {
  return { sort: SORTS[host.sortKey as ColKey] ?? "start", direction: host.sortDir === "ascending" ? "asc" : "desc" };
}

function listKey(host: RunsHost): string {
  return JSON.stringify([host.chip, host.status, host.day, host.agent, host.trigger, sentenceQuery(host.sentence), sortOf(host), host.prefs.pageSize]);
}

/** A sentence's order, as the table's column and direction: "the most expensive" sorts by cost, the largest first */
const SENTENCE_SORT: Record<string, ColKey> = { start: "nr", cost: "cost", duration: "duration" };

/** A sentence's filter changed (applied, or a chip of it taken away): the frame keeps it, the list loads */
function sentenceChanged(h: RunsHost, next: AppliedSentence | null): void {
  h.sentence = next;
  dispatch(h, "sentence-change", { detail: next, bubbles: true });
}

// ---------- The figures: chips and summary row (runs.summary) ----------

const summaryTimers = new WeakMap<HTMLElement, { last: number; timer?: ReturnType<typeof setTimeout> }>();
/** Views where a refresh waited for a load under way */
const refreshAfter = new WeakSet<HTMLElement>();

/** The counts of the chips (over all runs) and the summary of the filter; while runs come in, at most every few seconds */
function loadSummaries(host: RunsHost, now = false): void {
  const state = summaryTimers.get(host) ?? { last: 0 };
  summaryTimers.set(host, state);
  const wait = state.last + SUMMARY_EVERY_MS - Date.now();
  if (!now && wait > 0) {
    state.timer ??= setTimeout(() => {
      state.timer = undefined;
      loadSummaries(host, true);
    }, wait);
    return;
  }
  if (state.timer) clearTimeout(state.timer);
  state.timer = undefined;
  state.last = Date.now();
  void readSummaries(host);
}

/** The browser's time zone: the summary row's weeks go by it, as its twelve weeks do */
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

async function readSummaries(host: RunsHost): Promise<void> {
  const current = ticket(host, "summary");
  const today = startOfToday();
  const f = filterOf(host);
  const plain = !f.status && !f.outcome && !f.since && !f.until && !f.agent && !f.trigger && !f.skill && !f.tool;
  // The filter's runs of today: its own start bound, or today's, whichever is later
  const todayOf = { ...f, since: f.since && f.since > today ? f.since : today };
  try {
    const [all, allToday, cur, curToday] = await Promise.all([
      api.runsSummary({ tz: ZONE }),
      api.runsSummary({ since: today, tz: ZONE }),
      plain ? null : api.runsSummary({ ...f, tz: ZONE }),
      plain || f.since === today ? null : api.runsSummary({ ...todayOf, tz: ZONE }),
    ]);
    if (!current()) return;
    const a = all.summary;
    host.counts = {
      all: a.total,
      today: allToday.summary.total,
      running: a.status.running ?? 0,
      // By their step: a server without steps counts all of waiting_approval as approvals
      approval: a.steps ? (a.steps.approval ?? 0) : (a.status.waiting_approval ?? 0),
      question: a.steps?.question ?? 0,
      escalated: a.outcome.escalated ?? 0,
      error: a.status.failed ?? 0,
    };
    host.summary = cur?.summary ?? a;
    host.today = plain ? allToday.summary.total : (curToday?.summary.total ?? host.summary.total);
    // The head says how many of all the filter shows ("9 of 235 · filter: …")
    host.dispatchEvent(new CustomEvent("runs-figures", { bubbles: true, composed: true, detail: { shown: host.summary.total, of: a.total, filtered: !plain } }));
  } catch {
    // the figures wait for the next try
  }
}

/** Saves a file the browser downloads (the export of chosen runs) */
/**
 * A run's whole log as one JSON file, page by page from runs.export: ergando-run-<number>.json; with a
 * thread only its events, ergando-run-<number>-t1.json, the file naming the thread
 */
export async function exportRunFile(id: string, thread?: string): Promise<void> {
  const events: unknown[] = [];
  let after = 0;
  let head: { run: RunRow; agent: unknown; format: string } | undefined;
  for (;;) {
    const page = await api.runExport(id, after, 200, thread);
    head ??= { format: page.format, run: page.run, agent: page.agent };
    events.push(...page.events);
    if (!page.more) break;
    after = page.last_seq;
  }
  const no = typeof head?.run.no === "number" ? head.run.no : id.slice(-8);
  download(`ergando-run-${no}${thread ? `-${thread}` : ""}.json`, JSON.stringify({ ...head, ...(thread ? { thread } : {}), events }, null, 2));
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---------- The open run, live ----------
//
// The sheet follows its run over the run's own stream: rows arrive as they are
// written, the run itself after every change of status or current. Reconnecting,
// the stream goes on after the last row it had (Last-Event-ID), exactly once.

const followers = new WeakMap<HTMLElement, { stream: StreamHandle; timers: Array<ReturnType<typeof setInterval>> }>();

/** How often the sheet reads a sleeping run's waits again: a watcher's checks and what it saw change without the run */
const WAITS_EVERY_MS = 30_000;
/** How often the tree reads a run's threads again while one runs and a thread is picked: the others' rows are not in its stream */
const THREADS_EVERY_MS = 5_000;
/** At most this often the tree's threads are read again (runs.get), however many rows come in */
const THREADS_GAP_MS = 1_000;
/** Pages of runs.events read for a thread picked in the tree; its stream brings whatever follows them */
const THREAD_PAGES = 10;

/** The tree's next read of the threads (runs.get), and when it read last */
const threadReads = new WeakMap<HTMLElement, { last: number; timer?: ReturnType<typeof setTimeout> }>();

function stopFollowing(host: HTMLElement): void {
  const f = followers.get(host);
  if (f) {
    f.stream.close();
    for (const timer of f.timers) clearInterval(timer);
  }
  followers.delete(host);
  const reads = threadReads.get(host);
  if (reads?.timer) clearTimeout(reads.timer);
  if (reads) reads.timer = undefined;
}

/** The waits of a sleeping run (what wakes it), none for one that does not sleep */
async function loadWaits(host: RunsHost, id: string, status: string): Promise<void> {
  const waits = status === "waiting" ? (await api.runWaits(id).catch(() => ({ waits: [] as WaitRow[] }))).waits : [];
  if (host.openId === id) host.waits = waits;
}

/** The run's threads again soon: a thread began, ended or worked; at most every THREADS_GAP_MS */
function threadsSoon(host: RunsHost, id: string): void {
  const state = threadReads.get(host) ?? { last: 0 };
  threadReads.set(host, state);
  if (state.timer) return;
  state.timer = setTimeout(
    () => {
      state.timer = undefined;
      state.last = Date.now();
      void readThreads(host, id);
    },
    Math.max(0, state.last + THREADS_GAP_MS - Date.now()),
  );
}

/**
 * The tree's threads as runs.get has them now. The run's own rows stay as its stream keeps them; with a thread picked
 * the stream follows only that thread, so the run's rows (its steps above the tree) come anew from runs.get too.
 */
async function readThreads(host: RunsHost, id: string): Promise<void> {
  const current = ticket(host, "threads");
  try {
    const fresh = await api.runDetail(id);
    const d = host.detail;
    if (!current() || host.openId !== id || !d || d.run.run_id !== id) return;
    const run = (fresh.run.rev ?? 0) >= (d.run.rev ?? 0) ? fresh.run : d.run;
    host.detail = host.thread ? { ...fresh, run } : { ...d, run, threads: fresh.threads ?? [] };
  } catch {
    // the tree keeps what it shows until the next look
  }
}

/** A new entry flashes once (glk-list-item's highlight()), once it is drawn */
function flash(host: HTMLElement, seq: number): void {
  requestAnimationFrame(() => {
    for (const item of host.querySelectorAll(`glk-list-item[data-seq="${seq}"]`)) (item as HTMLElement & { highlight?: () => void }).highlight?.();
  });
}

/**
 * Follows the open run from `after` on: its rows, or with a thread only that thread's rows, which go
 * to the thread's view; the run itself after every change, and its threads again when they changed.
 */
function follow(host: RunsHost, id: string, after: number, thread = ""): void {
  stopFollowing(host);
  const handle = followRunStream(
    id,
    after,
    (ev) => {
      const d = host.detail;
      if (host.openId !== id || !d || d.run.run_id !== id || host.thread !== thread) return;
      if (ev.type === "activity") {
        const seq = Number(ev.data.seq);
        const rows = (ev.data.rows as EventRow[] | undefined) ?? [];
        const newest = (list: EventRow[]): number => list.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
        if (thread) {
          const v = host.threadView;
          if (!v || v.thread !== thread || !(seq > newest(v.events))) return;
          host.threadView = { ...v, events: [...v.events, ...rows] };
        } else {
          if (!(seq > newest(d.events))) return;
          host.detail = { ...d, events: [...d.events, ...rows] };
        }
        flash(host, seq);
        // A thread's row (its beginning and end are rows too): its turns, tokens and cost in the tree change. A run
        // without threads reads nothing more, and an ended one is not read again
        if (rows.some((r) => (r.thread_id ?? "main") !== "main")) threadsSoon(host, id);
      } else if (ev.type === "run") {
        const row = ev.data as unknown as RunRow;
        if ((row.rev ?? 0) < (d.run.rev ?? 0)) return;
        const slept = d.run.status === "waiting";
        const changed = (row.rev ?? 0) > (d.run.rev ?? 0);
        host.detail = { ...d, run: row };
        // Fell asleep or woke: what wakes it now, or nothing
        if ((row.status === "waiting") !== slept) void loadWaits(host, id, row.status);
        // With a thread picked the stream brings only its rows: another one began or ended when the run changed
        if (thread && changed) threadsSoon(host, id);
      } else if (ev.type === "end") {
        if (thread) threadsSoon(host, id);
      }
    },
    // The dot in the run's head: live, or reconnecting
    (connected) => {
      if (host.openId === id && host.thread === thread) host.live = connected;
    },
    thread || undefined,
  );
  // A sleeping run's watcher checks without the run changing: its count and what it saw come from runs.waits
  const waits = setInterval(() => {
    if (host.openId === id && host.detail?.run.status === "waiting") void loadWaits(host, id, "waiting");
  }, WAITS_EVERY_MS);
  // With a thread picked, the other threads' turns and tokens change without a row in its stream: read again while one runs
  const timers = [waits];
  if (thread)
    timers.push(
      setInterval(() => {
        const d = host.detail;
        if (host.openId === id && host.thread === thread && d && isOpen(runState(d.run)) && (d.threads ?? []).some((x) => x.status === "running")) threadsSoon(host, id);
      }, THREADS_EVERY_MS),
    );
  followers.set(host, { stream: handle, timers });
}

/**
 * A thread picked in the tree: its rows from runs.events with the thread, page by page, then live from
 * its last row on with the run's stream for that thread (Last-Event-ID goes on from there)
 */
async function showThread(host: RunsHost, id: string, thread: string): Promise<void> {
  const current = ticket(host, "thread");
  stopFollowing(host);
  host.live = null;
  host.threadView = { thread, events: [], loading: true };
  const events: EventRow[] = [];
  let after = 0;
  try {
    for (let i = 0; i < THREAD_PAGES; i++) {
      const page = await api.runEvents(id, after, 500, thread);
      if (!current() || host.openId !== id || host.thread !== thread) return;
      events.push(...page.events);
      after = page.last_seq;
      if (!page.more) break;
    }
  } catch (err) {
    if (!current() || host.openId !== id || host.thread !== thread) return;
    toast(message(err), "error");
  }
  host.threadView = { thread, events, loading: false };
  follow(host, id, after, thread);
}

/**
 * The run in the sheet again, as it is now (a stream event changed something),
 * unless its own stream keeps it current or it has ended: an ended run changes
 * no more, and every event of the global stream would fetch it again
 */
async function refreshDetail(host: RunsHost): Promise<void> {
  const id = host.openId;
  if (!id || !host.detail || host.detail.run.run_id !== id) return;
  if (followers.get(host)?.stream.connected) return;
  if (host.detail?.run.run_id === id && !isOpen(runState(host.detail.run))) return;
  const current = ticket(host, "detail");
  try {
    const d = await api.runDetail(id);
    if (current() && host.openId === id) host.detail = d;
  } catch {
    // the sheet keeps what it shows until the next event
  }
}

/** A status or day the view changed: the frame keeps it, so Live and back shows the same list */
function filterChanged(h: RunsHost): void {
  dispatch(h, "filter-change", { detail: { status: h.status, day: h.day, agent: h.agent, trigger: h.trigger }, bubbles: true });
}

function chips(host: RunsHost) {
  const options = (["all", "today", "running", "approval", "question", "escalated", "error"] as const).map((c) => ({ value: c, label: t(`runs.chip_${c}`), count: host.counts[c] }));
  return filterChips<RunsHost, RunChip>(t("runs.filter"), host.chip, options, (h, v) => {
    // A chip ends a status picked in the summary row and a day from the overview's month ("Today" must not keep
    // the day); the observer of chip loads, the same chip again loads here
    const same = h.chip === v;
    const narrowed = h.status !== "" || h.day !== "" || h.agent !== "";
    h.status = "";
    h.day = "";
    h.agent = "";
    h.trigger = "";
    h.chip = v;
    dispatch(h, "chip-change", { detail: v, bubbles: true });
    if (same || narrowed) void h.load("first");
  });
}

/** A status picked in the summary row's distribution, as a chip that takes it away again */
/** The day a filter came with (a day of the overview's month), as a chip that takes it away */
function dayChip(host: RunsHost) {
  const q = dayQuery(host.day);
  if (!q.since) return "";
  return html`<glk-badge
    interactive
    action
    selected
    onglk-click=${(h: RunsHost) => {
      h.day = "";
      filterChanged(h);
    }}
    >${t("runs.day_filter", { day: dateOnly(q.since) })} <span aria-hidden="true">×</span><span class="e-sr">${t("runs.status_filter_clear")}</span></glk-badge
  >`;
}

/** The agent, and its trigger, a node of the process graph opened the list with, as a chip that takes them away */
function agentChip(host: RunsHost) {
  if (!host.agent) return "";
  return html`<glk-badge
    interactive
    action
    selected
    onglk-click=${(h: RunsHost) => {
      h.agent = "";
      h.trigger = "";
      filterChanged(h);
    }}
    >${host.trigger ? t("runs.trigger_filter", { agent: host.agent, trigger: host.trigger }) : t("runs.agent_filter", { agent: host.agent })} <span aria-hidden="true">×</span
    ><span class="e-sr">${t("runs.status_filter_clear")}</span></glk-badge
  >`;
}

function statusChip(host: RunsHost) {
  if (!host.status) return "";
  const label = statusLabel(host.status);
  // The badge takes its name from its text: the cross is for the eye, "remove the filter" for the ear. A click takes
  // the filter away instead of choosing it: a plain button (action), selected only for the look
  return html`<glk-badge
    interactive
    action
    selected
    onglk-click=${(h: RunsHost) => {
      h.status = "";
      filterChanged(h);
      void h.load("first");
    }}
    >${t("runs.status_filter", { status: label })} <span aria-hidden="true">×</span><span class="e-sr">${t("runs.status_filter_clear")}</span></glk-badge
  >`;
}

/**
 * The cells of a row as one template, its markup made once per set of columns:
 * glk-table puts its checkbox cell into every row, and Hybrids, patching an
 * array of cells, moved its cells past that one (two boxes in the head). One
 * template per row keeps every cell where it is; a new set of columns makes a
 * new table (see table()).
 */
const rowParts = new Map<string, TemplateStringsArray>();
function rowTemplate(tag: "td" | "th", opens: string[], values: unknown[]) {
  const id = `${tag}|${opens.join("|")}`;
  let parts = rowParts.get(id);
  if (!parts) {
    const list = opens.map((open, i) => (i === 0 ? open : `</${tag}>${open}`));
    list.push(`</${tag}>`);
    parts = Object.freeze(Object.assign([...list], { raw: [...list] })) as unknown as TemplateStringsArray;
    rowParts.set(id, parts);
  }
  return html(parts, ...values);
}

function numClass(k: ColKey): string {
  return isNumeric(k) ? ' class="glass-table__num"' : "";
}

/** The first cell: the run's number and agent, which open it, its trigger below */
function nrCell(r: RunRow) {
  return html`<div class="e-cell">
    <button class="e-link e-runlink" type="button" aria-label="${t("runs.open", { agent: r.agent || r.skill, subject: r.subject })}" onclick=${(h: RunsHost) => h.open(r.run_id)}>
      <span class="e-runno">${runNo(r)}</span> ${r.agent || r.skill}
    </button>
    <span class="e-cell-sub">${r.trigger || r.skill}</span>
  </div>`;
}

/**
 * The table's markup, made once per set of columns: the header and summary
 * cells stand in it as fixed cells. glk-table puts its checkbox cell in the
 * head when it connects; with the cells still to come from an expression, it
 * found the head row empty and put the box at its end, and a second one at its
 * start after the cells came. A new set of columns makes a new table.
 */
const tableParts = new Map<string, TemplateStringsArray>();
function tableStrings(cols: ColKey[], beside: boolean, narrow: boolean): TemplateStringsArray {
  const id = `${cols.join(",")}|${beside ? "b" : ""}|${narrow ? "n" : ""}`;
  const known = tableParts.get(id);
  if (known) return known;
  const head = (k: ColKey) => `<th${numClass(k)}${SORTS[k] ? ` data-sort="${k}"` : ""}>`;
  const sum = (k: ColKey) => `<th${numClass(k)}>`;
  const list = [
    // Beside a run the table has its compact columns, which still fit as a table in 560px; elsewhere cards below 760px
    `<glk-table class="${narrow ? "e-runs-narrow" : ""}" list-below="${beside ? "560px" : "760px"}" sticky-first selectable select-label="`,
    '" select-all-label="',
    '" sort="',
    '" direction="',
    '" selected="',
    '" style="',
    '" onglk-table-sort=',
    " onglk-table-select=",
    `><table><thead><tr>${head(cols[0]!)}`,
    ...cols.slice(1).map((k) => `</th>${head(k)}`),
    `</th></tr><tr data-summary>${sum(cols[0]!)}`,
    ...cols.slice(1).map((k) => `</th>${sum(k)}`),
    "</th></tr></thead><tbody>",
    '</tbody></table><glk-empty slot="empty" title="',
    '"></glk-empty></glk-table>',
  ];
  const parts = Object.freeze(Object.assign([...list], { raw: [...list] })) as unknown as TemplateStringsArray;
  tableParts.set(id, parts);
  return parts;
}

/** The statuses of the summary row as a list in its popover: drawn while it is open */
function statusList(host: RunsHost): StatusListState<RunsHost> {
  return {
    open: host.statusList,
    set: (h, open) => {
      h.statusList = open;
    },
  };
}

function table(host: RunsHost) {
  // Beside an open run, and as cards on a narrow screen, only the columns that still fit
  const cols = shownCols(host.prefs, host.openId !== "" || host.narrow);
  const s = host.summary;
  const pick = (h: RunsHost, key: StatusKey): void => {
    h.status = key;
    h.selected = [];
    filterChanged(h);
    void h.load("first");
  };
  const cellsOf = (r: RunRow) =>
    rowTemplate(
      "td",
      cols.map((k) => (isNumeric(k) ? '<td class="glass-table__num e-num">' : k === "subject" ? '<td class="e-fill">' : "<td>")),
      cols.map((k) => (k === "nr" ? nrCell(r) : cell(r, k, statusBadge))),
    );
  const values: unknown[] = [
    t("runs.select_row"),
    t("runs.select_all"),
    host.sortKey,
    host.sortDir,
    host.selected,
    { "--gl-table-cell-padding": DENSITY_PADDING[host.prefs.density] },
    (h: RunsHost, e: CustomEvent<{ key: string; direction: "ascending" | "descending" }>) => {
      h.sortKey = e.detail.key;
      h.sortDir = e.detail.direction;
      void h.load("first");
    },
    (h: RunsHost, e: CustomEvent<{ keys: string[] }>) => {
      h.selected = [...e.detail.keys];
    },
    ...cols.map((k) => colLabel(k)),
    // The summary row stays, its cells empty until the figures are there
    // As cards (a narrow window) the head is hidden: its distribution's buttons would be reached without being seen
    ...cols.map((k) => (s && s.total > 0 && !host.narrow ? summaryCell<RunsHost>(k, s, host.today, pick, statusList(host)) : "")),
    host.rows.map((r) => html`<tr data-key="${r.run_id}" class="${host.openId === r.run_id ? "e-row-on" : ""}">${cellsOf(r)}</tr>`.key(r.run_id)),
    host.loading ? t("runs.loading") : t("runs.none"),
  ];
  const beside = host.wide && host.openId !== "";
  return [`${cols.join(",")}|${beside}|${host.narrow}`].map((id) => html(tableStrings(cols, beside, host.narrow), ...values).key(id));
}

/** The chosen runs: how many, cancel them, export them, choose none */
function selectionBar(host: RunsHost) {
  if (host.selected.length === 0) return "";
  return html`<div class="e-selbar" role="group" aria-label="${t("runs.sel_label")}">
    <b>${t("runs.sel_count", { count: host.selected.length })}</b>
    <span class="e-grow"></span>
    <glk-button
      variant="tertiary"
      size="sm auto"
      disabled="${host.bulkBusy}"
      onclick=${(h: RunsHost) => {
        h.confirmBulk = true;
      }}
      >${icon.stop()} ${t("runs.sel_cancel")}</glk-button
    >
    <glk-button variant="tertiary" size="sm auto" disabled="${host.bulkBusy}" onclick=${(h: RunsHost) => h.exportSelected()}>${icon.download()} ${t("runs.sel_export")}</glk-button>
    ${tip(
      t("runs.sel_clear"),
      html`<glk-button
        slot="trigger" aria-label="${t("runs.sel_clear")}"
        variant="tertiary"
        size="sm icon"
        onclick=${(h: RunsHost) => {
          h.selected = [];
        }}
        >${icon.close()}</glk-button
      >`,
    )}
  </div>`;
}

/** Before cancelling chosen runs: what it does to each */
function bulkModal(host: RunsHost) {
  const close = (h: RunsHost): void => {
    h.confirmBulk = false;
  };
  return html`<glk-modal close-label="${t("common.close")}" open="${host.confirmBulk}" title="${t("runs.sel_cancel_title", { count: host.selected.length })}" onglk-close=${close}>
    <p>${t("runs.sel_cancel_text")}</p>
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${close}>${t("runs.cancel_keep")}</button>
      <button
        class="glass-modal__action glass-modal__action--danger"
        type="button"
        onclick=${(h: RunsHost) => {
          h.confirmBulk = false;
          void h.cancelSelected();
        }}
      >
        ${t("runs.sel_cancel")}
      </button>
    </div>
  </glk-modal>`;
}

/** The pages of the list (glk-pager): the page shown, of how many, and how many runs a page holds */
function pager(host: RunsHost) {
  const total = Math.max(host.summary?.total ?? 0, host.rows.length);
  if (total === 0) return "";
  return html`<glk-pager
    page="${host.page}"
    page-size="${host.prefs.pageSize}"
    total="${total}"
    page-sizes="25,50,100"
    label="${t("runs.pages")}"
    range-label="${t("runs.pager_range")}"
    prev-label="${t("runs.pager_prev")}"
    next-label="${t("runs.pager_next")}"
    page-label="${t("runs.pager_page")}"
    size-label="${t("runs.pager_size")}"
    onglk-page-change=${(h: RunsHost, e: CustomEvent<{ page: number }>) => {
      // The pager moves once the rows are there
      e.preventDefault();
      void h.load("page", e.detail.page);
    }}
    onglk-page-size-change=${(h: RunsHost, e: CustomEvent<{ pageSize: number }>) => {
      e.preventDefault();
      const prefs = { ...h.prefs, pageSize: e.detail.pageSize };
      h.prefs = prefs;
      savePrefs(prefs);
      void h.load("first");
    }}
  ></glk-pager>`;
}

/** A run that can still be cancelled (runs.cancel): waiting, running or waiting for an approval */
function cancellable(r: RunRow): boolean {
  return r.status === "queued" || r.status === "running" || r.status === "waiting_approval" || r.status === "waiting";
}

/** A run that may get a new try (runs.retry): failed, cut off, cancelled or escalated */
function retryable(r: RunRow): boolean {
  const state = runState(r);
  return state === "error" || state === "interrupted" || state === "cancelled" || state === "escalated";
}

/** A run that waits for an approval: what it waits for, the call's arguments, what a denial does */
function approvalBlock(r: RunRow, events: EventRow[]) {
  const tool = r.current?.tool ?? "–";
  const waiting = [...events].reverse().find((e) => e.status === "waiting" && e.tool === tool);
  return html`<glk-status tone="warning" size="sm">${t("runs.approval_pending", { tool })}</glk-status>
    ${waiting?.args
      ? html`<glk-code caption="${t("runs.approval_args", { tool })}" copy wrap max-height="220px" language="json" text="${JSON.stringify(waiting.args, null, 2)}"></glk-code>`
      : ""}
    <p class="e-hint">${t("runs.deny_hint")}</p>`;
}

/** What a sleeping run waits for: a timer, a watcher's condition or a signal */
function sleepLine(host: RunsHost, until: string): string {
  const w = host.waits.find((x) => x.state === "open");
  if (w?.kind === "batch") return batchLine(host.detail?.run ?? null, w, until);
  if (w?.kind === "event") return t("runs.waiting_signal", { key: w.key ?? "", until });
  return t(w?.kind === "until" ? "runs.watching_until" : "runs.sleeping", { until });
}

/**
 * A run waiting for a batch: its turn, when it went into which batch, or that it goes out with the
 * next one; until when it waits at the latest
 */
function batchLine(r: RunRow | null, w: WaitRow | undefined, until: string): string {
  const id = r?.current?.batch_id ?? w?.batch?.batch_id;
  const at = r?.current?.submitted_at ?? w?.batch?.submitted_at;
  const turn = w?.batch?.turn ?? Number((r?.current?.call ?? "").split("_").pop() ?? 0);
  return id && at ? t("runs.batch_submitted", { turn, at: dateTime(at), id, until }) : t("runs.batch_pending", { turn, until });
}

/** Waiting for a batch: the run's own step says so, before its waits are loaded */
const batching = (host: RunsHost, r: RunRow): boolean => r.current?.step === "batch" || host.waits.some((w) => w.state === "open" && w.kind === "batch");

/** A watcher of a sleeping run: how often it checked and what it saw last */
function watching(host: RunsHost) {
  const w = host.waits.find((x) => x.state === "open" && x.kind === "until");
  if (!w) return "";
  return html`<p class="e-hint">${t("runs.watching", { count: w.checks })}${w.last_seen ? html` · ${t("runs.last_seen")} <span class="e-mono e-mono--wrap">${w.last_seen.slice(0, 200)}</span>` : ""}</p>`;
}

/** A run that takes messages (runs.message): on the model rail and not ended */
function messageable(r: RunRow): boolean {
  return r.mode === "agent" && cancellable(r);
}

/**
 * A message into the run: the run reads it before its next
 * model request; one that waits for an approval keeps it until it goes on.
 * Ctrl/⌘+Enter or the button sends.
 */
function messageField(host: RunsHost, r: RunRow, slot: string) {
  const send = (h: RunsHost): void => {
    void h.sendMessage(r.run_id);
  };
  return html`<glk-textarea
    slot="${slot}"
    class="e-message"
    label="${t("runs.message_label")}"
    label-hidden
    rows="1"
    maxlength="20000"
    placeholder="${t("runs.message_placeholder")}"
    hint="${asking(r) ? t("runs.message_hint_question") : r.status === "waiting_approval" ? t("runs.message_hint_waiting") : r.status === "waiting" ? t(r.current?.step === "batch" ? "runs.message_hint_batch" : "runs.message_hint_sleeping") : ""}"
    value="${host.messageText}"
    onglk-input=${(h: RunsHost, e: Event) => {
      h.messageText = String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
    }}
    onkeydown=${(h: RunsHost, e: KeyboardEvent) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
        e.preventDefault();
        send(h);
      }
    }}
    ><glk-button slot="actions" id="run-message-send" aria-label="${t("runs.message_send")}" variant="primary" size="sm icon" disabled="${host.sending || host.messageText.trim() === ""}" onclick=${send}
      >${icon.send()}</glk-button
    ></glk-textarea
    ><glk-tooltip slot="${slot}" for="run-message-send" as-label placement="top">${t("runs.message_send")}</glk-tooltip>`;
}

/** Before cancelling: what it does, in a small dialog (a waiting run ends at once, a running one after its step) */
function cancelModal(host: RunsHost, r: RunRow) {
  const close = (h: RunsHost): void => {
    h.confirmCancel = false;
  };
  return html`<glk-modal close-label="${t("common.close")}" open="${host.confirmCancel}" title="${t("runs.cancel_title")}" onglk-close=${close}>
    <p>${t("runs.cancel_text")}</p>
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${close}>${t("runs.cancel_keep")}</button>
      <button
        class="glass-modal__action glass-modal__action--danger"
        type="button"
        onclick=${(h: RunsHost) => {
          h.confirmCancel = false;
          void h.cancel(r.run_id);
        }}
      >
        ${t("runs.cancel")}
      </button>
    </div>
  </glk-modal>`;
}

/** What a run's state asks a human about, above its facts: a cancel under way, an approval, a sleep, messages waiting */
function stateBlocks(host: RunsHost, r: RunRow, events: EventRow[]) {
  return html`${r.cancel_requested && r.status === "running" ? html`<glk-status tone="warning" size="sm">${t("runs.cancel_pending", { by: whoText(r.cancel_requested.by) })}</glk-status>` : ""}
    ${asking(r)
      ? questionBlock<RunsHost>(r, questionOf(r, events), {
          text: host.answerText,
          busy: host.answering,
          compact: true,
          onText: (h, value) => {
            h.answerText = value;
          },
          onAnswer: (h, choice) => void h.answer(r.run_id, choice),
        })
      : r.status === "waiting_approval"
        ? approvalBlock(r, events)
        : ""}
    ${r.status === "waiting_approval" && messageable(r) ? messageField(host, r, "") : ""}
    ${r.status === "waiting" && batching(host, r)
      ? html`<glk-status tone="info" size="sm">${batchLine(r, host.waits.find((w) => w.state === "open" && w.kind === "batch"), r.current?.until ? dateTime(r.current.until) : "–")}</glk-status>
          <div class="ah-rowflex">
            <glk-button variant="tertiary" size="sm auto" disabled="${host.waking}" onclick=${(h: RunsHost) => h.wake(r.run_id)}>${icon.clock()} ${t("runs.batch_now")}</glk-button>
          </div>`
      : ""}
    ${r.status === "waiting" && !batching(host, r)
      ? html`<glk-status tone="info" size="sm">${sleepLine(host, r.current?.until ? dateTime(r.current.until) : "–")}</glk-status>
          ${watching(host)}
          <div class="ah-rowflex">
            <glk-button class="e-wake" variant="tertiary" size="sm auto" disabled="${host.waking}" onclick=${(h: RunsHost) => h.wake(r.run_id)}>${icon.clock()} ${t("runs.wake")}</glk-button>
            <glk-menu placement="start" onglk-select=${(h: RunsHost, e: CustomEvent<{ value: string }>) => void h.extend(r.run_id, e.detail.value)}>
              <glk-button class="e-extend" slot="trigger" variant="tertiary" size="sm auto" disabled="${host.extending}">${icon.history()} ${t("run.extend")}</glk-button>
              <glk-menu-item value="1h">${t("run.extend_1h")}</glk-menu-item>
              <glk-menu-item value="1d">${t("run.extend_1d")}</glk-menu-item>
              <glk-menu-item value="3d">${t("run.extend_3d")}</glk-menu-item>
            </glk-menu>
          </div>`
      : ""}
    ${(r.pending_messages ?? 0) > 0 && cancellable(r) ? html`<glk-status tone="info" size="sm">${t("runs.messages_pending", { count: r.pending_messages ?? 0 })}</glk-status>` : ""}
    ${r.escalation_id && r.escalation_resolved ? html`<glk-status tone="success" size="sm">${t("run.escalation_resolved", { id: r.escalation_id })}</glk-status>` : ""}`;
}

/** An escalated run whose escalation is open: resolving it takes a note */
const resolvable = (r: RunRow): boolean => typeof r.escalation_id === "number" && !r.escalation_resolved;

/** Resolving an escalation: what the human did about it, in a small dialog */
function resolveModal(host: RunsHost, r: RunRow) {
  if (!resolvable(r)) return "";
  const close = (h: RunsHost): void => {
    h.confirmResolve = false;
    h.resolveError = "";
  };
  return html`<glk-modal close-label="${t("common.close")}" open="${host.confirmResolve}" title="${t("run.resolve_title", { id: r.escalation_id ?? 0 })}" onglk-close=${close}>
    <glk-textarea
      label="${t("inbox.resolve_note")}"
      rows="3"
      maxlength="2000"
      placeholder="${t("inbox.resolve_note_ph")}"
      value="${host.resolveNote}"
      onglk-input=${(h: RunsHost, e: Event) => {
        h.resolveNote = String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
      }}
    ></glk-textarea>
    ${sheetError(host.resolveError)}
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${close}>${t("run.resolve_keep")}</button>
      <button class="glass-modal__action glass-modal__action--primary" type="button" disabled="${host.resolving}" onclick=${(h: RunsHost) => void h.resolveEscalation(r.escalation_id ?? 0)}>
        ${t("inbox.resolve")}
      </button>
    </div>
  </glk-modal>`;
}

/** The run's foot: what its state allows, the export once it ended; in the narrower pane small buttons */
function runActions(host: RunsHost, r: RunRow, slot: string, size = "") {
  return html`${!isOpen(runState(r))
      ? html`<glk-button class="e-export" slot="${slot}" size="${size}" variant="tertiary" disabled="${host.exporting}" onclick=${(h: RunsHost) => h.exportRun(r.run_id, h.thread || undefined)}
          >${icon.download()} ${host.thread ? t("run.export_thread", { thread: host.thread }) : t("run.export")}</glk-button
        >`
      : ""}
    ${resolvable(r)
      ? html`<glk-button
          slot="${slot}"
          size="${size}"
          variant="primary"
          onclick=${(h: RunsHost) => {
            h.confirmResolve = true;
            h.resolveError = "";
          }}
          >${icon.check()} ${t("run.resolve")}</glk-button
        >`
      : ""}
    ${retryable(r) ? html`<glk-button class="e-retry" slot="${slot}" size="${size}" variant="${resolvable(r) ? "tertiary" : "primary"}" disabled="${host.retrying}" onclick=${(h: RunsHost) => h.retry(r.run_id)}>${icon.refresh()} ${t("runs.retry")}</glk-button>` : ""}
    ${r.status === "waiting_approval" && !asking(r)
      ? html`<glk-button slot="${slot}" size="${size}" variant="tertiary" disabled="${host.deciding}" onclick=${(h: RunsHost) => h.decide(r.run_id, "deny")}>${icon.err()} ${t("runs.deny")}</glk-button
          ><glk-button slot="${slot}" size="${size}" variant="primary" disabled="${host.deciding}" onclick=${(h: RunsHost) => h.decide(r.run_id, "approve")}>${icon.ok()} ${t("runs.approve")}</glk-button>`
      : ""}
    ${asking(r) && questionOf(r, host.detail?.run.run_id === r.run_id ? host.detail.events : [])?.choices.length === 0
      ? html`<glk-button slot="${slot}" size="${size}" variant="primary" disabled="${host.answering || host.answerText.trim() === ""}" onclick=${(h: RunsHost) => h.answer(r.run_id)}
          >${icon.send()} ${t("question.answer_button")}</glk-button
        >`
      : ""}
    ${messageable(r) && r.status !== "waiting_approval" ? messageField(host, r, slot) : ""}
    ${cancellable(r) && (r.status !== "waiting_approval" || asking(r))
      ? html`<glk-button
          class="e-cancel"
          slot="${slot}"
          size="${size}"
          variant="${messageable(r) ? "tertiary" : "secondary"}"
          aria-label="${t("runs.cancel")}"
          disabled="${host.cancelling || Boolean(r.cancel_requested)}"
          onclick=${(h: RunsHost) => {
            h.confirmCancel = true;
          }}
          >${icon.stop()} ${messageable(r) ? t("runs.cancel_short") : t("runs.cancel")}</glk-button
        >`
      : ""}`;
}

/** The run's body: its state, its facts, steps and costs, its results, its activity (one row per event) */
function runBody(host: RunsHost, r: RunRow, events: EventRow[]) {
  const rows = visibleRows(events);
  const kept = rows.filter((e) => e.type === "run.artifacts").at(-1);
  const tree = threadTree(host);
  // The threads before the activity they filter, at every width
  return html`<div class="e-stack">${stateBlocks(host, r, events)} ${runFacts(r)} <hr class="e-hr" /> ${runOverview(r, rows)}
    ${kept ? html`<hr class="e-hr" /><ah-run-artifacts locale="${host.locale}" run="${r.run_id}" marker="${kept.seq ?? 0}"></ah-run-artifacts>` : ""}
    ${tree ? html`<hr class="e-hr" />${tree}` : ""}
    <hr class="e-hr" /> ${activity(host, shownRows(host))}</div>`;
}

const closeRun = (h: RunsHost): void => {
  const id = h.openId;
  // The keyboard goes on at the run's row, not at the top of the page
  if (id) focusSoon(h, `tr[data-key="${CSS.escape(id)}"] .e-link`);
  h.openId = "";
  h.detail = undefined;
  h.thread = "";
  h.threadView = undefined;
  h.full = false;
  h.eventAt = -1;
  h.eventData = null;
  stopFollowing(h);
};

/** One run as a pane beside the table (with the rail): its head with open fully and close, body, foot; or one of its events */
function runPane(host: RunsHost) {
  const d = host.detail;
  const r = d?.run;
  if (!d || !r) return pane(null, html`<glk-status tone="info" size="sm">${t("runs.loading")}</glk-status>`, { label: t("run.label"), cls: "e-pane--run" });
  if (host.eventAt >= 0)
    return pane(eventHead(host, shownRows(host)), eventBody(host, shownRows(host)), { label: t("run.event_label"), cls: "e-pane--run", foot: html`<div class="ah-rowflex ah-end">${eventFoot(host)}</div>` });
  return pane(
    html`${runHeadline(r, statusBadge, host.live)}
      <div class="e-pane-actions">
        ${tip(
          host.full ? t("run.narrow") : t("run.full"),
          html`<glk-button
            slot="trigger" aria-label="${host.full ? t("run.narrow") : t("run.full")}"
            variant="tertiary"
            size="sm icon"
            onclick=${(h: RunsHost) => {
              h.full = !h.full;
            }}
            >${host.full ? icon.shrink() : icon.expand()}</glk-button
          >`,
        )}
        ${tip(t("run.close"), html`<glk-button slot="trigger" aria-label="${t("run.close")}" variant="tertiary" size="sm icon" onclick=${closeRun}>${icon.close()}</glk-button>`)}
      </div>`,
    runBody(host, r, d.events),
    { label: t("run.label"), cls: "e-pane--run", foot: html`<div class="ah-rowflex ah-end ah-wrap e-run-foot">${runActions(host, r, "", "sm auto")}</div>` },
  );
}

/** Whether the open run's own stream is connected: a dot, with words only when it is not */
function liveDot(host: RunsHost, r: RunRow) {
  if (!isOpen(runState(r)) || host.live === null) return "";
  return html`<span class="e-live" title="${host.live ? t("run.live_on") : t("run.live_off")}"
    ><span class="${host.live ? "e-dot e-dot--on" : "e-dot e-dot--warn"}"></span>${host.live ? "" : t("run.reconnecting")}</span
  >`;
}

/** The turn an event of the rows shown belongs to: the run's, or the picked thread's own */
function turnOf(host: RunsHost, index: number): number {
  return turns(shownRows(host), turnOwner(host)).find((x) => x.items.some(({ i }) => i === index))?.n ?? 0;
}

/**
 * After a decision or an answer its buttons are gone with the state they belonged to, and the focus would fall to the page:
 * the keyboard goes on at the run's heading, its name in the pane, the sheet's title in the sheet
 */
function focusRunHeading(host: RunsHost): void {
  focusLater(host, () => runHeading(host));
}

/** The open run's name: the heading of its pane, or the title of its sheet */
function runHeading(host: RunsHost): HTMLElement | null | undefined {
  return (
    host.querySelector<HTMLElement>(".e-pane--run .e-pane-name") ??
    host.querySelector("glk-sheet.e-run-sheet[open]")?.shadowRoot?.querySelector<HTMLElement>('[part~="title"]:not([hidden])')
  );
}

/**
 * The focus back onto a control of the open run once it rendered again: an action reopens the run, and the
 * control the keyboard was on went with the render (or was disabled while the action ran), so the focus fell to the
 * page. Where the control is gone, because the run moved on, onto the run's name.
 */
function focusRunControl(host: RunsHost, selector: string): void {
  focusLater(host, () => host.querySelector<HTMLElement>(`:is(.e-pane--run, glk-sheet.e-run-sheet) ${selector}`) ?? runHeading(host));
}

/** One run as a sheet at the end (without the rail: tablet upright, phone) */
function runSheet(host: RunsHost) {
  const d = host.detail;
  const r = d?.run;
  const shown = d ? shownRows(host) : [];
  const event = d && host.eventAt >= 0 ? shown[host.eventAt] : undefined;
  return html`<glk-sheet class="e-run-sheet" close-label="${t("common.close")}"
    placement="end"
    modeless
    dismissible
    title="${event ? rowTitle(event) : r ? `${runNo(r)} · ${r.agent || r.skill}` : t("runs.loading")}"
    open="${host.openId !== ""}"
    onglk-close=${closeRun}
  >
    ${r && d
      ? event
        ? html`<span slot="subtitle">${t("run.event_eyebrow", { n: host.eventAt + 1, all: shown.length, turn: turnOf(host, host.eventAt), thread: event.thread_id ?? "main" })}</span>
            ${eventBody(host, shown)}
            <glk-button slot="actions" class="e-sheet-event-back" variant="tertiary" onclick=${closeEvent}>${icon.left()} ${t("run.event_back")}</glk-button>
            ${tip(
              t("run.event_prev"),
              html`<glk-button
                slot="trigger" aria-label="${t("run.event_prev")}"
                variant="tertiary"
                size="icon"
                disabled="${host.eventAt <= 0}"
                onclick=${(h: RunsHost) => void h.openEvent(h.eventAt - 1)}
                >${icon.left()}</glk-button
              >`,
              "top",
              "actions",
            )}
            ${tip(
              t("run.event_next"),
              html`<glk-button
                slot="trigger" aria-label="${t("run.event_next")}"
                variant="tertiary"
                size="icon"
                disabled="${host.eventAt >= shown.length - 1}"
                onclick=${(h: RunsHost) => void h.openEvent(h.eventAt + 1)}
                >${icon.right()}</glk-button
              >`,
              "top",
              "actions",
            )}
            ${eventFoot(host)}`
        : html`<span slot="subtitle">${typeof r.agent_version === "number" ? t("run.eyebrow", { version: r.agent_version }) : t("run.label")}</span>
            <span slot="trailing" class="e-pane-name-row">${statusBadge(r)}${liveDot(host, r)}</span>
            ${runBody(host, r, d.events)} ${runActions(host, r, "actions")}`
      : html`<glk-status tone="info" size="sm">${t("runs.loading")}</glk-status>`}
  </glk-sheet>`;
}

export const RunsView = define<RunsHost>({
  tag: "ah-view-runs",
  locale: "",
  stamp: {
    value: 0,
    observe: (host, value, last) => {
      // The first value loads; later ones bring new runs to the top, the counts and the open run
      const h = host as RunsHost;
      if (last === undefined) void h.load("first");
      else if (value !== last) {
        void h.load("refresh");
        void refreshDetail(h);
      }
    },
  },
  chip: {
    value: "all" as RunChip,
    observe: (host, value, last) => {
      const h = host as RunsHost;
      if (last === undefined || value === last) return;
      h.selected = [];
      void h.load("first");
    },
  },
  status: "" as FilterKey | "",
  statusList: false,
  day: {
    value: "",
    observe: (host, value, last) => {
      if (last === undefined || value === last) return;
      (host as RunsHost).selected = [];
      void (host as RunsHost).load("first");
    },
  },
  agent: {
    value: "",
    observe: (host, value, last) => {
      if (last === undefined || value === last) return;
      (host as RunsHost).selected = [];
      void (host as RunsHost).load("first");
    },
  },
  trigger: {
    value: "",
    observe: (host, value, last) => {
      if (last === undefined || value === last) return;
      (host as RunsHost).selected = [];
      void (host as RunsHost).load("first");
    },
  },
  sentence: {
    value: null as AppliedSentence | null,
    observe: (host, value, last) => {
      const h = host as RunsHost;
      if (last === undefined || value === last) return;
      // A sentence that names an order sorts the table by it; the order stays the table's when it names none
      const sort = value && last?.filter.sort !== value.filter.sort ? SENTENCE_SORT[value.filter.sort ?? ""] : undefined;
      if (value && sort) {
        h.sortKey = sort;
        h.sortDir = value.filter.direction === "asc" ? "ascending" : "descending";
      } else if (value?.filter.direction && last?.filter.direction !== value.filter.direction) {
        h.sortDir = value.filter.direction === "asc" ? "ascending" : "descending";
      }
      h.selected = [];
      void h.load("first");
    },
  },
  sortKey: "nr",
  sortDir: "descending" as "ascending" | "descending",
  rowsKey: "",
  rows: { value: [] as RunRow[] },
  page: 1,
  cursors: { value: [""] as string[] },
  loading: false,
  summary: undefined,
  today: undefined,
  counts: { value: {} as Partial<Record<RunChip, number>> },
  prefs: { value: loadPrefs() as ColPrefs },
  narrow: {
    value: false,
    connect: (host, key) => {
      const mq = matchMedia("(max-width: 899px)");
      const set = (): void => {
        (host as unknown as Record<string, boolean>)[key] = mq.matches;
      };
      set();
      mq.addEventListener("change", set);
      return () => mq.removeEventListener("change", set);
    },
  },
  colsOpen: false,
  selected: { value: [] as string[] },
  confirmBulk: false,
  bulkBusy: false,
  cancelSelected: (host) => async () => {
    if (host.bulkBusy || host.selected.length === 0) return;
    host.bulkBusy = true;
    let done = 0;
    let ended = 0;
    try {
      // One after another: runs.cancel per run; a run that ended meanwhile answers 409
      for (const id of host.selected) {
        try {
          await api.cancelRun(id);
          done += 1;
        } catch {
          ended += 1;
        }
      }
      toast(ended > 0 ? `${t("runs.sel_cancelled", { count: done })} ${t("runs.sel_not_cancelled", { count: ended })}` : t("runs.sel_cancelled", { count: done }), done > 0 ? "success" : "error");
      host.selected = [];
      void host.load("refresh");
    } finally {
      host.bulkBusy = false;
    }
  },
  exportSelected: (host) => async () => {
    if (host.bulkBusy || host.selected.length === 0) return;
    host.bulkBusy = true;
    try {
      // Each run as runs.export gives it, page by page: blacked out and cut as there
      const runs: unknown[] = [];
      for (const id of host.selected) {
        let after = 0;
        let head: { run: RunRow; agent: unknown } | undefined;
        const events: unknown[] = [];
        for (;;) {
          const page = await api.runExport(id, after, 200);
          head ??= { run: page.run, agent: page.agent };
          events.push(...page.events);
          if (!page.more) break;
          after = page.last_seq;
        }
        runs.push({ ...head, events });
      }
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
      download(`ergando-runs-${stamp}.json`, JSON.stringify({ format: "ergando.runs-export/1", exported_at: new Date().toISOString(), runs }, null, 2));
      toast(t("runs.sel_exported", { count: runs.length }), "success");
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.bulkBusy = false;
    }
  },
  openId: {
    value: "",
    // Leaving the view ends the open run's stream
    connect: (host) => () => stopFollowing(host),
  },
  detail: undefined,
  thread: "",
  threadView: undefined,
  pickThread: (host) => async (thread: string) => {
    const d = host.detail;
    if (!d) return;
    const id = d.run.run_id;
    host.thread = thread;
    host.eventAt = -1;
    host.eventData = null;
    if (thread) return showThread(host, id, thread);
    // The whole run again: its rows as they are now, then live from there
    host.threadView = undefined;
    stopFollowing(host);
    host.live = null;
    const current = ticket(host, "detail");
    try {
      const fresh = await api.runDetail(id);
      if (!current() || host.openId !== id || host.thread !== "") return;
      host.detail = fresh;
      follow(host, id, fresh.last_seq ?? fresh.run.seq ?? 0);
    } catch (err) {
      if (current()) toast(message(err), "error");
    }
  },
  tab: { value: "all" as ActivityTab },
  eventAt: -1,
  eventData: { value: null as ShownEvent | null },
  eventLoading: false,
  openEvent: (host) => async (index: number) => {
    const d = host.detail;
    const e = d ? shownRows(host)[index] : undefined;
    if (!d || !e) return;
    host.eventAt = index;
    host.eventData = null;
    focusSoon(host, ".e-event-name, glk-sheet .e-sheet-event-back");
    if (e.seq === undefined) return;
    // The event as runs.export gives it: its arguments and what the model got back, blacked out and cut
    const current = ticket(host, "event");
    host.eventLoading = true;
    try {
      const page = await api.runExport(d.run.run_id, e.seq - 1, 1);
      if (current() && host.eventAt === index) host.eventData = page.events.find((x) => x.seq === e.seq) ?? null;
    } catch (err) {
      if (current()) toast(message(err), "error");
    } finally {
      if (current()) host.eventLoading = false;
    }
  },
  live: { value: null as boolean | null },
  wide: {
    value: false,
    connect: (host, key) => {
      const mq = matchMedia("(min-width: 1240px)");
      const set = (): void => {
        (host as unknown as Record<string, boolean>)[key] = mq.matches;
      };
      set();
      mq.addEventListener("change", set);
      return () => mq.removeEventListener("change", set);
    },
  },
  full: false,
  exporting: false,
  exportRun: (host) => async (id: string, thread?: string) => {
    if (host.exporting) return;
    host.exporting = true;
    try {
      await exportRunFile(id, thread);
      toast(thread ? t("run.exported_thread", { thread }) : t("run.exported"), "success");
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.exporting = false;
      // Disabled while it exported, the button lost the focus
      if (host.openId === id) focusRunControl(host, "glk-button.e-export");
    }
  },
  deciding: false,
  decide: (host) => async (id: string, decision: "approve" | "deny") => {
    if (host.deciding) return;
    host.deciding = true;
    try {
      // The call it waits for: a decision never reaches a later one by mistake
      const call = host.detail?.run.run_id === id ? host.detail.run.current?.call : undefined;
      await (decision === "approve" ? api.approveRun(id, call) : api.denyRun(id, call));
      toast(decision === "approve" ? t("runs.approved") : t("runs.denied"), "success");
      void host.load("refresh");
      await host.open(id);
      if (host.openId === id) focusRunHeading(host);
    } catch (err) {
      toast(message(err), "error");
      // Its buttons were disabled while it went out, and the focus fell to the page
      if (host.openId === id) focusRunHeading(host);
    } finally {
      host.deciding = false;
    }
  },
  answerText: "",
  answering: false,
  answer: (host) => async (id: string, choice?: string) => {
    const text = host.answerText.trim();
    if (host.answering || (!choice && !text)) return;
    host.answering = true;
    try {
      // The question it waits on: an answer never reaches a later one by mistake
      const call = host.detail?.run.run_id === id ? host.detail.run.current?.call : undefined;
      await api.answerRun(id, { ...(choice ? { choice } : {}), ...(text ? { answer: text } : {}), ...(call ? { callId: call } : {}) });
      toast(t("question.answered"), "success");
      host.answerText = "";
      void host.load("refresh");
      await host.open(id);
      if (host.openId === id) focusRunHeading(host);
    } catch (err) {
      toast(message(err), "error");
      if (host.openId === id) focusRunHeading(host);
    } finally {
      host.answering = false;
    }
  },
  confirmCancel: false,
  cancelling: false,
  cancel: (host) => async (id: string) => {
    if (host.cancelling) return;
    host.cancelling = true;
    try {
      const res = await api.cancelRun(id);
      toast(res.cancelled ? t("runs.cancelled_now") : t("runs.cancelling"), "success");
      void host.load("refresh");
      await host.open(id);
      // The run reopened without the button the keyboard came from
      if (host.openId === id) focusRunHeading(host);
    } catch (err) {
      toast(message(err), "error");
      if (host.openId === id) focusRunControl(host, "glk-button.e-cancel");
    } finally {
      host.cancelling = false;
    }
  },
  retrying: false,
  retry: (host) => async (id: string) => {
    if (host.retrying) return;
    host.retrying = true;
    try {
      const res = await api.retryRun(id);
      toast(t("runs.retried", { attempt: res.run.attempt ?? 2 }), "success");
      // The new try opens; the list shows it with the next refresh
      void host.load("refresh");
      await host.open(res.run.run_id);
      // The keyboard goes on at the new try's name
      if (host.openId === res.run.run_id) focusRunHeading(host);
    } catch (err) {
      toast(message(err), "error");
      if (host.openId === id) focusRunControl(host, "glk-button.e-retry");
    } finally {
      host.retrying = false;
    }
  },
  load: (host) => async (kind = "first", target = 1) => {
    const key = listKey(host);
    // A refresh under another filter or order than the rows' is a first load
    const mode = kind === "refresh" && host.rowsKey !== key ? "first" : kind;
    loadSummaries(host, mode === "first");
    // A later page stays as it is while runs come in: its rows would move under the reader
    if (mode === "refresh" && host.page > 1) return;
    // A load the user asked for is under way: the refresh comes after it, it does not replace it
    if (mode === "refresh" && host.loading) {
      refreshAfter.add(host);
      return;
    }
    const current = ticket(host, "rows");
    host.loading = true;
    try {
      const q: RunQuery = { ...filterOf(host), ...sortOf(host), limit: host.prefs.pageSize };
      let page = mode === "page" ? Math.max(1, target) : 1;
      // Where each page begins: known for the pages read before under the same filter and order
      const cursors = mode === "page" && host.rowsKey === key ? [...host.cursors] : [""];
      // A page further on: walk there from the last page whose start is known
      while (cursors.length < page) {
        const from = cursors.length - 1;
        const res = await api.runsPage({ ...q, ...(cursors[from] ? { cursor: cursors[from] } : {}) });
        if (!current()) return;
        if (!res.next_cursor) {
          page = cursors.length;
          break;
        }
        cursors.push(res.next_cursor);
      }
      const res = await api.runsPage({ ...q, ...(cursors[page - 1] ? { cursor: cursors[page - 1] } : {}) });
      if (!current()) return;
      cursors.length = page;
      if (res.next_cursor) cursors.push(res.next_cursor);
      host.rows = res.runs;
      host.cursors = cursors;
      host.page = page;
      host.rowsKey = key;
    } catch (err) {
      if (!current()) return;
      if (mode !== "refresh") toast(message(err), "error");
    } finally {
      if (current()) {
        host.loading = false;
        if (refreshAfter.delete(host) && mode !== "refresh") void host.load("refresh");
      }
    }
  },
  waits: { value: [] as WaitRow[] },
  waking: false,
  extending: false,
  extend: (host) => async (id: string, by: string) => {
    if (host.extending) return;
    host.extending = true;
    try {
      const res = await api.extendRun(id, by);
      toast(t("run.extended", { until: dateTime(res.until) }), "success");
      await host.open(id);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.extending = false;
      // The run sleeps on: the keyboard goes on at "Extend", which the new render made anew
      if (host.openId === id) focusRunControl(host, "glk-button.e-extend");
    }
  },
  confirmResolve: false,
  resolveNote: "",
  resolving: false,
  resolveError: "",
  resolveEscalation: (host) => async (id: number) => {
    if (host.resolving) return;
    host.resolving = true;
    host.resolveError = "";
    try {
      await api.resolveEscalation(id, host.resolveNote.trim() || undefined);
      toast(t("esc.resolved", { id }), "success");
      host.confirmResolve = false;
      host.resolveNote = "";
      host.dispatchEvent(new CustomEvent("waiting-changed", { bubbles: true, composed: true }));
      if (host.openId) {
        await host.open(host.openId);
        // Resolved, the run has no button to resolve any more
        focusRunHeading(host);
      }
    } catch (err) {
      // The dialog stays open: its alert says why, the toast beside a modal is not heard; its button (GlassKit's
      // copy in the dialog) was disabled while the resolution went out
      host.resolveError = message(err);
      focusLater(host, () => host.querySelector("glk-modal[open]")?.shadowRoot?.querySelector<HTMLElement>(".glass-modal__action--primary"));
    } finally {
      host.resolving = false;
    }
  },
  reveal: {
    value: "",
    observe: (host, value, last) => {
      const id = value.split("|")[0];
      if (!id || value === last) return;
      void host.open(id);
      dispatch(host, "reveal-done", { bubbles: true });
    },
  },
  wake: (host) => async (id: string) => {
    if (host.waking) return;
    host.waking = true;
    try {
      await api.wakeRun(id);
      toast(t("runs.woken"), "success");
      void host.load("refresh");
      await host.open(id);
      // Awake, the run has no "Wake now" any more
      if (host.openId === id) focusRunHeading(host);
    } catch (err) {
      toast(message(err), "error");
      if (host.openId === id) focusRunControl(host, "glk-button.e-wake");
    } finally {
      host.waking = false;
    }
  },
  messageText: "",
  sending: false,
  sendMessage: (host) => async (id: string) => {
    const text = host.messageText.trim();
    if (host.sending || text === "") return;
    host.sending = true;
    try {
      await api.messageRun(id, text);
      // A run opened meanwhile has a text of its own
      if (host.openId === id) host.messageText = "";
      toast(t("runs.message_sent"), "success");
      if (host.openId === id) await host.open(id);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.sending = false;
      // The keyboard goes on in the field, for the next message or the text that did not go out
      if (host.openId === id) focusRunControl(host, "glk-textarea.e-message");
    }
  },
  open: (host) => async (id: string) => {
    // A message or a note half written belongs to the run it was written for
    if (host.openId !== id) {
      host.messageText = "";
      host.answerText = "";
      host.resolveNote = "";
      host.confirmResolve = false;
      // A thread picked belongs to its run; the same run opened again (after a decision) keeps it
      host.thread = "";
      host.threadView = undefined;
    }
    host.openId = id;
    host.detail = undefined;
    host.tab = "all";
    host.eventAt = -1;
    host.eventData = null;
    host.live = null;
    const current = ticket(host, "detail");
    try {
      const d = await api.runDetail(id);
      // A view left meanwhile follows nothing: its stream and timer would outlive it
      if (!current() || host.openId !== id || !host.isConnected) return;
      host.detail = d;
      // A thread still picked goes on with its rows; else from here on live: whatever the run writes after the rows shown
      if (host.thread && (d.threads ?? []).some((x) => x.id === host.thread)) await showThread(host, id, host.thread);
      else {
        host.thread = "";
        host.threadView = undefined;
        follow(host, id, d.last_seq ?? d.run.seq ?? 0);
      }
      // A sleeping run: what wakes it (a watcher's checks and what it saw last)
      await loadWaits(host, id, d.run.status);
    } catch (err) {
      if (host.openId !== id) return;
      toast(message(err), "error");
      host.openId = "";
    }
  },
  render: (host) => {
    // With the rail the open run is a pane beside the table, which narrows; narrower, a sheet at the end
    const beside = host.wide && host.openId !== "";
    const cls = beside ? `e-panes e-panes--run${host.full ? " e-panes--full" : ""}` : "e-panes e-panes--one";
    return html`<div class="${cls}" data-locale="${host.locale}">
      ${pane(
        null,
        html`<div class="e-bar">
            ${chips(host)}${agentChip(host)}${statusChip(host)}${dayChip(host)}${sentenceChips<RunsHost>(host.sentence, sentenceChanged)}
            <span class="e-grow"></span>
            ${beside
              ? tip(
                  t("runs.cols_button"),
                  html`<glk-button
                    slot="trigger" aria-label="${t("runs.cols_button")}"
                    variant="tertiary"
                    size="sm icon"
                    onclick=${(h: RunsHost) => {
                      h.colsOpen = true;
                    }}
                    >${icon.columns()}</glk-button
                  >`,
                )
              : html`<glk-button
                  variant="tertiary"
                  size="sm auto"
                  onclick=${(h: RunsHost) => {
                    h.colsOpen = true;
                  }}
                  >${icon.columns()} ${t("runs.cols_button")}</glk-button
                >`}
          </div>
          ${sentenceNote<RunsHost>(host.sentence, sentenceChanged)} ${selectionBar(host)} ${table(host)}`,
        { label: t("nav.runs"), foot: pager(host) },
      )}
      ${beside ? runPane(host) : runSheet(host)} ${host.detail ? cancelModal(host, host.detail.run) : ""} ${host.detail ? resolveModal(host, host.detail.run) : ""} ${columnsSheet(host)} ${bulkModal(host)}
    </div>`;
  },
});
