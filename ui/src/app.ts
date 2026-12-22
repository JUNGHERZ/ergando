// The frame of the web UI:
// five places — Overview, Agents, Runs, Building blocks, Connections — on one
// navigation for every width. From 1100px a rail with labels at the start edge,
// the mark at its head, theme and account at its foot; below that the floating
// bar at the bottom. Glass by default, opaque as a setting per device, compact
// density from 1100px, the theme on "auto" until chosen. Both languages.

import { define, html } from "hybrids";
import "@jungherz-de/glasskit-elements";
import "./i18n/element-words.js";
import { connectStream, type StreamHandle } from "./stream.js";
import { checkForUpdate, registerServiceWorker } from "./sw-update.js";
import { install, installReady, installWay, setupInstall } from "./install.js";
import {
  api,
  ApiError,
  clearToken,
  getToken,
  setToken,
  verifyToken,
  type AgentInfo,
  type AssistantStatus,
  type AssistantTarget,
  type Escalation,
  type RunRow,
  type SchedulerStatus,
  type Stats,
  type Tenant,
  type GroupRow,
} from "./api.js";
import { icon } from "./icons.js";
import { narrowTip, tip, tipFor } from "./tip.js";
import { locale, setLocale, t, type Locale, type MessageKey } from "./i18n/index.js";
import { localDetail } from "./row-lines.js";
import { HANDBOOK_MAP, type AgentsSpot, type HelpSpot } from "./handbook-map.js";
import type { HandbookSheet } from "./handbook.js";
import "./handbook.js";
import { agentState, type LiveLine } from "./views.js";
import type { RunChip } from "./runs.js";
import { statusLabel, type FilterKey } from "./runs-table.js";
import "./runs.js";
import "./inbox.js";
import type { Goto } from "./overview.js";
import "./overview.js";
import type { ProcessOpen } from "./process.js";
import "./process.js";
import "./blocks.js";
import "./vault.js";
import "./memory.js";
import "./connections.js";
import "./webhooks.js";
import "./mcp-servers.js";
import "./runners.js";
import "./run-start.js";
import { assistantStatus, type AppliedSentence, type AssistantSheet } from "./assistant.js";
import { preventZoom } from "./no-zoom.js";

// No zoom on a phone or tablet (no-zoom.ts)
preventZoom();

/** The five places of the navigation, and the handbook's page beside them, reached from the account menu and the "?" */
export type Place = "overview" | "agents" | "runs" | "blocks" | "connections" | "handbook";
export type RunsTab = "list" | "live" | "waiting";
export type BlocksTab = "sources" | "skills" | "vault" | "memory";
export type ConnTab = "models" | "access" | "webhooks" | "mcp" | "runners";
/** The overview's figures, and the process as a graph */
export type OverviewTab = "figures" | "process";

const PLACES: ReadonlyArray<{ place: Exclude<Place, "handbook">; label: MessageKey; icon: "home" | "agents" | "runs" | "blocks" | "plug" }> = [
  { place: "overview", label: "nav.overview", icon: "home" },
  { place: "agents", label: "nav.agents", icon: "agents" },
  { place: "runs", label: "nav.runs", icon: "runs" },
  { place: "blocks", label: "nav.blocks", icon: "blocks" },
  { place: "connections", label: "nav.connections", icon: "plug" },
];

const SURFACE_KEY = "ergando.surface";
/** The system asks for less transparency (macOS "Reduce transparency", Windows "Transparency effects" off) */
const OPAQUE_WISH = matchMedia("(prefers-reduced-transparency: reduce)");
const WIDE = matchMedia("(min-width: 1100px)");

interface AppHost extends HTMLElement {
  token: string;
  /** "Start a run" from the head of the overview and the runs is open */
  runStart: boolean;
  /** How many runs the list's filter shows of all, as the list counted them, for the line in the head of the runs */
  runsFigures?: { shown: number; of: number; filtered: boolean };
  loggedIn: boolean;
  /** Signed in, but the server did not answer at the start: the interface waits for it */
  offline: boolean;
  /** How this browser installs Ergando as an app ("prompt", "ios", "mac"), "" when it does not or it is installed */
  installVia: string;
  /** The steps for Safari are open */
  installHelp: boolean;
  loginError: string;
  loginPending: boolean;
  place: Place;
  overviewTab: OverviewTab;
  /** The process graph's agent ("" all) and window in hours: kept here, so the way back shows the same graph */
  processAgent: string;
  processHours: number;
  runsTab: RunsTab;
  /** The filter the runs list opens with: set when the overview opens it */
  runsChip: RunChip;
  blocksTab: BlocksTab;
  wide: boolean;
  locale: string;
  solid: boolean;
  authWatch: number;
  stats?: Stats;
  /** The tenant the token works in; the account menu names it when it is not the installation's own */
  tenant: Tenant | null;
  /** The groups a token limited to groups reaches; empty for a token that reaches all */
  myGroups: GroupRow[];
  // Live state (from the SSE stream, not from queries)
  connected: boolean;
  connectionNote: string;
  /** When the live stream broke off, for "the list shows the state of …" */
  disconnectedAt: string;
  running: RunRow[];
  runs: RunRow[];
  lines: LiveLine[];
  scheduler?: SchedulerStatus;
  tick: number;
  agents: AgentInfo[];
  agentsErrors: string[];
  escalations: Escalation[];
  /** Runs waiting for an approval (runs.summary): with the open escalations what waits for a human */
  approvalsWaiting: number;
  /** A run the list opens (from the inbox), with a stamp so the same one opens again */
  runsFocus: string;
  /** A day the runs list filters by (from the overview's month) */
  runsDay: string;
  /** A status the runs list narrows its chip to (the summary row, the overview's month) */
  runsStatus: string;
  /** An agent, and one of its triggers, the runs list shows the runs of (a node of the process graph) */
  runsAgent: string;
  runsTrigger: string;
  /** Counts runs and passes the stream reported: the run table loads again when it changes */
  runsStamp: number;
  connTab: ConnTab;
  /** What the shown part of a place counts (sources, skills, connections): it reports it once it has loaded */
  placeCount: number;
  /** The chapter the handbook's page opens, "chapter#section|stamp" (from the sheet or an address); "" for its start */
  handbookAt: string;
  /** Whether the assistant can run here (assistant.status): without it no button and no sentence fields */
  assistant: AssistantStatus | null;
  /** "Filter with a sentence" above the runs and the agents: the filter the list shows, until it is taken away */
  runsSentence: AppliedSentence | null;
  agentsSentence: AppliedSentence | null;
  login(): Promise<void>;
  logout(): Promise<void>;
  navigate(place: Place): Promise<void>;
}

// ---------- Settings per device: surface, density, layout ----------

type Surface = "solid" | "glass";

/**
 * Whether the surfaces are opaque: as chosen on this device (boot.js sets a stored choice before the first frame), else
 * as the system asks, which GlassKit follows by itself
 */
function isSolid(): boolean {
  const chosen = document.documentElement.dataset.surface;
  return chosen ? chosen === "solid" : OPAQUE_WISH.matches;
}

/** Keeps the choice of this device. It holds against the system's wish too: data-surface="glass" keeps the glass */
function chooseSurface(surface: Surface): void {
  document.documentElement.dataset.surface = surface;
  try {
    localStorage.setItem(SURFACE_KEY, surface);
  } catch {
    // the choice holds for this page only
  }
}

