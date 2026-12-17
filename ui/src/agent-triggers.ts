// Trigger cards: every trigger of an agent reads as a sentence — when, only if,
// then — in the order that decides which one takes an item; the fields of the
// chosen trigger stand on the right.
// Every change saves the agent as a new version through agents.update, after
// agents.validate checked it the way saving does. A trigger may only narrow
// what its agent allows; the check says where it would widen.
//
// The cards are a sortable GlassKit list — dragged by mouse,
// by touch after a long press, by keyboard with Space and the arrow keys —
// and each new order is saved as a new version, as the menu's "up" and "down"
// do. A trigger on a schedule shows its month below the cards (agents.month):
// the runs it started, each opening the run, and those its schedule will still
// start, with "1 ran · 3 planned" at the foot.
//
// Self-scheduled runs: what the agent set itself in its runs (schedule.create)
// shows under the cards as "Self-scheduled" while it has open schedules — when,
// the task, the run that made it, the next occurrence, the runs so far — and
// each one can be ended after a question. The month shows their occurrences
// beside the planned ones, with a clock.

import { cronWords } from "./cron-words.js";
import { define, html } from "hybrids";
import { icon, sourceIcon } from "./icons.js";
import { tipFor } from "./tip.js";
import { toast } from "./toast.js";
import { dateTime, num, shortTime, t, type MessageKey } from "./i18n/index.js";
import { api, type AgentInfo, type AgentMonth, type AgentSpec, type Issue, type ModelRow, type ProviderRow, type SelfSchedule, type SourceInfo, type TriggerMonth, type ValidateResult } from "./api.js";
import { about } from "./panes.js";
import { runNo, sortMessages } from "./runs-table.js";
import { stateWord } from "./question.js";
import { localDay, monthLabels } from "./month-words.js";
import { ALLOW_HOSTS_MAX } from "./egress-rules.js";
import { hostsProblem, NETWORK_RANK, networkOf, networkWord, patternList } from "./egress-words.js";

type Trigger = AgentSpec["triggers"][number];
type FastPath = NonNullable<Trigger["fast_path"]>;
const ACTIONS = ["forward", "save_attachments", "mark_seen", "move"] as const;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
/** Sources whose items are mails: a filter on attachments, replies into the open run */
const MAIL_KINDS = new Set(["imap", "fake", "smtp", "mailverse"]);
/**
 * Mail that comes in by itself: its sender is checked, a trigger takes only mails whose sender passed
 * DMARC unless match.sender_auth is any; it lies in no mailbox, so a fast path can neither move it nor mark it read
 */
const AUTH_KINDS = new Set(["smtp", "mailverse"]);
/** The fast path's actions a source's mails allow */
const actionsFor = (kind: string): readonly (typeof ACTIONS)[number][] => (AUTH_KINDS.has(kind) ? ACTIONS.filter((a) => a !== "mark_seen" && a !== "move") : ACTIONS);

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const valueOf = (e: Event): string => {
  const detail = (e as CustomEvent<{ value?: unknown }>).detail;
  if (detail && typeof detail === "object" && typeof detail.value === "string") return detail.value;
  return String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
};
const listOf = (e: Event): string[] => {
  const detail = (e as CustomEvent<{ value?: unknown }>).detail;
  const v = detail && typeof detail === "object" ? detail.value : undefined;
  return Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : [];
};

