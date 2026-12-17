// The process as a graph, the second tab of the overview:
// sources → triggers → agents → tools and building blocks in four columns of
// glass nodes, each with a status dot and its state in words, joined by curved
// lines whose width counts the runs of the window (24 hours or 7 days). A line
// along which a run works right now moves (the runs as a flow), and the runs
// at work, waiting for an approval or asleep stand above the graph with their
// step. Everything comes from system.graph; between two reads, at most one
// every 10 s while runs change, the live stream's running runs keep the flow
// current. A node opens its place: a source, an agent, the runs of a trigger
// or an agent, an MCP server, a memory store, a skill bundle, a vault. Hover
// and focus show its details. Narrower than 900 px the columns stand one below
// the other, and each node says in words what it connects to.

import { define, dispatch, html, svg } from "hybrids";
import { api, ApiError, type Graph, type GraphCounts, type GraphNow, type RunRow } from "./api.js";
import { icon, sourceIcon } from "./icons.js";
import { kindTone, tile, type Tone } from "./panes.js";
import { dateTime, num, shortTime, t, type MessageKey } from "./i18n/index.js";

type Source = Graph["sources"][number];
type Trigger = Graph["triggers"][number];
type Agent = Graph["agents"][number];
type Use = Graph["uses"][number];
type Edge = Graph["edges"][number];
type Live = Graph["live"][number];

/** What a node asks the shell to open: a thing in its place, the runs of an agent or trigger, one run */
export type ProcessOpen =
  | { kind: "source" | "agent" | "mcp" | "memory" | "skill" | "vault"; name: string }
  | { kind: "runs"; agent: string; trigger?: string }
  | { kind: "run"; run: string };

/** The windows to choose from, in hours */
const WINDOWS = [24, 168] as const;
/** A new read at most this often while the stream reports runs */
const READ_EVERY_MS = 10_000;
/** Without news from the stream (none connected, nothing running): a read now and then all the same */
const READ_IDLE_MS = 60_000;
/** The runs listed above the graph; the rest are counted */
const NOW_SHOWN = 12;
const WIDE = "(min-width: 900px)";
/** The kinds of what agents use, in the order of the column */
const USE_KINDS = ["tools", "mcp", "memory", "skill", "notion", "vault"] as const;

interface Geometry {
  w: number;
  h: number;
  /** Per edge "from>to": its path and where its label stands */
  paths: Record<string, { d: string; x: number; y: number }>;
}

interface ProcessHost extends HTMLElement {
  locale: string;
  /** Changes when the stream reports a run or a pass: the graph reads anew, at most every 10 s */
  stamp: number;
  /** The runs at work, from the live stream (the frame keeps them) */
  running: RunRow[];
  connected: boolean;
  /** The window in hours, and the agent the graph is narrowed to ("" all) */
  hours: number;
  agent: string;
  graph?: Graph;
  /** The agents to choose from, kept from the last answer for all of them */
  names: string[];
  failed: boolean;
  /** 900 px and wider: columns side by side with lines between them */
  wide: boolean;
  /** The node under the pointer or the focus: its lines stand out */
  hot: string;
  geometry: Geometry;
}

// ---------- Reading ----------

/** The number of the newest read per view: an answer to an older one is dropped */
const reads = new WeakMap<HTMLElement, number>();
const timers = new WeakMap<HTMLElement, { last: number; timer?: ReturnType<typeof setTimeout> }>();

async function read(host: ProcessHost): Promise<void> {
  const n = (reads.get(host) ?? 0) + 1;
  reads.set(host, n);
  const { hours, agent } = host;
  try {
    const g = await api.graph({ hours, ...(agent ? { agent } : {}) });
    if (reads.get(host) !== n) return;
    host.graph = g;
    if (!agent) host.names = g.agents.map((a) => a.name);
    host.failed = false;
  } catch (err) {
    if (reads.get(host) !== n) return;
    // The agent is gone meanwhile: the whole process again
    if (err instanceof ApiError && err.status === 404 && agent) {
      host.agent = "";
      filtered(host);
      return;
    }
    host.failed = true;
  }
}

/** A read now (`now`), or once 10 s have passed since the last one: several reports in a row cost one read */
function reload(host: ProcessHost, now = false): void {
  const state = timers.get(host) ?? { last: 0 };
  timers.set(host, state);
  const wait = state.last + READ_EVERY_MS - Date.now();
  if (!now && wait > 0) {
    state.timer ??= setTimeout(() => {
      state.timer = undefined;
      reload(host, true);
    }, wait);
    return;
  }
  if (state.timer) clearTimeout(state.timer);
  state.timer = undefined;
  state.last = Date.now();
  void read(host);
}

// ---------- The live state: the last read, and what the stream knows better since ----------