/** Compact density and the rail from 1100px; the floating bar needs room at the bottom below. */
function applyLayout(wide: boolean): void {
  if (wide) document.documentElement.dataset.density = "compact";
  else delete document.documentElement.dataset.density;
  document.querySelector(".glass-bg")?.classList.toggle("glass-bg--has-tab-bar-floating", !wide);
}

/**
 * A run opened from another place (an agent's tab "Runs", "Open the run fully" in the inbox, a source's latest
 * events): the list of runs, unfiltered, with that run open
 */
function openRunInList(h: AppHost, run: string): void {
  h.place = "runs";
  h.runsTab = "list";
  h.runsChip = "all";
  h.runsDay = "";
  h.runsStatus = "";
  h.runsAgent = "";
  h.runsTrigger = "";
  h.runsSentence = null;
  h.runsFocus = `${run}|${Date.now()}`;
  void loadFor(h);
}

// ---------- Pieces of the frame ----------

function themeToggle() {
  return html`<glk-theme-toggle mode="auto"></glk-theme-toggle>`;
}

function accountMenu(host: AppHost, placement: string) {
  const choose = (h: AppHost, e: CustomEvent<{ value: string }>): void => {
    const value = e.detail.value;
    if (value === "lang:de" || value === "lang:en") setLocale(value.slice(5) as Locale);
    else if (value === "solid") {
      h.solid = !h.solid;
      chooseSurface(h.solid ? "solid" : "glass");
    } else if (value === "install") {
      if (h.installVia === "prompt") void install();
      else h.installHelp = true;
    } else if (value === "handbook") {
      h.handbookAt = "";
      void h.navigate("handbook");
    } else if (value === "signout") void h.logout();
  };
  // A tenant other than the installation's own is named on top, so a person with tokens of several knows where they are
  const tenant = host.tenant && host.tenant.id !== "default" ? host.tenant : null;
  return html`<glk-menu placement="${placement}" onglk-select=${choose}>
    <glk-pill slot="trigger" id="account-pill" label="${t("account.label")}">${icon.user()}</glk-pill>
    ${tenant
      ? html`<glk-menu-group label="${t("account.tenant")}">
            <glk-menu-item value="tenant" disabled title="${tenant.id}">${tenant.name}</glk-menu-item>
          </glk-menu-group>
          <glk-menu-separator></glk-menu-separator>`
      : ""}
    ${host.myGroups.length > 0
      ? html`<glk-menu-group label="${t("account.groups")}">
            ${host.myGroups.map((g) => html`<glk-menu-item value="group" disabled title="${g.id}">${g.name}</glk-menu-item>`)}
          </glk-menu-group>
          <glk-menu-separator></glk-menu-separator>`
      : ""}
    <glk-menu-group label="${t("account.language")}">
      <glk-menu-item value="lang:de" type="radio" checked="${host.locale === "de"}">Deutsch</glk-menu-item>
      <glk-menu-item value="lang:en" type="radio" checked="${host.locale === "en"}">English</glk-menu-item>
    </glk-menu-group>
    <glk-menu-separator></glk-menu-separator>
    <glk-menu-item value="solid" type="checkbox" checked="${host.solid}">${t("account.solid")}</glk-menu-item>
    ${host.installVia ? html`<glk-menu-item value="install">${icon.install("icon")}${t("install.menu")}</glk-menu-item>` : ""}
    <glk-menu-item value="handbook">${icon.book("icon")}${t("hb.menu")}</glk-menu-item>
    <glk-menu-separator></glk-menu-separator>
    <glk-menu-item value="signout">${icon.logout("icon")}${t("account.signout")}</glk-menu-item>
  </glk-menu>${tipFor("account-pill", t("account.label"), host.wide ? "end" : "bottom")}`;
}

function navItems(host: AppHost) {
  const waiting = host.escalations.length + host.approvalsWaiting;
  return PLACES.map(
    (p) => html`<glk-tab-item
      label="${t(p.label)}"
      active="${host.place === p.place}"
      badge="${p.place === "runs" && waiting > 0 ? String(waiting) : ""}"
      badge-label="${p.place === "runs" && waiting > 0 ? t("nav.waiting", { count: waiting }) : ""}"
      onclick=${() => host.navigate(p.place)}
      >${icon[p.icon]()}</glk-tab-item
    >`,
  );
}

function navigation(host: AppHost) {
  if (host.wide) {
    return html`<glk-tab-bar class="e-rail" floating orientation="vertical" rail="labels" dock="start" droplet label="${t("nav.label")}">
      <img slot="leading" class="e-mark" src="/ui/assets/ergando-favicon.svg" alt="Ergando" width="40" height="40" />
      ${navItems(host)}
      <div slot="trailing" class="e-rail-foot">${themeToggle()}${accountMenu(host, "end")}</div>
    </glk-tab-bar>`;
  }
  // GlassKit's dock places the bar (since 1.44.2 centred and over the home indicator); e-tabbar narrows its items
  return html`<glk-tab-dock>
    <glk-tab-bar class="e-tabbar" floating droplet label="${t("nav.label")}">${navItems(host)}</glk-tab-bar>
  </glk-tab-dock>`;
}

/**
 * What the agents' place shows when its "?" is pressed: read from its view then, in the order the view draws (the
 * form, an agent with its tab, the trash, the list), so the views need not report it
 */
function agentsSpot(h: AppHost): AgentsSpot {
  const view = h.querySelector("ah-view-agents") as (HTMLElement & { forming?: boolean; selected?: string; trash?: boolean }) | null;
  if (!view) return "list";
  if (view.forming) return "form";
  if (view.selected) {
    const tab = (view.querySelector("ah-view-agent") as (HTMLElement & { tab?: string }) | null)?.tab;
    return tab === "triggers" || tab === "versions" || tab === "runs" ? tab : "agent";
  }
  return view.trash ? "trash" : "list";
}

/** The place and tab shown now, as the handbook's map names them (ui/src/handbook-map.ts) */
function helpSpot(h: AppHost): HelpSpot {
  switch (h.place) {
    case "agents":
      return `agents.${agentsSpot(h)}`;
    case "runs":
      return `runs.${h.runsTab}`;
    case "blocks":
      return `blocks.${h.blocksTab}`;
    case "connections":
      return `connections.${h.connTab}`;
    default:
      return `overview.${h.overviewTab}`;
  }
}

/** The "?" of a place: its chapter of the handbook in a sheet at the end, at the section of its tab */
function helpButton() {
  return tip(
    t("hb.help"),
    html`<glk-button
      slot="trigger"
      class="e-help"
      aria-label="${t("hb.help")}"
      variant="tertiary"
      size="sm icon"
      onclick=${(h: AppHost) => {
        const to = HANDBOOK_MAP[helpSpot(h)];
        (h.querySelector("ah-handbook-sheet") as HandbookSheet | null)?.show(to.chapter, to.section);
      }}
      >${icon.help()}</glk-button
    >`,
  );
}

// ---------- The assistant ----------

/** Where the person is, for the assistant: the place, its tab, the agent or run open there ("agents/rechnungseingang") */
function assistantPlace(h: AppHost): string {
  const parts: string[] = [h.place];
  if (h.place === "runs") {
    parts.push(h.runsTab);
    const open = (h.querySelector("ah-view-runs") as (HTMLElement & { openId?: string }) | null)?.openId;
    if (open) parts.push(`run ${open}`);
  }
  if (h.place === "agents") {
    const v = h.querySelector("ah-view-agents") as (HTMLElement & { selected?: string; forming?: boolean }) | null;
    if (v?.forming) parts.push("form");
    else if (v?.selected) parts.push(v.selected);
  }
  if (h.place === "blocks") parts.push(h.blocksTab);
  if (h.place === "connections") parts.push(h.connTab);
  return parts.join("/");
}

