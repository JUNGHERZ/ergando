// The views inside the frame, in both languages: Live, Waiting for you and Log
// under "Runs", sources and triggers under "Building blocks", the agents as a
// list, the overview with the counts the API has, and the connections read only.
// Each view is a Hybrids component; `locale` is passed down from the shell, so
// a change of language draws every view again.

import { define, html } from "hybrids";
import { icon, sourceIcon } from "./icons.js";
import { narrowTip, tip, tipFor } from "./tip.js";
import { toast } from "./toast.js";
import "./agent-form.js";
import "./agent-triggers.js";
import "./sandbox.js";
import "./run-start.js";
import { dryBody, dryDrop, dryInput, dryRequest, dryStartLabel, dryTurn, firstMode, takeToggle, takenCount, takesInput, type DryState } from "./dry.js";
import { changeLine, originText, whenText } from "./versions.js";
import { dateOnly, dateTime, locale, num, shortTime, t, usd } from "./i18n/index.js";
import { localDetail } from "./row-lines.js";
import { runState, type RunState } from "./run-state.js";
import { stateWord } from "./question.js";
import { duration as listDuration, span } from "./runs-table.js";
import { networkOf, networkWord } from "./egress-words.js";
import { about, chips as filterChips, kindTone, pane, section, sheetError, tile } from "./panes.js";
import { sentenceChips, sentenceNote, type AppliedSentence } from "./assistant.js";
import {
  api,
  type AgentInfo,
  type AgentMetrics,
  type AgentSpec,
  type BundleRow,
  type AgentVersion,
  type DryRun,
  type Escalation,
  type EventRow,
  type GroupRow,
  type ProviderRow,
  type RunFile,
  type RunRow,
  type SchedulerStatus,
  type Stats,
  type TokenRow,
} from "./api.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));


// ---------- Agents (a list by default, tiles on the switch) ----------

type AgentState = "active" | "paused" | "off" | "locked";
type AgentFilter = "all" | AgentState;

/** Locked wins over off, off over paused: the badge says why an agent does not run. */
export function agentState(a: AgentInfo): AgentState {
  if (a.restricted) return "locked";
  if (!a.enabled) return "off";
  if (a.pausedReason) return "paused";
  return "active";
}

const STATE_VARIANT: Record<AgentState, string> = { active: "success", paused: "warning", off: "", locked: "error" };
const stateLabel = (s: AgentState) => t(s === "active" ? "agents.f_active" : s === "paused" ? "agents.f_paused" : s === "off" ? "agents.f_off" : "agents.f_locked");

interface AgentsHost extends HTMLElement, DryState {
  locale: string;
  /** The groups the token reaches, and the one the list shows ("": all) */
  groups: GroupRow[];
  group: string;
  /** The kind of each source by name: an agent's tile shows the kind its first trigger listens to */
  /** Runs per agent in each of the last twelve ISO weeks, oldest first (system.metrics) */
  weeks: Record<string, number[]>;
  sourceKinds: Record<string, string>;
  /** Opens the form for a new agent (the button in the place's head) */
  newAgent(): void;
  /** Shows an agent (a link of the assistant); an open form stays */
  openAgent(name: string): void;
  agents: AgentInfo[];
  /** "Filter with a sentence": its filter, and the agents agents.list finds with it (null: not yet) */
  sentence: AppliedSentence | null;
  sentenceNames: string[] | null;
  errors: string[];
  filter: AgentFilter;
  tiles: boolean;
  pausing: string;
  pauseReason: string;
  /** "Copy…": the agent copied, the copy's name and group */
  copying: string;
  copyName: string;
  copyGroup: string;
  confirmCopy(): Promise<void>;
  deleting: string;
  deleteToken: string;
  deleteTriggers: string;
  /** What the preview says stays for the audit */
  deleteVersions: number;
  deleteRuns: number;
  busy: boolean;
  /** The agent shown in detail; empty: the list */
  selected: string;
  /** The form instead of the list or the detail; formName "" for a new agent */
  forming: boolean;
  formName: string;
  /** The trash instead of the list */
  trash: boolean;
  trashed: AgentInfo[];
  trashLoaded: boolean;
  /** The agent being restored; empty: none */
  restoring: string;
  /** The agent the run sheet is open for; empty: closed */
  runFor: string;
  /** Whether that agent has a trigger on a manual source; null while it is checked */
  /** The agent the dry-run sheet is open for; empty: closed */
  dryFor: string;
  dryResult: DryRun | null;
  /** Hand the items the dry run showed to the agent once it is switched on */
  dryTake: boolean;
  openDry(name: string): Promise<void>;
  runDry(): Promise<void>;
  armDry(): Promise<void>;
  openRun(name: string): Promise<void>;
  act(name: string, action: string): Promise<void>;
  openTrash(): Promise<void>;
  restore(a: AgentInfo): Promise<void>;
  confirmPause(): Promise<void>;
  confirmDelete(): Promise<void>;
}

/** Each view's latest look for a sentence's agents: an answer to an older one is dropped */
const sentenceLooks = new WeakMap<HTMLElement, number>();

/** The agents a sentence's filter finds (agents.list with its fields), for the list to show */
async function matchSentence(host: AgentsHost): Promise<void> {
  const mine = (sentenceLooks.get(host) ?? 0) + 1;
  sentenceLooks.set(host, mine);
  const s = host.sentence;
  if (!s) {
    host.sentenceNames = null;
    return;
  }
  try {
    const found = await api.agentsWhere(s.filter);
    if (sentenceLooks.get(host) === mine) host.sentenceNames = found.map((a) => a.name);
  } catch (err) {
    if (sentenceLooks.get(host) === mine) toast(message(err), "error");
  }
}

/** A chip of the sentence taken away, or all of it: the frame keeps the rest */
function sentenceChanged(h: AgentsHost, next: AppliedSentence | null): void {
  h.sentence = next;
  h.dispatchEvent(new CustomEvent("sentence-change", { bubbles: true, composed: true, detail: next }));
}

/** Tells the shell to load the agents again after a change. */
function changed(host: AgentsHost, notice: string): void {
  toast(notice, "success");
  host.dispatchEvent(new CustomEvent("agents-changed", { bubbles: true, composed: true }));
}

function budgetCell(a: AgentInfo) {
  const runs = a.budget?.max_runs_per_day;
  const tokens = a.budget?.max_tokens_per_day;
  if (runs === undefined && tokens === undefined) return html`<span class="ah-muted">${t("agents.no_budget")}</span>`;
  const share = runs !== undefined ? a.usageToday.runs / Math.max(runs, 1) : a.usageToday.tokens / Math.max(tokens ?? 1, 1);
  const pct = Math.min(100, Math.round(share * 100));
  const line =
    runs !== undefined
      ? t("agents.budget_runs", { used: num(a.usageToday.runs), max: num(runs) })
      : t("agents.budget_tokens", { used: num(a.usageToday.tokens), max: num(tokens ?? 0) });
  return html`<div class="e-budget">
    <glk-meter size="sm" value="${pct}" tone="${pct >= 100 ? "warning" : "neutral"}" label="${t("agents.col_budget")}"></glk-meter>
    <span class="e-cell-sub">${line}</span>
  </div>`;
}

/** Runs in each of the last twelve weeks as small columns, the current week last */
function weeksCell(runs: number[] | undefined) {
  if (!runs || runs.every((n) => n === 0)) return html`<span class="ah-muted">–</span>`;
  return html`<glk-columns class="e-weeks" label="${t("agents.weeks_label")}" values="${JSON.stringify(runs)}" current="-1"></glk-columns>`;
}

function triggerLine(a: AgentInfo): string {
  const sources = [...new Set(a.triggers.map((tr) => tr.source))];
  return sources.length > 0 ? sources.join(", ") : t("agents.no_triggers");
}

function actionMenu(host: AgentsHost, a: AgentInfo) {
  // By the agent's own switches: a lock (restricted) colours the badge but leaves
  // switching on, pausing and the fast path's runs to these entries
  const runs = a.enabled && !a.pausedReason;
  return html`<glk-menu placement="end" onglk-select=${(h: AgentsHost, e: CustomEvent<{ value: string }>) => h.act(a.name, e.detail.value)}>
    <glk-button slot="trigger" id="${`agent-more-${a.name}`}" aria-label="${t("agents.actions", { name: a.name })}" variant="tertiary" size="sm icon">${icon.dots()}</glk-button>
    ${runs ? html`<glk-menu-item value="run">${icon.play("icon")}${t("agents.a_run")}</glk-menu-item>` : ""}
    <glk-menu-item value="dryrun">${icon.flask("icon")}${t("agents.a_dryrun")}</glk-menu-item>
    <glk-menu-item value="edit">${icon.edit("icon")}${t("agent.edit")}</glk-menu-item>
    <glk-menu-item value="copy">${icon.copy("icon")}${t("agents.a_copy")}</glk-menu-item>
    ${runs ? html`<glk-menu-item value="pause">${icon.pause("icon")}${t("agents.a_pause")}</glk-menu-item>` : ""}
    ${a.enabled && a.pausedReason ? html`<glk-menu-item value="enable">${icon.play("icon")}${t("agents.a_resume")}</glk-menu-item>` : ""}
    ${!a.enabled ? html`<glk-menu-item value="enable">${icon.play("icon")}${t("agents.a_enable")}</glk-menu-item>` : ""}
    ${a.enabled ? html`<glk-menu-item value="disable">${icon.stop("icon")}${t("agents.a_disable")}</glk-menu-item>` : ""}
    <glk-menu-separator></glk-menu-separator>
    <glk-menu-item value="delete" variant="danger">${icon.discard("icon")}${t("agents.a_delete")}</glk-menu-item>
  </glk-menu>${tipFor(`agent-more-${a.name}`, t("agents.actions", { name: a.name }), "top")}`;
}