/** The runs at work, waiting for an approval and asleep: the stream's running ones over those of the last read */
function liveRuns(host: ProcessHost): Live[] {
  const g = host.graph;
  if (!g) return [];
  if (!host.connected) return g.live;
  const read = new Map(g.live.map((l) => [l.run_id, l]));
  const running: Live[] = host.running
    .filter((r) => r.status === "running" && (!g.agent || r.agent === g.agent))
    .map((r) => {
      const known = read.get(r.run_id);
      return {
        run_id: r.run_id,
        no: r.no ?? known?.no ?? null,
        agent: r.agent,
        trigger: r.trigger ?? known?.trigger ?? "",
        source: r.source,
        subject: r.subject,
        status: "running",
        step: (r.current?.step as Live["step"] | undefined) ?? known?.step ?? null,
        tool: r.current?.tool ?? known?.tool ?? null,
        since: r.current?.since ?? known?.since ?? null,
        until: null,
        ts_start: r.ts_start,
      };
    });
  const mine = new Set(running.map((r) => r.run_id));
  // A run the read saw waiting but the stream sees at work counts once; a run the read saw at work and the stream no more has ended
  const rest = g.live.filter((l) => l.status !== "running" && !mine.has(l.run_id));
  return [...running.sort((a, b) => b.ts_start.localeCompare(a.ts_start)), ...rest];
}

/** A tool's family as system.graph groups them: an external MCP server's tools are the server */
function useOfTool(tool: string): string {
  const mcp = /^mcp\.([a-z0-9]+(?:-[a-z0-9]+)*)\.[^.]+$/.exec(tool);
  if (mcp) return `mcp:${mcp[1]}`;
  const dot = tool.indexOf(".");
  return `tools:${dot < 0 ? tool : tool.slice(0, dot)}`;
}

/** The trigger a run came through; a run the stream announced without one, by its agent's only trigger on its source */
function triggerOf(g: Graph, r: Live): string | null {
  if (r.trigger) {
    const id = `trigger:${r.agent}/${r.trigger}`;
    return g.triggers.some((x) => x.id === id) ? id : null;
  }
  const candidates = g.triggers.filter((x) => x.agent === r.agent && x.source === r.source);
  return candidates.length === 1 ? (candidates[0]?.id ?? null) : null;
}

interface Flow {
  /** Runs at work along each edge, "from>to" */
  edges: Map<string, number>;
  /** Runs at work, waiting for an approval, asleep: per trigger and agent */
  nodes: Map<string, { running: number; approval: number; asleep: number }>;
  /** Runs at work at a tool of each tool family or MCP server */
  uses: Map<string, number>;
}

function flowOf(g: Graph, live: Live[]): Flow {
  const edges = new Map<string, number>();
  const nodes = new Map<string, { running: number; approval: number; asleep: number }>();
  const uses = new Map<string, number>();
  const bump = <K>(m: Map<K, number>, k: K): void => {
    m.set(k, (m.get(k) ?? 0) + 1);
  };
  for (const r of live) {
    const trigger = triggerOf(g, r);
    const agent = `agent:${r.agent}`;
    for (const id of trigger ? [trigger, agent] : [agent]) {
      const n = nodes.get(id) ?? { running: 0, approval: 0, asleep: 0 };
      if (r.status === "running") n.running += 1;
      else if (r.status === "waiting_approval") n.approval += 1;
      else n.asleep += 1;
      nodes.set(id, n);
    }
    if (r.status !== "running") continue;
    if (trigger) {
      const source = g.triggers.find((x) => x.id === trigger)?.source;
      bump(edges, `source:${source}>${trigger}`);
      bump(edges, `${trigger}>${agent}`);
    }
    if (r.step === "tool" && r.tool) {
      const use = useOfTool(r.tool);
      bump(edges, `${agent}>${use}`);
      bump(uses, use);
    }
  }
  return { edges, nodes, uses };
}

// ---------- Nodes ----------

type State = "ok" | "warn" | "err" | "off";

interface NodeView {
  id: string;
  name: string;
  /** What kind of thing, for the details and the ear */
  what: string;
  icon: unknown;
  tone: Tone;
  /** One line under the name */
  sub: string;
  /** The figures of the window, each part kept on one line */
  figs: string[];
  state: State;
  /** The state in words: shown when it is not plainly fine, always said */
  word: string;
  /** Runs at work here now, and what is open here in words */
  running: number;
  now: string;
  /** The tooltip's lines */
  details: string[];
  /** What it connects to, in words (narrow windows) */
  links: string;
  open?: ProcessOpen;
  /** A second control on the node: an agent's runs */
  extra?: unknown;
}

const list = (names: string[]): string => names.join(", ");

function runsLine(c: GraphCounts): string[] {
  if (c.runs === 0) return [t("process.no_runs")];
  return [t("process.runs", { count: c.runs }), c.escalated ? t("process.escalated", { count: num(c.escalated) }) : "", c.failed ? t("process.failed_runs", { count: num(c.failed) }) : ""].filter(Boolean);
}