/** "Assistent" beside the "?": the conversation in a sheet at the end; only where a model can run it */
function assistantButton(host: AppHost) {
  if (!host.assistant?.available || host.place === "handbook") return "";
  return narrowTip(
    t("assist.open"),
    html`<glk-button
      slot="trigger"
      class="e-assist"
      variant="tertiary"
      size="sm auto"
      aria-label="${t("assist.open")}"
      onclick=${(h: AppHost) => (h.querySelector("ah-assistant-sheet") as AssistantSheet | null)?.show(assistantPlace(h))}
      >${icon.spark()} <span class="e-wide-only">${t("assist.button")}</span></glk-button
    >`,
  );
}

/** "Filter with a sentence" in the head of the runs list and of the agents; "" where it has no list */
function sentenceField(host: AppHost) {
  if (!host.assistant?.available) return "";
  if (host.place === "runs" && host.runsTab === "list") {
    return html`<ah-sentence-filter
      class="e-head-sentence"
      locale="${host.locale}"
      place="runs"
      value="${host.runsSentence?.sentence ?? ""}"
      onsentence-filter=${(h: AppHost, e: CustomEvent<AppliedSentence>) => {
        // A sentence is the whole filter: the chip, a status, a day and an agent from the process graph go
        h.runsChip = "all";
        h.runsStatus = "";
        h.runsDay = "";
        h.runsAgent = "";
        h.runsTrigger = "";
        h.runsSentence = e.detail;
      }}
    ></ah-sentence-filter>`;
  }
  if (host.place === "agents") {
    return html`<ah-sentence-filter
      class="e-head-sentence"
      locale="${host.locale}"
      place="agents"
      value="${host.agentsSentence?.sentence ?? ""}"
      onsentence-filter=${(h: AppHost, e: CustomEvent<AppliedSentence>) => {
        h.agentsSentence = e.detail;
      }}
    ></ah-sentence-filter>`;
  }
  return "";
}

/** Waits a moment for a view drawn after a change of place */
async function viewOf<T extends HTMLElement>(host: AppHost, tag: string, ready: (el: T) => boolean): Promise<T | null> {
  for (let i = 0; i < 50; i++) {
    const el = host.querySelector(tag) as T | null;
    if (el && ready(el)) return el;
    await new Promise((r) => setTimeout(r, 40));
  }
  return null;
}

/** An object a row of the conversation names: the sheet closes and the place that shows it opens */
async function openFromAssistant(h: AppHost, target: AssistantTarget): Promise<void> {
  const sheet = h.querySelector("ah-assistant-sheet") as AssistantSheet | null;
  if (sheet) sheet.open = false;
  switch (target.kind) {
    case "chapter": {
      const [chapter = "", section = ""] = target.name.split("#");
      (h.querySelector("ah-handbook-sheet") as HandbookSheet | null)?.show(chapter, section);
      return;
    }
    case "run":
      openRunInList(h, target.name);
      return;
    case "agent": {
      if (h.place !== "agents") await h.navigate("agents");
      const view = await viewOf<HTMLElement & { openAgent?: (name: string) => void }>(h, "ah-view-agents", (el) => typeof el.openAgent === "function");
      view?.openAgent?.(target.name);
      return;
    }
    case "source":
    case "skill":
    case "memory":
      // The named one opens in its tab, as from the process graph (as its own page on a phone)
      h.blocksTab = target.kind === "source" ? "sources" : target.kind === "skill" ? "skills" : "memory";
      await h.navigate("blocks");
      openBlock(h, target.kind, target.name);
      return;
    case "mcp_server":
      // Where the person signs in and pins its tools
      h.connTab = "mcp";
      await h.navigate("connections");
      openMcpServer(h, target.name);
      return;
  }
}

/** Title and what it counts on one line, the place's tabs, the connection, the "?", the main action. */
function pageHead(host: AppHost, title: string, sub: string, action: unknown = "", tabs: unknown = "", subTitle = "") {
  const live = html`<span class="e-live" title="${host.connectionNote}">
    <span class="${host.connected ? "e-dot e-dot--on" : "e-dot"}"></span><span class="e-wide-only">${host.connected ? t("head.live") : t("head.offline")}</span>
  </span>`;
  // On the phone, theme and account sit in the head of the overview
  const tools = !host.wide && host.place === "overview" ? html`<span class="e-head-tools">${themeToggle()}${accountMenu(host, "end")}</span>` : "";
  // The handbook's own page needs no "?"
  const help = host.place === "handbook" ? "" : helpButton();
  return html`<header class="e-head">
    <div class="e-head-text">
      <h1 class="e-title">${title}</h1>
      ${sub ? html`<span class="e-sub" title="${subTitle || sub}">${sub}</span>` : ""}
    </div>
    <span class="e-grow"></span>
    ${sentenceField(host)}${tabs}${live}${help}${assistantButton(host)}${action}${tools}
  </header>`;
}

/** The list's filter in words for the head: its chip, a status from the summary row, a day */
function filterWords(host: AppHost): string {
  const parts: string[] = [];
  if (host.runsChip !== "all") parts.push(t(`runs.chip_${host.runsChip}`));
  if (host.runsAgent) parts.push(host.runsTrigger ? t("runs.filter_trigger", { agent: host.runsAgent, trigger: host.runsTrigger }) : t("runs.filter_agent", { agent: host.runsAgent }));
  // The status as the table and its summary row name it, so that each status has its own word
  if (host.runsStatus) parts.push(t("runs.filter_status", { status: statusLabel(host.runsStatus as FilterKey) }));
  if (host.runsDay) parts.push(new Intl.DateTimeFormat(host.locale || "de", { day: "numeric", month: "long" }).format(new Date(`${host.runsDay}T12:00:00`)));
  if (host.runsSentence) parts.push(t("sentence.in_head"));
  return parts.join(" · ");
}

/** Today as the overview's head names it: "Dienstag, 8. Dezember 2026" */
function today(locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date());
}

/** "Start a run": a sheet to choose an agent with a task and files; a pass of all sources stays in Live */
function runButton(host: AppHost) {
  return html`${narrowTip(
      t("head.run"),
      html`<glk-button
        slot="trigger"
        variant="primary"
        size="sm auto"
        onclick=${(h: AppHost) => {
          h.runStart = true;
        }}
        aria-label="${t("head.run")}"
        >${icon.play()} <span class="e-wide-only">${t("head.run")}</span></glk-button
      >`,
    )}
    <ah-run-start
      locale="${host.locale}"
      open="${host.runStart}"
      onrun-start-close=${(h: AppHost) => {
        h.runStart = false;
      }}
    ></ah-run-start>`;
}

/** The parts of a place, as tabs in its head */
function segmented<T extends string>(label: string, value: T, options: Array<{ value: T; label: string; badge?: number }>, change: (h: AppHost, v: T) => void) {
  const opts = options.map((o) => ({ value: o.value, label: o.label, ...(o.badge ? { badge: o.badge, badgeTone: "warning" } : {}) }));
  return html`<glk-segmented
    class="e-head-tabs"
    size="sm"
    droplet
    overflow="scroll"
    label="${label}"
    value="${value}"
    options="${JSON.stringify(opts)}"
    onglk-change=${(h: AppHost, e: CustomEvent<{ value: T }>) => {
      h.placeCount = -1;
      change(h, e.detail.value);
    }}
  ></glk-segmented>`;
}