/** An agent's tile: the icon and colour of the source its first trigger listens to; a lock for a locked one */
function agentTile(host: { sourceKinds: Record<string, string> }, a: AgentInfo, slot = "") {
  if (a.restricted) return tile(icon.shield(), "k1", slot);
  const kind = host.sourceKinds[a.triggers[0]?.source ?? ""];
  return kind ? tile(sourceIcon(kind, ""), kindTone(kind), slot) : tile(icon.agents(), "k1", slot);
}

/** The name of an agent's group, where the token reaches more than one */
function groupOf(host: { groups: GroupRow[] }, group: string | undefined): string {
  if (host.groups.length < 2) return "";
  const id = group ?? "default";
  return host.groups.find((g) => g.id === id)?.name ?? id;
}

/** The agent's cell: its tile, the name that opens it, its group, what it does (a template of its own: inside a row's template the tile's place would shift the others) */
function nameCell(host: AgentsHost, a: AgentInfo) {
  const group = groupOf(host, a.group);
  return html`<div class="e-namecell">
    ${agentTile(host, a)}
    <div class="e-cell">
      <span class="e-cell-line"
        ><button class="e-link" type="button" aria-label="${t("agent.open", { name: a.name })}" onclick=${(h: AgentsHost) => { h.selected = a.name; }}>${a.name}</button
        >${group ? html`<glk-badge size="sm">${group}</glk-badge>` : ""}</span
      >
      <span class="e-cell-sub">${a.description}</span>
    </div>
  </div>`;
}

function agentsTable(host: AgentsHost, rows: AgentInfo[]) {
  return html`<glk-table list-below="760px">
    <table>
      <thead>
        <tr>
          <th>${t("agents.col_agent")}</th>
          <th>${t("agents.col_status")}</th>
          <th>${t("agents.col_model")}</th>
          <th>${t("agents.col_triggers")}</th>
          <th>${t("agents.col_budget")}</th>
          <th>${t("agents.col_weeks")}</th>
          <th>${t("agents.col_version")}</th>
          <th class="glass-table__actions" aria-label="${t("agents.view")}"></th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((a) => {
          const state = agentState(a);
          const reason = state === "locked" ? a.restricted : state === "paused" ? a.pausedReason : null;
          return html`<tr data-key="${a.name}">
            <td>${nameCell(host, a)}</td>
            <td><div class="e-cell"><glk-badge variant="${STATE_VARIANT[state]}">${stateLabel(state)}</glk-badge>${reason ? html`<span class="e-cell-sub">${reason}</span>` : ""}</div></td>
            <td><div class="e-cell">${a.model ? html`<span class="e-mono">${a.model}</span>` : html`<span>${t("agents.default_model")}</span>`}<span class="e-cell-sub">${effortText(a.effort)} · ${a.provider ?? t("agents.default_provider")}</span></div></td>
            <td><div class="e-cell e-nowrap"><span>${t("agents.triggers", { count: a.triggers.length })}</span><span class="e-cell-sub">${triggerLine(a)}</span></div></td>
            <td>${budgetCell(a)}</td>
            <td>${weeksCell(host.weeks[a.name])}</td>
            <td class="ah-muted">v${a.version}</td>
            <td class="glass-table__actions">${actionMenu(host, a)}</td>
          </tr>`.key(a.name);
        })}
      </tbody>
    </table>
    <glk-empty slot="empty" title="${t("agents.none_match")}"></glk-empty>
  </glk-table>`;
}

function agentTiles(host: AgentsHost, rows: AgentInfo[]) {
  if (rows.length === 0) return html`<p class="ah-muted">${t("agents.none_match")}</p>`;
  return html`<div class="e-tiles">
    ${rows.map((a) => {
      const state = agentState(a);
      return html`<glk-card class="e-tile">
        <div class="ah-rowflex ah-between">
          <div class="ah-rowflex">${agentTile(host, a)}<glk-badge variant="${STATE_VARIANT[state]}">${stateLabel(state)}</glk-badge></div>
          ${actionMenu(host, a)}
        </div>
        <button class="e-link e-tile-name" type="button" aria-label="${t("agent.open", { name: a.name })}" onclick=${(h: AgentsHost) => { h.selected = a.name; }}>${a.name}</button>
        <span class="e-cell-sub e-tile-text">${a.description}</span>
        <div class="ah-rowflex ah-wrap">${groupOf(host, a.group) ? html`<glk-badge variant="primary">${groupOf(host, a.group)}</glk-badge>` : ""}<glk-badge>${a.model ?? t("agents.default_model")}</glk-badge><glk-badge>${effortText(a.effort)}</glk-badge><glk-badge>v${a.version}</glk-badge></div>
        ${budgetCell(a)}
      </glk-card>`.key(a.name);
    })}
  </div>`;
}


/** The run sheet: an element of its own, shared with the head of the overview and the runs */
function runSheet(host: AgentsHost) {
  return html`<ah-run-start
    locale="${host.locale}"
    open="${host.runFor !== ""}"
    agent="${host.runFor}"
    onrun-start-close=${(h: AgentsHost) => {
      h.runFor = "";
    }}
    onrun-started=${(h: AgentsHost) => {
      h.dispatchEvent(new CustomEvent("agents-changed", { bubbles: true, composed: true }));
    }}
  ></ah-run-start>`;
}

/** One dry run's items: the trigger that took each and what the agent did or would do. */

/** The dry-run sheet: what the agent would do now; an agent that is off can be switched on from here. */
function drySheet(host: AgentsHost) {
  const { dryFor, dryResult, dryBusy } = host;
  const agent = host.agents.find((a) => a.name === dryFor);
  const off = agent ? !agent.enabled || Boolean(agent.pausedReason) : false;
  // "Womit?" for an agent with a trigger on a manual source
  const manual = agent ? takesInput(agent.triggers, host.sourceKinds) : false;
  return html`<glk-sheet close-label="${t("common.close")}"
    class="e-dry-sheet"
    placement="end"
    dismissible
    title="${t("dry.title")}"
    open="${dryFor !== ""}"
    onglk-close=${(h: AgentsHost) => {
      // A dry run still on its way belongs to this sheet: its answer is not shown in the next one
      h.dryFor = "";
      dryDrop(h);
    }}
  >
    <span slot="subtitle">${dryFor}${dryResult ? ` · v${dryResult.version}` : agent ? ` · v${agent.version}` : ""}</span>
    <glk-badge slot="trailing" variant="success">${t("dry.safe")}</glk-badge>
    <div class="e-stack">
      ${dryInput<AgentsHost>(host, {
        manual,
        busy: dryBusy,
        changed: (h) => {
          h.dryResult = null;
          h.dryError = "";
          // The newest items at once; for a task and files the sheet waits for them, and an answer on its way is not theirs
          if (h.dryMode === "items") void h.runDry();
          else dryDrop(h);
        },
      })}
      ${dryBusy ? html`<glk-status tone="info" size="sm">${t(host.dryMode === "input" ? "dry.running_input" : "dry.running")}</glk-status>` : ""}
      ${sheetError(host.dryError)}
      ${dryResult && !dryBusy ? dryBody(dryResult, manual) : ""}
      ${off && agent && !dryBusy
        ? takeToggle<AgentsHost>(dryResult, host.dryTake, (h, on) => {
            h.dryTake = on;
          })
        : ""}
    </div>
    <glk-button slot="actions" variant="${dryResult ? "tertiary" : "secondary"}" disabled="${dryBusy || host.dryReading}" onclick=${(h: AgentsHost) => h.runDry()}
      >${icon.refresh()} ${dryStartLabel(dryResult)}</glk-button
    >
    ${off && agent
      ? html`<glk-button slot="actions" variant="primary" disabled="${dryBusy}" onclick=${(h: AgentsHost) => h.armDry()}
          >${icon.play()} ${t(agent.enabled ? "agents.a_resume" : "agents.a_enable")}</glk-button
        >`
      : ""}
  </glk-sheet>`;
}

/** The trash: deleted agents with when and by whom they went there, their versions and runs, each to restore. */
function trashTable(host: AgentsHost) {
  const { trashed, restoring } = host;
  return html`<glk-table list-below="760px">
    <table>
      <thead>
        <tr>
          <th>${t("agents.col_agent")}</th>
          <th>${t("trash.col_since")}</th>
          <th>${t("trash.col_by")}</th>
          <th class="glass-table__num">${t("trash.col_versions")}</th>
          <th class="glass-table__num">${t("trash.col_runs")}</th>
          <th class="glass-table__actions" aria-label="${t("trash.restore")}"></th>
        </tr>
      </thead>
      <tbody>
        ${trashed.map(
          (a) => html`<tr data-key="${a.name}">
            <td>
              <div class="e-namecell">
                ${agentTile(host, a)}
                <div class="e-cell"><strong>${a.name}</strong><span class="e-cell-sub">${a.description}</span></div>
              </div>
            </td>
            <td class="e-nowrap">${a.archived_at ? dateOnly(a.archived_at) : ""}</td>
            <td>${originText(a.archived_by) || html`<span class="ah-muted">–</span>`}</td>
            <td class="glass-table__num">${num(a.version)}</td>
            <td class="glass-table__num">${num(a.runs ?? 0)}</td>
            <td class="glass-table__actions">
              ${narrowTip(
                t("trash.restore_label", { name: a.name }),
                html`<glk-button
                  slot="trigger"
                  variant="tertiary"
                  size="sm auto"
                  disabled="${restoring !== ""}"
                  aria-label="${t("trash.restore_label", { name: a.name })}"
                  onclick=${(h: AgentsHost) => h.restore(a)}
                  >${icon.history()} <span class="e-wide-only">${t("trash.restore")}</span></glk-button
                >`,
                "top",
              )}
            </td>
          </tr>`.key(a.name),
        )}
      </tbody>
    </table>
    <glk-empty slot="empty" title="${t("trash.empty")}"></glk-empty>
  </glk-table>`;
}