/** The runs of the window by their end, as runs.summary counts them: only what occurred */
function breakdown(c: GraphCounts): string {
  const parts: [number, MessageKey][] = [
    [c.ok, "process.done"],
    [c.escalated, "process.escalated"],
    [c.skipped, "process.skipped"],
    [c.failed, "process.failed_runs"],
    [c.cancelled, "process.cancelled"],
    [c.open, "process.open_runs"],
  ];
  return `${t("process.runs", { count: c.runs })}: ${parts
    .filter(([n]) => n > 0)
    .map(([n, key]) => t(key, { count: num(n) }))
    .join(", ")}`;
}

/** What is open at a trigger or agent in words: running from the live state, the rest from the last read */
function nowWords(running: number, now: GraphNow | undefined, live: { approval: number; asleep: number } | undefined): string {
  const approval = Math.max(now?.waiting_approval ?? 0, live?.approval ?? 0);
  const asleep = Math.max(now?.waiting ?? 0, live?.asleep ?? 0);
  return [
    running ? t("process.running", { count: running }) : "",
    approval ? t("process.approval", { count: approval }) : "",
    asleep ? t("process.asleep", { count: asleep }) : "",
    now?.queued ? t("process.queued", { count: now.queued }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function sourceNode(g: Graph, s: Source): NodeView {
  const triggers = g.triggers.filter((x) => x.source === s.name);
  const state: State = s.state === "ready" ? "ok" : s.state === "off" ? "off" : "err";
  const word = t(`process.st_${s.state}` as MessageKey);
  const kind = s.kind ? t(`blocks.kind_${s.kind}` as MessageKey) : t("process.st_missing");
  const f = s.last_fetch;
  return {
    id: s.id,
    name: s.name,
    what: t("process.what_source"),
    icon: sourceIcon(s.kind ?? "", ""),
    tone: kindTone(s.kind ?? ""),
    sub: kind,
    figs: s.kind ? [t("process.items", { count: s.items })] : [],
    state,
    word,
    running: 0,
    now: "",
    details: [
      kind,
      s.problem ? `${word}: ${s.problem}` : word,
      f ? (f.ok ? t("process.last_fetch", { time: dateTime(f.at), items: t("process.items", { count: f.items }) }) : t("process.last_fetch_failed", { time: dateTime(f.at), error: f.error ?? "" })) : "",
      s.last_item_at ? t("process.newest_item", { time: dateTime(s.last_item_at) }) : "",
      s.duplicates ? t("process.duplicates", { count: s.duplicates }) : "",
      triggers.length ? t("process.to", { list: list(triggers.map((x) => `${x.agent}/${x.trigger}`)) }) : t("process.no_trigger"),
    ].filter(Boolean),
    links: triggers.length ? t("process.to", { list: list(triggers.map((x) => `${x.agent}/${x.trigger}`)) }) : t("process.no_trigger"),
    ...(s.state !== "missing" ? { open: { kind: "source" as const, name: s.name } } : {}),
  };
}

function triggerNode(g: Graph, x: Trigger, flow: Flow): NodeView {
  const state: State = x.restricted ? "warn" : x.enabled ? "ok" : "off";
  const word = x.restricted ? t("process.st_restricted") : x.enabled ? t("process.st_on") : t("process.st_off");
  const path = x.fast_path
    ? t("process.fast_path", { action: t(`process.fp_${x.fast_path}` as MessageKey) })
    : x.model
      ? t("process.model_own", { name: [x.model.name, x.model.effort].filter(Boolean).join(" · ") })
      : t("process.model_rail");
  const live = flow.nodes.get(x.id);
  const running = live?.running ?? 0;
  const now = nowWords(running, x.now, live);
  return {
    id: x.id,
    name: x.trigger,
    what: t("process.what_trigger"),
    icon: icon.play(),
    tone: "k2",
    sub: g.agent ? path : `${x.agent} · ${path}`,
    figs: runsLine(x.runs),
    state,
    word,
    running,
    now,
    details: [
      x.text,
      x.description ?? "",
      x.restricted ? `${word}: ${x.restricted}` : word,
      x.runs.runs ? breakdown(x.runs) : t("process.no_runs"),
      now,
    ].filter(Boolean),
    links: t("process.from_to", { from: x.source, to: x.agent }),
    open: { kind: "runs", agent: x.agent, trigger: x.trigger },
  };
}

function agentNode(g: Graph, a: Agent, flow: Flow): NodeView {
  const state: State = a.state === "active" ? "ok" : a.state === "off" ? "off" : a.state === "paused" ? "warn" : "err";
  const word = t(`process.st_${a.state}` as MessageKey);
  const model = a.model ? [a.model.name, a.model.effort].filter(Boolean).join(" · ") : t("process.default_model");
  const live = flow.nodes.get(a.id);
  const running = live?.running ?? 0;
  const now = nowWords(running, a.now, live);
  const b = a.budget;
  const budget = b
    ? [
        b.max_runs_per_day !== undefined ? t("process.budget_runs", { used: num(b.runs_today), max: num(b.max_runs_per_day) }) : "",
        b.max_tokens_per_day !== undefined ? t("process.budget_tokens", { used: num(b.tokens_today), max: num(b.max_tokens_per_day) }) : "",
      ].filter(Boolean)
    : [];
  const triggers = g.triggers.filter((x) => x.agent === a.name).map((x) => x.trigger);
  const uses = g.edges.filter((e) => e.from === a.id).map((e) => e.to.slice(e.to.indexOf(":") + 1));
  const reason = a.restricted ?? a.paused;
  return {
    id: a.id,
    name: a.name,
    what: t("process.what_agent"),
    icon: icon.agents(),
    tone: "k1",
    sub: model,
    figs: [...runsLine(a.runs), ...budget],
    state,
    word,
    running,
    now,
    details: [
      a.description,
      reason ? `${word}: ${reason}` : word,
      model,
      budget.join(" · "),
      a.runs.runs ? breakdown(a.runs) : t("process.no_runs"),
      now,
      triggers.length ? t("process.via", { list: list(triggers) }) : t("process.no_trigger"),
      uses.length ? t("process.uses", { list: list(uses) }) : "",
    ].filter(Boolean),
    links: [triggers.length ? t("process.via", { list: list(triggers) }) : t("process.no_trigger"), uses.length ? t("process.uses", { list: list(uses) }) : ""].filter(Boolean).join(" · "),
    open: { kind: "agent", name: a.name },
    extra: a.runs.runs
      ? html`<glk-button class="e-flow-more" variant="tertiary" size="sm auto" aria-label="${t("process.agent_runs_of", { name: a.name })}" onclick=${(h: ProcessHost) => open(h, { kind: "runs", agent: a.name })}
          >${icon.runs()} ${t("process.agent_runs")}</glk-button
        >`
      : "",
  };
}

const USE_ICON: Record<string, (s: "") => unknown> = {
  mail: icon.mail,
  storage: icon.file,
  sandbox: icon.term,
  notion: icon.table,
  wait: icon.clock,
  schedule: icon.history,
  memory: icon.book,
  notify: icon.message,
  agent: icon.agents,
  human: icon.user,
};

function useNode(g: Graph, u: Use, flow: Flow): NodeView {
  const state: State = u.state === "ok" ? "ok" : u.state === "off" ? "off" : "err";
  const word = t(`process.st_${u.reason ?? (u.state === "ok" ? "ready" : u.state)}` as MessageKey);
  const by = g.edges.filter((e) => e.to === u.id).map((e) => e.from.slice(e.from.indexOf(":") + 1));
  const running = flow.uses.get(u.id) ?? 0;
  const tools = u.tools ?? [];
  const sub =
    u.kind === "tools" || u.kind === "mcp"
      ? t("process.tools", { count: tools.length })
      : u.kind === "notion"
        ? u.name === "item"
          ? t("process.item_target")
          : t("process.notion_source")
        : t(`process.what_${u.kind}` as MessageKey);
  const icons: Record<Use["kind"], unknown> = {
    tools: (USE_ICON[u.name] ?? icon.cpu)(""),
    mcp: icon.plug(),
    memory: icon.book(),
    skill: icon.blocks(),
    notion: icon.table(),
    vault: icon.lock(),
  };
  const tones: Record<Use["kind"], Tone> = { tools: "k2", mcp: "k3", memory: "k4", skill: "k5", notion: "k4", vault: "k1" };
  const opens: Partial<Record<Use["kind"], ProcessOpen>> =
    u.state === "missing"
      ? {}
      : {
          mcp: { kind: "mcp", name: u.name },
          memory: { kind: "memory", name: u.name },
          skill: { kind: "skill", name: u.name },
          vault: { kind: "vault", name: u.name },
          ...(u.name !== "item" ? { notion: { kind: "source" as const, name: u.name } } : {}),
        };
  const opened = opens[u.kind];
  return {
    id: u.id,
    name: u.name,
    what: t(`process.what_${u.kind}` as MessageKey),
    icon: icons[u.kind],
    tone: tones[u.kind],
    sub,
    figs: u.runs !== undefined ? [u.runs ? t("process.used_in", { count: u.runs }) : t("process.not_used")] : [],
    state,
    word,
    running,
    now: running ? t("process.running", { count: running }) : "",
    details: [
      t(`process.what_${u.kind}` as MessageKey),
      u.problem ? `${word}: ${u.problem}` : word,
      tools.length ? list(tools) : "",
      u.runs ? t("process.used_in", { count: u.runs }) : "",
      by.length ? t("process.used_by", { list: list(by) }) : "",
    ].filter(Boolean),
    links: by.length ? t("process.used_by", { list: list(by) }) : "",
    ...(opened ? { open: opened } : {}),
  };
}

// ---------- The order of the columns: few crossings ----------

/** The middle of the positions a node's neighbours have in the column beside it; none at the end */
function middle(positions: number[]): number {
  return positions.length ? positions.reduce((s, p) => s + p, 0) / positions.length : Number.MAX_SAFE_INTEGER;
}

function ordered(g: Graph): { sources: Source[]; uses: Use[][] } {
  const at = new Map(g.triggers.map((x, i) => [x.id, i]));
  const agentAt = new Map(g.agents.map((a, i) => [a.id, i]));
  const sources = g.sources
    .map((s) => ({ s, m: middle(g.edges.filter((e) => e.from === s.id).map((e) => at.get(e.to) ?? 0)) }))
    .sort((a, b) => a.m - b.m || a.s.name.localeCompare(b.s.name))
    .map((x) => x.s);
  const uses = USE_KINDS.map((kind) =>
    g.uses
      .filter((u) => u.kind === kind)
      .map((u) => ({ u, m: middle(g.edges.filter((e) => e.to === u.id).map((e) => agentAt.get(e.from) ?? 0)) }))
      .sort((a, b) => a.m - b.m || a.u.name.localeCompare(b.u.name))
      .map((x) => x.u),
  ).filter((group) => group.length > 0);
  return { sources, uses };
}

// ---------- Drawing ----------

function open(host: ProcessHost, detail: ProcessOpen): void {
  dispatch(host, "process-open", { detail, bubbles: true });
}

/** The agent or the window changed: the frame keeps them, so the way back from a node's place shows the same graph */
function filtered(host: ProcessHost): void {
  dispatch(host, "process-filter", { detail: { agent: host.agent, hours: host.hours }, bubbles: true });
}

function nodeCard(host: ProcessHost, n: NodeView) {
  const said = [`${n.what} ${n.name}`, n.word, n.figs.join(" · "), n.now].filter(Boolean).join(", ");
  const dot = n.running ? "e-dot e-dot--on" : n.state === "ok" ? "e-dot e-dot--ok" : n.state === "warn" ? "e-dot e-dot--warn" : n.state === "err" ? "e-dot e-dot--err" : "e-dot";
  const target = n.open;
  const name = target
    ? html`<button slot="trigger" class="e-flow-open" type="button" aria-label="${said}" onclick=${(h: ProcessHost) => open(h, target)}>${n.name}</button>`
    : // Nothing to open (a tool family, the item's page, something missing): reachable for its details all the same
      html`<span slot="trigger" class="e-flow-open e-flow-open--still" tabindex="0">${n.name}<span class="e-sr">, ${said}</span></span>`;
  const hot = (h: ProcessHost): void => {
    h.hot = n.id;
  };
  const cold = (h: ProcessHost): void => {
    if (h.hot === n.id) h.hot = "";
  };
  return html`<glk-card
    class="${{ "e-flow-node": true, [`e-flow-node--${n.state}`]: true, "e-flow-node--open": Boolean(target), "e-flow-node--live": n.running > 0 }}"
    data-node="${n.id}"
    onmouseenter=${hot}
    onmouseleave=${cold}
    onfocusin=${hot}
    onfocusout=${cold}
  >
    <div class="e-flow-row">
      ${tile(n.icon, n.tone)}
      <div class="e-flow-text">
        <glk-tooltip placement="top"
          >${name}<strong>${n.what}: ${n.name}</strong>${n.details.map((d) => html`<span class="e-sr">; </span><span class="glass-tooltip__hint">${d}</span>`)}</glk-tooltip
        >
        ${n.sub ? html`<span class="e-flow-sub">${n.sub}</span>` : ""}
      </div>
      <span class="e-flow-state"><span class="${dot}"></span>${n.state === "ok" ? "" : html`<span>${n.word}</span>`}</span>
    </div>
    ${n.figs.length || n.now
      ? html`<div class="e-flow-figs">
          ${n.figs.length ? html`<span>${n.figs.map((f, i) => html`${i ? " · " : ""}<span class="e-flow-fig">${f}</span>`)}</span>` : ""}${n.now
            ? html`<span class="${n.running ? "e-flow-now-here e-flow-now-here--on" : "e-flow-now-here"}">${n.now}</span>`
            : ""}
        </div>`
      : ""}
    ${host.wide || !n.links ? "" : html`<div class="e-flow-links">${n.links}</div>`}
    ${n.extra ?? ""}
  </glk-card>`.key(n.id);
}

function column(host: ProcessHost, key: string, title: string, count: number, body: unknown) {
  return html`<section class="e-flow-col" aria-labelledby="${`e-flow-${key}`}">
    <h2 class="e-flow-head" id="${`e-flow-${key}`}">${title} <span class="e-flow-count">${num(count)}</span></h2>
    <div class="e-flow-nodes">${count === 0 ? html`<p class="ah-muted e-flow-none">${t("process.col_empty")}</p>` : body}</div>
  </section>`;
}

/** The lines between the columns: their width counts the runs of the window, a run at work moves along its line */
function lines(host: ProcessHost, g: Graph, flow: Flow) {
  const geo = host.geometry;
  const off = new Set<string>([
    ...g.sources.filter((s) => s.state !== "ready").map((s) => s.id),
    ...g.triggers.filter((x) => !x.enabled || x.restricted).map((x) => x.id),
    ...g.agents.filter((a) => a.state !== "active").map((a) => a.id),
    ...g.uses.filter((u) => u.state !== "ok").map((u) => u.id),
  ]);
  const paths: unknown[] = [];
  const labels: unknown[] = [];
  for (const e of g.edges) {
    const key = `${e.from}>${e.to}`;
    const p = geo.paths[key];
    if (!p) continue;
    const live = (host.connected ? flow.edges.get(key) : e.live) ?? 0;
    const runs = e.runs ?? 0;
    const counted = e.runs !== undefined;
    const width = counted ? Math.min(7, 1.5 + Math.log2(1 + runs)) : 1.25;
    const hot = host.hot !== "" && (e.from === host.hot || e.to === host.hot);
    paths.push(
      svg`<path class="${{ "e-flow-edge": true, "e-flow-edge--rel": !counted, "e-flow-edge--off": off.has(e.from) || off.has(e.to), "e-flow-edge--live": live > 0, "is-hot": hot }}" d="${p.d}" stroke-width="${width}"></path>`,
    );
    // A store's access list may leave an agent only reading what it binds to write
    const label = e.access ? t(e.access === "write" ? "process.write" : e.narrowed_from ? "process.read_narrowed" : "process.read") : runs > 0 ? num(runs) : "";
    if (label) labels.push(svg`<text class="${{ "e-flow-label": true, "is-hot": hot }}" x="${p.x}" y="${p.y}" text-anchor="end" dominant-baseline="central">${label}</text>`);
  }
  return html`<svg class="e-flow-svg" width="${geo.w}" height="${geo.h}" aria-hidden="true" focusable="false">${paths}${labels}</svg>`;
}

/** The node's ports: its lines spread over its middle, in the order of the nodes at their other ends */
function ports(edges: Edge[], rects: Map<string, DOMRect>, end: "from" | "to"): Map<string, number> {
  const groups = new Map<string, Edge[]>();
  for (const e of edges) {
    const at = end === "from" ? e.from : e.to;
    groups.set(at, [...(groups.get(at) ?? []), e]);
  }
  const out = new Map<string, number>();
  for (const [at, list] of groups) {
    const rect = rects.get(at);
    if (!rect) continue;
    const other = (e: Edge): number => {
      const r = rects.get(end === "from" ? e.to : e.from);
      return r ? r.top + r.height / 2 : 0;
    };
    const sorted = [...list].sort((a, b) => other(a) - other(b));
    const step = Math.min(LABEL_GAP, (rect.height * 0.7) / Math.max(1, sorted.length - 1));
    sorted.forEach((e, i) => out.set(`${e.from}>${e.to}`, rect.top + rect.height / 2 + (i - (sorted.length - 1) / 2) * step));
  }
  return out;
}

/** The least distance between two labels before one column: a line of their text */
const LABEL_GAP = 13;

/** A line gets a label when it counts runs of the window, or says how memory is used */
const labelled = (e: Edge): boolean => Boolean(e.access) || (e.runs ?? 0) > 0;

const geometryKeys = new WeakMap<HTMLElement, string>();
/** Each view's observer of sizes: it watches the graph's box too, whose nodes may change their height alone */
const observers = new WeakMap<HTMLElement, { observer: ResizeObserver; box: Element | null }>();

/** Where the lines run: measured after each drawing and when the graph changes its size; set only when it moved */
function measure(host: ProcessHost): void {
  const box = host.querySelector<HTMLElement>(".e-flow");
  const g = host.graph;
  if (!box || !g || !host.wide) {
    if (geometryKeys.get(host) !== "") {
      geometryKeys.set(host, "");
      host.geometry = { w: 0, h: 0, paths: {} };
    }
    return;
  }
  const watch = observers.get(host);
  if (watch && watch.box !== box) {
    if (watch.box) watch.observer.unobserve(watch.box);
    watch.observer.observe(box);
    watch.box = box;
  }
  const origin = box.getBoundingClientRect();
  const rects = new Map<string, DOMRect>();
  for (const el of box.querySelectorAll<HTMLElement>("[data-node]")) if (el.dataset.node) rects.set(el.dataset.node, el.getBoundingClientRect());
  const edges = g.edges.filter((e) => rects.has(e.from) && rects.has(e.to));
  const starts = ports(edges, rects, "from");
  const ends = ports(edges, rects, "to");
  const r = (v: number): number => Math.round(v * 10) / 10;
  const paths: Geometry["paths"] = {};
  for (const e of edges) {
    const a = rects.get(e.from) as DOMRect;
    const b = rects.get(e.to) as DOMRect;
    const key = `${e.from}>${e.to}`;
    const x1 = a.right - origin.left;
    const x2 = b.left - origin.left;
    const y1 = (starts.get(key) ?? a.top + a.height / 2) - origin.top;
    const y2 = (ends.get(key) ?? b.top + b.height / 2) - origin.top;
    const c = Math.max(12, (x2 - x1) / 2);
    paths[key] = { d: `M${r(x1)} ${r(y1)} C${r(x1 + c)} ${r(y1)} ${r(x2 - c)} ${r(y2)} ${r(x2)} ${r(y2)}`, x: r(x2 - 6), y: r(y2) };
  }
  // The labels stand at the end of their line, before the node it leads to; where lines meet, one below the other
  const before = new Map<number, Geometry["paths"][string][]>();
  for (const e of edges) {
    const p = paths[`${e.from}>${e.to}`];
    if (!p || !labelled(e)) continue;
    before.set(Math.round(p.x), [...(before.get(Math.round(p.x)) ?? []), p]);
  }
  for (const column of before.values()) {
    const placed = [...column].sort((a, b) => a.y - b.y);
    placed.forEach((p, i) => {
      const above = placed[i - 1];
      if (above && p.y < above.y + LABEL_GAP) p.y = r(above.y + LABEL_GAP);
    });
  }
  const geometry = { w: Math.round(origin.width), h: Math.round(origin.height), paths };
  const key = JSON.stringify(geometry);
  if (geometryKeys.get(host) === key) return;
  geometryKeys.set(host, key);
  host.geometry = geometry;
}

/** The runs at work, waiting for an approval, asleep: what each does now; a click opens it */
function nowRow(host: ProcessHost, live: Live[]) {
  const shown = live.slice(0, NOW_SHOWN);
  const more = Math.max(live.length, host.graph?.live_total ?? 0) - shown.length;
  return html`<div class="e-flow-nowrow">
    <strong class="e-flow-nowtitle">${t("process.now")}</strong>
    ${shown.length === 0
      ? html`<span class="ah-muted">${t("process.now_none")}</span>`
      : shown.map((r) => {
          const step =
            r.status === "waiting_approval"
              ? r.step === "question"
                ? t("process.now_question")
                : t("process.now_approval", { tool: r.tool ?? "–" })
              : r.status === "waiting"
                ? r.step === "batch"
                  ? t("process.now_batch")
                  : t("process.now_asleep", { until: r.until ? shortTime(r.until) : "–" })
                : r.step === "tool" && r.tool
                  ? t("process.now_tool", { tool: r.tool })
                  : r.step === "model"
                    ? t("process.now_model")
                    : t("process.now_running");
          const label = `${typeof r.no === "number" ? `#${r.no} · ` : ""}${r.agent} · ${step}`;
          // A chip that opens the run: a plain button (action, no toggle), its subject as the description
          return html`<glk-badge
            interactive
            action
            variant="${r.status === "running" ? "primary" : r.status === "waiting_approval" ? "warning" : ""}"
            title="${r.subject}"
            onglk-click=${(h: ProcessHost) => open(h, { kind: "run", run: r.run_id })}
            ><span class="${r.status === "running" ? "e-dot e-dot--on" : r.status === "waiting_approval" ? "e-dot e-dot--warn" : "e-dot"}"></span>${label}</glk-badge
          >`.key(r.run_id);
        })}
    ${more > 0 ? html`<span class="ah-muted">${t("process.now_more", { count: more })}</span>` : ""}
  </div>`;
}

function controls(host: ProcessHost) {
  const choose = (h: ProcessHost, e: CustomEvent<{ value: string }>): void => {
    h.agent = e.detail.value === "*" ? "" : e.detail.value;
    filtered(h);
    (e.currentTarget as (HTMLElement & { close?: (o?: { focus?: boolean }) => void }) | null)?.close?.({ focus: true });
  };
  const names = host.agent && !host.names.includes(host.agent) ? [...host.names, host.agent] : host.names;
  return html`<div class="e-bar e-flow-bar">
    <glk-menu onglk-select=${choose}>
      <glk-button slot="trigger" variant="tertiary" size="sm auto">${icon.agents()} ${host.agent ? t("process.agent_name", { name: host.agent }) : t("process.agent_all")}</glk-button>
      <glk-menu-group label="${t("process.agent_filter")}">
        <glk-menu-item type="radio" value="*" checked="${!host.agent}">${t("process.agent_all")}</glk-menu-item>
        ${names.map((n) => html`<glk-menu-item type="radio" value="${n}" checked="${host.agent === n}">${n}</glk-menu-item>`.key(n))}
      </glk-menu-group>
    </glk-menu>
    <glk-segmented
      size="sm"
      droplet
      label="${t("process.window")}"
      overflow="scroll"
      value="${String(host.hours)}"
      options="${JSON.stringify(WINDOWS.map((h) => ({ value: String(h), label: t(h === 24 ? "process.window_day" : "process.window_week") })))}"
      onglk-change=${(h: ProcessHost, e: CustomEvent<{ value: string }>) => {
        h.hours = Number(e.detail.value);
        filtered(h);
      }}
    ></glk-segmented>
    ${host.wide ? html`<span class="e-grow"></span><span class="ah-muted e-flow-legend">${t("process.legend")}</span>` : ""}
  </div>`;
}

function body(host: ProcessHost) {
  const g = host.graph;
  if (!g) return host.failed ? "" : html`<p class="ah-muted">${t("process.loading")}</p>`;
  if (g.sources.length === 0 && g.agents.length === 0) return html`<glk-empty title="${t("process.empty_title")}" text="${t("process.empty_text")}"></glk-empty>`;
  const live = liveRuns(host);
  const flow = flowOf(g, live);
  const { sources, uses } = ordered(g);
  const useCount = uses.reduce((n, group) => n + group.length, 0);
  return html`${nowRow(host, live)}
    <div class="${{ "e-flow": true, "e-flow--wide": host.wide, "is-hot": host.hot !== "" }}">
      ${host.wide ? lines(host, g, flow) : ""}
      ${column(host, "sources", t("process.col_sources"), sources.length, sources.map((s) => nodeCard(host, sourceNode(g, s))))}
      ${column(host, "triggers", t("process.col_triggers"), g.triggers.length, g.triggers.map((x) => nodeCard(host, triggerNode(g, x, flow))))}
      ${column(host, "agents", t("process.col_agents"), g.agents.length, g.agents.map((a) => nodeCard(host, agentNode(g, a, flow))))}
      ${column(
        host,
        "uses",
        t("process.col_uses"),
        useCount,
        uses.map(
          (group) =>
            html`<div class="e-flow-group" role="group" aria-label="${t(`process.group_${group[0]?.kind ?? "tools"}` as MessageKey)}">
              <h3 class="e-flow-grouphead">${t(`process.group_${group[0]?.kind ?? "tools"}` as MessageKey)}</h3>
              ${group.map((u) => nodeCard(host, useNode(g, u, flow)))}
            </div>`,
        ),
      )}
    </div>`;
}

export const ProcessView = define<ProcessHost>({
  tag: "ah-view-process",
  locale: {
    value: "",
    observe: (host, value, last) => {
      // The sentences of the triggers come in the caller's language
      if (last !== undefined && value !== last) reload(host as ProcessHost, true);
    },
  },
  stamp: {
    value: 0,
    observe: (host, value, last) => {
      if (last === undefined) reload(host as ProcessHost, true);
      else if (value !== last) reload(host as ProcessHost);
    },
  },
  running: { value: [] as RunRow[] },
  connected: false,
  hours: {
    value: 24,
    observe: (host, value, last) => {
      if (last !== undefined && value !== last) reload(host as ProcessHost, true);
    },
  },
  agent: {
    value: "",
    observe: (host, value, last) => {
      if (last !== undefined && value !== last) reload(host as ProcessHost, true);
    },
  },
  graph: {
    value: undefined as Graph | undefined,
    connect: (host) => {
      // Now and then a read all the same: without the stream nothing else says that something changed
      const idle = setInterval(() => reload(host as ProcessHost), READ_IDLE_MS);
      return () => {
        clearInterval(idle);
        const state = timers.get(host);
        if (state?.timer) clearTimeout(state.timer);
        timers.delete(host);
      };
    },
  },
  names: { value: [] as string[] },
  failed: false,
  wide: {
    value: false,
    connect: (host, key) => {
      const mq = matchMedia(WIDE);
      const set = (): void => {
        (host as unknown as Record<string, boolean>)[key] = mq.matches;
      };
      set();
      mq.addEventListener("change", set);
      // The lines follow the nodes when the window or a column changes its size
      let frame = 0;
      const observer = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => measure(host as ProcessHost));
      });
      observer.observe(host);
      observers.set(host, { observer, box: null });
      return () => {
        observers.delete(host);
        mq.removeEventListener("change", set);
        cancelAnimationFrame(frame);
        observer.disconnect();
      };
    },
  },
  hot: "",
  geometry: { value: { w: 0, h: 0, paths: {} } as Geometry },
  render: {
    value: (host) =>
      html`<div class="e-stack e-process" data-locale="${host.locale}">
        ${controls(host)}
        ${host.graph?.capped ? html`<glk-status tone="info" size="sm">${t("process.capped")}</glk-status>` : ""}
        ${host.failed ? html`<glk-status tone="warning" size="sm">${t("process.failed")}</glk-status>` : ""}
        ${body(host)}
      </div>`,
    observe: (host) => measure(host),
  },
});