/** "4 Quellen" once the part has reported its count */
function countSub(host: AppHost, key: MessageKey): string {
  return host.placeCount >= 0 ? t(key, { count: host.placeCount }) : "";
}

function page(host: AppHost) {
  const { place, locale: loc } = host;
  if (place === "handbook") {
    // The handbook's page: it loads its chapters itself and reports how many there are
    return html`${pageHead(host, t("hb.title"), countSub(host, "hb.count"))}
      <ah-handbook-page class="e-view"
        locale="${loc}"
        at="${host.handbookAt}"
        onplace-count=${(h: AppHost, e: CustomEvent<number>) => {
          h.placeCount = e.detail;
        }}
      ></ah-handbook-page>`;
  }
  if (place === "overview") {
    // The date; mode and default model on hover
    const facts = host.stats ? t("overview.sub", { mode: host.stats.mode, model: host.stats.model }) : "";
    // The figures, and the process as a graph
    const tabs = segmented<OverviewTab>(
      t("overview.tabs"),
      host.overviewTab,
      [
        { value: "figures", label: t("overview.tab_figures") },
        { value: "process", label: t("overview.tab_process") },
      ],
      (h, v) => {
        h.overviewTab = v;
      },
    );
    const body =
      host.overviewTab === "process"
        ? html`<ah-view-process class="e-view"
            locale="${loc}"
            stamp="${host.runsStamp}"
            running="${host.running}"
            connected="${host.connected}"
            agent="${host.processAgent}"
            hours="${host.processHours}"
            onprocess-filter=${(h: AppHost, e: CustomEvent<{ agent: string; hours: number }>) => {
              h.processAgent = e.detail.agent;
              h.processHours = e.detail.hours;
            }}
            onprocess-open=${(h: AppHost, e: CustomEvent<ProcessOpen>) => openFromProcess(h, e.detail)}
          ></ah-view-process>`
        : html`<ah-view-overview class="e-view"
            locale="${loc}"
            stats="${host.stats}"
            escalations="${host.escalations}"
            approvals-waiting="${host.approvalsWaiting}"
            stamp="${host.runsStamp}"
            live="${host.connected ? host.running.length : -1}"
            onah-goto=${(h: AppHost, e: CustomEvent<Goto>) => {
              // A figure opens the place it counts, the runs with their filter
              h.runsTab = e.detail.tab ?? "list";
              h.runsChip = e.detail.chip ?? "all";
              h.runsDay = e.detail.day ?? "";
              h.runsStatus = e.detail.status ?? "";
              h.runsAgent = "";
              h.runsTrigger = "";
              if (e.detail.run) h.runsFocus = `${e.detail.run}|${Date.now()}`;
              h.place = e.detail.place;
              void loadFor(h);
            }}
          ></ah-view-overview>`;
    return html`${pageHead(host, t("nav.overview"), today(loc || "de"), runButton(host), tabs, facts)}${body}`;
  }
  if (place === "agents") {
    const active = host.agents.filter((x) => agentState(x) === "active").length;
    const sub = host.agents.length > 0 ? t("agents.count", { count: host.agents.length, active }) : t("agents.sub");
    const create = narrowTip(
      t("agents.new"),
      html`<glk-button
        slot="trigger"
        variant="primary"
        size="sm auto"
        aria-label="${t("agents.new")}"
        onclick=${(h: AppHost) => (h.querySelector("ah-view-agents") as (HTMLElement & { newAgent(): void }) | null)?.newAgent()}
        >${icon.plus()} <span class="e-wide-only">${t("agents.new")}</span></glk-button
      >`,
    );
    return html`${pageHead(host, t("nav.agents"), sub, create)}
      <ah-view-agents class="e-view"
        locale="${loc}"
        agents="${host.agents}"
        errors="${host.agentsErrors}"
        sentence="${host.agentsSentence}"
        onsentence-change=${(h: AppHost, e: CustomEvent<AppliedSentence | null>) => {
          h.agentsSentence = e.detail;
        }}
        onagents-changed=${(h: AppHost) => void loadFor(h)}
        onopen-run=${(h: AppHost, e: CustomEvent<string>) => openRunInList(h, e.detail)}
      ></ah-view-agents>`;
  }
  if (place === "runs") {
    const tabs = segmented<RunsTab>(
      t("nav.runs"),
      host.runsTab,
      [
        { value: "list", label: t("runs.tab_list") },
        { value: "live", label: t("runs.tab_live") },
        { value: "waiting", label: t("runs.tab_waiting"), badge: host.escalations.length + host.approvalsWaiting },
      ],
      (h, v) => {
        h.runsTab = v;
        void loadFor(h);
      },
    );
    const body =
      host.runsTab === "list"
        ? html`<ah-view-runs class="e-view"
            locale="${loc}"
            stamp="${host.runsStamp}"
            reveal="${host.runsFocus}"
            day="${host.runsDay}"
            status="${host.runsStatus}"
            chip="${host.runsChip}"
            agent="${host.runsAgent}"
            trigger="${host.runsTrigger}"
            sentence="${host.runsSentence}"
            onsentence-change=${(h: AppHost, e: CustomEvent<AppliedSentence | null>) => {
              h.runsSentence = e.detail;
            }}
            onchip-change=${(h: AppHost, e: CustomEvent<RunChip>) => {
              // A chip ends the status and the day the list had, and an agent or trigger
              h.runsChip = e.detail;
              h.runsStatus = "";
              h.runsDay = "";
              h.runsAgent = "";
              h.runsTrigger = "";
            }}
            onruns-figures=${(h: AppHost, e: CustomEvent<{ shown: number; of: number; filtered: boolean }>) => {
              h.runsFigures = e.detail;
            }}
            onfilter-change=${(h: AppHost, e: CustomEvent<{ status: string; day: string; agent: string; trigger: string }>) => {
              h.runsStatus = e.detail.status;
              h.runsDay = e.detail.day;
              h.runsAgent = e.detail.agent;
              h.runsTrigger = e.detail.trigger;
            }}
            onreveal-done=${(h: AppHost) => {
              // The run asked for opened once: a way back to the list does not open it again
              h.runsFocus = "";
            }}
          ></ah-view-runs>`
        : host.runsTab === "live"
          ? html`<ah-view-live class="e-view" locale="${loc}" connected="${host.connected}" running="${host.running}" runs="${host.runs}" lines="${host.lines}" scheduler="${host.scheduler}" tick="${host.tick}"></ah-view-live>`
          : html`<ah-view-inbox class="e-view"
              locale="${loc}"
              stamp="${host.runsStamp}"
              onwaiting-changed=${(h: AppHost) => void loadBadges(h)}
              onopen-run=${(h: AppHost, e: CustomEvent<string>) => openRunInList(h, e.detail)}
            ></ah-view-inbox>`;
    // Running only: a run that waits for an approval holds no place
    const figures = host.runsFigures;
    const sub =
      host.runsTab === "list" && figures?.filtered
        ? t("runs.count_filtered", { shown: figures.shown, of: figures.of, filter: filterWords(host) })
        : host.stats
          ? t("runs.count", { today: host.stats.stats.runsToday, running: host.connected ? host.running.filter((r) => r.status === "running").length : host.stats.stats.runsRunning })
          : "";
    // The stream broke off: what the list shows is the state of then, and a way to try again now
    const down =
      !host.connected && host.disconnectedAt
        ? html`<glk-status class="e-stream-down" tone="warning" size="sm"
            >${t("head.stream_down", { time: new Date(host.disconnectedAt).toLocaleTimeString(loc || "de") })}
            <glk-button
              slot="action"
              variant="tertiary"
              size="sm auto"
              onclick=${() => {
                liveHandle?.retryNow();
              }}
              >${t("head.connect_now")}</glk-button
            ></glk-status
          >`
        : "";
    return html`${pageHead(host, t("nav.runs"), sub, runButton(host), tabs)}${down}${body}`;
  }
  if (place === "blocks") {
    const tabs = segmented<BlocksTab>(
      t("nav.blocks"),
      host.blocksTab,
      [
        { value: "sources", label: t("blocks.tab_sources") },
        { value: "skills", label: t("blocks.tab_skills") },
        { value: "vault", label: t("blocks.tab_vault") },
        { value: "memory", label: t("blocks.tab_memory") },
      ],
      (h, v) => {
        h.blocksTab = v;
        void loadFor(h);
      },
    );
    // Each part loads its own data when it is shown, and reports how many it has
    const counted = (h: AppHost, e: CustomEvent<number>) => {
      h.placeCount = e.detail;
    };
    const body =
      host.blocksTab === "sources"
        ? html`<ah-blocks-sources class="e-view"
            locale="${loc}"
            onplace-count=${counted}
            onopen-run=${(h: AppHost, e: CustomEvent<string>) => openRunInList(h, e.detail)}
          ></ah-blocks-sources>`
        : host.blocksTab === "skills"
          ? html`<ah-blocks-skills class="e-view" locale="${loc}" onplace-count=${counted}></ah-blocks-skills>`
          : host.blocksTab === "vault"
            ? html`<ah-blocks-vault class="e-view" locale="${loc}" onplace-count=${counted}></ah-blocks-vault>`
            : html`<ah-blocks-memory class="e-view" locale="${loc}" onplace-count=${counted}></ah-blocks-memory>`;
    const sub = countSub(
      host,
      host.blocksTab === "sources" ? "blocks.count_sources" : host.blocksTab === "skills" ? "blocks.count_skills" : host.blocksTab === "vault" ? "blocks.count_vaults" : "blocks.count_stores",
    );
    return html`${pageHead(host, t("blocks.title"), sub, "", tabs)}${body}`;
  }
  const connTabs = segmented<ConnTab>(
    t("nav.connections"),
    host.connTab,
    [
      { value: "models", label: t("conn.tab_models") },
      { value: "access", label: t("conn.tab_access") },
      { value: "webhooks", label: t("conn.tab_webhooks") },
      // External MCP servers whose tools agents use, apart from Ergando's own MCP server
      { value: "mcp", label: t("conn.tab_mcp") },
      // The machines sandboxes run on
      { value: "runners", label: t("conn.tab_runners") },
    ],
    (h, v) => {
      h.connTab = v;
    },
  );
  // Each part loads its own data when it is shown, and reports how many it has
  const counted = (h: AppHost, e: CustomEvent<number>) => {
    h.placeCount = e.detail;
  };
  const sub = countSub(
    host,
    host.connTab === "models"
      ? "conn.count_models"
      : host.connTab === "webhooks"
        ? "conn.count_webhooks"
        : host.connTab === "mcp"
          ? "conn.count_mcp"
          : host.connTab === "runners"
            ? "conn.count_runners"
            : "conn.count_tokens",
  );
  const body =
    host.connTab === "models"
      ? html`<ah-conn-providers class="e-view" locale="${loc}" onplace-count=${counted}></ah-conn-providers>`
      : host.connTab === "webhooks"
        ? html`<ah-conn-hooks class="e-view" locale="${loc}" onplace-count=${counted}></ah-conn-hooks>`
        : host.connTab === "mcp"
          ? html`<ah-conn-mcp class="e-view" locale="${loc}" onplace-count=${counted}></ah-conn-mcp>`
          : host.connTab === "runners"
            ? html`<ah-conn-runners class="e-view" locale="${loc}" onplace-count=${counted}></ah-conn-runners>`
            : html`<ah-conn-access class="e-view" locale="${loc}" onplace-count=${counted}></ah-conn-access>`;
  return html`${pageHead(host, t("nav.connections"), sub, "", connTabs)}${body}`;
}