/** The browser's time zone: the twelve weeks of the list go by it, as the runs' summary row does */
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export const AgentsView = define<AgentsHost>({
  tag: "ah-view-agents",
  groups: {
    value: [] as GroupRow[],
    connect: (host) => {
      api
        .groups()
        .then((r) => {
          (host as AgentsHost).groups = r.groups;
        })
        .catch(() => undefined);
    },
  },
  group: "",
  weeks: {
    value: {} as Record<string, number[]>,
    connect: (host) => {
      api
        .metrics({ days: 7, tz: ZONE })
        .then((m) => {
          (host as AgentsHost).weeks = Object.fromEntries((m.weeks?.agents ?? []).map((w) => [w.agent, w.runs]));
        })
        .catch(() => undefined);
    },
  },
  sourceKinds: {
    value: {} as Record<string, string>,
    connect: (host) => {
      api
        .sources()
        .then((r) => {
          (host as AgentsHost).sourceKinds = Object.fromEntries(r.sources.map((x) => [x.name, x.kind]));
        })
        .catch(() => undefined);
    },
  },
  newAgent: (host) => () => {
    host.selected = "";
    host.trash = false;
    host.formName = "";
    host.forming = true;
  },
  openAgent: (host) => (name: string) => {
    if (host.forming) return;
    host.trash = false;
    host.selected = name;
  },
  locale: "",
  agents: {
    value: [] as AgentInfo[],
    observe: (host, _value, last) => {
      // A change of the agents may change what a sentence finds (paused, another model)
      if (last !== undefined && (host as AgentsHost).sentence) void matchSentence(host as AgentsHost);
    },
  },
  sentence: {
    value: null as AppliedSentence | null,
    observe: (host, value, last) => {
      const h = host as AgentsHost;
      if (value === last || (last === undefined && !value)) return;
      void matchSentence(h);
      // A sentence applied now shows the list it filters; an open form stays
      if (value && last !== undefined && !h.forming) {
        h.selected = "";
        h.trash = false;
      }
    },
  },
  sentenceNames: { value: null as string[] | null },
  errors: { value: [] as string[] },
  filter: "all",
  tiles: false,
  pausing: "",
  pauseReason: "",
  copying: "",
  copyName: "",
  copyGroup: "",
  confirmCopy: (host) => async () => {
    const name = host.copying;
    const copy = host.copyName.trim();
    if (!name || !copy || host.busy) return;
    host.busy = true;
    try {
      await api.copyAgent(name, copy, host.groups.length > 1 && host.copyGroup ? host.copyGroup : undefined);
      host.copying = "";
      changed(host, t("agents.done_copy", { name, copy }));
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.busy = false;
    }
  },
  deleting: "",
  deleteToken: "",
  deleteTriggers: "",
  deleteVersions: 0,
  deleteRuns: 0,
  busy: false,
  selected: "",
  forming: false,
  formName: "",
  trash: false,
  trashed: { value: [] as AgentInfo[] },
  trashLoaded: false,
  restoring: "",
  dryFor: "",
  dryResult: null,
  dryBusy: false,
  dryError: "",
  dryTake: true,
  dryMode: "items",
  dryText: "",
  dryFiles: { value: [] as RunFile[] },
  dryReading: false,
  openDry: (host) => async (name: string) => {
    host.dryResult = null;
    host.dryError = "";
    host.dryText = "";
    host.dryFiles = [];
    // An agent that takes only a task and files waits for them; any other works on the newest items at once
    const agent = host.agents.find((a) => a.name === name);
    host.dryMode = agent ? firstMode(agent.triggers, host.sourceKinds) : "items";
    host.dryFor = name;
    if (host.dryMode === "items") await host.runDry();
    else dryDrop(host);
  },
  runDry: (host) => async () => {
    const name = host.dryFor;
    if (!name) return;
    // Each dry run is for one agent, one choice of "Womit?" and one task: only the newest answer shows, and only
    // while the sheet still asks for what it was run with
    const turn = dryTurn(host, () => host.dryFor);
    host.dryBusy = true;
    host.dryError = "";
    try {
      const result = await api.dryRun(name, dryRequest(host));
      if (turn.fits()) {
        host.dryResult = result;
        host.dryTake = true;
      }
    } catch (err) {
      // In the sheet: while it is open, a screen reader hears no toast
      if (turn.fits()) host.dryError = message(err);
    } finally {
      if (turn.newest()) host.dryBusy = false;
    }
  },
  armDry: (host) => async () => {
    const name = host.dryFor;
    if (!name) return;
    // The items the dry run showed go to the agent too, if the switch says so
    const since = host.dryTake && host.dryResult && takenCount(host.dryResult) > 0 ? host.dryResult.since : undefined;
    try {
      await api.enableAgent(name);
      host.dryFor = "";
      changed(host, t("agents.done_enable", { name }));
      if (since) {
        const res = await api.backfillAgent(name, since);
        toast(res.runs > 0 ? t("dry.taken", { count: res.runs, name }) : t("dry.taken_none", { name }), res.runs > 0 ? "success" : "warning");
      }
    } catch (err) {
      // While the sheet is open its alert says it; once it closed, the toast
      if (host.dryFor === name) host.dryError = message(err);
      else toast(message(err), "error");
    }
  },
  runFor: "",
  openRun: (host) => async (name: string) => {
    host.runFor = name;
  },
  openTrash: (host) => async () => {
    host.trash = true;
    host.trashLoaded = false;
    try {
      host.trashed = (await api.trashedAgents()).agents;
      host.trashLoaded = true;
    } catch (err) {
      toast(message(err), "error");
      host.trash = false;
    }
  },
  restore: (host) => async (a: AgentInfo) => {
    if (host.restoring) return;
    host.restoring = a.name;
    try {
      // agents.restore: the last content as a new version, switched off; pause and lock stay
      const res = await api.restoreAgent(a.name, { expectedVersion: a.version });
      host.trashed = host.trashed.filter((x) => x.name !== a.name);
      changed(host, t("trash.restored", { name: a.name, version: res.agent.version }));
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.restoring = "";
    }
  },
  act: (host) => async (name: string, action: string) => {
    try {
      if (action === "run") {
        await host.openRun(name);
      } else if (action === "dryrun") {
        await host.openDry(name);
      } else if (action === "edit") {
        host.formName = name;
        host.forming = true;
      } else if (action === "enable") {
        await api.enableAgent(name);
        changed(host, t("agents.done_enable", { name }));
      } else if (action === "disable") {
        await api.disableAgent(name);
        changed(host, t("agents.done_disable", { name }));
      } else if (action === "copy") {
        // A name that is free in most cases; the server refuses a taken one (409) and the dialog stays
        host.copyName = `${name}-${t("agents.copy_suffix")}`.slice(0, 64).replace(/-+$/, "");
        host.copyGroup = host.agents.find((x) => x.name === name)?.group ?? "default";
        host.copying = name;
      } else if (action === "pause") {
        host.pauseReason = "";
        host.pausing = name;
      } else if (action === "delete") {
        const preview = await api.deleteAgent(name);
        if (preview.done) return;
        const triggers = Array.isArray(preview.preview.triggers) ? (preview.preview.triggers as string[]) : [];
        host.deleteToken = preview.confirm_token;
        host.deleteTriggers = triggers.length > 0 ? triggers.join(", ") : t("agents.no_triggers");
        host.deleteVersions = typeof preview.preview.versions === "number" ? preview.preview.versions : Number(preview.preview.version ?? 0);
        host.deleteRuns = typeof preview.preview.runs === "number" ? preview.preview.runs : 0;
        host.deleting = name;
      }
    } catch (err) {
      toast(message(err), "error");
    }
  },
  confirmPause: (host) => async () => {
    const name = host.pausing;
    const reason = host.pauseReason.trim();
    if (!name || !reason || host.busy) return;
    host.busy = true;
    try {
      await api.pauseAgent(name, reason);
      host.pausing = "";
      changed(host, t("agents.done_pause", { name }));
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.busy = false;
    }
  },
  confirmDelete: (host) => async () => {
    const name = host.deleting;
    if (!name || host.busy) return;
    host.busy = true;
    try {
      await api.deleteAgent(name, host.deleteToken);
      host.deleting = "";
      // Deleted from its own page: back to the list
      if (host.selected === name) host.selected = "";
      changed(host, t("agents.done_delete", { name }));
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.busy = false;
    }
  },
  render: (host) => {
    const { locale, agents, errors, filter, tiles } = host;
    if (host.forming) {
      return html`<ah-agent-form
        locale="${locale}"
        name="${host.formName}"
        onform-close=${(h: AgentsHost) => {
          h.forming = false;
        }}
        onform-saved=${(h: AgentsHost, e: CustomEvent<{ name: string }>) => {
          h.forming = false;
          h.selected = e.detail.name;
          h.dispatchEvent(new CustomEvent("agents-changed", { bubbles: true, composed: true }));
        }}
      ></ah-agent-form>`;
    }
    if (host.selected) {
      return html`<ah-view-agent
          locale="${locale}"
          name="${host.selected}"
          agents="${agents}"
          sourceKinds="${host.sourceKinds}"
          onagent-close=${(h: AgentsHost) => {
            h.selected = "";
          }}
          onagent-pick=${(h: AgentsHost, e: CustomEvent<{ name: string }>) => {
            h.selected = e.detail.name;
          }}
          onagent-new=${(h: AgentsHost) => h.newAgent()}
          onagent-run=${(h: AgentsHost, e: CustomEvent<{ name: string }>) => h.openRun(e.detail.name)}
          onagent-act=${(h: AgentsHost, e: CustomEvent<{ name: string; action: string }>) => void h.act(e.detail.name, e.detail.action)}
          onagent-edit=${(h: AgentsHost, e: CustomEvent<{ name: string }>) => {
            h.formName = e.detail.name;
            h.forming = true;
          }}
        ></ah-view-agent>
        ${agentModals(host)}${runSheet(host)}${drySheet(host)}`;
    }
    if (host.trash) {
      return html`<div class="e-panes e-panes--one" data-locale="${locale}">
        ${pane(
          html`${tip(t("agent.back"), html`<glk-button slot="trigger" aria-label="${t("agent.back")}" variant="tertiary" size="sm icon" onclick=${(h: AgentsHost) => { h.trash = false; }}>${icon.left()}</glk-button>`)}
            <h2 class="e-pane-title">${t("trash.open")}</h2>
            <span class="ah-muted">${host.trashLoaded ? t("trash.count", { count: host.trashed.length }) : t("trash.loading")}</span>`,
          html`${host.trashLoaded ? trashTable(host) : ""}
            <p class="ah-muted e-pane-note">${t("trash.note")}</p>`,
          { label: t("trash.open") },
        )}
      </div>`;
    }
    // A sentence's filter first: the chips count and narrow what it found
    const found = host.sentence && host.sentenceNames ? new Set(host.sentenceNames) : null;
    // The group chosen narrows the list before the state's chips count
    const inGroup = host.group ? agents.filter((a) => (a.group ?? "default") === host.group) : agents;
    const base = found ? inGroup.filter((a) => found.has(a.name)) : inGroup;
    const count = (f: AgentFilter) => (f === "all" ? base.length : base.filter((a) => agentState(a) === f).length);
    const options = (["all", "active", "paused", "off", "locked"] as const).map((f) => ({
      value: f,
      label: t(f === "all" ? "agents.f_all" : f === "active" ? "agents.f_active" : f === "paused" ? "agents.f_paused" : f === "off" ? "agents.f_off" : "agents.f_locked"),
      badge: count(f),
    }));
    const rows = filter === "all" ? base : base.filter((a) => agentState(a) === filter);
    const views = [
      { value: "list", label: t("agents.view_list") },
      { value: "tiles", label: t("agents.view_tiles") },
    ];
    return html`
      <div class="e-panes e-panes--one" data-locale="${locale}">
        ${pane(
          null,
          html`<div class="e-bar">
              ${filterChips<AgentsHost, AgentFilter>(
                t("agents.filter"),
                filter,
                options.map((o) => ({ value: o.value, label: o.label, count: o.badge })),
                (h, v) => {
                  h.filter = v;
                },
              )}${host.groups.length > 1
                ? filterChips<AgentsHost, string>(
                    t("groups.label"),
                    host.group,
                    [{ value: "", label: t("groups.all") }, ...host.groups.map((g) => ({ value: g.id, label: g.name, count: agents.filter((a) => (a.group ?? "default") === g.id).length }))],
                    (h, v) => {
                      h.group = v;
                    },
                  )
                : ""}${sentenceChips<AgentsHost>(host.sentence, sentenceChanged)}
              <span class="e-grow"></span>
              <glk-segmented
                size="sm"
                icon-only
                droplet
                label="${t("agents.view")}"
                value="${tiles ? "tiles" : "list"}"
                options="${JSON.stringify(views)}"
                onglk-change=${(h: AgentsHost, e: CustomEvent<{ value: string }>) => {
                  h.tiles = e.detail.value === "tiles";
                }}
                >${icon.list("icon-list")}${icon.tiles("icon-tiles")}</glk-segmented
              >
              ${narrowTip(
                t("trash.open"),
                html`<glk-button slot="trigger" variant="tertiary" size="sm auto" aria-label="${t("trash.open")}" onclick=${(h: AgentsHost) => h.openTrash()}
                  >${icon.discard()} <span class="e-wide-only">${t("trash.open")}</span></glk-button
                >`,
              )}
            </div>
            ${sentenceNote<AgentsHost>(host.sentence, sentenceChanged)}
            ${agents.length === 0
              ? html`<glk-empty title="${t("agents.empty_title")}" text="${t("agents.empty")}"
                  >${icon.agents()}<glk-button slot="action" variant="primary" size="sm auto" onclick=${(h: AgentsHost) => h.newAgent()}
                    >${icon.plus()} ${t("agents.new")}</glk-button
                  ></glk-empty
                >`
              : tiles
                ? agentTiles(host, rows)
                : agentsTable(host, rows)}
            <p class="ah-muted e-pane-note">${t("agents.coming")}</p>`,
          { label: t("nav.agents") },
        )}
      </div>

      ${agentModals(host)}
      ${runSheet(host)}${drySheet(host)}

    `;
  },
});


