// The process as a graph: sources → triggers → agents → what
// the agents use (tool families, external MCP servers, memory stores, skill
// bundles, Notion targets, vaults for the sandbox), with what happened in a
// window of hours and what goes on now. It reads only what the stores keep,
// and each read has its bound: the registry's documents, the runs of the
// window (the newest GRAPH_LIMITS.runs, grouped in the database), the runs
// open now over the index of their status, the inbox's counts per source over
// its index. The web UI draws it under Overview → Process; the operation joins
// the catalog in src/api/operations.ts, so REST, MCP and the remote CLI have
// it alike.

import { z } from "zod";
import type { Runtime } from "../engine/runtime.js";
import { usageToday } from "../engine/jobs.js";
import type { FlowCounts, RunRow, SummaryBucket } from "../core/store.js";
import type { RunCurrent, RunStatus } from "../core/run-log.js";
import type { FastPath, Trigger } from "../registry/schema.js";
import type { AgentRecord, SourceRecord } from "../registry/store.js";
import { parseMcpToolName } from "../mcp-client/names.js";
import { t, type Locale } from "../i18n/index.js";
import { say } from "../i18n/said.js";
import { sourceActivity } from "./source-status.js";
import { OpError, op, type Operation } from "./catalog.js";
import { narrowByAccess, type MemoryAccessMap } from "../core/memory.js";
import { assistantLocks, withheld } from "./locked.js";
import { groupOfDoc } from "../core/groups.js";
import { groupsOf } from "./group-access.js";

/** The bounds of one call: runs of the window read, groups per list, open runs listed with their step */
export const GRAPH_LIMITS = { runs: 20_000, groups: 2_000, live: 50 };

/** An agent's name as the other operations take it: one that does not exist is answered 404 */
const Name = z.string().min(1).max(64);

/** Sources whose items are mails; those that check a sender (smtp, mailverse) take only a passed DMARC by default */
const MAIL_KINDS = new Set(["imap", "fake", "smtp", "mailverse"]);
const AUTH_KINDS = new Set(["smtp", "mailverse"]);
/** The task as a sentence shows it: its first characters */
const TASK_SHOWN = 80;
/** The kinds of what agents use, in the order the graph groups them */
const USE_KINDS = ["tools", "mcp", "memory", "skill", "notion", "vault"] as const;
type UseKind = (typeof USE_KINDS)[number];
/** Statuses of runs at work, waiting for a human or asleep: the live state */
const LIVE: RunStatus[] = ["running", "waiting_approval", "waiting"];

type Counts = Omit<SummaryBucket, "at">;
const NO_RUNS: Counts = { runs: 0, ok: 0, escalated: 0, skipped: 0, failed: 0, cancelled: 0, open: 0 };

/** Runs open now: at work, waiting for an approval, asleep, in the queue */
interface Now {
  running: number;
  waiting_approval: number;
  waiting: number;
  queued: number;
}
const NOTHING_NOW: Now = { running: 0, waiting_approval: 0, waiting: 0, queued: 0 };

export interface GraphSource {
  id: string;
  name: string;
  /** null for a source a trigger names that does not exist */
  kind: string | null;
  enabled: boolean;
  /** ready; off (switched off); error (not built, or its last fetch failed); missing */
  state: "ready" | "off" | "error" | "missing";
  /** Why not ready, in the caller's language: the build's or the last fetch's error */
  problem?: string;
  last_fetch: { at: string; ok: boolean; items: number; error?: string } | null;
  last_item_at: string | null;
  /** Items that came in during the window, and repeated deliveries of items the inbox had already */
  items: number;
  duplicates: number;
}

export interface GraphTrigger {
  id: string;
  agent: string;
  trigger: string;
  source: string;
  enabled: boolean;
  /** The fast path's action, or the model rail */
  path: "fast_path" | "model";
  fast_path: FastPath["action"] | null;
  /** The trigger's own model or effort; null: as the agent */
  model: { name?: string; effort?: string } | null;
  restricted: string | null;
  description: string | null;
  /** The trigger in one sentence, in the caller's language */
  text: string;
  runs: Counts;
  now: Now;
}