/** Safari has no install button: the steps, in a small dialog */
function installHelp(host: AppHost) {
  if (!host.installHelp) return "";
  const close = (h: AppHost): void => {
    h.installHelp = false;
  };
  const mac = host.installVia === "mac";
  return html`<glk-modal open title="${t("install.title")}" onglk-close=${close}>
    <p>${mac ? t("install.mac_steps") : t("install.ios_steps")}</p>
    ${mac ? "" : html`<p class="e-login-note">${t("install.ios_signin")}</p>`}
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${close}>${t("install.close")}</button>
    </div>
  </glk-modal>`;
}

/** Signed in, but the server does not answer (an installed app without network, a deploy): wait, do not ask to sign in */
function offlinePage(host: AppHost) {
  return html`<main class="e-login" data-locale="${host.locale}">
    <img class="e-login-logo e-logo-light" src="/ui/assets/ergando-logo-hell.svg" alt="Ergando" />
    <img class="e-login-logo e-logo-dark" src="/ui/assets/ergando-logo-dunkel.svg" alt="Ergando" />
    <glk-card glow>
      <h2 class="e-login-title">${t("offline.title")}</h2>
      <p class="e-login-note" role="status">${t("offline.text")}</p>
      <div class="e-login-actions">
        <glk-button variant="primary" size="auto" onclick=${(h: AppHost) => void connect(h)}>${t("offline.retry")}</glk-button>
        <glk-button variant="tertiary" size="sm auto" onclick=${(h: AppHost) => void h.logout()}>${t("account.signout")}</glk-button>
      </div>
    </glk-card>
  </main>`;
}

function loginPage(host: AppHost) {
  return html`<main class="e-login" data-locale="${host.locale}">
    <img class="e-login-logo e-logo-light" src="/ui/assets/ergando-logo-hell.svg" alt="Ergando" />
    <img class="e-login-logo e-logo-dark" src="/ui/assets/ergando-logo-dunkel.svg" alt="Ergando" />
    <glk-card glow>
      <h2 class="e-login-title">${t("login.title")}</h2>
      <glk-input
        label="${t("login.token")}"
        type="password"
        placeholder="${t("login.placeholder")}"
        oninput=${(h: AppHost, e: Event) => {
          h.token = (e.target as HTMLInputElement).value;
        }}
        onkeydown=${(h: AppHost, e: KeyboardEvent) => {
          if (e.key === "Enter") void h.login();
        }}
      ></glk-input>
      ${host.loginError ? html`<p class="e-login-error" role="alert">${host.loginError}</p>` : ""}
      <div class="e-login-actions">
        <glk-button variant="primary" onclick=${() => host.login()} disabled="${host.loginPending}">${icon.key()} ${host.loginPending ? t("login.pending") : t("login.submit")}</glk-button>
        <glk-segmented
          size="sm"
          overflow="scroll"
          label="${t("account.language")}"
          value="${host.locale}"
          options='[{"value":"de","label":"DE"},{"value":"en","label":"EN"}]'
          onglk-change=${(_h: AppHost, e: CustomEvent<{ value: Locale }>) => setLocale(e.detail.value)}
        ></glk-segmented>
      </div>
    </glk-card>
  </main>`;
}