/** Pausing with a reason and deleting with its preview: from the list and from an agent's head */
function agentModals(host: AgentsHost) {
  const { pausing, pauseReason, deleting, deleteTriggers, deleteVersions, deleteRuns, busy, copying, copyName } = host;
  // The copy's dialog is there only while it is open: its field would make a second one beside the pause's reason
  return html`${copying !== ""
      ? html`<glk-modal close-label="${t("common.close")}"
        open
        title="${t("agents.copy_title", { name: copying })}"
        onglk-close=${(h: AgentsHost) => {
          h.copying = "";
        }}
      >
        <p>${t("agents.copy_text")}</p>
        <div class="e-stack">
          <glk-input
            label="${t("agents.copy_name")}"
            value="${copyName}"
            oninput=${(h: AgentsHost, e: Event) => {
              h.copyName = (e.target as HTMLInputElement).value;
            }}
          ></glk-input>
          ${host.groups.length > 1
            ? html`<glk-select
                label="${t("groups.label")}"
                value="${host.copyGroup}"
                onglk-change=${(h: AgentsHost, e: CustomEvent<{ value: string }>) => {
                  h.copyGroup = e.detail.value;
                }}
              >
                ${host.groups.map((g) => html`<option value="${g.id}">${g.name}</option>`)}
              </glk-select>`
            : ""}
        </div>
        <div slot="actions">
          <button class="glass-modal__action" type="button" onclick=${(h: AgentsHost) => { h.copying = ""; }}>${t("common.cancel")}</button>
          <button class="glass-modal__action glass-modal__action--primary" type="button" disabled="${busy || copyName.trim() === ""}" onclick=${(h: AgentsHost) => h.confirmCopy()}>${t("agents.copy_do")}</button>
        </div>
      </glk-modal>`
      : ""}

      <glk-modal close-label="${t("common.close")}"
        open="${pausing !== ""}"
        title="${t("agents.pause_title", { name: pausing })}"
        onglk-close=${(h: AgentsHost) => {
          h.pausing = "";
        }}
      >
        <p>${t("agents.pause_text")}</p>
        <glk-input
          label="${t("agents.pause_reason")}"
          placeholder="${t("agents.pause_reason_ph")}"
          value="${pauseReason}"
          oninput=${(h: AgentsHost, e: Event) => {
            h.pauseReason = (e.target as HTMLInputElement).value;
          }}
        ></glk-input>
        <div slot="actions">
          <button class="glass-modal__action" type="button" onclick=${(h: AgentsHost) => { h.pausing = ""; }}>${t("common.cancel")}</button>
          <button class="glass-modal__action glass-modal__action--primary" type="button" disabled="${busy || pauseReason.trim() === ""}" onclick=${(h: AgentsHost) => h.confirmPause()}>${t("common.pause")}</button>
        </div>
      </glk-modal>

      <glk-modal close-label="${t("common.close")}"
        open="${deleting !== ""}"
        title="${t("agents.delete_title", { name: deleting })}"
        onglk-close=${(h: AgentsHost) => {
          h.deleting = "";
        }}
      >
        <p>${t("agents.delete_text", { versions: t("agents.n_versions", { count: deleteVersions }), runs: t("agents.n_runs", { count: deleteRuns }), triggers: deleteTriggers })}</p>
        <div slot="actions">
          <button class="glass-modal__action" type="button" onclick=${(h: AgentsHost) => { h.deleting = ""; }}>${t("common.cancel")}</button>
          <button class="glass-modal__action glass-modal__action--danger" type="button" disabled="${busy}" onclick=${(h: AgentsHost) => h.confirmDelete()}>${t("common.delete")}</button>
        </div>
      </glk-modal>`;
}

// ---------- One agent: overview, triggers, versions ----------

type AgentTab = "overview" | "triggers" | "versions" | "runs";

/** The runs the agent's tab "Runs" shows: its newest; all of them in the list of runs */
const AGENT_RUNS = 50;