export interface GraphAgent {
  id: string;
  name: string;
  description: string;
  state: "active" | "off" | "paused" | "restricted";
  enabled: boolean;
  paused: string | null;
  restricted: string | null;
  model: { provider: string | null; name: string; effort: string | null } | null;
  /** Today's use against a daily budget (the day by UTC), for an agent that has one */
  budget: { runs_today: number; tokens_today: number; max_runs_per_day?: number; max_tokens_per_day?: number } | null;
  runs: Counts;
  now: Now;
}

export interface GraphUse {
  id: string;
  kind: UseKind;
  /** The family (mail, storage, …), the server, store, bundle, Notion target (item or a source) or vault */
  name: string;
  state: "ok" | "off" | "missing" | "error";
  /** Why not ok, as a code: no_sandbox, not_pinned, needs_login, refresh_failed, wrong_key, withdrawn */
  reason?: string;
  /** More in the caller's language, where the server has it */
  problem?: string;
  /** Tool families and MCP servers: the tools the agents name */
  tools?: string[];
  /** Tool families and MCP servers: runs in the window that called one of its tools */
  runs?: number;
  /** Tool families and MCP servers: runs at one of its tools right now */
  running?: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  /** source → trigger and trigger → agent: the trigger's runs; agent → tools or MCP server: runs that called one of its tools */
  runs?: number;
  /** Runs at work along the edge now */
  live: number;
  /** agent → memory store: what the store's access list leaves the agent */
  access?: "read" | "write";
  /** agent → memory store: the agent binds it to write, its access list lets it only read */
  narrowed_from?: "write";
  /** agent → tools or MCP server: the agent's tools of it */
  tools?: string[];
}

export interface GraphLive {
  run_id: string;
  no: number | null;
  agent: string;
  trigger: string;
  source: string;
  subject: string;
  status: RunStatus;
  /** What it does: model, tool, approval or wait (asleep), with the tool and since when; until when it sleeps */
  step: RunCurrent["step"] | null;
  tool: string | null;
  since: string | null;
  until: string | null;
  ts_start: string;
}

export interface Graph {
  hours: number;
  since: string;
  at: string;
  agent: string | null;
  /** The window held more runs than were read (the newest were counted), or a list more groups than its bound */
  capped: boolean;
  sources: GraphSource[];
  triggers: GraphTrigger[];
  agents: GraphAgent[];
  uses: GraphUse[];
  edges: GraphEdge[];
  live: GraphLive[];
  /** All runs at work, waiting for an approval or asleep, of which `live` lists the newest */
  live_total: number;
}

/** A tool's family: `mcp.<server>` for an external MCP server's tools, else the part before the first dot (as flowCounts groups them) */
export function familyOf(tool: string): string {
  const mcp = parseMcpToolName(tool);
  if (mcp) return `mcp.${mcp.server}`;
  const dot = tool.indexOf(".");
  return dot < 0 ? tool : tool.slice(0, dot);
}

/** The node of a family: an MCP server's tools are the server */
function useOfFamily(family: string): { kind: "tools" | "mcp"; name: string } {
  return family.startsWith("mcp.") ? { kind: "mcp", name: family.slice(4) } : { kind: "tools", name: family };
}

const useId = (kind: UseKind, name: string): string => `${kind}:${name}`;
const triggerId = (agent: string, trigger: string): string => `trigger:${agent}/${trigger}`;

function agentState(spec: AgentRecord["spec"]): GraphAgent["state"] {
  if (spec.restricted) return "restricted";
  if (!spec.enabled) return "off";
  if (spec.paused_reason) return "paused";
  return "active";
}

function fastPathText(locale: Locale, fp: FastPath, quoted: (v: string) => string): string {
  if (fp.action === "forward") return t(locale, "graph.fp_forward", { to: quoted(fp.params.to) });
  if (fp.action === "save_attachments") return t(locale, "graph.fp_save", { folder: quoted(fp.params.folder) });
  if (fp.action === "move") return t(locale, "graph.fp_move", { folder: quoted(fp.params.folder) });
  return t(locale, "graph.fp_mark_seen");
}