// ---------- The app ----------

export const App = define<AppHost>({
  tag: "ah-app",
  token: "",
  runStart: false,
  runsFigures: undefined,
  loggedIn: false,
  offline: false,
  installVia: {
    value: "",
    connect: (host) => {
      const update = (): void => {
        host.installVia = installWay() ?? "";
      };
      update();
      window.addEventListener("install-changed", update);
      return () => window.removeEventListener("install-changed", update);
    },
  },
  installHelp: false,
  loginError: "",
  loginPending: false,
  place: "overview",
  overviewTab: "figures" as OverviewTab,
  processAgent: "",
  processHours: 24,
  runsTab: "list",
  runsChip: { value: "all" as RunChip },
  blocksTab: "sources",
  wide: {
    value: WIDE.matches,
    connect: (host) => {
      const update = (): void => {
        host.wide = WIDE.matches;
        applyLayout(WIDE.matches);
      };
      update();
      WIDE.addEventListener("change", update);
      return () => WIDE.removeEventListener("change", update);
    },
  },
  locale: {
    value: locale(),
    connect: (host) => {
      const update = (): void => {
        host.locale = locale();
      };
      window.addEventListener("locale-changed", update);
      return () => window.removeEventListener("locale-changed", update);
    },
  },
  solid: {
    value: isSolid(),
    connect: (host) => {
      const update = (): void => {
        host.solid = isSolid();
      };
      OPAQUE_WISH.addEventListener("change", update);
      return () => OPAQUE_WISH.removeEventListener("change", update);
    },
  },
  tenant: { value: null as Tenant | null },
  myGroups: { value: [] as GroupRow[] },
  // A token that stops working (revoked, API_TOKEN changed) leads back to the sign-in
  authWatch: {
    value: 0,
    connect: (host) => {
      const lost = (): void => {
        if (!host.loggedIn) return;
        stopLive();
        host.loggedIn = false;
        host.token = "";
        host.loginError = t("login.invalid");
      };
      window.addEventListener("auth-lost", lost);
      return () => window.removeEventListener("auth-lost", lost);
    },
  },
  stats: undefined,
  connected: false,
  connectionNote: "",
  disconnectedAt: "",
  running: { value: [] as RunRow[] },
  runs: { value: [] as RunRow[] },
  lines: { value: [] as LiveLine[] },
  scheduler: undefined,
  tick: 0,
  agents: { value: [] as AgentInfo[] },
  agentsErrors: { value: [] as string[] },
  escalations: { value: [] as Escalation[] },
  approvalsWaiting: 0,
  runsFocus: "",
  runsDay: "",
  runsStatus: "",
  runsAgent: "",
  runsTrigger: "",
  runsStamp: 0,
  connTab: "models",
  placeCount: -1,
  handbookAt: "",
  assistant: { value: null as AssistantStatus | null },
  runsSentence: { value: null as AppliedSentence | null },
  agentsSentence: { value: null as AppliedSentence | null },
  login: (host) => async () => {
    host.loginPending = true;
    host.loginError = "";
    try {
      // Checked first, stored only when it works: other tabs keep their sign-in
      const token = host.token.trim();
      if (!(await verifyToken(token))) {
        host.loginError = t("login.invalid");
        return;
      }
      setToken(token);
      // In, at the place a shortcut asked for
      await connect(host);
    } catch (err) {
      host.loginError = err instanceof Error ? err.message : String(err);
    } finally {
      host.loginPending = false;
    }
  },
  logout: (host) => async () => {
    // A try at the server still under way must not bring the app back with the old token
    connectTry++;
    stopLive();
    stopWaiting();
    clearToken();
    host.loggedIn = false;
    host.offline = false;
    host.token = "";
    host.tenant = null;
    host.myGroups = [];
    forgetSession(host);
  },
  navigate: (host) => async (place) => {
    // The navigation opens the runs unfiltered; only the overview sets a filter (and a sentence goes too)
    host.runsChip = "all";
    host.runsDay = "";
    host.runsStatus = "";
    host.runsAgent = "";
    host.runsTrigger = "";
    host.runsSentence = null;
    host.agentsSentence = null;
    host.placeCount = -1;
    host.place = place;
    await loadFor(host);
  },
  render: (host) => {
    if (!host.loggedIn) return html`${host.offline ? offlinePage(host) : loginPage(host)}${installHelp(host)}`;
    return html`<main class="${host.wide ? "e-main e-main--rail" : "e-main e-main--bar"}" data-locale="${host.locale}">${page(host)}</main>${navigation(host)}${installHelp(host)}
      <ah-handbook-sheet
        locale="${host.locale}"
        onhandbook-page=${(h: AppHost, e: CustomEvent<{ chapter: string; section: string }>) => {
          // "Open in the handbook": the page, at the chapter and section the sheet showed
          h.handbookAt = `${e.detail.chapter}#${e.detail.section}|${Date.now()}`;
          void h.navigate("handbook");
        }}
      ></ah-handbook-sheet>
      <ah-assistant-sheet
        locale="${host.locale}"
        onassistant-open=${(h: AppHost, e: CustomEvent<AssistantTarget>) => void openFromAssistant(h, e.detail)}
        onassistant-changed=${(h: AppHost) => void loadFor(h)}
      ></ah-assistant-sheet>`;
  },
});

// ---------- Data: each place loads what it shows ----------

/**
 * Signing out forgets what the session loaded: the next sign-in, perhaps with a token that reaches less
 * (one group, another tenant), must not show the agents, runs or counts of the one before, not even until its own
 * data has come.
 */
function forgetSession(host: AppHost): void {
  host.stats = undefined;
  host.scheduler = undefined;
  host.running = [];
  host.runs = [];
  host.lines = [];
  host.agents = [];
  host.agentsErrors = [];
  host.escalations = [];
  host.approvalsWaiting = 0;
  host.assistant = null;
  host.runsSentence = null;
  host.agentsSentence = null;
  host.placeCount = -1;
}

/** Counts the frame needs on every place: the badge of "Runs" and the overview line. */
async function loadBadges(host: AppHost): Promise<void> {
  try {
    const [stats, escalations, approvals] = await Promise.all([api.stats(), api.escalations(), api.runsSummary({ status: "waiting_approval" })]);
    host.stats = stats;
    host.escalations = escalations.escalations;
    host.approvalsWaiting = approvals.summary.total;
  } catch {
    // existing data stays until the next query succeeds
  }
}

async function loadFor(host: AppHost): Promise<void> {
  try {
    const badges = loadBadges(host);
    switch (host.place) {
      case "overview":
        // ah-view-overview loads its runs and agents itself
        break;
      case "agents": {
        const r = await api.agents();
        host.agents = r.agents;
        host.agentsErrors = r.errors;
        break;
      }
      case "runs":
        if (host.runsTab === "live") await refreshRuns(host);
        break;
      case "blocks":
        // ah-blocks-sources and ah-blocks-skills load their own data
        break;
      case "connections":
        // ah-conn-providers and ah-conn-access load their own data
        break;
      case "handbook":
        // ah-handbook-page loads its chapters itself
        break;
    }
    await badges;
  } catch {
    // errors show as toasts in the views
  }
}

async function enter(host: AppHost): Promise<void> {
  // Whether the assistant can run here: its button and the sentence fields show only then
  void assistantStatus(true).then((s) => {
    host.assistant = s;
  });
  await loadFor(host);
  startLive(host);
  // Signed in: the installation may be offered once
  installReady();
}

// ---------- The start: a shortcut of the installed app, and a server that is not there yet ----------

/**
 * What the address asks to open (a shortcut of the manifest: ?place=runs&tab=waiting, ?place=agents&new=agent; a
 * link of the handbook opened in a new tab: ?place=handbook&chapter=runs&section=waiting), read once
 */
let opening: { place?: Place; tab?: RunsTab; newAgent?: boolean; chapter?: string } | null = (() => {
  const q = new URLSearchParams(location.search);
  if (!q.has("place") && !q.has("new")) return null;
  // A reload must not open the form again
  history.replaceState(null, "", location.pathname);
  const place = q.get("place") === "handbook" ? "handbook" : PLACES.find((p) => p.place === q.get("place"))?.place;
  const tab = q.get("tab");
  const id = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const chapter = q.get("chapter") ?? "";
  const section = q.get("section") ?? "";
  return {
    ...(place ? { place } : {}),
    ...(tab === "list" || tab === "live" || tab === "waiting" ? { tab } : {}),
    ...(q.get("new") === "agent" ? { newAgent: true } : {}),
    ...(place === "handbook" && id.test(chapter) ? { chapter: `${chapter}#${id.test(section) ? section : ""}` } : {}),
  };
})();