/** A sentence from the catalog with its parameters drawn as tokens: the word order stays the language's. */
function phrase(key: MessageKey, parts: Record<string, string>) {
  const text = t(key);
  const out: unknown[] = [];
  let last = 0;
  for (const m of text.matchAll(/\{(\w+)\}/g)) {
    out.push(text.slice(last, m.index));
    const value = parts[m[1] ?? ""];
    out.push(value !== undefined ? html`<span class="e-tok">${value}</span>` : m[0]);
    last = (m.index ?? 0) + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}

const either = (items: readonly string[]): string => items.join(t("trig.or"));

/** The "only if" part of a trigger, one condition after the other. */
function conditions(match: Record<string, unknown> | undefined, kind: string) {
  const m = match ?? {};
  const list = (k: string): string[] => (Array.isArray(m[k]) ? (m[k] as unknown[]).map(String) : []);
  const parts: unknown[][] = [];
  if (list("from_contains").length) parts.push(phrase("trig.c_from", { value: either(list("from_contains")) }));
  if (list("subject_contains").length) parts.push(phrase("trig.c_subject", { value: either(list("subject_contains")) }));
  if (list("from_regex").length) parts.push(phrase("trig.c_from_regex", { value: either(list("from_regex")) }));
  if (list("subject_regex").length) parts.push(phrase("trig.c_subject_regex", { value: either(list("subject_regex")) }));
  if (m["has_attachment"] === true) parts.push([t("trig.c_attachment")]);
  if (m["has_attachment"] === false) parts.push([t("trig.c_no_attachment")]);
  if (typeof m["folder"] === "string") parts.push(phrase("trig.c_folder", { value: m["folder"] }));
  // A checked sender is the default on mail over SMTP or Mailverse: the sentence says so
  if (AUTH_KINDS.has(kind) && m["sender_auth"] !== "any") parts.push([t("trig.c_sender_auth")]);
  if (parts.length === 0) return "";
  return html`${t("trig.only_if")}${parts.map((p, i) => html`${i > 0 ? t("trig.and") : ""}${p}`)}`;
}

function fastPathText(fp: FastPath) {
  const p = (fp.params ?? {}) as Record<string, unknown>;
  if (fp.action === "forward") return phrase("trig.fp_forward", { to: String(p["to"] ?? "") });
  if (fp.action === "save_attachments") return phrase("trig.fp_save", { folder: String(p["folder"] ?? "") });
  if (fp.action === "move") return phrase("trig.fp_move", { folder: String(p["folder"] ?? "") });
  return [t("trig.fp_mark_seen")];
}

function whenText(tr: Trigger, source: SourceInfo | undefined) {
  const kind = source?.kind ?? "";
  // A schedule in words where it is a common one: "Every Monday at 07:00 (Europe/Berlin), cron 0 7 * * 1"
  if (kind === "cron") {
    const expr = typeof source?.params?.["schedule"] === "string" ? (source.params["schedule"] as string) : "";
    const words = expr ? cronWords(expr) : null;
    if (words) {
      const tz = typeof source?.params?.["timezone"] === "string" ? (source.params["timezone"] as string) : "Europe/Berlin";
      return phrase("trig.s_cron_at", { when: words, tz, expr, source: tr.source });
    }
  }
  const key: MessageKey = kind === "cron" ? "trig.s_cron" : kind === "manual" ? "trig.s_manual" : kind === "webhook" ? "trig.s_webhook" : "trig.s_mail";
  return phrase(key, { source: tr.source });
}

/** The task as one line: Markdown headings and line breaks would only take room on a card. */
function taskLine(task: string | undefined): string {
  return (task ?? "")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function sentence(tr: Trigger, source: SourceInfo | undefined) {
  const task = taskLine(tr.task);
  const then = tr.fast_path
    ? html`<b>${t("trig.fast_path")}</b> ${fastPathText(tr.fast_path)}`
    : html`<b>${t("trig.task")}</b> ${task ? html`<span class="e-tok">${task.length > 80 ? `${task.slice(0, 80)}…` : task}</span>` : t("trig.task_agent")}`;
  return html`${whenText(tr, source)}${conditions(tr.match, source?.kind ?? "")} → ${then}`;
}

function subline(tr: Trigger, spec: AgentSpec): string {
  const parts: string[] = [];
  // Senders that failed or had no check too: said on the card, it is a choice against the default
  if ((tr.match as Record<string, unknown> | undefined)?.["sender_auth"] === "any") parts.push(t("trig.sub_any_sender"));
  if (tr.fast_path) parts.push(t("trig.sub_fast_path"));
  else {
    const m = tr.model as { name?: string; effort?: string } | undefined;
    parts.push(m?.name || m?.effort ? t("trig.sub_model", { model: [m.name, m.effort ? t(`form.effort_${m.effort as (typeof EFFORTS)[number]}`) : ""].filter(Boolean).join(" · ") }) : t("trig.sub_model_agent"));
  }
  if (tr.tools) parts.push(t("trig.sub_tools", { count: tr.tools.length, all: spec.tools.length }));
  // The network it narrows to
  const net = (tr.policy ?? {}) as TriggerNet;
  const agentNet = networkOf(spec.policy?.network);
  let shown = net.network;
  // Hosts a trigger names make the agent's public network the allowlist of just these, as the server has it
  if (net.allow_hosts && agentNet === "public" && (shown === undefined || shown === "public")) shown = "allowlist";
  if (shown !== undefined) parts.push(t("trig.sub_network", { network: networkWord(shown) }));
  if (net.allow_hosts && networkOf(shown ?? agentNet) !== "none") parts.push(t("trig.sub_hosts", { count: net.allow_hosts.length }));
  if (tr.delivery === "join_running") parts.push(t("trig.sub_join"));
  if (tr.overlap === "skip") parts.push(t("trig.sub_skip"));
  // No hurry: its model turns go through batches
  if (tr.batch && !tr.fast_path) parts.push(t("trig.sub_batch"));
  if (tr.description) parts.push(tr.description);
  return parts.join(" · ");
}

/** A free id for a new trigger: trigger-1, trigger-2 … */
function freeId(spec: AgentSpec): string {
  const taken = new Set(spec.triggers.map((x) => x.id));
  for (let i = spec.triggers.length + 1; ; i++) if (!taken.has(`trigger-${i}`)) return `trigger-${i}`;
}

interface TriggersHost extends HTMLElement {
  locale: string;
  agent?: AgentInfo;
  spec?: AgentSpec;
  sources: SourceInfo[];
  models: ModelRow[];
  /** The providers (providers.list): which offer batches, for the switch "no hurry" */
  providers: ProviderRow[];
  /** Index of the trigger in the editor; -1 none, triggers.length for a new one */
  selected: number;
  draft?: Trigger;
  check?: ValidateResult;
  saving: boolean;
  /** A new order dragged into place, shown until the version saved with it comes back (or the save fails) */
  order?: Trigger[];
  /** The month of the agent's triggers on a schedule (agents.month), the month in view (YYYY-MM), the trigger it shows */
  month?: AgentMonth;
  monthView: string;
  monthTrigger: string;
  /** Self-scheduled runs: the agent's open schedules (schedules.list), and the one whose end waits for a yes (its id, or "") */
  schedules: SelfSchedule[];
  ending: string;
  endSchedule(): Promise<void>;
  pick(index: number): void;
  change(edit: (d: Trigger) => void): void;
  apply(): Promise<void>;
  /**
   * True once saved; false when it failed (the caller may undo what it showed). With `keep` a trigger in the editor
   * stays there unsaved, found again by its id in the version that comes back (a switch, a new order, another removed)
   */
  saveTriggers(next: Trigger[], notice: (version: number) => string, keep?: boolean): Promise<boolean>;
  /** Moves the card at `from` to `to` (indexes in the order shown) and saves the new order */
  reorder(from: number, to: number): Promise<void>;
}

/**
 * The agent's document with the draft in its place, for the check and for saving. On and off belong to the card's
 * switch, which saves by itself: the draft takes the saved state, so applying it never switches a trigger back.
 */
function withDraft(host: TriggersHost): AgentSpec | undefined {
  if (!host.spec || !host.draft) return host.spec;
  const triggers = [...host.spec.triggers];
  const saved = triggers[host.selected];
  triggers[host.selected] = saved ? { ...host.draft, enabled: saved.enabled } : host.draft;
  return { ...host.spec, triggers };
}

/**
 * A new version of the agent came (a switch, a new order, a head action, another client): the trigger in the
 * editor is found again by its id and stays there with what was typed (a reorder must not drop it);
 * a new one stays new. Gone from the version, its draft goes too.
 */
function followSpec(host: TriggersHost, next: AgentSpec, last: AgentSpec): void {
  if (!host.draft || host.selected < 0) return;
  if (host.selected >= last.triggers.length) {
    host.selected = next.triggers.length;
  } else {
    const id = last.triggers[host.selected]?.id;
    const at = next.triggers.findIndex((x) => x.id === id);
    if (at < 0) {
      host.selected = -1;
      host.draft = undefined;
      host.check = undefined;
      return;
    }
    host.selected = at;
  }
  // The check names fields by the trigger's place: ask again at the new one
  host.check = undefined;
  schedule(host);
}

const pending = new WeakMap<TriggersHost, { timer?: ReturnType<typeof setTimeout>; seq: number }>();

function schedule(host: TriggersHost): void {
  const state = pending.get(host) ?? { seq: 0 };
  if (state.timer) clearTimeout(state.timer);
  const seq = ++state.seq;
  state.timer = setTimeout(() => {
    const doc = withDraft(host);
    if (!doc) return;
    api
      .validateAgent(doc)
      .then((result) => {
        if (pending.get(host)?.seq === seq) host.check = result;
      })
      .catch(() => {
        // Saving reports the same problems
      });
  }, 300);
  pending.set(host, state);
}

async function loadAround(host: TriggersHost): Promise<void> {
  try {
    host.sources = (await api.sources()).sources;
  } catch (err) {
    toast(message(err), "error");
  }
  try {
    host.models = (await api.models(host.spec?.model?.provider ?? "")).models;
  } catch {
    host.models = [];
  }
  try {
    host.providers = (await api.providers()).providers;
  } catch {
    host.providers = [];
  }
}

/**
 * Whether a trigger's runs may go without hurry, by the rule the server checks: its model's provider
 * (the trigger's, else the agent's, else the default connection) offers batches. Unknown while the providers load.
 */
function batchProvider(host: TriggersHost, d: Trigger): { name: string; offers: boolean | undefined } {
  const own = (d.model as { provider?: unknown } | undefined)?.provider;
  const name = typeof own === "string" ? own : (host.spec?.model?.provider ?? "");
  const row = host.providers.find((p) => p.name === name);
  return { name, offers: row ? row.batch === true : undefined };
}

/** Keys that would click the row as well: they stay with the switch and the menu they were pressed on */
const ROW_KEYS = new Set(["Enter", " "]);

/**
 * One card, a row of the sortable list: a click (or Enter) opens it in the editor, Space picks it up to move
 * it. `i` is the trigger's place in the saved order; the toggle and the menu keep their clicks and keys to
 * themselves — the menu's button reports its own glk-click, which bubbles up to the row (Enter on it would open
 * the card too).
 */
function card(host: TriggersHost, tr: Trigger, i: number) {
  const spec = host.spec!;
  const source = host.sources.find((s) => s.name === tr.source);
  const last = spec.triggers.length - 1;
  const own = (_h: TriggersHost, e: Event): void => {
    e.stopPropagation();
  };
  return html`<glk-list-item
    class="e-rule"
    interactive
    selected="${host.selected === i}"
    no-drag="${host.saving}"
    title="${t("trig.card_label", { id: tr.id, source: tr.source })}"
    onglk-click=${(h: TriggersHost, e: Event) => {
      // The row's own click only, not one of the controls inside it
      if (e.target !== e.currentTarget || h.saving) return;
      h.pick(i);
    }}
  >
    <span slot="leading" class="e-rule-icon">${sourceIcon(source?.kind ?? "", "")}</span>
    <span slot="extra" class="e-rule-text">
      <span class="e-sent">${sentence(tr, source)}</span>
      <span class="e-hint">${tr.id} · ${subline(tr, spec)}</span>
    </span>
    <span
      slot="trailing"
      class="e-rule-tools"
      onclick=${own}
      onglk-click=${own}
      onkeydown=${(_h: TriggersHost, e: KeyboardEvent) => {
        if (ROW_KEYS.has(e.key)) e.stopPropagation();
      }}
      onkeyup=${(_h: TriggersHost, e: KeyboardEvent) => {
        if (ROW_KEYS.has(e.key)) e.stopPropagation();
      }}
    >
      <glk-toggle
        label="${t("trig.enabled_label", { id: tr.id })}"
        label-hidden
        checked="${tr.enabled !== false}"
        disabled="${host.saving}"
        onglk-change=${(h: TriggersHost, e: CustomEvent<{ checked: boolean }>) => {
          const toggle = e.currentTarget as HTMLElement & { checked: boolean };
          const next = spec.triggers.map((x, j) => (j === i ? { ...x, enabled: e.detail.checked } : x));
          void h.saveTriggers(next, (v) => t(e.detail.checked ? "trig.done_on" : "trig.done_off", { id: tr.id, version: v }), true).then((ok) => {
            // The switch is the user's until the data answers: a failed save puts it back
            if (!ok) toggle.checked = !e.detail.checked;
          });
        }}
      ></glk-toggle>
      <glk-menu
        placement="end"
        onglk-select=${(h: TriggersHost, e: CustomEvent<{ value: string }>) => {
          const action = e.detail.value;
          if (action === "edit") return h.pick(i);
          const next = [...spec.triggers];
          if (action === "up" || action === "down") {
            const j = action === "up" ? i - 1 : i + 1;
            [next[i], next[j]] = [next[j]!, next[i]!];
            void h.saveTriggers(next, (v) => t("trig.done_order", { version: v }), true);
          } else if (action === "remove") {
            next.splice(i, 1);
            // A trigger in the editor stays there, unless it is the one removed
            void h.saveTriggers(next, (v) => t("trig.done_remove", { id: tr.id, version: v }), h.selected !== i);
          }
        }}
      >
        <glk-button slot="trigger" id="${`trig-more-${tr.id}`}" aria-label="${t("trig.menu", { id: tr.id })}" variant="tertiary" size="sm icon">${icon.dots()}</glk-button>
        <glk-menu-item value="edit">${icon.edit("icon")}${t("trig.a_edit")}</glk-menu-item>
        ${i > 0 ? html`<glk-menu-item value="up">${t("trig.a_up")}</glk-menu-item>` : ""}
        ${i < last ? html`<glk-menu-item value="down">${t("trig.a_down")}</glk-menu-item>` : ""}
        <glk-menu-separator></glk-menu-separator>
        <glk-menu-item value="remove" variant="danger">${icon.discard("icon")}${t("trig.a_remove")}</glk-menu-item>
      </glk-menu>
    </span>
  </glk-list-item>`.key(tr.id);
}

/** The cards in the order that decides, as a sortable list ("Dragging changes the order") */
function cards(host: TriggersHost) {
  const spec = host.spec!;
  const shown = host.order ?? spec.triggers;
  // Narrower than a phone's column, switch and menu go under the sentence. The menus' tooltips stand after the
  // list, outside the rows: inside, their words would be read into the row's name a second time
  return html`<glk-list
      class="e-rules"
      cards
      sortable
      stack-below="420px"
      aria-label="${t("trig.cards")}"
      messages="${sortMessages()}"
      onglk-sort=${(h: TriggersHost, e: CustomEvent<{ from: { index: number }; to: { index: number } }>) => {
        // The page orders from its state: the list leaves the DOM to the render, the cards glide into place
        e.preventDefault();
        void h.reorder(e.detail.from.index, e.detail.to.index);
      }}
    >
      ${shown.map((tr) => card(host, tr, spec.triggers.findIndex((x) => x.id === tr.id)))}
    </glk-list>
    ${shown.map((tr) => tipFor(`trig-more-${tr.id}`, t("trig.menu", { id: tr.id })).key(tr.id))}`;
}

// ---------- A schedule's month ----------

/** The browser's time zone: the month's days go by it, as the overview's do */
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** The newest load of the month per view: an answer to an older one is dropped */
const monthLoads = new WeakMap<TriggersHost, number>();

async function loadMonth(host: TriggersHost): Promise<void> {
  const name = host.agent?.name;
  if (!name) return;
  const n = (monthLoads.get(host) ?? 0) + 1;
  monthLoads.set(host, n);
  try {
    const month = await api.agentMonth(name, { tz: ZONE, ...(host.monthView ? { month: host.monthView } : {}) });
    if (monthLoads.get(host) === n) host.month = month;
  } catch {
    // The month keeps what it shows until the next load
  }
}

/** The trigger whose month shows: the one chosen above the month, else the card in the editor, else the first on a schedule */
function shownMonth(host: TriggersHost, m: AgentMonth): TriggerMonth | undefined {
  const chosen = m.triggers.find((x) => x.trigger === host.monthTrigger);
  const editing = host.spec?.triggers[host.selected]?.id;
  return chosen ?? m.triggers.find((x) => x.trigger === editing) ?? m.triggers[0];
}

type MonthItem = { id: string; label: string; tone: string };

/**
 * An entry of a day that opens nothing: a day's figure, a run the schedule will still start. `said` completes it for
 * the ear; `self` marks an occurrence of a schedule the agent set itself (a clock beside its time)
 */
type MonthNote = { day: string; key: string; text: string; said: string; tone: string; planned: boolean; self?: boolean };

/** Grey in the month: a run cancelled or skipped */
const STOPPED_TONE = "var(--gl-figure-muted)";

/** A run's colour in the month, as the overview's: green ended plainly, yellow escalated, red failed, grey cancelled or skipped; the accent while it is open */
function runTone(r: { status: string; outcome: string | null }): string {
  if (r.outcome === "escalated") return "warning";
  if (r.status === "failed") return "error";
  if (r.status === "cancelled" || r.outcome === "skipped") return STOPPED_TONE;
  return r.status === "succeeded" ? "success" : "primary";
}

/**
 * The month's legend: green, yellow, red and blue always; orange for an open run and grey for a cancelled or skipped
 * one where the month shows such a run
 */
function monthMeta(m: TriggerMonth, self: number): string {
  const tones = new Set(m.runs.length < m.ran ? [] : m.runs.map(runTone));
  const more = [...(tones.has("primary") ? [t("trig.month_meta_open")] : []), ...(tones.has(STOPPED_TONE) ? [t("trig.month_meta_stopped")] : [])];
  return [t(self > 0 ? "trig.month_meta_self" : "trig.month_meta"), ...more].join(" · ");
}

/**
 * The month's runs by day: each at its time with its number and, in words, how it
 * ended — the colour says it too, but not to everyone. Each is a button that opens the run.
 * The time comes first: where a day is narrow, it is what stays.
 */
function monthItems(m: TriggerMonth): Record<string, MonthItem[]> {
  const items: Record<string, MonthItem[]> = {};
  if (m.runs.length < m.ran) return items;
  // Oldest first within a day
  for (const r of [...m.runs].reverse()) {
    const label = t("trig.month_run", { time: shortTime(r.ts_start), no: runNo(r), outcome: stateWord(r) });
    (items[localDay(r.ts_start)] ??= []).push({ id: `run:${r.run_id}`, label, tone: runTone(r) });
  }
  return items;
}

/**
 * What the month shows beside its runs, as the page's own markup in a day (glk-month's slot per day), not as buttons:
 * nothing opens from them. A run the schedule will still start shows its time, dashed, with
 * "planned" for the ear ("07:00 geplant" would be cut to "07:00 ge…" in the grid); where the month holds more runs than
 * the answer lists, a day's figures in words.
 */
function monthNotes(m: TriggerMonth): MonthNote[] {
  const notes: MonthNote[] = [];
  if (m.runs.length < m.ran) {
    for (const d of m.days) {
      const figure = (n: number | undefined, key: "ok" | "esc" | "err", tone: string) => {
        if (!n) return;
        const text = t(`trig.month_day_${key}`, { count: num(n) });
        notes.push({ day: d.at, key: `day:${d.at}:${key}`, text, said: "", tone, planned: false });
      };
      figure(d.ok, "ok", "success");
      figure(d.escalated, "esc", "warning");
      figure(d.failed, "err", "error");
    }
  }
  if (m.next.length >= m.planned) {
    for (const at of m.next) notes.push({ day: localDay(at), key: `plan:${at}`, text: shortTime(at), said: t("trig.month_planned_said"), tone: "info", planned: true });
  } else {
    for (const d of m.planned_days) notes.push({ day: d.at, key: `plan:${d.at}`, text: num(d.runs), said: t("trig.month_planned_said"), tone: "info", planned: true });
  }
  // Self-scheduled runs: what the trigger's own schedules will deliver, planned as well, with a clock (not by colour alone)
  const self = m.planned_self ?? 0;
  if (self > 0 && (m.next_self ?? []).length >= self) {
    for (const at of m.next_self ?? []) notes.push({ day: localDay(at), key: `self:${at}`, text: shortTime(at), said: t("trig.month_self_said"), tone: "info", planned: true, self: true });
  } else if (self > 0) {
    for (const d of m.planned_self_days ?? []) notes.push({ day: d.at, key: `self:${d.at}`, text: num(d.runs), said: t("trig.month_self_said"), tone: "info", planned: true, self: true });
  }
  return notes;
}

function monthNote(n: MonthNote) {
  const cls = `glass-month__item glass-month__item--${n.tone} e-month-note${n.planned ? " e-month-note--planned" : ""}`;
  return html`<span slot="${n.day}" class="${cls}">${n.self ? icon.clock() : ""}${n.text}${n.said ? html`<span class="e-sr"> ${n.said}</span>` : ""}</span>`.key(n.key);
}

/** The month of a trigger on a schedule: what it ran, what its schedule will start, "1 ran · 3 planned" at its foot */
function month(host: TriggersHost) {
  const m = host.month;
  const tm = m ? shownMonth(host, m) : undefined;
  if (!m || !tm) return "";
  // More than 2000 times in the month: the server counted the first 2000 (planned_capped)
  const planned = tm.schedule
    ? t(tm.planned_capped ? "trig.month_foot_capped" : "trig.month_foot", { id: tm.trigger, ran: num(tm.ran), planned: num(tm.planned) })
    : t("trig.month_foot_ran", { id: tm.trigger, ran: num(tm.ran) });
  // Self-scheduled runs: the trigger's own schedules apart; a trigger off a schedule is here for them alone
  const self = tm.planned_self ?? 0;
  const foot = self > 0 || !tm.schedule ? `${planned} · ${t(tm.planned_self_capped ? "trig.month_foot_self_capped" : "trig.month_foot_self", { count: num(self) })}` : planned;
  return html`<glk-month
    class="e-trig-month"
    month="${m.month}"
    max-items="2"
    list-below="600"
    switch-hidden
    label="${t("trig.month_label", { id: tm.trigger })}"
    items="${JSON.stringify(monthItems(tm))}"
    labels="${monthLabels()}"
    onglk-month=${(h: TriggersHost, e: CustomEvent<{ month: string }>) => {
      // Another month: its runs and what is planned in it
      h.monthView = e.detail.month;
      void loadMonth(h);
    }}
    onglk-item=${(h: TriggersHost, e: CustomEvent<{ id: string }>) => {
      e.preventDefault();
      // A run opens in the runs (what is planned and a day's figures are no buttons: they open nothing)
      const id = e.detail.id;
      if (id.startsWith("run:")) h.dispatchEvent(new CustomEvent("open-run", { bubbles: true, composed: true, detail: id.slice(4) }));
    }}
    ><span slot="meta">${monthMeta(tm, self)}</span
    >${monthNotes(tm).map(monthNote)}${m.triggers.length > 1
      ? html`<glk-segmented
          slot="head-actions"
          size="sm"
          overflow="scroll"
          label="${t("trig.month_pick")}"
          value="${tm.trigger}"
          options="${JSON.stringify(m.triggers.map((x) => ({ value: x.trigger, label: x.trigger })))}"
          onglk-change=${(h: TriggersHost, e: CustomEvent<{ value: string }>) => {
            h.monthTrigger = e.detail.value;
          }}
        ></glk-segmented>`
      : ""}<span slot="foot">${foot}${tm.idle ? ` · ${t(`trig.idle_${tm.idle}`)}` : ""}</span></glk-month
  >`;
}

// ---------- Self-scheduled runs: the schedules the agent set itself (schedule.create) ----------

/** The newest load of the schedules per view: an answer to an older one is dropped */
const scheduleLoads = new WeakMap<TriggersHost, number>();

async function loadSchedules(host: TriggersHost): Promise<void> {
  const name = host.agent?.name;
  if (!name) return;
  const n = (scheduleLoads.get(host) ?? 0) + 1;
  scheduleLoads.set(host, n);
  try {
    const res = await api.schedules({ agent: name, state: "active", limit: 100 });
    if (scheduleLoads.get(host) === n) host.schedules = res.schedules;
  } catch {
    // The section keeps what it shows until the next load
  }
}

/** When a schedule comes due, in words: "Every day at 09:00 (Europe/Berlin)", "Cron 0 9 * * 1-5 (UTC)", "Once on …" */
function scheduleWhen(s: SelfSchedule): string {
  if (s.kind === "at") return t("trig.self_at", { when: dateTime(s.at) });
  const words = s.cron ? cronWords(s.cron) : null;
  return words ? t("trig.self_cron", { when: words, tz: s.tz }) : t("trig.self_cron_expr", { expr: s.cron ?? "", tz: s.tz });
}

/** "made in run #12": a text button in the line of facts that opens the run (its name begins with the words it shows) */
function createdIn(s: SelfSchedule) {
  const no = s.run_no ?? 0;
  const open = (h: TriggersHost): void => {
    h.dispatchEvent(new CustomEvent("open-run", { bubbles: true, composed: true, detail: s.run_id }));
  };
  return html`<button class="e-more" type="button" aria-label="${t("trig.self_created_label", { no })}" onclick=${open}>${t("trig.self_created", { no })}</button>`;
}

/**
 * One schedule as a card like a trigger's: when it comes due (and how many minutes later it starts), the task the
 * agent noted (two lines, the rest on demand), then the run that made it (a button that opens it), its trigger, the
 * next occurrence, what it did so far and when it ends; "End" asks before it ends the schedule.
 */
function selfRow(s: SelfSchedule) {
  const when = scheduleWhen(s);
  const left = s.max_runs !== undefined ? Math.max(0, s.max_runs - s.runs - s.messages) : undefined;
  const ends = s.kind === "cron" ? [left !== undefined ? t("trig.self_ends_runs", { when: dateTime(s.ends_at), left: num(left) }) : t("trig.self_ends", { when: dateTime(s.ends_at) })] : [];
  const facts = [
    t("trig.self_trigger", { trigger: s.trigger }),
    ...(s.next_at ? [t("trig.self_next", { when: dateTime(s.next_at) })] : []),
    t("trig.self_runs", { count: s.runs, n: num(s.runs) }),
    ...(s.messages > 0 ? [t("trig.self_into", { count: num(s.messages) })] : []),
    ...(s.skipped > 0 ? [t("trig.self_skipped", { count: num(s.skipped) })] : []),
    ...ends,
  ];
  // No title of its own: the sentence below says it (a sortable list needs one for its announcements; this one is not)
  return html`<glk-list-item class="e-rule e-self" data-schedule="${s.id}">
    <span slot="leading" class="e-rule-icon">${icon.clock()}</span>
    <span slot="extra" class="e-rule-text">
      <span class="e-sent"><span class="e-tok">${when}</span>${s.offset_min > 0 ? html` <span class="e-hint e-nowrap">${t("trig.self_offset", { n: s.offset_min })}</span>` : ""}</span>
      ${about(s.task)}
      <span class="e-hint">${s.run_no !== null ? html`${createdIn(s)} · ` : ""}${facts.join(" · ")}</span>
    </span>
    <span slot="trailing" class="e-rule-tools">
      <glk-button
        variant="tertiary"
        size="sm auto"
        aria-label="${t("trig.self_end_label", { when })}"
        onclick=${(h: TriggersHost) => {
          h.ending = s.id;
        }}
        >${icon.stop()} ${t("trig.self_end")}</glk-button
      >
    </span>
  </glk-list-item>`.key(s.id);
}

/** The question before a schedule ends: ending it cannot be undone */
function endModal(host: TriggersHost) {
  const s = host.schedules.find((x) => x.id === host.ending);
  const close = (h: TriggersHost): void => {
    h.ending = "";
  };
  return html`<glk-modal close-label="${t("common.close")}" open="${Boolean(s)}" title="${t("trig.self_end_title")}" onglk-close=${close}>
    <p>${s ? t("trig.self_end_text", { when: scheduleWhen(s) }) : ""}</p>
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${close}>${t("common.cancel")}</button>
      <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${(h: TriggersHost) => void h.endSchedule()}>${t("trig.self_end")}</button>
    </div>
  </glk-modal>`;
}

/** "Self-scheduled" under the trigger cards, only while the agent has open schedules */
function selfMade(host: TriggersHost) {
  if (host.schedules.length === 0) return "";
  return html`<section class="e-sec e-self-sec" aria-labelledby="e-self-title">
    <h3 class="e-sec-title" id="e-self-title">${t("trig.self_title")}</h3>
    <span class="e-hint">${t("trig.self_hint")}</span>
    <glk-list cards class="e-rules" stack-below="420px" aria-label="${t("trig.self_list")}">${host.schedules.map(selfRow)}</glk-list>
    ${endModal(host)}
  </section>`;
}

function issuesOf(host: TriggersHost): Issue[] {
  const prefix = `triggers[${host.selected}]`;
  return (host.check?.issues ?? []).filter((i) => i.path.startsWith(prefix) || !i.path.startsWith("triggers["));
}

function fieldIssue(host: TriggersHost, sub: RegExp): string {
  const prefix = `triggers[${host.selected}].`;
  const hit = (host.check?.issues ?? []).find((i) => i.path.startsWith(prefix) && sub.test(i.path.slice(prefix.length)));
  return hit ? hit.message : "";
}

function fastPathFields(host: TriggersHost, fp: FastPath) {
  const spec = host.spec!;
  const p = (fp.params ?? {}) as Record<string, unknown>;
  const setParams = (params: Record<string, unknown>) =>
    host.change((d) => {
      d.fast_path = { action: fp.action, params };
    });
  if (fp.action === "forward") {
    const recipients = spec.policy?.forward_recipients ?? [];
    return html`<glk-select
        label="${t("trig.fp_to")}"
        value="${String(p["to"] ?? "")}"
        placeholder="${recipients.length ? t("trig.fp_to_ph") : t("trig.fp_no_recipients")}"
        onglk-change=${(_h: TriggersHost, e: Event) => setParams({ ...p, to: valueOf(e) })}
      >
        ${recipients.map((r) => html`<option value="${r}">${r}</option>`)}
      </glk-select>
      <span class="e-hint">${fieldIssue(host, /^fast_path\.params\.to/) || t("trig.fp_to_hint")}</span>`;
  }
  if (fp.action === "save_attachments" || fp.action === "move") {
    const label = fp.action === "move" ? t("trig.fp_mail_folder") : t("trig.fp_folder");
    const err = fieldIssue(host, /^fast_path\.params\.folder/);
    return html`<glk-input
      label="${label}"
      value="${String(p["folder"] ?? "")}"
      hint="${err || (fp.action === "save_attachments" ? t("trig.fp_folder_hint", { paths: (spec.policy?.allowed_paths ?? []).join(", ") || "–" }) : "")}"
      error="${Boolean(err)}"
      onglk-input=${(_h: TriggersHost, e: Event) => setParams({ ...p, folder: valueOf(e).trim() })}
    ></glk-input>`;
  }
  return html`<span class="e-hint">${t("trig.fp_mark_seen_hint")}</span>`;
}

type TriggerNet = { network?: string; allow_hosts?: string[] };

/**
 * The sandbox's network for this trigger's runs: at most the agent's, and with the allowlist only fewer
 * hosts than the agent's (a host under one of its *.example.com is fewer); with the agent's public network any hosts
 * narrow it: they make it the allowlist of just these, also with "Like the agent". Shown when the agent
 * has a network, or the trigger names one (so a widening can go again).
 */
function networkFields(host: TriggersHost, spec: AgentSpec, d: Trigger) {
  const agentNet = networkOf(spec.policy?.network);
  const tp = (d.policy ?? {}) as TriggerNet;
  const own = tp.network !== undefined ? networkOf(tp.network) : undefined;
  const hosts = tp.allow_hosts ?? [];
  if (agentNet === "none" && own === undefined && hosts.length === 0) return "";
  const setNet = (patch: TriggerNet): void =>
    host.change((x) => {
      const next: Record<string, unknown> = { ...(x.policy ?? {}), ...patch };
      for (const [k, v] of Object.entries(next)) if (v === undefined || (Array.isArray(v) && v.length === 0)) delete next[k];
      if (Object.keys(next).length > 0) x.policy = next;
      else delete x.policy;
    });
  const networks = (["none", "allowlist", "public"] as const).filter((n) => NETWORK_RANK[n] <= NETWORK_RANK[agentNet] || n === own);
  const netError = fieldIssue(host, /^policy\.network/);
  const hostsError = hostsProblem(hosts, ALLOW_HOSTS_MAX) || fieldIssue(host, /^policy\.allow_hosts/);
  // With the network none they do nothing; with the agent's public network they make it the allowlist of just these
  const hostsHint = networkOf(own ?? agentNet) === "none" ? t("trig.allow_hosts_unused") : agentNet === "public" ? t("trig.allow_hosts_public") : t("trig.allow_hosts_hint");
  const offered = [...new Set([...(agentNet === "allowlist" ? (spec.policy?.allow_hosts ?? []) : []), ...hosts])];
  return html`<div class="e-field">
      <glk-select
        label="${t("trig.network")}"
        value="${own ?? ""}"
        onglk-change=${(_h: TriggersHost, e: Event) => {
          const v = valueOf(e);
          setNet({ network: v === "none" || v === "allowlist" || v === "public" ? v : undefined });
        }}
      >
        <option value="">${t("trig.network_like", { network: networkWord(agentNet) })}</option>
        ${networks.map((n) => html`<option value="${n}">${t(`form.net_${n}`)}</option>`)}
      </glk-select>
      <span class="e-hint${netError ? " e-hint--error" : ""}">${netError || t("trig.network_hint")}</span>
    </div>
    ${(own ?? agentNet) === "allowlist" || hosts.length > 0
      ? html`<glk-chip-field
          label="${t("trig.allow_hosts")}"
          multiple
          free
          placeholder="${t("trig.allow_hosts_ph")}"
          options="${offered.map((x) => ({ value: x, label: x }))}"
          value="${hosts}"
          hint="${hostsError || hostsHint}"
          error="${Boolean(hostsError)}"
          onglk-change=${(_h: TriggersHost, e: Event) => setNet({ allow_hosts: patternList(listOf(e)) })}
        ></glk-chip-field>`
      : ""}`;
}

/**
 * Delegation for this trigger's runs: fewer agents whose role a thread may borrow, fewer threads at
 * once or per run than the agent (the server refuses more: "widens"). Empty: as the agent. Shown when the agent has
 * agent.delegate and the trigger keeps it, or the trigger names one already (so a widening can go again).
 */
function delegationFields(host: TriggersHost, spec: AgentSpec, d: Trigger) {
  const tp = (d.policy ?? {}) as { delegate_to?: string[]; max_threads?: number; max_delegations?: number };
  const ap = spec.policy ?? {};
  const keeps = spec.tools.includes("agent.delegate") && (!d.tools || d.tools.includes("agent.delegate"));
  if (!keeps && tp.delegate_to === undefined && tp.max_threads === undefined && tp.max_delegations === undefined) return "";
  const patch = (next: Record<string, unknown>): void =>
    host.change((x) => {
      const policy: Record<string, unknown> = { ...(x.policy ?? {}), ...next };
      for (const [k, v] of Object.entries(policy)) if (v === undefined || (Array.isArray(v) && v.length === 0)) delete policy[k];
      if (Object.keys(policy).length > 0) x.policy = policy;
      else delete x.policy;
    });
  const numberOf = (e: Event): number | undefined => {
    const v = valueOf(e).trim();
    return v === "" ? undefined : Number(v);
  };
  const toError = fieldIssue(host, /^policy\.delegate_to/);
  const threadsError = fieldIssue(host, /^policy\.max_threads/);
  const delegationsError = fieldIssue(host, /^policy\.max_delegations/);
  const threads = ap.max_threads ?? 3;
  const delegations = ap.max_delegations ?? 10;
  return html`<glk-chip-field
      label="${t("trig.delegate_to")}"
      multiple
      placeholder="${t("trig.delegate_to_ph")}"
      options="${[...new Set([...(ap.delegate_to ?? []), ...(tp.delegate_to ?? [])])].map((x) => ({ value: x, label: x }))}"
      value="${tp.delegate_to ?? []}"
      hint="${toError || (ap.delegate_to?.length ? t("trig.delegate_to_hint") : t("trig.delegate_to_none"))}"
      error="${Boolean(toError)}"
      onglk-change=${(_h: TriggersHost, e: Event) => patch({ delegate_to: listOf(e) })}
    ></glk-chip-field>
    <div class="e-grid2">
      <glk-input
        label="${t("form.max_threads")}"
        type="number"
        min="1"
        max="${threads}"
        inputmode="numeric"
        placeholder="${String(threads)}"
        value="${tp.max_threads !== undefined ? String(tp.max_threads) : ""}"
        hint="${threadsError || t("trig.at_most_agent", { max: threads })}"
        error="${Boolean(threadsError)}"
        onglk-input=${(_h: TriggersHost, e: Event) => patch({ max_threads: numberOf(e) })}
      ></glk-input>
      <glk-input
        label="${t("form.max_delegations")}"
        type="number"
        min="1"
        max="${delegations}"
        inputmode="numeric"
        placeholder="${String(delegations)}"
        value="${tp.max_delegations !== undefined ? String(tp.max_delegations) : ""}"
        hint="${delegationsError || t("trig.at_most_agent", { max: delegations })}"
        error="${Boolean(delegationsError)}"
        onglk-input=${(_h: TriggersHost, e: Event) => patch({ max_delegations: numberOf(e) })}
      ></glk-input>
    </div>`;
}

/**
 * The switch "no hurry": on only where the provider offers batches, as the server checks it; a
 * trigger that has it on a provider without batches can switch it off, and the check says why it cannot stay
 */
function batchSwitch(host: TriggersHost, d: Trigger) {
  const on = d.batch === true;
  const p = batchProvider(host, d);
  const error = fieldIssue(host, /^batch/);
  const unavailable = p.offers === false ? t("trig.batch_unavailable", { provider: p.name || t("agents.default_provider") }) : "";
  const hint = error || unavailable || t("trig.batch_hint");
  return html`<div class="e-field">
    <glk-toggle
      label="${t("trig.batch")}"
      label-position="start"
      full
      checked="${on}"
      disabled="${!on && p.offers === false}"
      onglk-change=${(h: TriggersHost, e: CustomEvent<{ checked: boolean }>) =>
        h.change((x) => {
          if (e.detail.checked) x.batch = true;
          else delete x.batch;
        })}
    ></glk-toggle>
    <span class="${error || (on && unavailable) ? "e-hint e-hint--error" : "e-hint"}">${hint}</span>
  </div>`;
}

function editor(host: TriggersHost) {
  const spec = host.spec!;
  const d = host.draft;
  if (!d) {
    return html`<glk-card nested class="e-trig-editor"><p class="ah-muted">${spec.triggers.length > 0 ? t("trig.pick") : t("trig.none_yet")}</p></glk-card>`;
  }
  const isNew = host.selected >= spec.triggers.length;
  const source = host.sources.find((s) => s.name === d.source);
  const kind = source?.kind ?? "";
  const m = (d.match ?? {}) as Record<string, unknown>;
  const setMatch = (key: string, value: unknown) =>
    host.change((x) => {
      const next = { ...(x.match ?? {}) } as Record<string, unknown>;
      if (value === undefined || (Array.isArray(value) && value.length === 0)) delete next[key];
      else next[key] = value;
      x.match = next;
    });
  const mode = d.fast_path ? "fast_path" : "agent";
  const model = (d.model ?? {}) as { name?: string; effort?: string };
  const modelIds = [...new Set([...(model.name ? [model.name] : []), ...host.models.map((x) => x.id)])];
  const issues = issuesOf(host);
  const c = host.check;
  const blocked = host.saving || (c !== undefined && !c.valid) || !d.id || !d.source;
  return html`<glk-card nested class="e-trig-editor">
    <div class="ah-rowflex ah-between">
      <strong>${isNew ? t("trig.new") : t("trig.edit")}</strong>
      ${kind ? html`<glk-badge>${kind}</glk-badge>` : ""}
    </div>
    <div class="e-stack-sm">
      <glk-select
        label="${t("trig.source")}"
        value="${d.source}"
        onglk-change=${(h: TriggersHost, e: Event) =>
          h.change((x) => {
            x.source = valueOf(e);
            const next = h.sources.find((s) => s.name === x.source)?.kind ?? "";
            // What the new source's kind does not know goes: a sender check, a fast path on a mailbox it has not
            const m = { ...(x.match ?? {}) } as Record<string, unknown>;
            if (m["sender_auth"] === "pass" && !AUTH_KINDS.has(next)) {
              delete m["sender_auth"];
              x.match = m;
            }
            if (x.fast_path && !actionsFor(next).includes(x.fast_path.action as (typeof ACTIONS)[number])) x.fast_path = { action: "forward", params: {} };
          })}
      >
        ${host.sources.map((s) => html`<option value="${s.name}">${s.name} · ${s.kind}</option>`)}
      </glk-select>
      <glk-input
        label="${t("trig.id")}"
        value="${d.id}"
        readonly="${!isNew}"
        hint="${fieldIssue(host, /^id/) || (isNew ? t("trig.id_hint") : t("trig.id_fixed"))}"
        error="${Boolean(fieldIssue(host, /^id/))}"
        onglk-input=${(h: TriggersHost, e: Event) => h.change((x) => { x.id = valueOf(e).trim(); })}
      ></glk-input>
      <glk-chip-field
        label="${t("trig.only_from")}"
        multiple
        free
        placeholder="${t("trig.only_from_ph")}"
        options="${((m["from_contains"] as string[] | undefined) ?? []).map((v) => ({ value: v, label: v }))}"
        value="${(m["from_contains"] as string[] | undefined) ?? []}"
        onglk-change=${(_h: TriggersHost, e: Event) => setMatch("from_contains", listOf(e))}
      ></glk-chip-field>
      <glk-chip-field
        label="${t("trig.only_subject")}"
        multiple
        free
        placeholder="${t("trig.only_subject_ph")}"
        options="${((m["subject_contains"] as string[] | undefined) ?? []).map((v) => ({ value: v, label: v }))}"
        value="${(m["subject_contains"] as string[] | undefined) ?? []}"
        onglk-change=${(_h: TriggersHost, e: Event) => setMatch("subject_contains", listOf(e))}
      ></glk-chip-field>
      ${AUTH_KINDS.has(kind)
        ? html`<glk-select
              label="${t("trig.sender_auth")}"
              value="${m["sender_auth"] === "any" ? "any" : "pass"}"
              onglk-change=${(_h: TriggersHost, e: Event) => setMatch("sender_auth", valueOf(e) === "any" ? "any" : undefined)}
            >
              <option value="pass">${t("trig.sender_auth_pass")}</option>
              <option value="any">${t("trig.sender_auth_any")}</option>
            </glk-select>
            ${fieldIssue(host, /^match\.sender_auth/)
              ? html`<span class="e-hint e-hint--error">${fieldIssue(host, /^match\.sender_auth/)}</span>`
              : html`<span class="e-hint">${m["sender_auth"] === "any" ? t("trig.sender_auth_any_hint") : t("trig.sender_auth_hint")}</span>`}`
        : ""}
      ${MAIL_KINDS.has(kind) || kind === "manual"
        ? html`<glk-select
            label="${t("trig.attachment")}"
            value="${m["has_attachment"] === true ? "with" : m["has_attachment"] === false ? "without" : ""}"
            onglk-change=${(_h: TriggersHost, e: Event) => {
              const v = valueOf(e);
              setMatch("has_attachment", v === "with" ? true : v === "without" ? false : undefined);
            }}
          >
            <option value="">${t("trig.attachment_any")}</option>
            <option value="with">${t("trig.attachment_with")}</option>
            <option value="without">${t("trig.attachment_without")}</option>
          </glk-select>`
        : ""}
      <div class="e-field">
        <span class="e-label">${t("trig.then")}</span>
        <glk-segmented
          full
          droplet
          overflow="scroll"
          label="${t("trig.then")}"
          value="${mode}"
          options="${JSON.stringify([
            { value: "agent", label: t("trig.then_agent") },
            { value: "fast_path", label: t("trig.fast_path") },
          ])}"
          onglk-change=${(h: TriggersHost, e: CustomEvent<{ value: string }>) =>
            h.change((x) => {
              // Mail that lies in no mailbox cannot be marked read: its fast path begins with forwarding
              if (e.detail.value === "fast_path") {
                x.fast_path = x.fast_path ?? { action: AUTH_KINDS.has(kind) ? "forward" : "mark_seen", params: {} };
                // A fast path has no model turns to put into a batch
                delete x.batch;
              } else delete x.fast_path;
            })}
        ></glk-segmented>
      </div>
      ${mode === "agent"
        ? html`<glk-textarea
              label="${t("trig.task_label")}"
              rows="4"
              counter
              maxlength="20000"
              value="${d.task ?? ""}"
              hint="${fieldIssue(host, /^task/) || t("trig.task_hint")}"
              onglk-input=${(h: TriggersHost, e: Event) => h.change((x) => { x.task = valueOf(e); })}
            ></glk-textarea>
            <glk-select
              label="${t("trig.model")}"
              value="${model.name ?? ""}"
              onglk-change=${(h: TriggersHost, e: Event) =>
                h.change((x) => {
                  const next = { ...((x.model ?? {}) as Record<string, unknown>), name: valueOf(e) || undefined };
                  if (!next["name"]) delete next["name"];
                  if (Object.keys(next).length > 0) x.model = next;
                  else delete x.model;
                })}
            >
              <option value="">${t("trig.like_agent")}</option>
              ${modelIds.map((id) => html`<option value="${id}">${id}</option>`)}
            </glk-select>
            <glk-select
              label="${t("form.effort")}"
              value="${model.effort ?? ""}"
              onglk-change=${(h: TriggersHost, e: Event) =>
                h.change((x) => {
                  const next = { ...((x.model ?? {}) as Record<string, unknown>), effort: valueOf(e) || undefined };
                  if (!next["effort"]) delete next["effort"];
                  if (Object.keys(next).length > 0) x.model = next;
                  else delete x.model;
                })}
            >
              <option value="">${t("trig.like_agent")}</option>
              ${EFFORTS.map((l) => html`<option value="${l}">${t(`form.effort_${l}`)}</option>`)}
            </glk-select>
            ${fieldIssue(host, /^model/) ? html`<span class="e-hint e-hint--error">${fieldIssue(host, /^model/)}</span>` : ""}
            ${batchSwitch(host, d)}`
        : html`<glk-select
              label="${t("trig.fp_action")}"
              value="${d.fast_path!.action}"
              onglk-change=${(h: TriggersHost, e: Event) =>
                h.change((x) => {
                  x.fast_path = { action: valueOf(e), params: {} };
                })}
            >
              ${actionsFor(kind).map((a) => html`<option value="${a}">${t(`trig.fpa_${a}`)}</option>`)}
            </glk-select>
            ${fastPathFields(host, d.fast_path!)}`}
      ${MAIL_KINDS.has(kind) || kind === "webhook"
        ? html`<div class="e-field">
              <span class="e-label">${t("trig.delivery")}</span>
              <glk-segmented
                full
                droplet
                overflow="scroll"
                label="${t("trig.delivery")}"
                value="${d.delivery ?? "new_run"}"
                options="${JSON.stringify([
                  { value: "new_run", label: t("trig.delivery_new") },
                  { value: "join_running", label: t("trig.delivery_join") },
                ])}"
                onglk-change=${(h: TriggersHost, e: CustomEvent<{ value: string }>) =>
                  h.change((x) => {
                    if (e.detail.value === "join_running") x.delivery = "join_running";
                    else {
                      delete x.delivery;
                      delete x.delivery_key;
                    }
                  })}
              ></glk-segmented>
              <span class="e-hint">${kind === "webhook" ? t("trig.delivery_hint_webhook") : t("trig.delivery_hint_mail")}</span>
            </div>
            ${kind === "webhook" && d.delivery === "join_running"
              ? html`<glk-input
                  label="${t("trig.delivery_key")}"
                  value="${d.delivery_key ?? ""}"
                  placeholder="order.id"
                  hint="${fieldIssue(host, /^delivery_key/) || t("trig.delivery_key_hint")}"
                  error="${Boolean(fieldIssue(host, /^delivery_key/))}"
                  onglk-input=${(h: TriggersHost, e: Event) =>
                    h.change((x) => {
                      const key = valueOf(e).trim();
                      if (key) x.delivery_key = key;
                      else delete x.delivery_key;
                    })}
                ></glk-input>`
              : ""}`
        : ""}
      <div class="e-field">
        <span class="e-label">${t("trig.overlap")}</span>
        <glk-segmented
          full
          droplet
          overflow="scroll"
          label="${t("trig.overlap")}"
          value="${d.overlap ?? "queue"}"
          options="${JSON.stringify([
            { value: "queue", label: t("trig.overlap_queue") },
            { value: "skip", label: t("trig.overlap_skip") },
          ])}"
          onglk-change=${(h: TriggersHost, e: CustomEvent<{ value: string }>) =>
            h.change((x) => {
              if (e.detail.value === "skip") x.overlap = "skip";
              else delete x.overlap;
            })}
        ></glk-segmented>
      </div>
      <glk-chip-field
        label="${t("trig.tools")}"
        multiple
        placeholder="${t("trig.tools_ph")}"
        options="${spec.tools.map((x) => ({ value: x, label: x }))}"
        value="${d.tools ?? []}"
        hint="${fieldIssue(host, /^tools/) || t("trig.tools_hint")}"
        error="${Boolean(fieldIssue(host, /^tools/))}"
        onglk-change=${(h: TriggersHost, e: Event) =>
          h.change((x) => {
            const tools = listOf(e);
            if (tools.length > 0) x.tools = tools;
            else delete x.tools;
          })}
      ></glk-chip-field>
      ${networkFields(host, spec, d)} ${delegationFields(host, spec, d)}
      ${issues.map((i) => html`<glk-status tone="error" size="sm"><b>${i.path}:</b> ${i.message}</glk-status>`)}
      ${c?.valid ? html`<glk-status tone="success" size="sm">${t("trig.valid", { version: (host.agent?.version ?? 0) + 1 })}</glk-status>` : ""}
    </div>
    <div class="ah-rowflex e-end ah-gap-top">
      <glk-button
        variant="tertiary"
        size="sm auto"
        onclick=${(h: TriggersHost) => {
          h.selected = -1;
          h.draft = undefined;
          h.check = undefined;
        }}
        >${t("form.discard")}</glk-button
      >
      <glk-button variant="primary" size="sm auto" disabled="${blocked}" onclick=${(h: TriggersHost) => h.apply()}>${icon.check()} ${t("trig.apply")}</glk-button>
    </div>
  </glk-card>`;
}