/** The task in one line: Markdown headings and line breaks out */
function taskLine(task: string | undefined): string {
  return (task ?? "")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A trigger in one sentence, as its card in the web UI says it: when, only if, then */
export function triggerText(locale: Locale, tr: Trigger, source: SourceRecord | undefined): string {
  const kind = source?.spec.kind ?? "";
  const quoted = (value: string): string => t(locale, "graph.quoted", { value });
  const either = (list: readonly string[]): string => list.map(quoted).join(t(locale, "graph.or"));
  const params = (source?.spec.params ?? {}) as Record<string, unknown>;
  const name = { source: tr.source };
  const when =
    kind === "cron"
      ? t(locale, "graph.when_cron", { ...name, schedule: String(params["schedule"] ?? ""), timezone: String(params["timezone"] ?? "") })
      : kind === "webhook"
        ? t(locale, "graph.when_webhook", name)
        : kind === "manual"
          ? t(locale, "graph.when_manual", name)
          : kind === "notion"
            ? t(locale, "graph.when_notion", name)
            : MAIL_KINDS.has(kind)
              ? t(locale, "graph.when_mail", name)
              : t(locale, "graph.when_any", name);
  const m = tr.match ?? {};
  const parts: string[] = [];
  if (m.from_contains?.length) parts.push(t(locale, "graph.c_from", { value: either(m.from_contains) }));
  if (m.subject_contains?.length) parts.push(t(locale, "graph.c_subject", { value: either(m.subject_contains) }));
  if (m.from_regex?.length) parts.push(t(locale, "graph.c_from_regex", { value: either(m.from_regex) }));
  if (m.subject_regex?.length) parts.push(t(locale, "graph.c_subject_regex", { value: either(m.subject_regex) }));
  if (m.has_attachment === true) parts.push(t(locale, "graph.c_attachment"));
  if (m.has_attachment === false) parts.push(t(locale, "graph.c_no_attachment"));
  if (m.folder) parts.push(t(locale, "graph.c_folder", { value: quoted(m.folder) }));
  // A checked sender is the default on mail over SMTP or Mailverse: the sentence says so
  if (AUTH_KINDS.has(kind) && m.sender_auth !== "any") parts.push(t(locale, "graph.c_sender_auth"));
  const conditions = parts.length > 0 ? t(locale, "graph.only_if", { conditions: parts.join(t(locale, "graph.and")) }) : "";
  const task = taskLine(tr.task);
  const then = tr.fast_path
    ? t(locale, "graph.fast_path", { action: fastPathText(locale, tr.fast_path, quoted) })
    : t(locale, "graph.task", { task: task ? quoted(task.length > TASK_SHOWN ? `${task.slice(0, TASK_SHOWN)}…` : task) : t(locale, "graph.task_agent") });
  return t(locale, "graph.sentence", { when, conditions, then });
}

function add(into: Counts, n: Counts): Counts {
  return {
    runs: into.runs + n.runs,
    ok: into.ok + n.ok,
    escalated: into.escalated + n.escalated,
    skipped: into.skipped + n.skipped,
    failed: into.failed + n.failed,
    cancelled: into.cancelled + n.cancelled,
    open: into.open + n.open,
  };
}

function nowOf(rows: FlowCounts["open"]): Now {
  const out = { ...NOTHING_NOW };
  for (const r of rows) {
    if (r.status === "running" || r.status === "waiting_approval" || r.status === "waiting" || r.status === "queued") out[r.status] += r.runs;
  }
  return out;
}

/**
 * The graph of the process for a window of `hours` up to now, of all agents or one. `limits` bound the reads; the
 * operation takes GRAPH_LIMITS.
 */
export async function processGraph(
  rt: Runtime,
  locale: Locale,
  input: { hours: number; agent?: string; groups?: readonly string[] | null },
  limits = GRAPH_LIMITS,
): Promise<Graph> {
  const now = Date.now();
  const since = new Date(now - input.hours * 3_600_000).toISOString();
  const [everyAgent, everySource] = await Promise.all([rt.agentRegistry.listAgents(), rt.agentRegistry.listSources()]);
  // A token limited to groups sees the agents and sources of its groups
  const inGroups = <T extends { group?: string }>(rows: T[]): T[] => (input.groups ? rows.filter((r) => input.groups!.includes(groupOfDoc(r))) : rows);
  const allAgents = inGroups(everyAgent);
  const allSources = inGroups(everySource);
  const reach = input.groups ? allAgents.map((a) => a.name) : null;
  const agents = input.agent ? allAgents.filter((a) => a.name === input.agent) : allAgents;
  if (input.agent && agents.length === 0) {
    throw OpError.translated(404, "not_found", locale, "error.not_found", { what: t(locale, "what.agent"), name: input.agent });
  }
  const sourceByName = new Map(allSources.map((s) => [s.name, s]));

  // The runs of the window grouped, the open ones per status, the newest open ones with their step
  const [flow, liveRows] = await Promise.all([
    rt.store.flowCounts(since, { ...(input.agent ? { agent: input.agent } : {}), ...(reach ? { agents: reach } : {}), runs: limits.runs, groups: limits.groups }),
    rt.store.listRuns(limits.live, { status: LIVE, ...(input.agent ? { agent: input.agent } : {}), ...(reach ? { agents: reach } : {}) }),
  ]);
  const byTrigger = new Map(flow.triggers.map((r) => [triggerId(r.agent, r.trigger), r]));
  const openByTrigger = new Map<string, FlowCounts["open"]>();
  const openByAgent = new Map<string, FlowCounts["open"]>();
  for (const o of flow.open) {
    const key = triggerId(o.agent, o.trigger);
    openByTrigger.set(key, [...(openByTrigger.get(key) ?? []), o]);
    openByAgent.set(o.agent, [...(openByAgent.get(o.agent) ?? []), o]);
  }
  // What the runs at work do now: their tools' families light the edges to them
  const atTool = new Map<string, number>();
  for (const r of liveRows) {
    if (r.status !== "running" || r.current?.step !== "tool" || !r.current.tool) continue;
    const key = `${r.agent}>${familyOf(r.current.tool)}`;
    atTool.set(key, (atTool.get(key) ?? 0) + 1);
  }

  // Triggers and agents
  const triggers: GraphTrigger[] = [];
  const graphAgents: GraphAgent[] = [];
  const edges: GraphEdge[] = [];
  const wanted = new Set<string>();
  for (const a of agents) {
    const spec = a.spec;
    let total = { ...NO_RUNS };
    for (const r of flow.triggers) if (r.agent === a.name) total = add(total, r);
    for (const tr of spec.triggers) {
      const id = triggerId(a.name, tr.id);
      const counts = byTrigger.get(id);
      const runs: Counts = counts ? { runs: counts.runs, ok: counts.ok, escalated: counts.escalated, skipped: counts.skipped, failed: counts.failed, cancelled: counts.cancelled, open: counts.open } : { ...NO_RUNS };
      const nowHere = nowOf(openByTrigger.get(id) ?? []);
      const model = !tr.fast_path && (tr.model?.name || tr.model?.effort) ? { ...(tr.model.name ? { name: tr.model.name } : {}), ...(tr.model.effort ? { effort: tr.model.effort } : {}) } : null;
      triggers.push({
        id,
        agent: a.name,
        trigger: tr.id,
        source: tr.source,
        enabled: tr.enabled,
        path: tr.fast_path ? "fast_path" : "model",
        fast_path: tr.fast_path?.action ?? null,
        model,
        restricted: tr.restricted?.reason ?? null,
        description: tr.description ?? null,
        text: triggerText(locale, tr, sourceByName.get(tr.source)),
        runs,
        now: nowHere,
      });
      wanted.add(tr.source);
      edges.push({ from: `source:${tr.source}`, to: id, runs: runs.runs, live: nowHere.running });
      edges.push({ from: id, to: `agent:${a.name}`, runs: runs.runs, live: nowHere.running });
    }
    const b = spec.budget;
    const budget =
      b?.max_runs_per_day !== undefined || b?.max_tokens_per_day !== undefined
        ? await usageToday(rt.store, a.name).then((used) => ({
            runs_today: used.runs,
            tokens_today: used.tokens,
            ...(b.max_runs_per_day !== undefined ? { max_runs_per_day: b.max_runs_per_day } : {}),
            ...(b.max_tokens_per_day !== undefined ? { max_tokens_per_day: b.max_tokens_per_day } : {}),
          }))
        : null;
    graphAgents.push({
      id: `agent:${a.name}`,
      name: a.name,
      description: spec.description,
      state: agentState(spec),
      enabled: spec.enabled,
      paused: spec.paused_reason ?? null,
      restricted: spec.restricted?.reason ?? null,
      model: spec.model ? { provider: spec.model.provider ?? null, name: spec.model.name, effort: spec.model.effort ?? null } : null,
      budget,
      runs: total,
      now: nowOf(openByAgent.get(a.name) ?? []),
    });
  }

  // What the agents use, one node each, an edge from every agent that uses it
  const uses = new Map<string, GraphUse>();
  const use = (kind: UseKind, name: string): GraphUse => {
    const id = useId(kind, name);
    let u = uses.get(id);
    if (!u) {
      u = { id, kind, name, state: "ok" };
      uses.set(id, u);
    }
    return u;
  };
  const familyRuns = new Map(flow.families.map((f) => [`${f.agent}>${f.family}`, f.runs]));
  // A store's access list narrows what an agent keeps of its binding, as in its runs
  const accessLists = rt.memory ? await rt.memory.accessLists(agents.flatMap((a) => (a.spec.memory ?? []).map((m) => m.store))) : new Map<string, MemoryAccessMap>();
  for (const a of agents) {
    const spec = a.spec;
    const families = new Map<string, string[]>();
    for (const tool of spec.tools) families.set(familyOf(tool), [...(families.get(familyOf(tool)) ?? []), tool]);
    for (const [family, tools] of families) {
      const { kind, name } = useOfFamily(family);
      const u = use(kind, name);
      u.tools = [...new Set([...(u.tools ?? []), ...tools])].sort();
      const runs = familyRuns.get(`${a.name}>${family}`) ?? 0;
      const live = atTool.get(`${a.name}>${family}`) ?? 0;
      u.runs = (u.runs ?? 0) + runs;
      u.running = (u.running ?? 0) + live;
      edges.push({ from: `agent:${a.name}`, to: u.id, runs, live, tools });
    }
    for (const m of spec.memory ?? []) {
      // No edge where the list leaves the agent nothing; read where it binds write and the list grants read
      const kept = narrowByAccess(a.name, [m], accessLists)[0];
      if (!kept) continue;
      use("memory", m.store);
      edges.push({ from: `agent:${a.name}`, to: useId("memory", m.store), live: 0, access: kept.access, ...(kept.access !== m.access ? { narrowed_from: "write" as const } : {}) });
    }
    for (const s of spec.skills) {
      use("skill", s);
      edges.push({ from: `agent:${a.name}`, to: useId("skill", s), live: 0 });
    }
    for (const target of spec.policy.notion_targets ?? []) {
      use("notion", target);
      edges.push({ from: `agent:${a.name}`, to: useId("notion", target), live: 0 });
    }
    for (const v of spec.vaults ?? []) {
      use("vault", v);
      edges.push({ from: `agent:${a.name}`, to: useId("vault", v), live: 0 });
    }
  }

  // Sources: all of them, or those the agent's triggers name, and the Notion sources it writes back to
  const notionSources = [...uses.values()].filter((u) => u.kind === "notion" && u.name !== "item").map((u) => u.name);
  const shown = input.agent ? allSources.filter((s) => wanted.has(s.name)) : allSources;
  const records = [...new Map([...shown, ...allSources.filter((s) => notionSources.includes(s.name))].map((s) => [s.name, s])).values()];
  const built = new Map(rt.triggers.describe().map((s) => [s.name, s]));
  const activity = await sourceActivity(rt, records, locale);
  const stateOf = new Map<string, Pick<GraphSource, "state" | "problem">>();
  for (const r of records) {
    const b = built.get(r.name);
    const fetch = activity.get(r.name)?.fetch ?? null;
    const error = b?.error !== undefined ? say(locale, b.error) : fetch && !fetch.ok ? (fetch.error ?? "") : undefined;
    stateOf.set(r.name, !r.spec.enabled ? { state: "off" } : error !== undefined ? { state: "error", ...(error ? { problem: error } : {}) } : { state: "ready" });
  }
  const sources: GraphSource[] = [];
  for (const r of shown) {
    const act = activity.get(r.name);
    const fetch = act?.fetch ?? null;
    const from = since > r.created_at ? since : r.created_at;
    const counts = await rt.inbox.countSince(r.name, from);
    sources.push({
      id: `source:${r.name}`,
      name: r.name,
      kind: r.spec.kind,
      enabled: r.spec.enabled,
      ...(stateOf.get(r.name) ?? { state: "ready" as const }),
      last_fetch: fetch ? { at: fetch.at, ok: fetch.ok, items: fetch.items, ...(fetch.error !== undefined ? { error: fetch.error } : {}) } : null,
      last_item_at: act?.last_item_at ?? null,
      items: counts.items,
      duplicates: counts.duplicates,
    });
  }
  // A source a trigger names that is gone: the edge leads somewhere, and says so
  for (const name of [...wanted].filter((n) => !sourceByName.has(n)).sort()) {
    sources.push({ id: `source:${name}`, name, kind: null, enabled: false, state: "missing", last_fetch: null, last_item_at: null, items: 0, duplicates: 0 });
  }

  // The state of each thing used
  const kinds = new Set([...uses.values()].map((u) => u.kind));
  const [servers, storeNames, skills, vaults] = await Promise.all([
    kinds.has("mcp") && rt.mcp ? rt.mcp.servers.list() : Promise.resolve([]),
    kinds.has("memory") && rt.memory ? rt.memory.storeNames() : Promise.resolve(new Set<string>()),
    kinds.has("skill") ? rt.agentRegistry.listSkills() : Promise.resolve([]),
    kinds.has("vault") && rt.vault ? rt.vault.listVaults() : Promise.resolve([]),
  ]);
  for (const u of uses.values()) {
    if (u.kind === "tools") {
      if (u.name === "sandbox" && !rt.sandboxes) {
        u.state = "off";
        u.reason = "no_sandbox";
        if (rt.sandboxReason) u.problem = say(locale, rt.sandboxReason);
      }
    } else if (u.kind === "mcp") {
      const server = servers.find((s) => s.name === u.name);
      if (!server) u.state = "missing";
      else if (!server.enabled) u.state = "off";
      else {
        const pinned = new Set((server.pinned?.tools ?? []).map((x) => `mcp.${server.name}.${x.name}`));
        const login = rt.mcp ? await rt.mcp.login(server) : null;
        if (login && login.state !== "ok") {
          u.state = "error";
          u.reason = login.state;
        } else if (!server.pinned || (u.tools ?? []).some((tool) => !pinned.has(tool))) {
          u.state = "error";
          u.reason = "not_pinned";
        }
      }
    } else if (u.kind === "memory") {
      if (!storeNames.has(u.name)) u.state = "missing";
    } else if (u.kind === "skill") {
      const s = skills.find((x) => x.name === u.name);
      if (!s) u.state = "missing";
      else if (s.origin?.withdrawn) {
        u.state = "off";
        u.reason = "withdrawn";
        u.problem = say(locale, s.origin.withdrawn.reason);
      }
    } else if (u.kind === "notion") {
      if (u.name !== "item") {
        const st = stateOf.get(u.name);
        if (!st) u.state = "missing";
        else if (st.state === "off") u.state = "off";
        else if (st.state === "error") {
          u.state = "error";
          if (st.problem) u.problem = st.problem;
        }
      }
    } else if (u.kind === "vault") {
      const v = vaults.find((x) => x.name === u.name);
      if (!v || v.archived_at) u.state = "missing";
    }
  }

  const live: GraphLive[] = liveRows.map((r: RunRow) => ({
    run_id: r.run_id,
    no: r.no ?? null,
    agent: r.agent,
    trigger: r.trigger,
    source: r.source,
    subject: r.subject,
    status: r.status,
    step: r.current?.step ?? null,
    tool: r.current?.tool ?? null,
    since: r.current?.since ?? null,
    until: r.current?.until ?? null,
    ts_start: r.ts_start,
  }));
  const open = nowOf(flow.open);
  const order = (u: GraphUse): number => USE_KINDS.indexOf(u.kind);
  return {
    hours: input.hours,
    since,
    at: new Date(now).toISOString(),
    agent: input.agent ?? null,
    capped: flow.capped,
    sources,
    triggers,
    agents: graphAgents,
    uses: [...uses.values()].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name)),
    edges,
    live,
    live_total: Math.max(open.running + open.waiting_approval + open.waiting, live.length),
  };
}