/** Line diff of two texts (LCS): enough for the JSON of two agent versions. */
export function lineDiff(before: string, after: string): Array<{ kind: " " | "-" | "+"; text: string }> {
  const all = { a: before.split("\n"), b: after.split("\n") };
  // The common start and end need no table; most versions differ in a few lines
  let head = 0;
  while (head < all.a.length && head < all.b.length && all.a[head] === all.b[head]) head++;
  let tail = 0;
  while (tail < all.a.length - head && tail < all.b.length - head && all.a[all.a.length - 1 - tail] === all.b[all.b.length - 1 - tail]) tail++;
  const same = (lines: string[]) => lines.map((text) => ({ kind: " " as const, text }));
  const a = all.a.slice(head, all.a.length - tail);
  const b = all.b.slice(head, all.b.length - tail);
  const n = a.length;
  const m = b.length;
  // A table of more than ~2 million cells would stall the tab: show the block as removed and added
  if (n * m > 2_000_000 || n + m > 50_000) {
    return [
      ...same(all.a.slice(0, head)),
      ...a.map((text) => ({ kind: "-" as const, text })),
      ...b.map((text) => ({ kind: "+" as const, text })),
      ...same(all.a.slice(all.a.length - tail)),
    ];
  }
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: Array<{ kind: " " | "-" | "+"; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: " ", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ kind: "-", text: a[i++]! });
    else out.push({ kind: "+", text: b[j++]! });
  }
  while (i < n) out.push({ kind: "-", text: a[i++]! });
  while (j < m) out.push({ kind: "+", text: b[j++]! });
  return [...same(all.a.slice(0, head)), ...out, ...same(all.a.slice(all.a.length - tail))];
}

const json = (spec: AgentSpec | undefined) => JSON.stringify(spec ?? {}, null, 2);

/** A document without on/off, pause and lock, its triggers' included: the part that bringing a version back takes over. */
function content(spec: AgentSpec): string {
  const { enabled: _enabled, paused_reason: _paused, restricted: _restricted, ...rest } = spec;
  const triggers = rest.triggers.map((tr) => {
    const { enabled: _on, restricted: _lock, ...trRest } = tr as typeof tr & { restricted?: unknown };
    return trRest;
  });
  return JSON.stringify({ ...rest, triggers }, null, 2);
}

/** The changed lines with `context` unchanged lines around them; longer unchanged stretches become one "…" line. */
export function diffHunks(lines: ReturnType<typeof lineDiff>, context = 2): Array<{ kind: " " | "-" | "+" | "…"; text: string }> {
  const keep = lines.map(() => false);
  lines.forEach((l, i) => {
    if (l.kind === " ") return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true;
  });
  const out: Array<{ kind: " " | "-" | "+" | "…"; text: string }> = [];
  lines.forEach((l, i) => {
    if (keep[i]) out.push(l);
    else if (out.at(-1)?.kind !== "…") out.push({ kind: "…", text: "" });
  });
  return out;
}