/** The view draws after the place: wait for it a moment, then open its form */
async function openNewAgent(host: AppHost): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const view = host.querySelector("ah-view-agents") as (HTMLElement & { newAgent?: () => void }) | null;
    if (view && typeof view.newAgent === "function") {
      view.newAgent();
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

/**
 * A thing opened from the process graph in its place: the place's view draws after the place and
 * loads its list itself, so wait for it a moment (at most 3 s), then open the thing there, as its own page on a phone
 */
async function openThere<V extends HTMLElement>(host: AppHost, tag: string, ready: (view: V) => boolean, show: (view: V) => void): Promise<void> {
  for (let i = 0; i < 75; i++) {
    const view = host.querySelector(tag) as V | null;
    if (view && ready(view)) {
      show(view);
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

/** A node of the process graph opens its place: a thing in its view, the runs of an agent or a trigger, a run */
function openFromProcess(h: AppHost, o: ProcessOpen): void {
  if (o.kind === "run") {
    openRunInList(h, o.run);
    return;
  }
  h.placeCount = -1;
  if (o.kind === "runs") {
    h.runsTab = "list";
    h.runsChip = "all";
    h.runsDay = "";
    h.runsStatus = "";
    h.runsAgent = o.agent;
    h.runsTrigger = o.trigger ?? "";
    h.place = "runs";
    void loadFor(h);
    return;
  }
  if (o.kind === "agent") {
    h.place = "agents";
    void loadFor(h);
    void openThere<HTMLElement & { selected: string }>(
      h,
      "ah-view-agents",
      () => true,
      (v) => {
        v.selected = o.name;
      },
    );
    return;
  }
  if (o.kind === "mcp") {
    h.connTab = "mcp";
    h.place = "connections";
    void loadFor(h);
    openMcpServer(h, o.name);
    return;
  }
  h.blocksTab = o.kind === "source" ? "sources" : o.kind === "skill" ? "skills" : o.kind;
  h.place = "blocks";
  void loadFor(h);
  openBlock(h, o.kind, o.name);
}

/** An external MCP server opened in its tab of the connections, once the tab has its list */
function openMcpServer(h: AppHost, name: string): void {
  type Listed = HTMLElement & { paged: boolean; rows?: Array<{ name: string }>; pick(name: string): Promise<void> };
  void openThere<Listed>(
    h,
    "ah-conn-mcp",
    (v) => (v.rows ?? []).some((x) => x.name === name),
    (v) => {
      void v.pick(name);
      v.paged = true;
    },
  );
}

/** A source, a skill bundle, a vault or a memory store opened in its tab of the blocks, once the tab has its list */
function openBlock(h: AppHost, kind: "source" | "skill" | "vault" | "memory", name: string): void {
  type Listed = HTMLElement & { paged: boolean };
  const has = (rows: Array<{ name: string }> | undefined): boolean => (rows ?? []).some((x) => x.name === name);
  if (kind === "source") {
    void openThere<Listed & { sources?: Array<{ name: string }>; pick(name: string): void }>(
      h,
      "ah-blocks-sources",
      (v) => has(v.sources),
      (v) => {
        v.pick(name);
        v.paged = true;
      },
    );
  } else if (kind === "skill") {
    void openThere<Listed & { bundles?: Array<{ name: string }>; pick(name: string): Promise<void> }>(
      h,
      "ah-blocks-skills",
      (v) => has(v.bundles),
      (v) => {
        void v.pick(name);
        v.paged = true;
      },
    );
  } else if (kind === "vault") {
    void openThere<Listed & { vaults?: Array<{ name: string }>; pick(name: string): Promise<void> }>(
      h,
      "ah-blocks-vault",
      (v) => has(v.vaults),
      (v) => {
        void v.pick(name);
        v.paged = true;
      },
    );
  } else {
    void openThere<Listed & { stores?: Array<{ name: string }>; pickStore(name: string): Promise<void> }>(
      h,
      "ah-blocks-memory",
      (v) => has(v.stores),
      (v) => {
        void v.pickStore(name);
        v.paged = true;
      },
    );
  }
}

let waiting: ReturnType<typeof setTimeout> | null = null;

function stopWaiting(): void {
  if (waiting) clearTimeout(waiting);
  waiting = null;
}

/**
 * With a stored token: is the server there? Then in, at the place the address
 * asked for. A refused token leads to the sign-in; any other failure (no
 * network, the proxy's 404 during a deploy, a 5xx) is a server that is not
 * there yet: the interface waits and tries again every 5 s and when the
 * device is back online, instead of asking to sign in again.
 */
/** Each try at the server counts up: only the newest acts on its answer, and a sign-out ends them all */
let connectTry = 0;

async function connect(host: AppHost): Promise<void> {
  stopWaiting();
  const mine = ++connectTry;
  try {
    await api.stats();
  } catch (err) {
    // A newer try, or a sign-out, came while this one waited: it does nothing more
    if (mine !== connectTry) return;
    if (err instanceof ApiError && err.status === 401) {
      host.offline = false;
      host.loggedIn = false;
      return;
    }
    host.offline = true;
    waiting = setTimeout(() => void connect(host), 5000);
    return;
  }
  if (mine !== connectTry) return;
  host.offline = false;
  const want = opening;
  opening = null;
  if (want?.place) host.place = want.place;
  if (want?.tab && host.place === "runs") host.runsTab = want.tab;
  if (want?.chapter && host.place === "handbook") host.handbookAt = `${want.chapter}|${Date.now()}`;
  host.loggedIn = true;
  // Which tenant: for the account menu; nothing else waits for it
  void api
    .whoami()
    .then(async (me) => {
      if (mine === connectTry) host.tenant = me.tenant;
      // A token limited to groups: the account menu names them
      const groups = me.caller.groups ? (await api.groups()).groups : [];
      if (mine === connectTry) host.myGroups = groups;
    })
    .catch(() => undefined);
  await enter(host);
  if (want?.newAgent && host.place === "agents") await openNewAgent(host);
}

// ---------- Live connection ----------
//
// The stream is the only source for "what is happening right now". Queries stay
// responsible for the existing data; here only the events are merged in.

let liveHandle: StreamHandle | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;

const MAX_LINES = 80;

function pushLine(host: AppHost, kind: string, text: string, status = "info"): void {
  const line: LiveLine = { ts: new Date().toISOString(), kind, text, status };
  // A new reference instead of a mutation — otherwise Hybrids does not draw again
  host.lines = [line, ...host.lines].slice(0, MAX_LINES);
}

/** A run's status in the UI's words; an unknown one as it is */
function statusWord(status: string): string {
  if (status === "ok") return t("status.ok");
  if (status === "escalated") return t("status.escalated");
  if (status === "error") return t("status.error");
  if (status === "cancelled") return t("status.cancelled");
  if (status === "waiting") return t("status.waiting");
  if (status === "sleeping") return t("runs.st_sleeping");
  return status;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v);
}

/** The status each run had in its last run:state: only a change of status reloads the lists */
const knownStatus = new Map<string, string>();
const ENDED = new Set(["succeeded", "failed", "cancelled"]);

/** A run as the change stream tells of it, from any process: the newer rev wins */
function onRunState(host: AppHost, row: RunRow): void {
  const i = host.running.findIndex((r) => r.run_id === row.run_id);
  const before = i >= 0 ? host.running[i] : undefined;
  if (before && (before.rev ?? 0) > (row.rev ?? 0)) return;
  if (row.status === "running") host.running = before ? host.running.map((r, k) => (k === i ? row : r)) : [row, ...host.running];
  else if (before) host.running = host.running.filter((r) => r.run_id !== row.run_id);
  if (knownStatus.get(row.run_id) === row.status) return;
  if (ENDED.has(row.status)) knownStatus.delete(row.run_id);
  else knownStatus.set(row.run_id, row.status);
  soon(host);
}

/** Runs and figures again, soon: several stream events in a row cost one reload */
let soonTimer: ReturnType<typeof setTimeout> | null = null;
function soon(host: AppHost): void {
  if (soonTimer) clearTimeout(soonTimer);
  soonTimer = setTimeout(() => {
    soonTimer = null;
    host.runsStamp = host.runsStamp + 1;
    void loadBadges(host);
  }, 400);
}

function startLive(host: AppHost): void {
  stopLive();
  // The first hello is the start; every further one follows an outage, in which runs may have ended
  let reconnect = false;
  liveHandle = connectStream(
    (ev) => {
      const d = ev.data;
      switch (ev.type) {
        case "hello":
          // The runs that work: one waiting for an approval holds no place and does not run
          host.running = ((d.running as RunRow[]) ?? []).filter((r) => r.status === "running");
          host.scheduler = d.scheduler as SchedulerStatus;
          void refreshRuns(host);
          if (reconnect) {
            soon(host);
            // Back after an outage, which is what a deploy looks like: maybe there is a new version
            checkForUpdate();
          }
          reconnect = true;
          break;
        case "poll:start":
          host.scheduler = { ...(host.scheduler as SchedulerStatus), running: true };
          pushLine(host, "poll", t("live.pass_started", { reason: str(d.reason) }));
          break;
        case "poll:end": {
          host.scheduler = {
            ...(host.scheduler as SchedulerStatus),
            running: false,
            nextPollAt: str(d.nextPollAt) || (host.scheduler?.nextPollAt ?? null),
          };
          // The pass queues the runs, the daemon's pool of workers works them beside it
          pushLine(host, "poll", t("live.pass_done", { count: Number(d.queued ?? d.runs ?? 0) }), d.error ? "error" : "info");
          host.runsStamp = host.runsStamp + 1;
          void refreshRuns(host);
          void loadFor(host);
          break;
        }
        case "run:start": {
          const row: RunRow = {
            run_id: str(d.runId),
            ts_start: str(d.ts),
            ts_end: null,
            agent: str(d.agent),
            skill: str(d.skill),
            source: str(d.source),
            item_id: str(d.itemId),
            subject: str(d.subject),
            mode: (str(d.mode) === "fast_path" ? "fast_path" : "agent") as RunRow["mode"],
            status: "running",
            outcome: null,
            tool_calls: 0,
            detail: "",
          };
          host.running = [row, ...host.running.filter((r) => r.run_id !== row.run_id)];
          pushLine(host, str(d.skill), t("live.run_started", { subject: str(d.subject) }));
          // The new run shows in the list and counts on the overview while it is going
          soon(host);
          break;
        }
        case "run:tool":
          // A command's output and the results are no step of their own, and stderr is no error
          if (str(d.tool) === "sandbox.output" || str(d.tool) === "run.artifacts") break;
          host.running = host.running.map((r) => (r.run_id === str(d.runId) ? { ...r, tool_calls: r.tool_calls + 1 } : r));
          pushLine(host, str(d.tool), localDetail(locale(), { detail: str(d.detail), line: d.line }), str(d.status));
          break;
        case "run:end":
          host.running = host.running.filter((r) => r.run_id !== str(d.runId));
          pushLine(host, str(d.skill), t("live.run_ended", { status: statusWord(str(d.status)), count: Number(d.toolCalls ?? 0) }), str(d.status));
          soon(host);
          void refreshRuns(host);
          break;
        case "run:changed":
          // Cancelled from the queue, decided on, a message for it: no worker tells of that, so the views read anew
          if (str(d.status) !== "running") host.running = host.running.filter((r) => r.run_id !== str(d.runId));
          host.runsStamp = host.runsStamp + 1;
          soon(host);
          void refreshRuns(host);
          break;
        case "run:state":
          if (d.run && typeof d.run === "object") onRunState(host, d.run as RunRow);
          break;
        case "escalation":
          pushLine(host, t("live.escalation"), `#${str(d.escalationId)} ${str(d.subject)} — ${str(d.reason)}`, "escalated");
          void loadBadges(host);
          break;
        case "sources:refresh": {
          const errors = (d.errors as string[]) ?? [];
          if (errors.length > 0) pushLine(host, t("live.sources"), errors.join(" · "), "error");
          break;
        }
        case "log":
          pushLine(host, "daemon", str(d.line));
          break;
      }
    },
    (connected, note) => {
      if (!connected && host.connected) host.disconnectedAt = new Date().toISOString();
      host.connected = connected;
      host.connectionNote = note ?? "";
    },
  );

  // One-second tick, only for the countdown to the next poll
  tickTimer = setInterval(() => {
    host.tick = host.tick + 1;
  }, 1000);
}

function stopLive(): void {
  liveHandle?.close();
  liveHandle = null;
  if (soonTimer) {
    clearTimeout(soonTimer);
    soonTimer = null;
  }
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

async function refreshRuns(host: AppHost): Promise<void> {
  try {
    const r = await api.runs(30);
    host.runs = r.runs;
    // The stream is faster than the query; only add running entries the server
    // knows and we do not have yet
    for (const running of r.running) {
      if (running.status !== "running") continue;
      if (!host.running.some((x) => x.run_id === running.run_id)) host.running = [running, ...host.running];
    }
  } catch {
    // existing data stays until the next query succeeds
  }
}

// ---------- Start ----------

// Installing as an app: the browser's offer is caught from the start
setupInstall();
const boot = document.querySelector("ah-app") as AppHost | null;
if (boot) {
  const stored = getToken();
  if (stored) {
    boot.token = stored;
    await connect(boot);
  }
  // Back online: a waiting interface tries again at once
  window.addEventListener("online", () => {
    if (boot.offline) void connect(boot);
  });
}

// The interface as one closed state from the service worker's cache, with "Reload" for a new version
registerServiceWorker();