export const graphOps: Operation[] = [
  op({
    name: "system.graph",
    description:
      "The process as a graph: sources → triggers → agents → what the agents use, with the counts of a window of `hours` up to now (1 to 168, default 24) and what goes on now; `agent` narrows it to one agent with its triggers, their sources and what it uses. Nodes carry an id (source:<name>, trigger:<agent>/<trigger>, agent:<name>, tools:<family>, mcp:<server>, memory:<store>, skill:<bundle>, notion:<target>, vault:<name>). `sources`: kind, switched on, state (ready, off, error with the reason in `problem` in the caller's language, missing for a source a trigger names that does not exist), the last fetch, the newest item, the items and repeated deliveries of the window. `triggers`: per agent in its order, with source, switched on, the fast path's action or the model rail with the trigger's own model, a restriction, a sentence in the caller's language as the trigger cards say it, the runs of the window as runs.summary counts them (runs, ok, escalated, skipped, failed, cancelled, open) and the runs open now (running, waiting_approval, waiting, queued). `agents`: state (active, off, paused, restricted, with the reasons), model and effort, today's use of a daily budget against its limits (the day by UTC), the runs of the window, open now. `uses`: tool families by the tool names' first part (mail, storage, sandbox, notion, wait, schedule, memory, …: kind tools), external MCP servers (mcp), memory stores (memory), skill bundles (skill), Notion targets (notion: item or a Notion source) and vaults for the sandbox (vault), each with a state (ok, off, missing, error; `reason` as a code: no_sandbox, not_pinned, needs_login, refresh_failed, wrong_key, withdrawn), for tools and MCP servers the tools the agents name, the runs of the window that called one of them (each run once: a run keeps which tools it called, not how often) and the runs at one of them now. `edges`: source → trigger and trigger → agent with the trigger's runs, agent → tools or MCP server with that agent's runs that called one of its tools, agent → memory store with read or write as the store's access list leaves it (`narrowed_from: write` where the agent binds write and the list grants read; no edge where the list leaves it nothing), agent → skill bundle, Notion target, vault; `live` counts the runs at work along an edge now. `live` lists the runs running, waiting for an approval and asleep, the newest 50 (`live_total` counts all), each with its current step (model, tool, approval, wait), tool, since when and until when it sleeps. Reads only what the stores keep, each read bounded: the newest 20,000 runs of the window (`capped` is true when there were more).",
    method: "GET",
    path: "/api/graph",
    effect: "read",
    input: z.object({
      hours: z.coerce.number().int().min(1).max(168).default(24),
      agent: Name.optional(),
    }),
    async run(ctx, input) {
      const [graph, locks] = await Promise.all([processGraph(ctx.rt, ctx.locale, { hours: input.hours, ...(input.agent ? { agent: input.agent } : {}), groups: groupsOf(ctx) }), assistantLocks(ctx)]);
      // Locked work reaches the assistant's model as a marker
      if (!locks) return graph;
      return {
        ...graph,
        live: graph.live.map((r) => {
          const lock = locks.of(r.agent, r.trigger);
          return lock ? { ...r, subject: withheld(lock) } : r;
        }),
      };
    },
  }),
];