export const AgentTriggers = define<TriggersHost>({
  tag: "ah-agent-triggers",
  locale: "",
  agent: {
    value: undefined,
    observe: (host, value, last) => {
      // Another agent: its month, from the current one on
      if (value && value.name !== last?.name) {
        const h = host as TriggersHost;
        h.monthView = "";
        h.monthTrigger = "";
        h.schedules = [];
        h.ending = "";
        void loadMonth(h);
        void loadSchedules(h);
      }
    },
  },
  spec: {
    value: undefined,
    observe: (host, value, last) => {
      const h = host as TriggersHost;
      if (value && value !== last && !last) void loadAround(h);
      // A saved version: its order is the one shown now, and its schedules may have changed
      if (value && last && value !== last) {
        h.order = undefined;
        followSpec(h, value, last);
        void loadMonth(h);
        void loadSchedules(h);
      }
    },
  },
  sources: { value: [] as SourceInfo[] },
  models: { value: [] as ModelRow[] },
  providers: { value: [] as ProviderRow[] },
  selected: -1,
  draft: undefined,
  check: undefined,
  saving: false,
  order: undefined,
  month: undefined,
  monthView: "",
  monthTrigger: "",
  schedules: { value: [] as SelfSchedule[] },
  ending: "",
  endSchedule: (host) => async () => {
    const id = host.ending;
    if (!id) return;
    host.ending = "";
    try {
      const res = await api.cancelSchedule(id);
      toast(t(res.cancelled ? "trig.self_ended" : "trig.self_ended_before"), "success");
    } catch (err) {
      toast(message(err), "error");
    }
    // It leaves the section, and its occurrences the month
    void loadSchedules(host);
    void loadMonth(host);
  },
  pick: (host) => (index: number) => {
    const spec = host.spec;
    if (!spec) return;
    host.selected = index;
    // A card on a schedule brings its month into view
    if (host.month?.triggers.some((x) => x.trigger === spec.triggers[index]?.id)) host.monthTrigger = spec.triggers[index]!.id;
    host.draft =
      index < spec.triggers.length
        ? structuredClone(spec.triggers[index]!)
        : { id: freeId(spec), source: host.sources[0]?.name ?? "", match: {}, task: "" };
    host.check = undefined;
    schedule(host);
    // In one column the editor sits below the cards: bring it into view
    if (window.matchMedia("(max-width: 1100px)").matches) {
      requestAnimationFrame(() => host.querySelector(".e-trig-editor")?.scrollIntoView({ behavior: "smooth", block: "start" }));
    }
  },
  change: (host) => (edit: (d: Trigger) => void) => {
    if (!host.draft) return;
    const next = structuredClone(host.draft);
    edit(next);
    host.draft = next;
    schedule(host);
  },
  saveTriggers: (host) => async (next: Trigger[], notice: (version: number) => string, keep = false) => {
    const spec = host.spec;
    const agent = host.agent;
    if (!spec || !agent || host.saving) return false;
    host.saving = true;
    try {
      const res = await api.updateAgent(agent.name, { ...spec, triggers: next }, agent.version);
      toast(notice(res.agent.version), "success");
      // Applied, the draft is saved; kept, it waits in the editor for the version that comes back (followSpec)
      if (!keep) {
        host.selected = -1;
        host.draft = undefined;
        host.check = undefined;
      }
      host.dispatchEvent(new CustomEvent("agent-saved", { bubbles: true, composed: true, detail: { name: agent.name } }));
      return true;
    } catch (err) {
      toast(message(err), "error");
      return false;
    } finally {
      host.saving = false;
    }
  },
  apply: (host) => async () => {
    const doc = withDraft(host);
    const d = host.draft;
    if (!doc || !d) return;
    const isNew = host.selected >= (host.spec?.triggers.length ?? 0);
    await host.saveTriggers(doc.triggers, (v) => t(isNew ? "trig.done_add" : "trig.done_apply", { id: d.id, version: v }));
  },
  reorder: (host) => async (from: number, to: number) => {
    const spec = host.spec;
    if (!spec || host.saving) return;
    const next = [...(host.order ?? spec.triggers)];
    const [moved] = next.splice(from, 1);
    if (!moved || from === to) return;
    next.splice(to, 0, moved);
    // Shown at once; the version saved with it replaces it, a failed save puts the old order back. A trigger in the
    // editor stays there with what was typed
    host.order = next;
    if (!(await host.saveTriggers(next, (v) => t("trig.done_order", { version: v }), true))) host.order = undefined;
  },
  render: (host) => {
    const spec = host.spec;
    if (!spec) return html`<p class="ah-muted" data-locale="${host.locale}">${t("agent.loading")}</p>`;
    const adding = host.selected >= spec.triggers.length;
    return html`<div class="e-trig-grid" data-locale="${host.locale}">
      <div class="e-stack">
        <div class="ah-rowflex ah-wrap ah-between">
          <span class="ah-muted">${t("trig.order_hint")}</span>
          <glk-button variant="secondary" size="sm auto" aria-label="${t("trig.add_label")}" disabled="${host.saving || adding}" onclick=${(h: TriggersHost) => h.pick(spec.triggers.length)}
            >${icon.plus()} ${t("trig.add")}</glk-button
          >
        </div>
        ${spec.triggers.length === 0 ? html`<glk-card nested><p class="ah-muted">${t("agents.no_triggers")}</p></glk-card>` : cards(host)}
        ${adding && host.draft ? html`<div class="e-rule-new"><span class="e-hint">${t("trig.new_hint", { id: host.draft.id })}</span></div>` : ""}
        ${selfMade(host)}
        ${month(host)}
        <glk-status tone="info" size="sm">${t("trig.narrowing")}</glk-status>
      </div>
      ${editor(host)}
    </div>`;
  },
});