function kv(rows: Array<[string, unknown]>) {
  return html`<dl class="e-kv">
    ${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v === undefined || v === null || v === "" ? html`<span class="ah-muted">${t("agent.unset")}</span>` : v}</dd>`)}
  </dl>`;
}

function chips(items: readonly string[] | undefined, empty: string) {
  return items && items.length > 0
    ? html`<div class="ah-rowflex ah-wrap e-values">${items.map((x) => html`<glk-badge><span class="e-mono">${x}</span></glk-badge>`)}</div>`
    : html`<span class="ah-muted">${empty}</span>`;
}


/** The thinking of a model in words: adaptive, on with a budget or off, and how a run shows it */
function thinkingText(m: AgentSpec["model"]): string {
  if (!m?.thinking && !m?.display) return t("agent.default");
  const how = m.thinking === "disabled" ? t("agent.thinking_off") : m.thinking === "adaptive" ? t("agent.thinking_adaptive") : (m.thinking ?? t("agent.default"));
  const shown = m.display === "summarized" ? t("agent.display_summarized") : m.display === "omitted" ? t("agent.display_omitted") : "";
  return shown ? `${how} · ${shown}` : how;
}

/** An effort level in words, as the form names them */
export function effortText(effort: string | undefined | null): string {
  if (!effort) return t("agent.default");
  const known = ["low", "medium", "high", "xhigh", "max"];
  return known.includes(effort) ? t(`form.effort_${effort as "low"}`) : effort;
}

function overviewTab(spec: AgentSpec, agent: AgentInfo, locale: string, bundles: BundleRow[]) {
  const m = spec.model;
  const p = spec.policy;
  return html`<div class="ah-cols ah-cols--even">
    <div class="e-stack">
      <glk-card nested>
        <strong>${t("agent.instruction")}</strong>
        ${spec.instruction ? html`<p class="e-prose">${spec.instruction}</p>` : html`<p class="ah-muted">${t("agent.no_instruction")}</p>`}
      </glk-card>
      <glk-card nested>
        <div class="ah-rowflex ah-between"><strong>${t("agent.tools")}</strong><glk-badge>${spec.tools.length}</glk-badge></div>
        ${chips(spec.tools, t("agent.no_tools"))}
      </glk-card>
      <glk-card nested>
        <strong>${t("agent.skills")}</strong>
        ${(spec.skills ?? []).length === 0
          ? html`<p class="ah-muted">${t("agent.no_skills")}</p>`
          : html`<glk-list bare>
              ${(spec.skills ?? []).map((name) => {
                const b = bundles.find((x) => x.name === name);
                return html`<glk-list-item
                  title="${name}"
                  subtitle="${b ? t("agent.bundle_line", { count: b.files ?? 0, version: b.version }) : t("agent.bundle_missing")}"
                  >${icon.file("leading")}</glk-list-item
                >`;
              })}
            </glk-list>`}
      </glk-card>
      ${(spec.memory ?? []).length > 0
        ? html`<glk-card nested>
            <strong>${t("agent.memory")}</strong>
            <div class="ah-rowflex ah-wrap ah-gap-top">
              ${(spec.memory ?? []).map(
                (b) => html`<glk-badge variant="${b.access === "write" ? "primary" : ""}">${icon.book("icon")}${b.store} · ${b.access === "write" ? t("mem.write") : t("mem.read")}</glk-badge>`,
              )}
            </div>
          </glk-card>`
        : ""}
    </div>
    <div class="e-stack">
      <glk-card nested>
        <strong>${t("agent.model")}</strong>
        ${kv([
          [t("agent.provider"), m?.provider ?? t("agents.default_provider")],
          [t("agent.model_name"), m?.name ? html`<span class="e-mono">${m.name}</span>` : t("agents.default_model")],
          [t("agent.effort"), effortText(m?.effort)],
          [t("agent.thinking"), thinkingText(m)],
          [t("agent.max_tokens"), m?.max_tokens !== undefined ? num(m.max_tokens) : t("agent.default")],
        ])}
      </glk-card>
      <glk-card nested>
        <strong>${t("agent.policy")}</strong>
        ${kv([
          [t("agent.recipients"), p?.forward_recipients?.length ? chips(p.forward_recipients, "") : t("agent.none")],
          [t("agent.paths"), p?.allowed_paths?.length ? chips(p.allowed_paths, "") : t("agent.none")],
          [t("agent.turns"), p?.max_turns ?? t("agent.default")],
          [t("agent.run_tokens"), p?.max_tokens !== undefined ? num(p.max_tokens) : t("agent.default")],
          [t("agent.parallel"), p?.max_parallel ?? t("agent.default")],
          [t("form.network"), networkWord(p?.network)],
          // The hosts of the network allowlist, as words that wrap: a long one stays in the card on a phone
          ...(networkOf(p?.network) === "allowlist" ? [[t("agent.hosts"), p?.allow_hosts?.length ? html`<span class="e-mono e-mono--wrap">${p.allow_hosts.join(", ")}</span>` : t("agent.no_hosts")] as [string, unknown]] : []),
          // Approvals and who gets them by mail
          [t("agent.approval"), p?.approval?.length ? html`${chips(p.approval, "")}<span class="e-cell-sub">${t("agent.approval_text", { count: p.approval.length })}</span>` : t("agent.none")],
          ...(p?.approval?.length ? [[t("agent.approvers"), p.approvers?.length ? chips(p.approvers, "") : t("agent.approvers_default")] as [string, unknown]] : []),
          // Delegation: whose role a thread may borrow (none: inline only), threads at once and per run
          ...(spec.tools.includes("agent.delegate") || p?.delegate_to !== undefined || p?.max_threads !== undefined || p?.max_delegations !== undefined
            ? ([
                [t("agent.delegate_to"), p?.delegate_to?.length ? chips(p.delegate_to, "") : t("agent.delegate_inline")],
                [t("agent.max_threads"), p?.max_threads ?? t("agent.default")],
                [t("agent.max_delegations"), p?.max_delegations ?? t("agent.default")],
              ] as Array<[string, unknown]>)
            : []),
        ])}
      </glk-card>
      <ah-agent-sandbox
        locale="${locale}"
        agent="${agent.name}"
        settings="${spec.sandbox}"
        network="${networkOf(p?.network)}"
        vaults="${spec.vaults ?? []}"
        uses="${spec.tools.some((tool) => tool.startsWith("sandbox."))}"
      ></ah-agent-sandbox>
      <glk-card nested>
        <strong>${t("agent.budget")}</strong>
        ${kv([
          [t("agent.runs_day"), spec.budget?.max_runs_per_day !== undefined ? `${num(agent.usageToday.runs)} / ${num(spec.budget.max_runs_per_day)}` : t("agents.no_budget")],
          [t("agent.tokens_day"), spec.budget?.max_tokens_per_day !== undefined ? `${num(agent.usageToday.tokens)} / ${num(spec.budget.max_tokens_per_day)}` : t("agents.no_budget")],
        ])}
      </glk-card>
    </div>
  </div>`;
}


/** A version's line: what changed against the one before, when, who saved it and how many runs it had */
function versionItem(host: AgentDetailHost, v: AgentVersion, current: number, chosen: number | undefined) {
  const before = host.versions.find((x) => x.version === v.version - 1);
  // The oldest version loaded may have one before it that is not: then nothing is said of its change
  const change = before || v.version === 1 ? changeLine(before?.spec, v.spec) : "";
  const sub = [whenText(v.created_at), originText(v.by), v.runs ? t("ver.runs", { count: v.runs }) : ""].filter(Boolean).join(" · ");
  return html`<glk-list-item
    title="v${v.version}${change ? ` · ${change}` : ""}"
    subtitle="${sub}"
    wrap
    interactive
    selected="${v.version === chosen}"
    onglk-click=${(h: AgentDetailHost) => {
      h.compare = v.version;
    }}
    >${v.version === current ? html`<glk-badge slot="trailing" variant="success">${t("ver.current")}</glk-badge>` : ""}</glk-list-item
  >`;
}

function versionsTab(host: AgentDetailHost, current: number) {
  const chosen = host.versions.find((v) => v.version === host.compare) ?? host.versions[0];
  const latest = host.versions.find((v) => v.version === current);
  const lines = chosen && latest && chosen.version !== current ? lineDiff(json(chosen.spec), json(latest.spec)) : [];
  // Differs only in on/off, pause or lock: bringing it back would change nothing
  const stateOnly = Boolean(chosen && latest && content(chosen.spec) === content(latest.spec));
  const older = host.versions.filter((v) => v.version !== current);
  const ran = (v: AgentVersion | undefined) => t("agents.n_runs", { count: v?.runs ?? 0 });
  return html`<div class="ah-cols e-ver">
    <div class="e-field">
      <span class="e-label">${t("ver.list", { count: current })}</span>
      <glk-list aria-label="${t("ver.list", { count: current })}">
        ${host.versions.map((v) => versionItem(host, v, current, chosen?.version).key(v.version))}
      </glk-list>
    </div>
    <div class="e-stack">
      ${chosen
        ? html`<div class="e-ver-head">
              <div class="ah-rowflex e-ver-pick">
                <strong>${t("ver.compare")}</strong>
                ${older.length > 0
                  ? html`<glk-select
                      aria-label="${t("ver.older")}"
                      placeholder="${t("ver.older")}"
                      value="${chosen.version === current ? "" : String(chosen.version)}"
                      onglk-change=${(h: AgentDetailHost, e: CustomEvent<{ value: string }>) => {
                        h.compare = Number(e.detail.value);
                      }}
                      >${older.map((v) => html`<option value="${String(v.version)}">v${v.version}</option>`)}</glk-select
                    >`
                  : ""}
                <span class="ah-muted">${t("ver.with")}</span>
                <glk-badge>v${current} · ${t("ver.current")}</glk-badge>
              </div>
              ${chosen.version !== current && !stateOnly && !lines.every((l) => l.kind === " ")
                ? html`<glk-button variant="secondary" size="sm auto" disabled="${host.saving}" onclick=${(h: AgentDetailHost) => h.saveAsNew(chosen)}
                    >${icon.history()} ${t("ver.save_as_new", { version: chosen.version })}</glk-button
                  >`
                : ""}
            </div>
            ${chosen.version === current
              ? html`<p class="ah-muted">${t("ver.same")}</p>`
              : lines.every((l) => l.kind === " ")
                ? html`<p class="ah-muted">${t("ver.identical")}</p>`
                : html`<div class="e-diff">
                      ${diffHunks(lines).map((l) =>
                        l.kind === "…"
                          ? html`<div class="e-diff-gap">…</div>`
                          : html`<div class="${l.kind === "-" ? "m" : l.kind === "+" ? "p" : ""}">${l.kind} ${l.text}</div>`,
                      )}
                    </div>
                    ${stateOnly
                      ? html`<glk-status tone="info" size="sm">${t("ver.state_only")}</glk-status>`
                      : html`<glk-status tone="info" size="sm"
                          >${t("ver.runs_note", { old: ran(chosen), a: chosen.version, current: ran(latest), b: current })} ${t("ver.note", { next: current + 1 })}</glk-status
                        >`}`}`
        : html`<p class="ah-muted">${t("agent.loading")}</p>`}
    </div>
  </div>`;
}

interface AgentDetailHost extends HTMLElement {
  locale: string;
  name: string;
  /** All agents, for the list beside it, and the kinds of their sources for the tiles */
  agents: AgentInfo[];
  sourceKinds: Record<string, string>;
  /** The agent's latest runs, for "Today" */
  recent: RunRow[];
  /** Its figures over seven days (system.metrics), for the cache rate in "Today"; null when they could not be read */
  figures: AgentMetrics | null;
  /** The skill bundles, for the version and file count of the ones it binds */
  bundles: BundleRow[];
  /** Its newest runs for the tab "Runs", loaded when the tab opens */
  runs: RunRow[] | null;
  agent?: AgentInfo;
  spec?: AgentSpec;
  versions: AgentVersion[];
  tab: AgentTab;
  compare: number;
  saving: boolean;
  saveAsNew(v: AgentVersion): Promise<void>;
}

/** The agent's newest runs for its tab "Runs" */
async function loadAgentRuns(host: AgentDetailHost, name: string): Promise<void> {
  try {
    const page = await api.runsPage({ agent: name, limit: AGENT_RUNS });
    if (host.name === name) host.runs = page.runs;
  } catch (err) {
    toast(message(err), "error");
  }
}

/** The tab "Runs" of an agent: its newest runs; one opens beside the list of runs */
function agentRunsTab(host: AgentDetailHost) {
  const open = (h: AgentDetailHost, id: string): void => {
    h.dispatchEvent(new CustomEvent("open-run", { bubbles: true, composed: true, detail: id }));
  };
  if (host.runs === null) return html`<glk-status tone="info" size="sm">${t("runs.loading")}</glk-status>`;
  if (host.runs.length === 0) return html`<p class="ah-muted">${t("agent.runs_none")}</p>`;
  return html`<glk-list bare>
      ${host.runs.map((r) => {
        const state = runState(r);
        return html`<glk-list-item
          interactive
          title="${typeof r.no === "number" ? `#${r.no} · ` : ""}${r.subject || r.trigger || r.skill}"
          subtitle="${dateTime(r.ts_start)} · ${duration(r)}${typeof r.cost_usd === "number" ? ` · ${usd(r.cost_usd)}` : ""}"
          onglk-click=${(h: AgentDetailHost) => open(h, r.run_id)}
          >${runIcon(state)}<glk-badge slot="trailing" variant="${RUN_VARIANT[state] ?? ""}">${stateWord(r)}</glk-badge></glk-list-item
        >`;
      })}
    </glk-list>
    ${host.runs.length >= AGENT_RUNS ? html`<p class="e-hint">${t("agent.runs_more", { count: AGENT_RUNS })}</p>` : ""}`;
}

/** The version compared by default: the one before the current version, what changed last */
const defaultCompare = (versions: readonly AgentVersion[]): number => versions[1]?.version ?? versions[0]?.version ?? 0;

/** The newest load of an agent's page per view: an answer to an older one is dropped */
const agentLoads = new WeakMap<AgentDetailHost, number>();

async function loadAgent(host: AgentDetailHost, name: string): Promise<void> {
  const n = (agentLoads.get(host) ?? 0) + 1;
  agentLoads.set(host, n);
  try {
    const [one, versions, recent, metrics, bundles] = await Promise.all([
      api.agent(name),
      api.agentVersions(name),
      api.runsPage({ agent: name, limit: 5 }).catch(() => ({ runs: [] as RunRow[] })),
      api.metrics({ days: 7 }).catch(() => null),
      api.bundles().catch(() => [] as BundleRow[]),
    ]);
    if (host.name !== name || agentLoads.get(host) !== n) return;
    // Read again: a version chosen for the comparison stays while it exists, the default follows
    const again = host.agent?.name === name;
    const chosen = again && host.compare !== defaultCompare(host.versions) && versions.versions.some((v) => v.version === host.compare);
    host.agent = one.agent;
    host.spec = one.spec;
    host.versions = versions.versions;
    host.recent = recent.runs;
    host.figures = metrics ? (metrics.agents.find((a) => a.agent === name) ?? null) : null;
    host.bundles = bundles;
    if (!chosen) host.compare = defaultCompare(versions.versions);
  } catch (err) {
    if (agentLoads.get(host) === n) toast(message(err), "error");
  }
}

/**
 * The agents' list came again (after an action from the head, a pass, another client): when it knows another
 * version of the agent on the page, or other usage today, the page reads the agent anew and keeps its tab
 * (else the head would show a stale version, and "Save as new version" and the triggers would save against it).
 */
function followList(host: AgentDetailHost, list: readonly AgentInfo[]): void {
  const shown = host.agent;
  const now = list.find((a) => a.name === host.name);
  if (!shown || !now || shown.name !== now.name) return;
  if (now.version === shown.version && now.usageToday.runs === shown.usageToday.runs && now.usageToday.tokens === shown.usageToday.tokens) return;
  void loadAgent(host, host.name);
  if (host.tab === "runs") void loadAgentRuns(host, host.name);
}

export const AgentDetailView = define<AgentDetailHost>({
  tag: "ah-view-agent",
  locale: "",
  agents: {
    value: [] as AgentInfo[],
    observe: (host, list) => followList(host as AgentDetailHost, list),
  },
  sourceKinds: { value: {} as Record<string, string> },
  recent: { value: [] as RunRow[] },
  figures: { value: null as AgentMetrics | null },
  bundles: { value: [] as BundleRow[] },
  runs: { value: null as RunRow[] | null },
  name: {
    value: "",
    observe: (host, value, last) => {
      if (value && value !== last) {
        host.agent = undefined;
        host.spec = undefined;
        host.versions = [];
        host.runs = null;
        host.tab = "overview";
        void loadAgent(host, value);
      }
    },
  },
  agent: undefined,
  spec: undefined,
  versions: { value: [] as AgentVersion[] },
  tab: "overview",
  compare: 0,
  saving: false,
  saveAsNew: (host) => async (v: AgentVersion) => {
    const agent = host.agent;
    if (!agent || host.saving) return;
    host.saving = true;
    try {
      // agents.restore with the old version, guarded by the current one: nothing is
      // overwritten, and on/off, pause and lock stay as they are now
      const res = await api.restoreAgent(agent.name, { version: v.version, expectedVersion: agent.version });
      toast(res.changed ? t("ver.saved_as_new", { old: v.version, version: res.agent.version }) : t("ver.identical"), res.changed ? "success" : "warning");
      host.dispatchEvent(new CustomEvent("agents-changed", { bubbles: true, composed: true }));
      await loadAgent(host, agent.name);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  render: (host) => {
    const { locale, agent, spec, tab } = host;
    const send = (h: AgentDetailHost, type: string, detail?: unknown) => h.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true, detail }));
    const list = pane(
      html`<h2 class="e-pane-title">${t("nav.agents")}</h2>
        <span class="e-grow"></span>
        ${tip(t("agents.new"), html`<glk-button slot="trigger" aria-label="${t("agents.new")}" variant="tertiary" size="sm icon" onclick=${(h: AgentDetailHost) => send(h, "agent-new")}>${icon.plus()}</glk-button>`)}`,
      html`<glk-list bare>
        ${host.agents.map(
          (a) => html`<glk-list-item
            interactive
            selected="${a.name === host.name}"
            title="${a.name}"
            subtitle="${stateLabel(agentState(a))} · v${a.version}"
            onclick=${(h: AgentDetailHost) => send(h, "agent-pick", { name: a.name })}
            >${agentTile(host, a, "leading")}</glk-list-item
          >`,
        )}
      </glk-list>`,
      { list: true, label: t("nav.agents"), cls: "e-pane--side" },
    );
    const back = tip(
      t("agent.back"),
      html`<glk-button slot="trigger" aria-label="${t("agent.back")}" variant="tertiary" size="sm icon" onclick=${(h: AgentDetailHost) => send(h, "agent-close")}
        >${icon.left()}</glk-button
      >`,
    );
    if (!agent || !spec) {
      return html`<div class="e-panes e-panes--two" data-locale="${locale}">
        ${list}${pane(back, html`<p class="ah-muted">${t("agent.loading")}</p>`)}
      </div>`;
    }
    // On, off, paused and locked as the list of agents has them now (an action from the head reloads that list)
    const live = host.agents.find((a) => a.name === agent.name) ?? agent;
    const state = agentState(live);
    const runs = live.enabled && !live.pausedReason;
    const act = (h: AgentDetailHost, action: string): void => {
      send(h, "agent-act", { name: agent.name, action });
    };
    const tabs = [
      { value: "overview", label: t("agent.tab_overview") },
      { value: "triggers", label: t("agent.tab_triggers"), badge: spec.triggers.length },
      { value: "versions", label: t("agent.tab_versions"), badge: agent.version },
      // Its badge counts today's runs
      { value: "runs", label: t("agent.tab_runs"), badge: live.usageToday.runs },
    ];
    // The description below the first row, two lines until "Show more", as a skill bundle's
    const head = html`${back}${agentTile(host, agent)}
      <div class="e-pane-id">
        <div class="e-pane-name-row">
          <h2 class="e-pane-name">${agent.name}</h2>
          <glk-badge variant="${STATE_VARIANT[state]}">${stateLabel(state)}</glk-badge>
          <glk-badge>v${agent.version}</glk-badge>
        </div>
      </div>
      <div class="e-pane-actions">
        ${tip(
          t("agents.a_dryrun"),
          html`<glk-button slot="trigger" aria-label="${t("agents.a_dryrun")}" variant="tertiary" size="sm icon" onclick=${(h: AgentDetailHost) => act(h, "dryrun")}
            >${icon.flask()}</glk-button
          >`,
        )}
        ${tip(
          t("agent.edit"),
          html`<glk-button slot="trigger" aria-label="${t("agent.edit")}" variant="tertiary" size="sm icon" onclick=${(h: AgentDetailHost) => send(h, "agent-edit", { name: agent.name })}
            >${icon.edit()}</glk-button
          >`,
        )}
        ${runs
          ? // "Start" alone on a phone (ergando.css, .e-label-phone): the head's four buttons fit in one row at 360px
            html`<glk-button variant="primary" size="sm auto" onclick=${(h: AgentDetailHost) => send(h, "agent-run", { name: agent.name })}
              >${icon.play()} <span class="e-label-full">${t("agents.a_run")}</span><span class="e-label-phone">${t("agents.a_run_short")}</span></glk-button
            >`
          : ""}
        <glk-menu placement="end" onglk-select=${(h: AgentDetailHost, e: CustomEvent<{ value: string }>) => act(h, e.detail.value)}>
          <glk-button slot="trigger" id="agent-head-more" aria-label="${t("agents.actions", { name: agent.name })}" variant="tertiary" size="sm icon">${icon.dots()}</glk-button>
          ${runs ? html`<glk-menu-item value="pause">${icon.pause("icon")}${t("agents.a_pause")}</glk-menu-item>` : ""}
          ${live.enabled && live.pausedReason ? html`<glk-menu-item value="enable">${icon.play("icon")}${t("agents.a_resume")}</glk-menu-item>` : ""}
          ${!live.enabled ? html`<glk-menu-item value="enable">${icon.play("icon")}${t("agents.a_enable")}</glk-menu-item>` : ""}
          ${live.enabled ? html`<glk-menu-item value="disable">${icon.stop("icon")}${t("agents.a_disable")}</glk-menu-item>` : ""}
          <glk-menu-separator></glk-menu-separator>
          <glk-menu-item value="delete" variant="danger">${icon.discard("icon")}${t("agents.a_delete")}</glk-menu-item>
        </glk-menu>
        ${tipFor("agent-head-more", t("agents.actions", { name: agent.name }))}
      </div>
      ${about(agent.description)}`;
    // Why it does not run, above everything: locked, paused with its reason, or switched off, each with its way back
    const notice = live.restricted
      ? html`<glk-status tone="error"><b>${t("agent.notice_locked")}</b> ${live.restricted}</glk-status>`
      : live.enabled && live.pausedReason
        ? html`<glk-status tone="warning"
            ><b>${t("agent.notice_paused", { reason: live.pausedReason })}</b> ${t("agent.notice_paused_text")}
            <glk-button slot="action" variant="tertiary" size="sm auto" onclick=${(h: AgentDetailHost) => act(h, "enable")}>${t("agents.a_resume")}</glk-button></glk-status
          >`
        : !live.enabled
          ? html`<glk-status tone="info"
              ><b>${t("agent.notice_off")}</b> ${t("agent.notice_off_text")}
              <glk-button slot="action" variant="tertiary" size="sm auto" onclick=${(h: AgentDetailHost) => act(h, "enable")}>${t("agents.a_enable")}</glk-button></glk-status
            >`
          : "";
    const body = html`${notice ? html`<div class="e-pane-notice">${notice}</div>` : ""}<div class="e-pane-tabs">
        <glk-segmented
          size="sm"
          droplet
          overflow="scroll"
          label="${agent.name}"
          value="${tab}"
          options="${JSON.stringify(tabs)}"
          onglk-change=${(h: AgentDetailHost, e: CustomEvent<{ value: AgentTab }>) => {
            h.tab = e.detail.value;
            if (h.tab === "runs") void loadAgentRuns(h, agent.name);
          }}
        ></glk-segmented>
      </div>
      ${tab === "overview"
        ? overviewTab(spec, live, locale, host.bundles)
        : tab === "triggers"
          ? html`<ah-agent-triggers
              locale="${locale}"
              agent="${agent}"
              spec="${spec}"
              onagent-saved=${(h: AgentDetailHost) => {
                h.dispatchEvent(new CustomEvent("agents-changed", { bubbles: true, composed: true }));
                void loadAgent(h, agent.name);
              }}
            ></ah-agent-triggers>`
          : tab === "runs"
            ? agentRunsTab(host)
            : versionsTab(host, agent.version)}`;
    const work = pane(head, body, { label: agent.name, cls: "e-pane--main" });
    return html`<div class="${tab === "overview" ? "e-panes e-panes--agent" : "e-panes e-panes--agent e-panes--two"}" data-locale="${locale}">
      ${list}${work}${tab === "overview" ? todayPane(host, live) : ""}
    </div>`;
  },
});

/** The share of input read from the cache over seven days ("83% read from the cache, 7 days") */
function cacheFigure(f: AgentMetrics | null) {
  if (!f || f.cache_hit_rate === null) return html`<div class="e-field"><span class="ah-muted">${t("agent.cache_none")}</span></div>`;
  const value = Math.round(f.cache_hit_rate * 100);
  return html`<div class="e-field">
    <div class="glass-figure-line"><span class="glass-figure-line__value">${t("agent.cache_line", { pct: `${value} %` })}</span></div>
    <glk-meter size="sm" tone="success" label="${t("agent.cache_line", { pct: `${value} %` })}" value="${value}"></glk-meter>
  </div>`;
}

/** "Today" beside an agent: its budget of the day, the cache and its latest runs */
function todayPane(host: AgentDetailHost, a: AgentInfo) {
  const runs = a.budget?.max_runs_per_day;
  const tokens = a.budget?.max_tokens_per_day;
  const meter = (used: number, max: number, label: string, line: string) =>
    html`<div class="e-field">
      <div class="glass-figure-line"><span class="glass-figure-line__value">${line}</span></div>
      <glk-meter size="sm" label="${label}" value="${Math.min(100, Math.round((used / Math.max(max, 1)) * 100))}"></glk-meter>
    </div>`;
  return pane(
    html`<h2 class="e-pane-title">${t("agent.today")}</h2>
      <span class="e-grow"></span>
      <span class="ah-muted">${t("agent.utc_day")}</span>`,
    html`${runs === undefined && tokens === undefined ? html`<p class="ah-muted">${t("agents.no_budget")}</p>` : ""}
      ${runs !== undefined ? meter(a.usageToday.runs, runs, t("overview.budget_of", { name: a.name }), t("agents.budget_runs", { used: num(a.usageToday.runs), max: num(runs) })) : ""}
      ${tokens !== undefined ? meter(a.usageToday.tokens, tokens, t("overview.budget_of", { name: a.name }), t("agents.budget_tokens", { used: num(a.usageToday.tokens), max: num(tokens) })) : ""}
      ${cacheFigure(host.figures)}
      <div class="ah-rowflex ah-between e-today-head">
        <strong>${t("agent.recent_runs")}</strong>
        <glk-button
          variant="tertiary"
          size="sm auto"
          onclick=${(h: AgentDetailHost) => {
            h.tab = "runs";
            void loadAgentRuns(h, a.name);
          }}
          >${t("agent.all_runs")}</glk-button
        >
      </div>
      ${host.recent.length === 0
        ? html`<p class="ah-muted">${t("live.no_runs")}</p>`
        : html`<glk-list bare class="e-today-runs">
            ${host.recent.map((r) => {
              const state = runState(r);
              // A run of today by its time alone ("09:30 · 0:51 · 0,05 $"): beside its status the line
              // keeps its duration in view
              const start = dateOnly(r.ts_start) === dateOnly(new Date().toISOString()) ? shortTime(r.ts_start) : dateTime(r.ts_start);
              return html`<glk-list-item
                interactive
                title="${typeof r.no === "number" ? `#${r.no} · ` : ""}${r.subject || r.trigger || r.skill}"
                subtitle="${start} · ${duration(r)}${typeof r.cost_usd === "number" ? ` · ${usd(r.cost_usd)}` : ""}"
                onglk-click=${(h: AgentDetailHost) => {
                  h.dispatchEvent(new CustomEvent("open-run", { bubbles: true, composed: true, detail: r.run_id }));
                }}
                >${runIcon(state)}<glk-badge slot="trailing" variant="${RUN_VARIANT[state] ?? ""}">${stateWord(r)}</glk-badge></glk-list-item
              >`;
            })}
          </glk-list>`}`,
    { label: t("agent.today"), cls: "e-pane--side" },
  );
}

// ---------- Live (what is happening right now) ----------

/** One line in the live log, built from stream events, not from the database. */
export interface LiveLine {
  ts: string;
  kind: string;
  text: string;
  status: string;
}

interface LiveHost extends HTMLElement {
  locale: string;
  connected: boolean;
  running: RunRow[];
  runs: RunRow[];
  lines: LiveLine[];
  scheduler?: SchedulerStatus;
  tick: number;
  selected: string;
  selectedEvents: EventRow[];
  pick(runId: string): Promise<void>;
  trigger(): Promise<void>;
}

/** Time until the next poll, e.g. "in 12 s" / "in 4 min" / "" */
function untilNext(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return t("live.now");
  const sec = Math.round(ms / 1000);
  return sec < 90 ? t("live.in_s", { n: sec }) : t("live.in_min", { n: Math.round(sec / 60) });
}

/** How long a run took, or runs so far: 42 s, 4:12 min */
function elapsed(run: RunRow): string {
  const end = run.ts_end ? new Date(run.ts_end).getTime() : Date.now();
  const ms = end - new Date(run.ts_start).getTime();
  return Number.isFinite(ms) && ms >= 0 ? span(ms) : "–";
}

/**
 * How long a run took, as the list of runs says it: a running one so far; one that waits how long it ran until it
 * began to wait, a queued one "–"
 */
function duration(run: RunRow): string {
  return run.ts_end || run.status === "running" ? elapsed(run) : listDuration(run);
}

/** The badge colour of a run's state */
const RUN_VARIANT: Partial<Record<RunState, string>> = { ok: "success", running: "primary", waiting: "warning", escalated: "warning", error: "error", interrupted: "error" };

function runIcon(status: string) {
  if (status === "ok") return icon.ok("leading");
  if (status === "escalated") return icon.esc("leading");
  if (status === "running") return icon.refresh("leading");
  if (status === "sleeping" || status === "waiting" || status === "queued") return icon.clock("leading");
  return icon.err("leading");
}

export const LiveView = define<LiveHost>({
  tag: "ah-view-live",
  locale: "",
  connected: false,
  running: { value: [] as RunRow[] },
  runs: { value: [] as RunRow[] },
  lines: { value: [] as LiveLine[] },
  scheduler: undefined,
  tick: 0,
  selected: "",
  selectedEvents: { value: [] as EventRow[] },
  pick: (host) => async (runId: string) => {
    host.selected = runId;
    try {
      host.selectedEvents = (await api.runDetail(runId)).events;
    } catch {
      host.selectedEvents = [];
    }
  },
  trigger: () => async () => {
    // Only an acknowledgment: the result arrives through the stream
    await api.run();
  },
  render: ({ locale, running, runs, lines, scheduler, tick, selected, selectedEvents, pick, trigger }) => html`
    <div class="e-panes e-panes--live" data-locale="${locale}" data-tick="${tick}">
      ${pane(
        html`<h2 class="e-pane-title">${t("runs.tab_live")}</h2>
          ${scheduler?.running ? html`<glk-badge variant="warning">${t("live.pass_running")}</glk-badge>` : html`<glk-badge>${t("live.ready")}</glk-badge>`}
          ${scheduler && scheduler.queueLength > 0 ? html`<glk-badge variant="error">${t("live.queued", { count: scheduler.queueLength })}</glk-badge>` : ""}
          <span class="ah-muted">${t("live.next_poll", { when: untilNext(scheduler?.nextPollAt) })}</span>
          <span class="e-grow"></span>
          <glk-button variant="tertiary" size="sm auto" onclick=${() => trigger()}>${icon.refresh()} ${t("live.run_now")}</glk-button>`,
        running.length > 0
          ? html`<glk-list bare>
              ${running.map(
                (r) => html`<glk-list-item
                  title="${r.skill} · ${r.subject}"
                  subtitle="${r.source} · ${r.mode === "fast_path" ? t("live.fast_path") : t("live.agent")} · ${t("live.steps", { count: r.tool_calls })} · ${t("live.since", { duration: elapsed(r) })}"
                  >${icon.refresh("leading")}</glk-list-item
                >`,
              )}
            </glk-list>`
          : html`<p class="ah-muted">${t("live.nothing")}</p>`,
        { label: t("runs.tab_live") },
      )}
      ${pane(
        html`<h2 class="e-pane-title">${t("live.recent")}</h2>`,
        runs.length === 0
          ? html`<p class="ah-muted">${t("live.no_runs")}</p>`
          : html`<glk-list bare>
              ${runs.map(
                (r) => html`<glk-list-item title="${r.skill}" subtitle="${stateWord(r)} · ${duration(r)} · ${r.subject.slice(0, 40)}" interactive onclick=${() => pick(r.run_id)}
                  >${runIcon(runState(r))}</glk-list-item
                >`,
              )}
            </glk-list>`,
        { label: t("live.recent") },
      )}
      ${selected
        ? pane(
            html`<h2 class="e-pane-title">${t("live.run", { id: selected })}</h2>
              <span class="e-grow"></span>
              <glk-badge>${t("live.steps", { count: selectedEvents.length })}</glk-badge>`,
            selectedEvents.length === 0
              ? html`<p class="ah-muted">${t("live.no_steps")}</p>`
              : html`<glk-list bare>
                  ${selectedEvents.map(
                    (e) => html`<glk-list-item title="${e.tool}" subtitle="${localDetail(locale, e)}"
                      >${e.status === "ok" ? icon.ok("leading") : e.status === "error" ? icon.err("leading") : icon.esc("leading")}</glk-list-item
                    >`,
                  )}
                </glk-list>`,
            { label: t("live.run", { id: selected }) },
          )
        : pane(
            html`<h2 class="e-pane-title">${t("live.log")}</h2>
              <span class="e-grow"></span>
              <span class="ah-muted">${t("live.lines", { count: lines.length })}</span>`,
            lines.length === 0
              ? html`<p class="ah-muted">${t("live.waiting_events")}</p>`
              : html`<div class="ah-livelog">
                  ${lines.map(
                    (l) => html`<div class="ah-liveline">
                      <span class="ah-livets">${l.ts.slice(11, 19)}</span>
                      <span class="${`ah-livekind ah-livekind--${l.status}`}">${l.kind}</span>
                      <span>${l.text}</span>
                    </div>`,
                  )}
                </div>`,
            { label: t("live.log") },
          )}
    </div>
  `,
});

// ---------- Waiting for you (escalations) ----------





