// API access of the web UI: fetch against /api/* with a bearer token.
// After login, the token is kept in localStorage (internal tool). Every call
// sends the UI's language, so the server's error hints come in it too.

import { locale, t } from "./i18n/index.js";
import type { RowLine } from "./row-lines.js";

const TOKEN_KEY = "ergando.token";

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // storage unavailable — the session stays in memory only
  }
}

export function clearToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // doesn't matter
  }
}

/**
 * The headers of every request of the interface: its language, its name as a
 * client and the token. The name makes a token used here count as used through
 * the web UI (tokens.list), on every path — sign-in check, calls, downloads and
 * the live streams — and decisions made here are logged with the channel ui.
 */
export function uiHeaders(token: string | null): Record<string, string> {
  return { "accept-language": locale(), "x-ergando-client": "ui", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

/**
 * Whether a token opens the API, without storing it: a mistyped token must not
 * replace the one other tabs use.
 */
export async function verifyToken(token: string): Promise<boolean> {
  const res = await fetch("/api/stats", { headers: uiHeaders(token) });
  if (res.status === 401) return false;
  if (res.status === 403) {
    // The admin token manages tenants and works in none; a paused tenant's token is refused until it goes on
    const code = ((await res.json().catch(() => ({}))) as { code?: string }).code;
    if (code === "tenant_only") throw new ApiError(403, t("login.admin_token"));
    if (code === "tenant_paused") throw new ApiError(403, t("login.tenant_paused"));
  }
  if (!res.ok) throw new ApiError(res.status, res.statusText);
  return true;
}

/**
 * The token stopped working (revoked, changed): the shell goes back to the
 * sign-in. Only for the token that was used: an answer to an older token (another
 * tab, a late request) leaves a newer sign-in alone.
 */
export function authLost(used: string | null): void {
  if (used !== null && getToken() !== used) return;
  clearToken();
  window.dispatchEvent(new CustomEvent("auth-lost"));
}

/** Who the token is: its kind, the tenant it works in and the groups a client token is limited to */
export interface WhoAmI {
  caller: { kind: "start" | "client" | "admin"; name?: string; rights?: string; groups?: string[] };
  tenant: Tenant | null;
}

/** A group of the tenant: agents, sources, MCP servers, vaults and memory stores belong to one each */
export interface GroupRow {
  id: string;
  name: string;
  /** The default group: what was there before groups; it cannot be deleted */
  default: boolean;
  created_at?: string | null;
  created_by?: string | null;
}

/** What groups.move moves */
export type GroupedKind = "agent" | "source" | "mcp_server" | "vault" | "memory_store";

export interface Tenant {
  id: string;
  name: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The issues of a refused document, each with its field */
    public issues: Issue[] = [],
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    method,
    headers: { ...uiHeaders(token), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401) {
    authLost(token);
    throw new ApiError(401, t("login.invalid"));
  }
  if (!res.ok) {
    let detail = res.statusText;
    let all: Issue[] = [];
    try {
      const j = (await res.json()) as { error?: string; issues?: Array<{ path?: string; code?: string; message?: string }> };
      if (j.error) detail = j.error;
      all = (j.issues ?? []).map((i) => ({ path: i.path ?? "", code: i.code ?? "invalid", message: i.message ?? "" }));
      // A refused document names its fields: the first two say what to fix
      const issues = all.slice(0, 2).map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
      if (issues.length > 0) detail = `${detail} ${issues.join("; ")}`;
    } catch {
      // Text
    }
    throw new ApiError(res.status, detail, all);
  }
  return (await res.json()) as T;
}

export interface SchedulerStatus {
  running: boolean;
  currentJob: { id: string; reason: string; queuedAt: string; onlyAgent?: string } | null;
  queueLength: number;
  nextPollAt: string | null;
  pollIntervalMs: number;
}

export interface Stats {
  mode: string;
  model: string;
  stats: {
    processed: number;
    events: number;
    escalationsOpen: number;
    webhookQueue: number;
    runsTotal: number;
    runsRunning: number;
    runsToday: number;
  };
  scheduler: SchedulerStatus;
  streamSubscribers: number;
}

/** A run as returned by /api/runs (field names as in the store, snake_case). */
/** A wait of a sleeping run (runs.waits) */
export interface WaitRow {
  id: string;
  kind: "timer" | "until" | "event" | "batch";
  state: "open" | "fired" | "cancelled";
  due_at: string;
  deadline: string;
  note: string;
  checks: number;
  last_seen?: string;
  check?: { kind: string; url?: string; run_id?: string };
  /** A wait for a signal: its key */
  key?: string;
  /** A turn waiting for a batch: where its request stands */
  batch?: { provider: string; turn: number; state: "pending" | "submitting" | "submitted" | "ended"; batch_id?: string; submitted_at?: string };
}

export interface RunRow {
  run_id: string;
  ts_start: string;
  ts_end: string | null;
  agent: string;
  skill: string;
  source: string;
  item_id: string;
  subject: string;
  mode: "fast_path" | "agent";
  /** queued, running, waiting_approval, succeeded, failed or cancelled */
  status: string;
  /** Beside a finished run: escalated, skipped, interrupted; null plainly */
  outcome?: string | null;
  /** What a running run does right now; with step "wait", until when it sleeps */
  current?: { step: string; tool?: string; call?: string; until?: string; since: string; batch_id?: string; submitted_at?: string } | null;
  /** The try for this item and agent; null for runs made outside the router */
  attempt?: number | null;
  tool_calls: number;
  detail: string;
  /** How it ended as a code with parameters (since 0.11.9): the sheet says it in the UI's language; absent in older runs */
  detail_line?: RowLine;
  /** Its trigger, agent version, tokens and model; older runs and live rows from the stream lack them */
  trigger?: string;
  agent_version?: number | null;
  tokens_in?: number;
  tokens_out?: number;
  provider?: string;
  model?: string;
  /** The effort its model requests run with, from its snapshot; absent without a model and in older runs */
  effort?: string;
  cost_usd?: number | null;
  /** Someone asked to cancel it (runs.cancel): it stops after its current step */
  cancel_requested?: { at: string; by: string; reason?: string };
  /** Messages waiting for the run's next model request */
  pending_messages?: number;
  /** Number of the run's last event, and the count of its changes of status and current */
  seq?: number;
  rev?: number;
  /** Its number, as people say it: #1042; its model turns; its duration once ended */
  no?: number | null;
  turns?: number;
  duration_ms?: number | null;
  /** Input tokens read from the cache and written to it (from 0.3.24) */
  cache_read?: number;
  cache_write?: number;
  /** Its escalation, and whether a human resolved it */
  escalation_id?: number;
  escalation_resolved?: boolean;
  /** The threads it delegated to with agent.delegate; absent: none */
  thread_count?: number;
}

/** runs.summary: what the runs of a filter add up to */
export interface RunsSummary {
  total: number;
  status: Partial<Record<string, number>>;
  outcome: Partial<Record<string, number>>;
  escalated_share: number | null;
  weeks: Array<{ week: string; runs: number }>;
  cost_usd: { sum: number; mean: number | null; runs: number };
  duration_ms: { mean: number | null; max: number | null; runs: number };
  agents: Array<{ agent: string; runs: number }>;
  sources: number;
  tokens: { sum: number; mean: number | null; runs: number };
  turns: { mean: number | null; runs: number };
  tool_calls: { mean: number | null; runs: number };
  /** The open runs per step they are at: approval and question split waiting_approval; absent from older servers */
  steps?: Partial<Record<string, number>>;
  /** With `buckets`: the runs per day or hour in the zone asked for */
  buckets?: SummaryBucket[];
}

/** Runs of one day (2026-12-09) or hour (2026-12-09T14), as the list's statuses count them */
export interface SummaryBucket {
  at: string;
  runs: number;
  ok: number;
  escalated: number;
  skipped: number;
  failed: number;
  cancelled: number;
  open: number;
}

/** One agent's figures over the last days (system.metrics) */
export interface AgentMetrics {
  agent: string;
  runs: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  cache_hit_rate: number | null;
  /** The input the rate goes over */
  cache_input?: number;
  cost_usd: number;
}

/** An agent's daily budget against what it used today (the day by UTC, as the budget counts) */
export interface BudgetRow {
  agent: string;
  runs_today: number;
  tokens_today: number;
  /** Tokens that turns waiting in batches hold until their answer is booked; they count against the limit too */
  tokens_reserved?: number;
  max_runs_per_day?: number;
  max_tokens_per_day?: number;
}

/** system.metrics: what the overview shows, from one operation */
export interface Metrics {
  since: string;
  days: number;
  tz: string;
  agents: AgentMetrics[];
  cache: { read: number; input: number; hit_rate: number | null };
  today: RunsSummary;
  /** The runs per hour of the last hours, the current one last */
  hours: SummaryBucket[];
  week: RunsSummary;
  /** The days of the month as runs.summary counts them, and the runs schedules will start from now on (planned) */
  month: {
    month: string;
    from: string;
    to: string;
    days: SummaryBucket[];
    planned: Array<{ at: string; runs: number }>;
    /** Self-scheduled runs: what the agents' own schedules will deliver, per day, apart from `planned` */
    planned_self?: Array<{ at: string; runs: number }>;
  };
  budgets: BudgetRow[];
  /** Runs per agent in each of the last twelve ISO weeks, oldest first (keys like 2026-W50) */
  weeks?: { keys: string[]; agents: Array<{ agent: string; runs: number[] }> };
}

/** Runs of a window as runs.summary counts them, and the runs open now (system.graph) */
export interface GraphCounts {
  runs: number;
  ok: number;
  escalated: number;
  skipped: number;
  failed: number;
  cancelled: number;
  open: number;
}
export interface GraphNow {
  running: number;
  waiting_approval: number;
  waiting: number;
  queued: number;
}

/** system.graph: the process as a graph, sources → triggers → agents → what they use */
export interface Graph {
  hours: number;
  since: string;
  at: string;
  agent: string | null;
  capped: boolean;
  sources: Array<{
    id: string;
    name: string;
    kind: string | null;
    enabled: boolean;
    state: "ready" | "off" | "error" | "missing";
    problem?: string;
    last_fetch: { at: string; ok: boolean; items: number; error?: string } | null;
    last_item_at: string | null;
    items: number;
    duplicates: number;
  }>;
  triggers: Array<{
    id: string;
    agent: string;
    trigger: string;
    source: string;
    enabled: boolean;
    path: "fast_path" | "model";
    fast_path: string | null;
    model: { name?: string; effort?: string } | null;
    restricted: string | null;
    description: string | null;
    text: string;
    runs: GraphCounts;
    now: GraphNow;
  }>;
  agents: Array<{
    id: string;
    name: string;
    description: string;
    state: "active" | "off" | "paused" | "restricted";
    enabled: boolean;
    paused: string | null;
    restricted: string | null;
    model: { provider: string | null; name: string; effort: string | null } | null;
    budget: { runs_today: number; tokens_today: number; max_runs_per_day?: number; max_tokens_per_day?: number } | null;
    runs: GraphCounts;
    now: GraphNow;
  }>;
  uses: Array<{
    id: string;
    kind: "tools" | "mcp" | "memory" | "skill" | "notion" | "vault";
    name: string;
    state: "ok" | "off" | "missing" | "error";
    reason?: string;
    problem?: string;
    tools?: string[];
    runs?: number;
    running?: number;
  }>;
  edges: Array<{ from: string; to: string; runs?: number; live: number; access?: "read" | "write"; narrowed_from?: "write"; tools?: string[] }>;
  live: Array<{
    run_id: string;
    no: number | null;
    agent: string;
    trigger: string;
    source: string;
    subject: string;
    status: string;
    step: "model" | "tool" | "approval" | "question" | "wait" | "batch" | null;
    tool: string | null;
    since: string | null;
    until: string | null;
    ts_start: string;
  }>;
  live_total: number;
}

/** One trigger on a schedule in a month (agents.month, for the month calendar of the agent's triggers) */
export interface TriggerMonth {
  trigger: string;
  source: string;
  schedule: string;
  timezone: string;
  /** Runs it started in the month, per day, and the newest 200 of them (newest first) */
  ran: number;
  days: SummaryBucket[];
  /** `step` while a run is open (runs.list's step): a question and a batch wait apart from an approval and a sleep */
  runs: Array<{ run_id: string; no: number | null; ts_start: string; status: string; outcome: string | null; step?: string }>;
  more_runs?: boolean;
  /** Runs its schedule will still start in the month, per day, and the soonest 200 times */
  planned: number;
  planned_days: Array<{ at: string; runs: number }>;
  next: string[];
  /** More than 2000 times of the schedule fell in the month; `planned` counts those 2000 */
  planned_capped?: boolean;
  /** Why the schedule starts no runs of it */
  idle?: "agent_off" | "trigger_off" | "source_off" | "earlier_trigger" | "no_match";
  /** Self-scheduled runs: what the trigger's own schedules will deliver in the month, per day, and the soonest 200 times */
  planned_self?: number;
  planned_self_days?: Array<{ at: string; runs: number }>;
  next_self?: string[];
  planned_self_capped?: boolean;
}

/** A schedule an agent made in a run with schedule.create (self-scheduled runs; schedules.list) */
export interface SelfSchedule {
  id: string;
  agent: string;
  /** The run that made it, its number and its trigger */
  run_id: string;
  run_no: number | null;
  trigger: string;
  kind: "cron" | "at";
  cron?: string;
  tz: string;
  at?: string;
  task: string;
  note?: string;
  until?: string;
  max_runs?: number;
  /** Minutes it starts later than its expression says (0 to 4), so not all start on the full or half hour */
  offset_min: number;
  ends_at: string;
  next_at: string | null;
  /** Runs it started, occurrences it gave into the run that made it, occurrences it skipped */
  runs: number;
  messages: number;
  skipped: number;
  last_skip?: { at: string; reason: string };
  state: "active" | "ended";
  end_reason?: string;
  ended_at?: string;
  created_at: string;
}

export interface AgentMonth {
  agent: string;
  month: string;
  tz: string;
  from: string;
  to: string;
  triggers: TriggerMonth[];
}

/** The filter and order of a list of runs (runs.list, runs.summary) */
export interface RunQuery {
  status?: string;
  outcome?: string;
  since?: string;
  until?: string;
  agent?: string;
  /** With agent: one of its triggers, by its id (a sentence's filter may name one) */
  trigger?: string;
  /** A skill bundle the run's agent binds (a sentence's filter may name it) */
  skill?: string;
  tool?: string;
  /** The step an open run is at (current.step): approval or question tell apart those in waiting_approval */
  step?: "model" | "tool" | "approval" | "wait" | "question" | "batch";
  sort?: "start" | "cost" | "duration";
  direction?: "asc" | "desc";
  limit?: number;
  cursor?: string;
  /** runs.summary: per day or hour of the start, in a time zone */
  buckets?: "day" | "hour";
  tz?: string;
}

/** One page of runs.export: the run, then its events with their data, blacked out and cut */
export interface RunExportPage {
  format: string;
  run: RunRow;
  agent: { name: string; version: number | null };
  events: Array<{ seq: number; ts: string; type: string; thread_id: string; data: unknown }>;
  last_seq: number;
  more: boolean;
}

export interface SourceInfo {
  name: string;
  kind: string;
  /** Its group in the tenant */
  group?: string;
  description: string;
  enabled: boolean;
  params?: Record<string, unknown>;
  /** Why the source could not be built, e.g. a missing environment variable */
  error?: string;
  /** A source of kind smtp: its address (null while no domain is known) */
  address?: string | null;
  /** A source of kind mailverse: where Mailverse posts, its path and with ERGANDO_PUBLIC_URL the whole address */
  endpoint?: { path: string; url: string | null };
  /** The last fetch of a pass; null before the first, and for a webhook */
  fetch?: SourceFetch | null;
  /** When its newest item arrived */
  last_item_at?: string | null;
  /** sources.get only: where it stands (a mailbox's mark, a schedule's position) */
  mark?: SourceMark | null;
  /** sources.get only, an IMAP mailbox: how it learns of new mail; null for other sources and while it is off */
  watch?: SourceWatch | null;
  /** An IMAP mailbox whose passes the server refused to sign in (0.11.7); absent while their last sign-in went through */
  sign_in?: SourceSignIn;
  /** sources.get only: what came in today in the browser's time zone */
  today?: { since: string; tz: string; items: number; duplicates: number };
  created_at?: string;
  updated_at?: string;
}

/**
 * The passes of an IMAP mailbox after the server refused their sign-in: how many times in a row, the first
 * and the last refusal, why in the server's words, and when they sign in again (null: with the next pass)
 */
export interface SourceSignIn {
  refused: number;
  since: string;
  last_at: string;
  error: string;
  retry_at: string | null;
}

/** The last fetch of a source: when, whether it went through, what the last good one brought */
export interface SourceFetch {
  at: string;
  ok: boolean;
  /** collect: the source itself failed (error says why); store: Ergando's database (details in the server log) */
  stage?: "collect" | "store";
  error?: string;
  ok_at?: string;
  items: number;
  fresh?: number;
  duplicates?: number;
  ms: number;
}

/** Where a source stands (sources.get) */
/**
 * How an IMAP mailbox learns of new mail: waiting in IMAP IDLE (a new mail wakes a pass within seconds), or
 * polling with the interval, and why: off (idle: false), stopped (no daemon waits), connecting, failed (error,
 * next attempt at retry_at), auth_failed (the server refused the sign-in three times: error, no attempt of its own
 * until the source or its credentials change or a pass signs in), unsupported (the server offers no IDLE)
 */
export interface SourceWatch {
  mode: "idle" | "polling";
  since: string;
  reason?: "off" | "stopped" | "connecting" | "failed" | "auth_failed" | "unsupported";
  error?: string;
  retry_at?: string;
}

export type SourceMark =
  | { kind: "mailbox"; folder: string; uidvalidity: number; last_uid: number; started_at: string; checked_at: string | null; backfill?: { since: string; after: number; upto: number }; uidnext?: number; modseq?: string }
  | { kind: "schedule"; position: string; next: string | null; timezone: string }
  /** A Notion data source: the pages in its filter at the last look, delivered and waiting */
  | { kind: "notion"; data_source: string; in_filter: number; delivered: number; waiting: number; checked_at: string };

/** One arrival of a source and what became of it (sources.items) */
export interface SourceItem {
  item_id: string;
  at: string;
  received_at: string;
  kind: string;
  subject: string;
  from: string;
  folder: string;
  attachments: number;
  /** A mail over SMTP or Mailverse: its sender check */
  sender_auth?: SenderAuth;
  duplicate: boolean;
  outcome: "run" | "no_run" | "pending" | "duplicate";
  runs: Array<{ agent: string; trigger: string; run_id: string; no: number | null; status: string; outcome: string | null; step?: string; joined?: boolean }>;
}

/**
 * A mail's sender check: SPF, DKIM, DMARC and ARC as Ergando (smtp) or Mailverse found them; the
 * whole is DMARC's verdict
 */
export interface SenderAuth {
  result: "pass" | "fail" | "none";
  spf: string;
  dkim: string;
  dmarc: string;
  arc: string;
  by: "ergando" | "mailverse";
}

/** One step of a source's test with its duration and what it found (sources.test) */
export interface SourceTestStep {
  step: "connect" | "folder" | "new" | "schedule" | "queue" | "ready" | "listen" | "access";
  ok: boolean;
  ms: number;
  error?: string;
  folder?: string;
  exists?: number;
  uidvalidity?: number;
  uidnext?: number;
  new_items?: number | null;
  mark?: { uidvalidity: number; last_uid: number } | null;
  start?: "now" | "all";
  reset?: boolean;
  next?: string | null;
  missed?: number;
  waiting?: number;
  path?: string;
  /** A mailverse source: the whole address, with ERGANDO_PUBLIC_URL */
  url?: string | null;
  /** An smtp source (step listen): its address and how the receiver listens */
  address?: string | null;
  port?: number;
  hostname?: string;
  starttls?: boolean;
  max_bytes?: number;
  /** An IMAP mailbox (step connect): whether the server offers IDLE and CONDSTORE */
  idle?: boolean;
  condstore?: boolean;
  /** Notion: the integration's name, the data source with its title and properties, the pages in the filter */
  bot?: string;
  data_source?: string;
  title?: string;
  properties?: number;
  matching?: number;
  complete?: boolean;
}

/** What sources.test answers */
export interface SourceTest {
  ok: boolean;
  enabled: boolean;
  error?: string;
  ms?: number;
  steps?: SourceTestStep[];
  new_items?: number | null;
  folder?: string;
  uidvalidity?: number;
}

export interface AgentInfo {
  name: string;
  /** Its group in the tenant */
  group?: string;
  /** Current version; every change adds one */
  version: number;
  description: string;
  model: string | null;
  /** The model provider; null means the default one from the environment */
  provider: string | null;
  /** The thinking effort; null means the provider's default (since 0.6.x) */
  effort?: string | null;
  tools: string[];
  policy: { forward_recipients?: string[]; allowed_paths?: string[]; notion_targets?: string[] };
  enabled: boolean;
  pausedReason: string | null;
  /** Locked for this agent (projects without AI, VS-NfD): the reason */
  restricted: string | null;
  budget: { max_runs_per_day?: number; max_tokens_per_day?: number } | null;
  usageToday: { runs: number; tokens: number };
  skills: string[];
  triggers: Array<{ id: string; source: string; description: string | null; enabled: boolean; fastPath: boolean }>;
  file: string;
  /** Only in the trash: when the agent went there */
  archived_at?: string;
  /** Only in the trash: who moved it there, when known */
  archived_by?: SaveOrigin;
  /** Only in the trash: how many runs it had in all */
  runs?: number;
}

/**
 * Who saved a version or moved an agent to the trash: the door and, through the API, the token — kept apart
 * (`token`); entries of older versions hold it as German text (`who`: "Start-Token", `Token „n8n“`)
 */
export interface SaveOrigin {
  via: "rest" | "mcp" | "ui" | "cli" | "seed" | "library" | "assistant";
  /** Since 0.8.6 a client token with full rights says so */
  token?: { kind: "start" } | { kind: "client"; name: string; rights?: "full" };
  who?: string;
  /** Through a skills library's sync: the library, its entry and the entry's version */
  library?: { name: string; entry: string; version: string | null };
}

/** An agent's document as the registry keeps it (agents.get, agents.versions). */
export interface AgentSpec {
  name: string;
  description: string;
  instruction?: string;
  tools: string[];
  model?: { provider?: string; name?: string; effort?: string; thinking?: string; display?: string; max_tokens?: number };
  policy?: {
    forward_recipients?: string[];
    allowed_paths?: string[];
    /** Where notion.* may read and write: item and names of Notion sources; absent: item */
    notion_targets?: string[];
    max_turns?: number;
    max_tokens?: number;
    network?: string;
    max_parallel?: number;
    approval?: string[];
    approvers?: string[];
    /** Waits: the longest sleep, hosts a watcher may ask, the shortest time between checks */
    max_wait?: string;
    watch_hosts?: string[];
    min_check_interval?: string;
    /** Self-scheduled runs: open schedules the agent may hold, the shortest time between two occurrences, the longest life of one */
    max_schedules?: number;
    min_schedule_interval?: string;
    max_schedule_age?: string;
    /** The network allowlist: the hosts the sandbox reaches through the egress proxy, api.example.com or *.example.com */
    allow_hosts?: string[];
    /** Delegation within a run: agents whose role a thread may borrow, threads at once (1–8), threads per run (1–50) */
    delegate_to?: string[];
    max_threads?: number;
    max_delegations?: number;
  };
  skills?: string[];
  /** Vaults whose entries of kind environment_variable the sandbox gets as placeholders; the first vault wins a name */
  vaults?: string[];
  /** Memory stores the agent binds: to read, or to read and write */
  memory?: Array<{ store: string; access?: "read" | "write" }>;
  /**
   * The agent's sandbox: its limits, idle stop and scope; an image of its own the sandbox's Docker has. Where
   * it runs: the runners it may use (none: any), what a runner must have, and how one is chosen among them
   */
  sandbox?: {
    image?: string;
    cpus?: number;
    memory?: string;
    idle_stop?: string;
    scope?: "agent" | "run";
    runners?: string[];
    requires?: RunnerRequires;
    strategy?: RunnerStrategy;
  };
  triggers: Array<{
    id: string;
    source: string;
    description?: string;
    enabled?: boolean;
    match?: Record<string, unknown>;
    task?: string;
    fast_path?: { action: string; params?: Record<string, unknown> };
    model?: Record<string, unknown>;
    tools?: string[];
    policy?: Record<string, unknown>;
    /** An item of a conversation with an open run: a run of its own, or into that run */
    delivery?: "new_run" | "join_running";
    /** Webhook sources: where in the posted JSON the conversation's key is, e.g. order.id */
    delivery_key?: string;
    /** While a run of the trigger is open: queue another, or skip the item */
    overlap?: "queue" | "skip";
    /** No hurry: the runs' model turns go through batches at half the price */
    batch?: boolean;
    /** Where its runs' sandbox may run: only narrower than the agent */
    sandbox?: { runners?: string[]; requires?: RunnerRequires };
  }>;
  budget?: { max_runs_per_day?: number; max_tokens_per_day?: number };
  enabled?: boolean;
  paused_reason?: string;
  restricted?: { reason: string };
}

/** One immutable state of an agent. */
export interface AgentVersion {
  name: string;
  version: number;
  spec: AgentSpec;
  created_at: string;
  /** Who saved it; absent for versions saved by older releases */
  by?: SaveOrigin;
  /** How many runs worked with it */
  runs?: number;
}

/** The first call of a two-step delete: what would happen, and the token for the second call. */
export interface DeletePreview {
  done: false;
  preview: Record<string, unknown>;
  confirm_token: string;
  hint: string;
}



export interface Escalation {
  id: number;
  ts: string;
  skill: string;
  subject: string;
  reason: string;
  /** Its run, agent and number (absent for older escalations) */
  run_id?: string;
  agent?: string;
  run_no?: number | null;
  resolved?: 0 | 1;
  resolved_at?: string;
  resolved_by?: string;
  note?: string;
}

/** One row of a run's activity: the view of its events */
/** A run with its latest rows, as runs.get answers */
export interface RunDetail {
  run: RunRow;
  events: EventRow[];
  last_seq?: number;
  /** Older rows exist than those shown */
  more_before?: boolean;
  /** Its threads in the order they began; absent from older servers */
  threads?: ThreadRow[];
}

/** A thread of a run: a subtask it delegated with agent.delegate, with its figures */
export interface ThreadRow {
  /** t1, t2, … */
  id: string;
  /** The agent.delegate call that began it */
  call_id: string;
  title: string | null;
  /** The agent whose role it borrows; null with mode inline (the role the call wrote) */
  agent: string | null;
  mode: "agent" | "inline";
  status: "running" | "succeeded" | "failed" | "escalated" | "cancelled";
  turns: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  /** null once a turn's cost was unknown */
  cost_usd: number | null;
  started_at: string;
  ended_at: string | null;
}

/** One page of runs.events: the rows of the events after `after`, of one thread with `thread` */
export interface RunEventsPage {
  run_id: string;
  status: string;
  rev: number;
  events: EventRow[];
  last_seq: number;
  more: boolean;
}

export interface EventRow {
  seq?: number;
  ts: string;
  thread_id?: string;
  type?: string;
  tool: string;
  status: string;
  detail: string;
  /** Arguments of a tool call, as the model or the fast path passed them */
  args?: Record<string, unknown>;
  simulated?: boolean;
  /** A call the policy refused, and one a human denied */
  policy?: boolean;
  denied?: boolean;
  /** A model turn's number (since 0.4.6) */
  turn?: number;
  /** A tool call's class: none changes nothing outside; absent in older runs */
  delivery?: ToolClass;
  /** A human's text for the run's model: the input with a decision, the answer to a question */
  input?: string;
  /** The choice a human made, answering a question with choices */
  choice?: string;
  /** The row's words as a code with parameters (since 0.11.7): the UI says them in its language (row-lines.ts) */
  line?: RowLine;
}

/** What a tool call is: changes nothing outside, may run again, or never runs twice */
export type ToolClass = "none" | "idempotent" | "at_most_once";

/** A model provider as providers.list returns it; the default from the environment has the name "". */
export interface ProviderRow {
  name: string;
  kind: string;
  base_url: string;
  ready: boolean;
  /** Whether triggers on it may go without hurry */
  batch?: boolean;
  error?: string;
  fallback?: string;
  spec?: { prices?: Record<string, unknown> };
}

/** A source document as sources.create and sources.update take it. */
export interface SourceDoc {
  name: string;
  kind: string;
  enabled?: boolean;
  params?: Record<string, unknown>;
}

/** One skill bundle with its files (skills.get). */
export interface BundleDetail {
  name: string;
  version: number;
  manifest: { name: string; description: string; "allowed-tools"?: string[]; license?: string };
  body: string;
  files: Array<{ path: string; size: number }>;
  size: number;
  created_at: string;
  updated_at: string;
  /** Made by a skills library; null for a bundle uploaded by hand */
  origin?: BundleOrigin | null;
}

/** Where a bundle comes from when a skills library made it, its withdrawal said in the caller's language */
export interface BundleOrigin {
  library: string;
  kind: string;
  entry: string;
  version: string | null;
  url?: string;
  released: boolean;
  withdrawn: { at: string; reason: string } | null;
}

/** What became of an entry of a library in its last sync */
export type LibraryAction = "created" | "updated" | "unchanged" | "released" | "withdrawn" | "skipped" | "issue";

export interface LibraryEntry {
  entry: string;
  name: string;
  url?: string;
  status: string | null;
  released: boolean;
  version: string | null;
  action: LibraryAction;
  bundle_version?: number;
  issue?: string;
}

export interface LibrarySync {
  at: string;
  ms: number;
  ok: boolean;
  error?: string;
  counts: Record<LibraryAction, number>;
  entries: LibraryEntry[];
  gone: string[];
  complete: boolean;
}

/** A skills library (libraries.list) */
export interface LibraryRow {
  name: string;
  kind: string;
  enabled: boolean;
  interval: string;
  database: string;
  last_sync: { at: string; ok: boolean; ms: number; counts: Record<LibraryAction, number>; error?: string } | null;
  next_sync: string | null;
  bundles: number;
  withdrawn: number;
  created_at: string;
  updated_at: string;
}

/** libraries.get: the row, its document, its last sync with each entry and the bundles it made */
export interface LibraryDetail extends LibraryRow {
  spec: { name: string; kind: string; enabled: boolean; interval: string; params: Record<string, unknown> };
  by?: SaveOrigin;
  sync: LibrarySync | null;
  skills: Array<{ name: string; version: number; origin: BundleOrigin | null }>;
}

/** A library's document as the form sends it (libraries.create, libraries.update): the token only as a reference */
export interface LibraryDoc {
  name: string;
  kind: "notion";
  enabled: boolean;
  interval?: string;
  params: { token: string; database: string; released?: string; properties?: Partial<Record<LibraryProperty, string>> };
}

/** The property names of a Notion library, with Notion's defaults (src/library/schema.ts) */
export type LibraryProperty = "name" | "description" | "status" | "version" | "allowed_tools" | "files";

/** libraries.delete without a token: the bundles the library made, which stay */
export interface LibraryDeletePreview extends DeletePreview {
  preview: { library: string; kind: string; skills: string[]; effect: string };
}

/** Whether a bundle's allowed-tools lie within the tools of every agent using it, per agent what it lacks (skills.get) */
export interface BundleNarrowing {
  ok: boolean;
  agents: Array<{ agent: string; ok: boolean; missing: string[] }>;
}

/** The checks of an upload, in the order the upload's "Checked before saving" panel lists them */
export type BundleCheckName = "archive" | "manifest" | "size" | "narrowing";

/** skills.validate: what an upload would say and do, without saving */
export interface BundleCheck {
  valid: boolean;
  /** Each naming its check */
  issues: Array<Issue & { check: BundleCheckName }>;
  issues_total?: number;
  /** A check after a failed one is skipped */
  checks: Array<{ check: BundleCheckName; status: "ok" | "failed" | "skipped" }>;
  /** The bundle it is meant for */
  name: string | null;
  description?: string;
  allowed_tools?: string[] | null;
  files: number | null;
  size: number | null;
  max_size: number;
  narrowing?: BundleNarrowing;
  current_version: number | null;
  changed: boolean | null;
  /** The version saving would make */
  next_version: number | null;
  /** Against the current version */
  changes?: {
    added: Array<{ path: string; size: number }>;
    removed: Array<{ path: string; size: number }>;
    changed: Array<{ path: string; size: number; before: number }>;
    unchanged: number;
    allowed_tools?: { added: string[]; removed: string[] };
  };
}

/** One model of a provider (models.list); capabilities come from the Anthropic Models API where it exists. */
export interface ModelRow {
  id: string;
  name?: string;
  maxTokens?: number;
  capabilities?: { adaptiveThinking?: boolean; effortLevels?: string[]; thinkingOff?: string | null };
}

/** A tool an agent can be given (tools.list); a tool of an external MCP server names its server */
export interface ToolRow {
  name: string;
  description: string;
  mcp?: { server: string; original: string; class: McpToolClass };
}

// ---------- External MCP servers ----------

/** How often a tool of an external MCP server may run: read only, again, or never twice (like a sent mail) */
export type McpToolClass = "none" | "idempotent" | "at_most_once";
export const MCP_TOOL_CLASSES: readonly McpToolClass[] = ["none", "idempotent", "at_most_once"];

/** How Ergando signs in at a server: references only */
export type McpAuthDoc =
  | { type: "none" }
  | { type: "bearer"; bearer: string }
  | { type: "oauth"; credential: string; scope?: string; client_id?: string; client_secret_ref?: string; iss_optional?: boolean };

/** The state of an OAuth login, never a token */
export interface McpLogin {
  state: "ok" | "needs_login" | "refresh_failed" | "wrong_key";
  entry: string;
  issuer?: string;
  scope?: string;
  expires_at?: string;
  registration?: "cimd" | "dcr" | "manual";
  logged_in_at?: string;
  refreshed_at?: string;
  error?: string;
  problem?: "other_type" | "other_server";
}

export interface McpServerRow {
  /** Its group in the tenant */
  group?: string;
  name: string;
  description?: string;
  url: string;
  auth: McpAuthDoc;
  enabled: boolean;
  timeout_s: number;
  pinned: null | { at: string; by: string; tools: number; protocol_version?: string; server_info?: { name: string; version: string; title?: string }; skipped?: number };
  login?: McpLogin;
  /** How the last sign-in through a one-time link ended: a failure with its problem and detail */
  last_login?: McpLoginOutcome;
  used_by: string[];
  updated_at: string;
  updated_by: string;
  rev: number;
}

export interface McpLoginOutcome {
  at: string;
  ok: boolean;
  problem?: "state" | "unknown" | "denied" | "iss" | "code" | "changed" | "exchange" | "entry";
  detail?: string;
}

/** mcp_servers.delete without a token: who uses its tools now, and the login entry archived with it */
export interface McpDeletePreview extends DeletePreview {
  preview: { name: string; url: string; tools: number; used_by: Array<{ agent: string; tools: string[] }>; archives_entry?: string };
}

/** A tool as a test or the pinned list shows it */
export interface McpToolView {
  name: string;
  original: string;
  title?: string;
  description: string;
  description_cut?: boolean;
  schema_cut?: boolean;
  class: McpToolClass;
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  input_schema: Record<string, unknown>;
}

export interface McpSkipped {
  original: string;
  reason: "limit" | "name" | "schema" | "schema_size" | "duplicate";
}

export interface McpServerDetail {
  server: McpServerRow;
  tools: Array<McpToolView & { tool: string }>;
  skipped: McpSkipped[];
  classes: Record<string, McpToolClass>;
  used_by: Array<{ agent: string; tools: string[] }>;
}

export interface McpDiff {
  added: string[];
  changed: string[];
  removed: string[];
}

export type McpTestResult = (
  | {
      ok: true;
      duration_ms: number;
      tools: McpToolView[];
      skipped: McpSkipped[];
      diff: McpDiff;
      live_hash: string;
      more?: true;
      protocol_version?: string;
      server_info?: { name: string; version: string; title?: string };
    }
  | { ok: false; duration_ms: number; error: string; transport?: "sse" }
) & {
  login?: McpLogin;
  pinned: boolean;
  /** OAuth: whether its authorization server announces iss; `note` when a sign-in without it would fail */
  authorization_server?: { issuer: string; iss_supported: boolean; iss_optional: boolean; note?: string };
};

/** What a new server or a change sends */
export interface McpServerInput {
  name?: string;
  description?: string;
  url?: string;
  auth?: McpAuthDoc["type"];
  bearer?: string;
  scope?: string;
  client_id?: string;
  client_secret_ref?: string;
  /** OAuth: a login takes an answer of the authorization server without iss (RFC 9207) */
  iss_optional?: boolean;
  enabled?: boolean;
  timeout?: number;
  classes?: Record<string, McpToolClass | null>;
  expected_rev?: number;
  /** mcp_servers.create: the group the server goes into */
  group?: string;
}

/** A skill bundle (skills.list). */
export interface BundleRow {
  name: string;
  version: number;
  description: string;
  allowed_tools: string[] | null;
  used_by: string[];
  /** How many files the current version holds, and their bytes */
  files?: number;
  size?: number;
  /** Made by a skills library; null for a bundle uploaded by hand */
  origin?: BundleOrigin | null;
}

/** A problem with a document: where, what kind, and the server's words. */
export interface Issue {
  path: string;
  code: string;
  message: string;
}

/** agents.validate: what saving would say, without saving. */
export interface ValidateResult {
  valid: boolean;
  issues: Issue[];
  issues_total?: number;
  current_version: number | null;
  changed: boolean | null;
  /** The version saving would make */
  next_version?: number;
  /** An agent of this name lies in the trash; creating continues its versions */
  in_trash?: boolean;
  /** What saving allows but will not work as the author likely means it, in the caller's language */
  notes?: ValidateNote[];
}

/** A note of agents.validate on a valid document: a hint, not an error */
export interface ValidateNote {
  code: string;
  path: string;
  message: string;
}

/** An API token per client, never the token itself. */
/** What an outgoing webhook can be told of */
export const WEBHOOK_EVENTS = ["run.finished", "run.failed", "run.escalated", "run.waiting_approval"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

// ---------- Vault ----------

/** How the master key fits the vault */
export interface MasterKeyState {
  state: "ok" | "unused" | "missing" | "wrong";
  /** Whether ERGANDO_MASTER_KEY is set: without it, no value can be set */
  configured: boolean;
  sealed_with?: string;
  /** With state missing or wrong: every other key values are sealed under, with how many (0.5.4) */
  foreign_keys?: Array<{ key: string; entries: number }>;
}

export interface VaultRow {
  /** Its group in the tenant */
  group?: string;
  name: string;
  description?: string;
  created_at: string;
  created_by: string;
  archived_at?: string;
  archived_by?: string;
  entries: number;
  set: number;
}

export type CredentialType = "static_bearer" | "secret" | "environment_variable";

/** Where the egress proxy puts an environment_variable's value in: headers, bodies, or both */
export interface InjectionLocation {
  header: boolean;
  body: boolean;
}

/** The fields of an entry of kind environment_variable */
export interface EnvFields {
  secret_name: string;
  allowed_hosts: string[];
  injection_location: InjectionLocation;
}

/** An entry of a vault: never its value */
export interface CredentialRow {
  vault: string;
  name: string;
  ref: string;
  type: CredentialType | "mcp_oauth";
  description?: string;
  /** environment_variable: the variable a sandbox sees, its placeholder (no secret), the hosts and where the value goes in */
  secret_name?: string;
  placeholder?: string;
  allowed_hosts?: string[];
  injection_location?: InjectionLocation;
  set: boolean;
  wrong_key?: true;
  created_at: string;
  set_at?: string;
  set_by?: string;
  archived_at?: string;
  archived_by?: string;
  /** `source:<name>`, `provider:<name>` and (environment_variable) `agent:<name>` */
  used_in: string[];
  /** mcp_oauth: the login it holds, never a token */
  oauth?: {
    server: string;
    state: McpLogin["state"];
    issuer?: string;
    scope?: string;
    expires_at?: string;
    registration?: McpLogin["registration"];
    logged_in_at?: string;
    refreshed_at?: string;
    error?: string;
  };
}

/** A vault reference `${vault:<vault>/<entry>}` taken apart, or null */
export function vaultRefOf(value: unknown): { vault: string; name: string } | null {
  const m = typeof value === "string" ? /^\$\{vault:([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*)\}$/.exec(value) : null;
  return m ? { vault: m[1]!, name: m[2]! } : null;
}

/** Any reference a secret field may hold (vault or environment variable) */
export function isSecretRef(value: unknown): boolean {
  return typeof value === "string" && (vaultRefOf(value) !== null || /^\$\{env:[A-Z][A-Z0-9_]*\}$/.test(value));
}

// ---------- Memory ----------

/** Who wrote a version; a person going back names the version it came from (revert_of) */
export type MemoryOrigin = { kind: "run"; run: string; agent: string } | { kind: "api"; via: "rest" | "mcp" | "ui" | "assistant"; who: string; revert_of?: number };

/** A version whose content was replaced by a marker: why, by whom, through which door, when */
export interface MemoryRedaction {
  reason: string;
  who: string;
  via: "rest" | "mcp" | "ui" | "assistant";
  at: string;
}

/** How much history a store keeps: the newest `keep` versions whole, nothing older than `days` */
export interface MemoryRetention {
  keep: number;
  days: number;
}

export interface MemoryStoreRow {
  /** Its group in the tenant */
  group?: string;
  name: string;
  description: string;
  created_at: string;
  created_by: string;
  updated_at?: string;
  files: number;
  bytes: number;
  last_write_at?: string;
  /** The agents that bind it; narrowed_to when its access list lets one less than it binds */
  bound_by: Array<{ agent: string; access: "read" | "write"; narrowed_to?: "read" | "none" }>;
  /** Who may bind it, and at most how; absent: every agent */
  access?: Record<string, "read" | "write">;
  retention: MemoryRetention;
  /** The retention is the default one */
  retention_default?: true;
  /** When its history was last thinned */
  compacted_at?: string;
}

export interface MemoryFileRow {
  store: string;
  path: string;
  version: number;
  size: number;
  sha256: string;
  updated_at: string;
  by: MemoryOrigin;
  run_no?: number;
  /** The current version is redacted: the file holds the marker */
  redacted?: MemoryRedaction;
}

export interface MemoryVersionRow {
  version: number;
  size: number;
  sha256: string;
  at: string;
  by: MemoryOrigin;
  deleted?: true;
  run_no?: number;
  /** Its content was replaced by a marker; hash and size are the original's */
  redacted?: MemoryRedaction;
}

export interface MemoryConflictRow {
  id: string;
  store: string;
  path: string;
  base_version: number;
  current_version: number;
  size: number;
  deleted?: true;
  at: string;
  by: MemoryOrigin;
  resolved_at?: string;
  resolved_by?: string;
  taken_version?: number;
  run_no?: number;
  /** Why it is kept, when not because another writer came in between (0.5.4): the right to write went, the
   * version the run's file was based on is unknown, a file stands where the memory has a folder (or so), or the
   * version it changed was redacted */
  cause?: "revoked" | "unmatched" | "clash" | "redacted";
  /** It held the content of a version redacted since: it holds the marker and can only be discarded */
  redacted?: MemoryRedaction;
}

/** The first step of memory.redact: what the redaction touches */
export interface MemoryRedactPreview extends DeletePreview {
  preview: {
    path: string;
    version: number;
    current: boolean;
    reason: string;
    runs: string[];
    runs_total: number;
    conflicts: number;
    same_content: number[];
    /** The assistant's conversations and the webhook deliveries of these runs it would change */
    conversations: number;
    deliveries: number;
    /** How many strings were named in `also` */
    also?: number;
    effect: string;
  };
}

/** What memory.redact changed: deliveries, conversations, and runs left for the background */
export interface MemoryRedactResult {
  done: true;
  already: boolean;
  version: MemoryVersionRow;
  current?: boolean;
  conflicts?: number;
  runs?: number;
  events?: number;
  deliveries?: number;
  conversations?: number;
  pending_runs?: number;
}

/** What memory.compact removed, or would remove in a dry run */
export interface MemoryCompactResult {
  store: string;
  retention: MemoryRetention;
  dry_run: boolean;
  versions: Array<{ path: string; versions: number[] }>;
  files: Array<{ path: string; versions: number }>;
  conflicts: number;
  total_versions: number;
  truncated?: true;
}

/** An outgoing webhook as webhooks.list shows it: never its secret */
export interface WebhookRow {
  id: string;
  url: string;
  events: WebhookEvent[];
  /** Empty: every agent */
  agents: string[];
  description: string;
  secret_prefix: string;
  created_at: string;
  /** The newest delivery, for the dot in the list */
  last_delivery?: { state: string; at: string; status: number | null };
}

/** One delivery with its tries (webhooks.deliveries) */
export interface DeliveryRow {
  id: string;
  webhook_id: string;
  event: WebhookEvent | "ping";
  run_id: string | null;
  agent: string | null;
  state: "pending" | "delivered" | "failed" | "cancelled";
  created_at: string;
  next_at: string;
  delivered_at: string | null;
  attempts: Array<{ at: string; status: number | null; error?: string; ms: number }>;
}

export interface TokenRow {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  /** Through which door it was last used */
  last_used_via?: "rest" | "mcp" | "ui" | null;
  revoked_at: string | null;
  /** A token made here, or a client connected with OAuth (claude.ai, Claude Code) */
  kind?: "token" | "oauth";
  /** OAuth: the host the client is known by; checked when it describes itself at that host (CIMD) */
  client_host?: string;
  client_verified?: boolean;
  /** OAuth: when the access ends unless the client renews it */
  expires_at?: string;
  /** What it may do (0.8.6): standard rights, or full rights like the start token (except managing tokens and rekey) */
  scope?: { rights: TokenRights; groups?: string[] };
}

/** The rights of a token or an OAuth access */
export type TokenRights = "standard" | "full";

/** What an item of a dry run cost and took, as a real run would book it */
export interface DryFigures {
  turns: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  /** US dollars; 0 without a model, null when a price or the usage was missing */
  cost_usd: number | null;
  duration_ms: number;
  provider?: string;
  model?: string;
}

/** What agents.dryrun answers: per item the trigger that took it and what the agent did or would do. */
export interface DryRun {
  agent: string;
  version: number;
  items: Array<{
    item: { id: string; source: string; subject: string; from: string; folder: string; received_at?: string };
    trigger: string | null;
    mode?: "fast_path" | "agent";
    status?: string;
    /** thread_id only for a row of a thread the run delegated to */
    events: Array<{ tool: string; status: string; detail: string; simulated?: boolean; turn?: number; thread_id?: string; line?: RowLine }>;
    /** Absent when no trigger took the item */
    figures?: DryFigures;
  }>;
  skipped: Array<{ source: string; reason: string }>;
  /** When the oldest item a trigger took arrived: agents.backfill with it hands the items shown to the agent */
  since?: string;
  /** The items together; the duration is the whole dry run's */
  totals?: DryFigures & { items: number };
  /** It took the task and files given instead of the inbox */
  input?: boolean;
}

/** A task and files for a dry run (its "With what?" choice), as a manual run takes them */
export interface DryInput {
  text: string;
  files: RunFile[];
}

/** The body of agents.dryrun with a task and files */
function dryBody(input: DryInput | undefined): Record<string, unknown> {
  if (!input) return {};
  return {
    text: input.text,
    ...(input.files.length > 0 ? { files: Object.fromEntries(input.files.map((f) => [f.name, { base64: f.base64, ...(f.type ? { content_type: f.type } : {}) }])) } : {}),
  };
}

/** A file for a manual run, read in the browser: the content as Base64. */
export interface RunFile {
  name: string;
  size: number;
  type: string;
  base64: string;
}

/** Acknowledgment of POST /api/run — the pass is enqueued, not executed. */
export interface RunReceipt {
  jobId: string;
  queued: number;
  deduped: boolean;
  scheduler: SchedulerStatus;
}

/** sources.list follows next_cursor too. */
/** Mail that comes in by itself: the default domain of addresses, whether the SMTP receiver listens */
export interface InboundInfo {
  domain: string | null;
  listening: boolean;
}

async function allSources(): Promise<{ sources: SourceInfo[]; webhookQueue: number; inbound: InboundInfo }> {
  const sources: SourceInfo[] = [];
  let cursor: string | undefined;
  let webhookQueue = 0;
  let inbound: InboundInfo = { domain: null, listening: false };
  do {
    const page = await call<{ sources: SourceInfo[]; webhookQueue: number; inbound?: InboundInfo; next_cursor?: string }>(
      "GET",
      `/api/sources?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    sources.push(...page.sources);
    webhookQueue = page.webhookQueue;
    if (page.inbound) inbound = page.inbound;
    cursor = page.next_cursor;
  } while (cursor);
  return { sources, webhookQueue, inbound };
}

/** skills.list follows next_cursor. */
async function allBundles(): Promise<BundleRow[]> {
  const bundles: BundleRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await call<{ skills: BundleRow[]; next_cursor?: string }>("GET", `/api/skills?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    bundles.push(...page.skills);
    cursor = page.next_cursor;
  } while (cursor);
  return bundles;
}

/** agents.list follows next_cursor: a page holds at most 200 agents. */
async function allAgents(archived: boolean): Promise<{ agents: AgentInfo[]; unbound: string[]; errors: string[] }> {
  const agents: AgentInfo[] = [];
  let cursor: string | undefined;
  let rest = { unbound: [] as string[], errors: [] as string[] };
  do {
    const query = `limit=200${archived ? "&archived=1" : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await call<{ agents: AgentInfo[]; unbound: string[]; errors: string[]; next_cursor?: string }>("GET", `/api/agents?${query}`);
    agents.push(...page.agents);
    rest = { unbound: page.unbound, errors: page.errors };
    cursor = page.next_cursor;
  } while (cursor);
  return { agents, ...rest };
}

/** agents.list with filters ("Filter with a sentence"), all pages */
async function agentsWhere(filter: Record<string, string>): Promise<AgentInfo[]> {
  const agents: AgentInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await call<{ agents: AgentInfo[]; next_cursor?: string }>("GET", `/api/agents?${query({ ...filter, limit: 200, cursor })}`);
    agents.push(...page.agents);
    cursor = page.next_cursor;
  } while (cursor);
  return agents;
}

/** The parameters of a query, without the empty ones */
function query(q: object): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") params.set(k, String(v));
  return params.toString();
}

/** How a new sandbox chooses among the runners an agent allows */
export type RunnerStrategy = "least_loaded" | "first_fit" | "round_robin";

/** What a runner must have for an agent's sandbox */
export interface RunnerRequires {
  node?: string;
  location?: string;
  arch?: string;
  labels?: string[];
}

/** What a runner reports of its machine */
export interface RunnerLoad {
  sandboxes: number;
  running: number;
  commands: number;
  cpus: number;
  load1: number;
  memory_total_bytes: number;
  memory_free_bytes: number;
  disk_total_bytes?: number;
  disk_free_bytes?: number;
  arch: string;
}

/** A runner as runners.list gives it: its token as a reference only, what the last look found */
export interface RunnerRow {
  name: string;
  /** The runner of RUNNER_URL or the Docker of this machine, named default: always there, its address from the environment */
  implicit: boolean;
  kind: "local" | "runner";
  url: string | null;
  token: string | null;
  description?: string;
  /** Takes new sandboxes; one switched off keeps serving those it has */
  enabled: boolean;
  attributes: { node?: string; location?: string; labels?: string[] };
  max_sandboxes?: number;
  priority: number;
  /** The tenants it serves as they hold ("*": every tenant); only to the one who manages runners */
  tenants?: string[];
  state: "ready" | "starting" | "down" | "unusable" | "unknown";
  /** Why, in the caller's language */
  detail?: string;
  version?: string;
  image?: SandboxHealth["image"];
  egress: EgressHealth | null;
  /** Whether it offers the public network (null: not known) */
  public: boolean | null;
  arch: string | null;
  load: RunnerLoad | null;
  /** Sandboxes placed on it */
  sandboxes: number;
  checked_at: string | null;
  down_since: string | null;
  created_at?: string;
  updated_at?: string;
  updated_by?: string;
  rev: number;
}

export interface RunnerInput {
  description?: string;
  url?: string;
  token?: string;
  enabled?: boolean;
  node?: string;
  location?: string;
  labels?: string[];
  /** The tenants it serves, "*" for every tenant; empty: the default tenant only (the implicit runner: every tenant) */
  tenants?: string[];
  max_sandboxes?: number;
  priority?: number;
}

/** A sandbox whose runner is gone: its agent's runs escalate until it is reset */
export interface StrandedSandbox {
  id: string;
  agent: string;
  scope: "agent" | "run";
  runner: string;
  why: "deleted" | "unreachable" | "not_allowed";
}

/** A sandbox as sandboxes.list and sandboxes.get give it */
export interface SandboxInfo {
  id: string;
  agent: string;
  scope: "agent" | "run";
  run?: string;
  state: "running" | "stopped";
  image: string;
  cpus: number;
  memory_bytes: number;
  pids: number;
  network: "none" | "allowlist" | "public";
  idle_stop_ms: number;
  created_at: string;
  last_used_at?: string;
  active: number;
  /** With the network allowlist: where the sandbox reaches the egress proxy */
  egress_proxy?: string;
  /** The runner it lives on */
  runner?: string;
}

/** The network allowlist here: enforced (the runner sets the rules), cooperative (development), or off with why */
/** The network allowlist of this installation, as /health says it: enforced, cooperative in development, or off */
export interface EgressHealth {
  state: "enforced" | "cooperative" | "off";
  /** Why it is cooperative or off, in the UI's language */
  reason?: string;
  /** Whether the proxy can put values in (HTTPS through its own CA); without, requests carry the placeholders */
  mitm?: boolean;
  mitm_reason?: string;
}

export interface SandboxHealth {
  ready: boolean;
  docker: "ok" | "unreachable";
  image: "ready" | "building" | "missing" | "failed";
  detail?: string;
  egress?: EgressHealth;
}

export interface SandboxList {
  available: boolean;
  reason?: string | null;
  mode: string;
  provider?: string;
  health?: SandboxHealth;
  /** What an agent's settings are cut to (since 0.4.6) */
  caps?: { max_cpus: number; max_memory_bytes: number };
  sandboxes: SandboxInfo[];
  /** A runner's list did not come */
  incomplete?: boolean;
  /** Each runner's state, the runners whose list did not come, and the sandboxes whose runner is gone */
  runners?: RunnerRow[];
  unanswered?: string[];
  stranded?: StrandedSandbox[];
}

export interface SandboxEntry {
  path: string;
  type: "file" | "dir" | "link" | "other";
  size: number;
  modified_at: string;
}

/** A file of a run's output folder, kept when the run ended */
export interface Artifact {
  run_id: string;
  path: string;
  size: number;
  sha256: string;
  content_type: string;
  created_at: string;
  download: string;
  resource: string;
}

/**
 * A file of the API as a download: fetched with the bearer (a plain link has
 * none), then saved under its name.
 */
export async function download(path: string, name: string): Promise<void> {
  const token = getToken();
  const res = await fetch(path, { headers: uiHeaders(token) });
  if (res.status === 401) {
    authLost(token);
    throw new ApiError(401, t("login.invalid"));
  }
  if (!res.ok) {
    // The server's message, in the page's language; under HTTP/2 there is no status text
    let detail = res.statusText || String(res.status);
    try {
      const j = (await res.json()) as { error?: string };
      if (j.error) detail = j.error;
    } catch {
      // no JSON
    }
    throw new ApiError(res.status, detail);
  }
  const url = URL.createObjectURL(await res.blob());
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

/** A chapter of the handbook as handbook.list gives it; `lang` is its own, which may be the other one */
export interface HandbookChapterInfo {
  id: string;
  lang: "en" | "de";
  title: string;
  summary: string;
  /** The `##` sections in their order */
  sections: Array<{ id: string; title: string }>;
}

/** One chapter with its Markdown (handbook.get): the section ids taken out of the headings */
export interface HandbookChapter extends HandbookChapterInfo {
  markdown: string;
}

/** A section that holds every word of a search (handbook.search); section null for the part before the first */
export interface HandbookHit {
  chapter: string;
  chapter_title: string;
  section: string | null;
  section_title: string;
  lang: "en" | "de";
  /** The section's Markdown, cut at about 1500 characters */
  text: string;
  score: number;
}

// ---------- The assistant ----------

/** assistant.status: whether the assistant can run here, and with which model ("" names the default provider) */
export type AssistantStatus =
  | { available: true; provider: string; model: string; setting: string | null }
  | { available: false; code: string; reason: string; setting: string | null };

/** The object a call of the assistant named, so it can be opened */
export interface AssistantTarget {
  kind: "agent" | "run" | "source" | "skill" | "memory" | "chapter" | "mcp_server";
  name: string;
}

/** An entry of the vault a proposal's document names, whose value the person sets on the card */
export interface AssistantSecret {
  /** Where the reference stands in the arguments: source.params.password, bearer */
  field: string;
  vault: string;
  entry: string;
  type: "secret" | "static_bearer";
  /** The group the vault is made in when it is not there yet; missing: the default group */
  group?: string;
}

/** The REST route of a proposal, as the server computed it from the operation and its arguments */
export interface ProposalRoute {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: string;
  /** The JSON body of a POST or PUT */
  body?: string;
}

export type AssistantEntry =
  | { id: string; at: string; kind: "user" | "assistant"; text: string }
  | { id: string; at: string; kind: "tool"; op: string; ok: boolean; status: number; target?: AssistantTarget; error?: string; refused?: boolean }
  | {
      id: string;
      at: string;
      kind: "proposal";
      op: string;
      /** The arguments as JSON text */
      args: string;
      route: ProposalRoute;
      destructive: boolean;
      target?: AssistantTarget;
      /** Why a change that otherwise runs at once needs the click this time */
      why?: AssistantWhy[];
      /** Entries of the vault the document names, whose value the person sets on the card (0.10.5) */
      secrets?: AssistantSecret[];
      /** Where the operation connects to: an external MCP server's address and host (0.10.5) */
      reach?: { url: string; host: string };
      state: "proposed" | "done" | "failed" | "dismissed";
      outcome?: string;
      decided_at?: string;
    }
  | { id: string; at: string; kind: "notice"; code: "model_failed" | "tool_limit" | "deadline" | "cut" | "full" | "refused"; reason?: string };

/** Why a proposal needs the person: the code, the trigger and field it concerns, what is new */
export interface AssistantWhy {
  code: "switches_on" | "lifts_pause" | "lifts_lock" | "lifts_approval" | "changes_approvers" | "widens" | "changes_live" | "source_live" | "bundle_bound" | "restores" | "secret";
  trigger?: string;
  field?: string;
  items?: string[];
}

export interface AssistantUsage {
  turns: number;
  tool_calls: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  cost_usd: number | null;
  /** The dry runs the assistant ran for it, apart from its own costs */
  dryrun?: { runs: number; turns: number; tokens_in: number; tokens_out: number; cache_read: number; cache_write: number; cost_usd: number | null };
}

export interface AssistantConversation {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  /** A message is being worked on */
  busy: boolean;
  model: { provider: string; model: string } | null;
  entries: AssistantEntry[];
  usage: AssistantUsage;
}

/** What came of a proposal the person ran or set aside */
export interface ProposalOutcome {
  proposal: string;
  state: "done" | "failed" | "dismissed";
  result?: unknown;
  error?: string;
}

export type SentencePlace = "runs" | "agents";

/** assistant.filter: a sentence as the filter of a list, with a line that explains it */
export interface SentenceFilter {
  place: SentencePlace;
  filter: Record<string, string>;
  explanation: string;
}

export const api = {
  stats: () => call<Stats>("GET", "/api/stats"),
  whoami: () => call<WhoAmI>("GET", "/api/whoami"),
  sources: () => allSources(),
  agents: () => allAgents(false),
  /** The agents in the trash (agents.list with archived) */
  trashedAgents: () => allAgents(true),
  escalations: () => call<{ escalations: Escalation[] }>("GET", "/api/escalations"),
  resolveEscalation: (id: number, note?: string) => call<{ ok: boolean; escalation: Escalation; already: boolean }>("POST", `/api/escalations/${id}/resolve`, note ? { note } : {}),
  /** runs.list with filters, one page; next_cursor leads on */
  runsPage: (q: RunQuery) => call<{ runs: RunRow[]; running: RunRow[]; next_cursor?: string }>("GET", `/api/runs?${query(q)}`),
  /** runs.summary of a filter: the counts of the chips and the summary row */
  runsSummary: (q: Omit<RunQuery, "sort" | "direction" | "limit" | "cursor">) => call<{ summary: RunsSummary }>("GET", `/api/runs/summary?${query(q)}`),
  /** How many operations the catalog has: each a REST route and an MCP tool (from /api/openapi.json) */
  operationCount: async (): Promise<number> => {
    const doc = await call<{ paths: Record<string, Record<string, { operationId?: string }>> }>("GET", "/api/openapi.json");
    return Object.values(doc.paths).reduce((n, methods) => n + Object.values(methods).filter((m) => m.operationId).length, 0);
  },
  /** system.metrics: the overview's figures in one call, by the calendar of a time zone */
  metrics: (q: { days?: number; tz?: string; hours?: number; month?: string } = {}) => call<Metrics>("GET", `/api/metrics?${query(q)}`),
  graph: (q: { hours?: number; agent?: string } = {}) => call<Graph>("GET", `/api/graph?${query(q)}`),
  /** One page of runs.export; with a thread only its events */
  runExport: (id: string, after = 0, limit = 100, thread?: string) =>
    call<RunExportPage>("GET", `/api/runs/${encodeURIComponent(id)}/export?${query({ after, limit, thread })}`),
  /** One page of runs.events: the rows after `after`, of one thread with `thread` */
  runEvents: (id: string, after = 0, limit = 200, thread?: string) =>
    call<RunEventsPage>("GET", `/api/runs/${encodeURIComponent(id)}/events?${query({ after, limit, thread })}`),
  runs: (limit = 30) => call<{ runs: RunRow[]; running: RunRow[] }>("GET", `/api/runs?limit=${limit}`),
  /** runs.get: the run with the rows of its newest 200 events; last_seq is where its live stream goes on */
  runDetail: (id: string) =>
    call<RunDetail>("GET", `/api/runs/${encodeURIComponent(id)}`),
  run: () => call<RunReceipt>("POST", "/api/run", {}),
  agent: (name: string) => call<{ agent: AgentInfo; spec: AgentSpec }>("GET", `/api/agents/${encodeURIComponent(name)}`),
  agentVersions: (name: string) => call<{ versions: AgentVersion[] }>("GET", `/api/agents/${encodeURIComponent(name)}/versions?limit=50`),
  /** The month of an agent's triggers on a schedule, in a time zone (agents.month) */
  agentMonth: (name: string, q: { month?: string; tz?: string; trigger?: string }) => call<AgentMonth>("GET", `/api/agents/${encodeURIComponent(name)}/month?${query(q)}`),
  /**
   * agents.dryrun with a draft: tests the document instead of the saved agent, also before it exists; nothing is saved.
   * In the group the form chose, as validateAgent checks it
   */
  dryRunDraft: (name: string, spec: AgentSpec, input?: DryInput, group?: string) =>
    call<DryRun & { draft?: boolean }>("POST", `/api/agents/${encodeURIComponent(name)}/dryrun`, { agent: spec, ...(group ? { group } : {}), ...dryBody(input) }),
  /** agents.validate: the checks of a save, without saving */
  validateAgent: (spec: AgentSpec, group?: string) => call<ValidateResult>("POST", "/api/agents/validate", { agent: spec, ...(group ? { group } : {}) }),
  /** agents.create */
  createAgent: (spec: AgentSpec, group?: string) => call<{ agent: AgentInfo; created: boolean }>("POST", "/api/agents", { agent: spec, ...(group ? { group } : {}) }),
  /** agents.update, guarded by the version the form started from */
  updateAgent: (name: string, spec: AgentSpec, expectedVersion: number) =>
    call<{ agent: AgentInfo; created: boolean; changed: boolean }>("PUT", `/api/agents/${encodeURIComponent(name)}`, {
      agent: spec,
      expected_version: expectedVersion,
    }),
  /** models.list of one provider ("" = the default one) */
  models: (provider: string) => call<{ models: ModelRow[] }>("GET", `/api/models?provider=${encodeURIComponent(provider)}`),
  /** tools.list */
  tools: () => call<{ tools: ToolRow[] }>("GET", "/api/tools"),
  /** skills.list, all pages */
  bundles: () => allBundles(),
  /**
   * agents.restore: an older version, or an agent from the trash, as a new version.
   * On/off, pause and lock stay as they are; from the trash the agent comes back off.
   */
  restoreAgent: (name: string, opts: { version?: number; expectedVersion: number }) =>
    call<{ agent: AgentInfo; restored_from: number; from_trash: boolean; changed: boolean }>(
      "POST",
      `/api/agents/${encodeURIComponent(name)}/restore`,
      { ...(opts.version !== undefined ? { version: opts.version } : {}), expected_version: opts.expectedVersion },
    ),
  runAgent: (name: string) => call<RunReceipt>("POST", `/api/agents/${encodeURIComponent(name)}/run`, {}),
  /** agents.dryrun: the agent on the current items of its sources, or on a task and files; nothing changes */
  dryRun: (name: string, input?: DryInput) => call<DryRun>("POST", `/api/agents/${encodeURIComponent(name)}/dryrun`, dryBody(input)),
  /** agents.run with input: task text and files go in as one item through the agent's trigger on a manual source. */
  runAgentWith: (name: string, input: { text?: string; files?: RunFile[] }) =>
    call<RunReceipt>("POST", `/api/agents/${encodeURIComponent(name)}/run`, {
      ...(input.text ? { text: input.text } : {}),
      ...(input.files && input.files.length > 0
        ? { files: Object.fromEntries(input.files.map((f) => [f.name, { base64: f.base64, ...(f.type ? { content_type: f.type } : {}) }])) }
        : {}),
    }),
  enableAgent: (name: string) => call<{ agent: AgentInfo }>("POST", `/api/agents/${encodeURIComponent(name)}/enable`, {}),
  /** agents.backfill: the items of its sources since then that it has not had go to the agent as queued runs */
  /** runs.retry: a new try of a run that failed, was cancelled or escalated */
  retryRun: (id: string) => call<{ run: RunRow; job_id: string }>("POST", `/api/runs/${encodeURIComponent(id)}/retry`, {}),
  /** runs.approve / runs.deny: the decision on the call a run waits for; the run goes on */
  /** runs.approve; `input` is for the run's model, the note for the log; a fast path only records the input */
  approveRun: (id: string, callId?: string, note?: string, input?: string) =>
    call<{ run: RunRow; input?: "for_model" | "recorded_only" }>("POST", `/api/runs/${encodeURIComponent(id)}/approve`, {
      ...(callId ? { call_id: callId } : {}),
      ...(note ? { note } : {}),
      ...(input ? { input } : {}),
    }),
  // No note of its own: the model would take it for the human's reason; the input is the reason
  denyRun: (id: string, callId?: string, note?: string, input?: string) =>
    call<{ run: RunRow; input?: "for_model" | "recorded_only" }>("POST", `/api/runs/${encodeURIComponent(id)}/deny`, {
      ...(callId ? { call_id: callId } : {}),
      ...(note ? { note } : {}),
      ...(input ? { input } : {}),
    }),
  /** runs.answer: the answer to the question a run waits on; with choices one of them, a text beside it a remark */
  answerRun: (id: string, a: { answer?: string; choice?: string; callId?: string }) =>
    call<{ run: RunRow; call_id: string; choice?: string; answer?: string }>("POST", `/api/runs/${encodeURIComponent(id)}/answer`, {
      ...(a.callId ? { call_id: a.callId } : {}),
      ...(a.choice ? { choice: a.choice } : {}),
      ...(a.answer ? { answer: a.answer } : {}),
    }),
  /** runs.cancel: a waiting run ends at once, a running one after its current step */
  cancelRun: (id: string) => call<{ run: RunRow; cancelled: boolean }>("POST", `/api/runs/${encodeURIComponent(id)}/cancel`, {}),
  /** schedules.list (self-scheduled runs): an agent's schedules, newest first */
  schedules: (q: { agent?: string; state?: "active" | "ended"; limit?: number }) => call<{ schedules: SelfSchedule[]; next_cursor?: string }>("GET", `/api/schedules?${query(q)}`),
  /** schedules.cancel: ends a self-made schedule */
  cancelSchedule: (id: string) => call<{ schedule: SelfSchedule; cancelled: boolean }>("POST", `/api/schedules/${encodeURIComponent(id)}/cancel`, {}),
  wakeRun: (id: string) => call<{ run: RunRow; woken: boolean }>("POST", `/api/runs/${encodeURIComponent(id)}/wake`, {}),
  /** runs.extend: a sleeping run wakes later, `by` a span after its current time */
  extendRun: (id: string, by: string) => call<{ run: RunRow; from: string; until: string }>("POST", `/api/runs/${encodeURIComponent(id)}/extend`, { by }),
  /** runs.artifacts: the files a run left in its output folder */
  artifacts: (id: string) => call<{ run_id: string; artifacts: Artifact[] }>("GET", `/api/runs/${encodeURIComponent(id)}/artifacts`),
  /** sandboxes.list: an agent's sandboxes, and whether any can run here */
  sandboxes: (agent?: string) => call<SandboxList>("GET", `/api/sandboxes${agent ? `?agent=${encodeURIComponent(agent)}` : ""}`),
  stopSandbox: (id: string) => call<{ stopped: boolean; sandbox: SandboxInfo }>("POST", `/api/sandboxes/${encodeURIComponent(id)}/stop`, {}),
  /** sandboxes.reset: the first call previews and gives the token, the second starts the sandbox anew elsewhere */
  resetSandbox: (id: string, confirm?: string) =>
    call<{
      done: boolean;
      confirm_token?: string;
      /** The first call: the sandbox as its runner gives it (null when the runner does not answer) and where it lived */
      preview?: { sandbox: SandboxInfo | null; runner: string; runner_state: string };
      runner?: string;
      removed?: boolean;
      reachable?: boolean;
    }>(
      "POST",
      `/api/sandboxes/${encodeURIComponent(id)}/reset`,
      confirm ? { confirm_token: confirm } : {},
    ),
  /** sandboxes.delete: the first call previews and gives the token, the second deletes */
  deleteSandbox: (id: string, confirm?: string) =>
    call<{ done: boolean; confirm_token?: string }>("DELETE", `/api/sandboxes/${encodeURIComponent(id)}${confirm ? `?confirm_token=${encodeURIComponent(confirm)}` : ""}`),
  sandboxFiles: (id: string, path: string, depth = 1) =>
    call<{ path: string; entries: SandboxEntry[]; truncated: boolean }>("GET", `/api/sandboxes/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}&depth=${depth}`),
  sandboxRead: (id: string, path: string) =>
    call<{ path: string; size: number; truncated: boolean; encoding: "utf8" | "base64"; content: string }>(
      "GET",
      `/api/sandboxes/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}&read=true`,
    ),
  runWaits: (id: string) => call<{ waits: WaitRow[] }>("GET", `/api/runs/${encodeURIComponent(id)}/waits`),
  messageRun: (id: string, text: string) => call<{ accepted: boolean; message: number; run: RunRow }>("POST", `/api/runs/${encodeURIComponent(id)}/message`, { text }),
  backfillAgent: (name: string, since: string) =>
    call<{ agent: string; since: string; runs: number }>("POST", `/api/agents/${encodeURIComponent(name)}/backfill`, { since }),
  disableAgent: (name: string) => call<{ agent: AgentInfo }>("POST", `/api/agents/${encodeURIComponent(name)}/disable`, {}),
  /** agents.copy: a switched-off copy under a new name, in the agent's group or in `group` */
  copyAgent: (name: string, newName: string, group?: string) =>
    call<{ agent: AgentInfo; copied_from: { name: string; version: number } }>("POST", `/api/agents/${encodeURIComponent(name)}/copy`, { new_name: newName, ...(group ? { group } : {}) }),
  pauseAgent: (name: string, reason: string) => call<{ agent: AgentInfo }>("POST", `/api/agents/${encodeURIComponent(name)}/pause`, { reason }),
  /** Without a token: the preview. With the token from the preview: moves the agent to the trash. */
  deleteAgent: (name: string, confirmToken?: string) =>
    call<DeletePreview | { done: true }>(
      "DELETE",
      `/api/agents/${encodeURIComponent(name)}${confirmToken ? `?confirm_token=${encodeURIComponent(confirmToken)}` : ""}`,
    ),
  /** triggers.kinds: the kinds of sources with their description and parameter schema */
  kinds: () => call<{ kinds: Array<{ kind: string; description: string; params: Record<string, unknown> }> }>("GET", "/api/triggers/kinds"),
  createSource: (source: SourceDoc, group?: string) => call<{ source: SourceDoc; created: boolean }>("POST", "/api/sources", { source, ...(group ? { group } : {}) }),
  updateSource: (name: string, source: SourceDoc) =>
    call<{ source: SourceDoc; created: boolean; changed: boolean }>("PUT", `/api/sources/${encodeURIComponent(name)}`, { source }),
  testSource: (name: string) => call<SourceTest>("POST", `/api/sources/${encodeURIComponent(name)}/test`, {}),
  /** sources.get: the source with its mark and today's figures by the calendar of the time zone `tz` */
  source: (name: string, tz: string) => call<{ source: SourceInfo }>("GET", `/api/sources/${encodeURIComponent(name)}?tz=${encodeURIComponent(tz)}`),
  /** sources.items: its newest items and what became of each */
  sourceItems: (name: string, limit = 10) => call<{ source: string; items: SourceItem[] }>("GET", `/api/sources/${encodeURIComponent(name)}/items?limit=${limit}`),
  /** sources.backfill: a mailbox's older mails from a date on, in the next pass */
  backfillSource: (name: string, since: string) =>
    call<{ source: string; since: string; queued: boolean }>("POST", `/api/sources/${encodeURIComponent(name)}/backfill`, { since }),
  deleteSource: (name: string, confirmToken?: string) =>
    call<DeletePreview | { done: true }>(
      "DELETE",
      `/api/sources/${encodeURIComponent(name)}${confirmToken ? `?confirm_token=${encodeURIComponent(confirmToken)}` : ""}`,
    ),
  /** skills.get: one bundle with its files, who uses it and whether its allowed-tools fit them */
  bundle: (name: string) => call<{ skill: BundleDetail; used_by: string[]; narrowing: BundleNarrowing }>("GET", `/api/skills/${encodeURIComponent(name)}`),
  // Skills libraries: their state and entries; a sync now with the start token
  libraries: () => call<{ libraries: LibraryRow[] }>("GET", "/api/libraries?limit=200"),
  library: (name: string) => call<{ library: LibraryDetail }>("GET", `/api/libraries/${encodeURIComponent(name)}`),
  syncLibrary: (name: string) => call<{ library: string; sync: LibrarySync }>("POST", `/api/libraries/${encodeURIComponent(name)}/sync`, {}),
  // Adding, changing and deleting one (the form under Blocks → Skills): the start token's
  createLibrary: (library: LibraryDoc) => call<{ library: LibraryRow; created: true }>("POST", "/api/libraries", { library }),
  updateLibrary: (name: string, library: LibraryDoc) => call<{ library: LibraryRow; changed: boolean }>("PUT", `/api/libraries/${encodeURIComponent(name)}`, { library }),
  deleteLibrary: (name: string, confirmToken?: string) =>
    call<LibraryDeletePreview | { done: true }>(
      "DELETE",
      `/api/libraries/${encodeURIComponent(name)}${confirmToken ? `?confirm_token=${encodeURIComponent(confirmToken)}` : ""}`,
    ),
  /** The download address of a bundle version as a ZIP (GET with the bearer; skills.download names it too) */
  bundleZipUrl: (name: string, version: number) => `/api/skills/${encodeURIComponent(name)}/download/file?version=${version}`,
  /** skills.validate with a ZIP: the checks of an upload, without saving; with name only for that bundle */
  checkBundle: (zipBase64: string, name?: string) => call<BundleCheck>("POST", "/api/skills/validate", { zip: zipBase64, ...(name ? { name } : {}) }),
  bundleVersions: (name: string) =>
    call<{
      versions: Array<{ version: number; size: number; manifest: BundleDetail["manifest"]; files: Array<{ path: string; size: number }>; created_at: string; by?: SaveOrigin }>;
    }>(
      "GET",
      `/api/skills/${encodeURIComponent(name)}/versions?limit=50`,
    ),
  /** skills.file: one file of a bundle, as text where it is text */
  bundleFile: (name: string, path: string, version?: number) =>
    call<{ path: string; size: number; version: number; text?: string; binary?: boolean; too_large?: boolean }>(
      "GET",
      `/api/skills/${encodeURIComponent(name)}/file?path=${encodeURIComponent(path)}${version ? `&version=${version}` : ""}`,
    ),
  /** skills.upload with a ZIP: a new bundle or its next version; with name only for that bundle */
  uploadBundle: (zipBase64: string, name?: string) =>
    call<{ skill: BundleDetail; created: boolean; changed: boolean }>("POST", "/api/skills", { zip: zipBase64, ...(name ? { name } : {}) }),
  deleteBundle: (name: string, confirmToken?: string) =>
    call<DeletePreview | { done: true }>(
      "DELETE",
      `/api/skills/${encodeURIComponent(name)}${confirmToken ? `?confirm_token=${encodeURIComponent(confirmToken)}` : ""}`,
    ),
  providers: () => call<{ providers: ProviderRow[] }>("GET", "/api/providers"),
  createProvider: (provider: object) => call<{ created: boolean }>("POST", "/api/providers", { provider }),
  updateProvider: (name: string, provider: object) =>
    call<{ created: boolean; changed: boolean }>("PUT", `/api/providers/${encodeURIComponent(name)}`, { provider }),
  deleteProvider: (name: string, confirmToken?: string) =>
    call<DeletePreview | { done: true }>(
      "DELETE",
      `/api/providers/${encodeURIComponent(name)}${confirmToken ? `?confirm_token=${encodeURIComponent(confirmToken)}` : ""}`,
    ),
  /** providers.test: one small model call; costs a little */
  testProvider: (name: string, model?: string) =>
    call<{ ok: boolean; ms: number; model: string; error?: string; usage?: Record<string, number>; cost_usd?: number | null }>("POST", "/api/providers/test", {
      name,
      ...(model ? { model } : {}),
    }),
  tokens: () => call<{ tokens: TokenRow[] }>("GET", "/api/tokens"),
  /** webhooks.list */
  webhooks: () => call<{ webhooks: WebhookRow[] }>("GET", "/api/webhooks"),
  /** webhooks.create: the signing secret comes back this once */
  createWebhook: (hook: { url: string; events: WebhookEvent[]; agents: string[]; description?: string }) =>
    call<{ webhook: WebhookRow; secret: string }>("POST", "/api/webhooks", hook),
  /** webhooks.update: events, agents, description or address; the secret stays */
  updateWebhook: (id: string, change: { url?: string; events?: WebhookEvent[]; agents?: string[]; description?: string }) =>
    call<{ webhook: WebhookRow }>("PUT", `/api/webhooks/${encodeURIComponent(id)}`, change),
  /** webhooks.delete in its two steps; the UI asked the human before */
  deleteWebhook: async (id: string) => {
    const preview = await call<DeletePreview>("DELETE", `/api/webhooks/${encodeURIComponent(id)}`);
    return call<{ done: true }>("DELETE", `/api/webhooks/${encodeURIComponent(id)}?confirm_token=${encodeURIComponent(preview.confirm_token)}`);
  },
  /** webhooks.test: a signed ping now */
  testWebhook: (id: string) => call<{ ok: boolean; status: number | null; ms: number; error?: string }>("POST", `/api/webhooks/${encodeURIComponent(id)}/test`, {}),
  /** webhooks.deliveries of one webhook, newest first */
  webhookDeliveries: (id: string, limit = 50) =>
    call<{ deliveries: DeliveryRow[]; next_cursor?: string }>("GET", `/api/webhooks/deliveries?webhook=${encodeURIComponent(id)}&limit=${limit}`),
  /** runners.list: the runners with what the last look found, and the strategy of this installation */
  runners: () => call<{ strategy: RunnerStrategy; runners: RunnerRow[]; manage?: boolean }>("GET", "/api/runners"),
  /** runners.get: with the sandboxes placed on it and who names it */
  runner: (name: string) =>
    call<{
      runner: RunnerRow;
      placements: Array<{ id: string; agent: string; scope: "agent" | "run"; at: string }>;
      used_by: Array<{ agent: string; triggers: string[] }>;
    }>("GET", `/api/runners/${encodeURIComponent(name)}`),
  createRunner: (doc: RunnerInput & { name: string; url: string; token: string }) => call<{ runner: RunnerRow }>("POST", "/api/runners", doc),
  updateRunner: (name: string, change: RunnerInput & { expected_rev?: number }) => call<{ runner: RunnerRow }>("PUT", `/api/runners/${encodeURIComponent(name)}`, change),
  /** runners.delete in its two steps; the UI asked the human before */
  deleteRunner: (name: string, confirmToken?: string) =>
    call<
      | { done: false; confirm_token: string; preview: { name: string; url: string | null; sandboxes: Array<{ id: string; agent: string; scope: "agent" | "run" }> } }
      | { done: true; name: string; stranded: string[] }
    >("DELETE", `/api/runners/${encodeURIComponent(name)}${confirmToken ? `?confirm_token=${encodeURIComponent(confirmToken)}` : ""}`),
  /** runners.test: look at it now with its token */
  testRunner: (name: string) => call<{ ok: boolean; ms: number; runner: RunnerRow }>("POST", `/api/runners/${encodeURIComponent(name)}/test`, {}),
  /** mcp_servers.list */
  mcpServers: () => call<{ servers: McpServerRow[] }>("GET", "/api/mcp-servers"),
  /** mcp_servers.get: with its pinned tools and who uses them */
  mcpServer: (name: string) => call<McpServerDetail>("GET", `/api/mcp-servers/${encodeURIComponent(name)}`),
  createMcpServer: (doc: McpServerInput & { name: string; url: string }) => call<{ server: McpServerRow }>("POST", "/api/mcp-servers", doc),
  updateMcpServer: (name: string, change: McpServerInput) => call<{ server: McpServerRow }>("PUT", `/api/mcp-servers/${encodeURIComponent(name)}`, change),
  /** mcp_servers.delete in its two steps; the UI asked the human before */
  deleteMcpServer: (name: string, confirmToken?: string) =>
    call<McpDeletePreview | { done: true }>(
      "DELETE",
      `/api/mcp-servers/${encodeURIComponent(name)}${confirmToken ? `?confirm_token=${encodeURIComponent(confirmToken)}` : ""}`,
    ),
  /** mcp_servers.test: connect and list its tools now, against the pinned list */
  testMcpServer: (name: string) => call<McpTestResult>("POST", `/api/mcp-servers/${encodeURIComponent(name)}/test`, {}),
  /** mcp_servers.pin: with the hash of the list the test showed, only that list */
  pinMcpServer: (name: string, hash?: string) =>
    call<{ server: McpServerRow; pinned: number; diff: McpDiff; removed: string[]; affected: Array<{ agent: string; tools: string[] }> }>(
      "POST",
      `/api/mcp-servers/${encodeURIComponent(name)}/pin`,
      hash ? { hash } : {},
    ),
  /** mcp_servers.login: a one-time link for this human's browser, never for a run */
  loginMcpServer: (name: string) =>
    call<{ link: string; expires_at: string; issuer: string; registration: string; scope?: string; server: string }>("POST", `/api/mcp-servers/${encodeURIComponent(name)}/login`, {}),
  /** tokens.create: the token comes back this once */
  createToken: (name: string, rights: TokenRights = "standard", groups: string[] = []) =>
    call<TokenRow & { token: string }>("POST", "/api/tokens", { name, ...(rights === "full" ? { rights } : {}), ...(groups.length > 0 ? { groups } : {}) }),
  // The groups of the tenant
  groups: () => call<{ groups: GroupRow[]; limited: boolean }>("GET", "/api/groups"),
  createGroup: (id: string, name: string) => call<{ group: GroupRow }>("POST", "/api/groups", { id, name }),
  renameGroup: (id: string, name: string) => call<{ group: GroupRow }>("PUT", `/api/groups/${encodeURIComponent(id)}`, { name }),
  /** Two steps: without confirm_token the preview and the token, with it the deletion */
  deleteGroup: (id: string, confirmToken?: string) =>
    call<{ done: boolean; confirm_token?: string }>("DELETE", `/api/groups/${encodeURIComponent(id)}${confirmToken ? `?confirm_token=${encodeURIComponent(confirmToken)}` : ""}`),
  moveToGroup: (group: string, kind: GroupedKind, name: string) =>
    call<{ done: boolean; moved: boolean; group: string }>("POST", `/api/groups/${encodeURIComponent(group)}/move`, { kind, name }),
  /**
   * The MCP address clients sign in to with OAuth, as the server's metadata names it (the origin of
   * ERGANDO_PUBLIC_URL); null when OAuth is off there. Public, without a token.
   */
  oauthResource: async (lang: string): Promise<string | null> => {
    // Public metadata: the UI's headers without the token
    const res = await fetch(`/.well-known/oauth-protected-resource/mcp?lang=${encodeURIComponent(lang)}`, { headers: uiHeaders(null) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const meta = (await res.json()) as { resource?: unknown };
    return typeof meta.resource === "string" ? meta.resource : null;
  },
  /** tokens.revoke in its two steps; the UI asked the human before */
  revokeToken: async (id: string) => {
    const preview = await call<DeletePreview>("DELETE", `/api/tokens/${encodeURIComponent(id)}`);
    return call<{ done: true }>("DELETE", `/api/tokens/${encodeURIComponent(id)}?confirm_token=${encodeURIComponent(preview.confirm_token)}`);
  },
  // ---------- Vault ----------
  vaults: () => call<{ master_key: MasterKeyState; vaults: VaultRow[] }>("GET", "/api/vaults"),
  /** vaults.create; `group`: the group it goes into, else the token's first, else the default group */
  createVault: (name: string, description?: string, group?: string) =>
    call<{ vault: VaultRow }>("POST", "/api/vaults", { name, ...(description ? { description } : {}), ...(group ? { group } : {}) }),
  /** vaults.archive in its two steps; the UI asked the human before */
  archiveVault: async (name: string) => {
    const preview = await call<DeletePreview>("DELETE", `/api/vaults/${encodeURIComponent(name)}`);
    if (!preview.confirm_token) return preview as unknown as { done: true };
    return call<{ done: true }>("DELETE", `/api/vaults/${encodeURIComponent(name)}?confirm_token=${encodeURIComponent(preview.confirm_token)}`);
  },
  credentials: (vault?: string) => call<{ credentials: CredentialRow[] }>("GET", `/api/credentials${vault ? `?vault=${encodeURIComponent(vault)}` : ""}`),
  /** credentials.set: the value goes in, never comes back */
  /** credentials.set; an environment_variable names its variable, hosts and where the value goes in */
  setCredential: (vault: string, name: string, type: CredentialType, value: string, description?: string, env?: EnvFields) =>
    call<{ credential: CredentialRow }>("PUT", `/api/credentials/${encodeURIComponent(vault)}/${encodeURIComponent(name)}`, {
      type,
      value,
      ...(description ? { description } : {}),
      ...(type === "environment_variable" && env ? { secret_name: env.secret_name, allowed_hosts: env.allowed_hosts, injection_location: env.injection_location } : {}),
    }),
  /** credentials.archive in its two steps */
  archiveCredential: async (vault: string, name: string) => {
    const path = `/api/credentials/${encodeURIComponent(vault)}/${encodeURIComponent(name)}`;
    const preview = await call<DeletePreview>("DELETE", path);
    if (!preview.confirm_token) return preview as unknown as { done: true };
    return call<{ done: true }>("DELETE", `${path}?confirm_token=${encodeURIComponent(preview.confirm_token)}`);
  },
  // ---------- Memory ----------
  memoryStores: () => call<{ stores: MemoryStoreRow[] }>("GET", "/api/memory/stores"),
  /** memory.define: the description, and with the start token the access list and the retention (null: back to none) */
  defineStore: (name: string, body: { description?: string; access?: Record<string, "read" | "write"> | null; retention?: MemoryRetention | null; group?: string | undefined }) =>
    call<{ store: MemoryStoreRow; created: boolean; changed: { access: boolean; retention: boolean }; narrowed?: MemoryStoreRow["bound_by"] }>(
      "PUT",
      `/api/memory/stores/${encodeURIComponent(name)}`,
      body,
    ),
  memoryFiles: (store: string, prefix?: string) =>
    call<{ store: string; files: MemoryFileRow[]; truncated: boolean }>("GET", `/api/memory/files/${encodeURIComponent(store)}${prefix ? `?prefix=${encodeURIComponent(prefix)}` : ""}`),
  memoryRead: (store: string, path: string, version?: number) =>
    call<{ file: MemoryFileRow; encoding: "utf8" | "base64"; content: string }>(
      "GET",
      `/api/memory/file/${encodeURIComponent(store)}?path=${encodeURIComponent(path)}${version ? `&version=${version}` : ""}`,
    ),
  memoryWrite: (store: string, path: string, content: string, version?: number) =>
    call<{ file: MemoryFileRow; changed: boolean }>("PUT", `/api/memory/file/${encodeURIComponent(store)}`, { path, content, ...(version ? { version } : {}) }),
  /** memory.delete in its two steps */
  memoryDelete: async (store: string, path: string, version: number) => {
    const at = `/api/memory/file/${encodeURIComponent(store)}?path=${encodeURIComponent(path)}&version=${version}`;
    const preview = await call<DeletePreview>("DELETE", at);
    return call<{ done: true }>("DELETE", `${at}&confirm_token=${encodeURIComponent(preview.confirm_token)}`);
  },
  memoryHistory: (store: string, path: string) =>
    call<{ versions: MemoryVersionRow[] }>("GET", `/api/memory/history/${encodeURIComponent(store)}?path=${encodeURIComponent(path)}&limit=100`),
  /** memory.revert: an earlier version's content as a new version, on the version that is current */
  memoryRevert: (store: string, path: string, version: number, expected: number) =>
    call<{ file: MemoryFileRow; changed: boolean; reverted_to: number }>("POST", `/api/memory/revert/${encodeURIComponent(store)}`, { path, version, expected_version: expected }),
  /** memory.redact, first step: what it touches (or done already); `also` names strings that go too */
  memoryRedactPreview: (store: string, path: string, version: number, reason: string, also: string[] = []) =>
    call<MemoryRedactPreview | MemoryRedactResult>("POST", `/api/memory/redact/${encodeURIComponent(store)}`, { path, version, reason, ...(also.length > 0 ? { also } : {}) }),
  /** memory.redact, second step, with the same reason and the same strings */
  memoryRedact: (store: string, path: string, version: number, reason: string, confirmToken: string, also: string[] = []) =>
    call<MemoryRedactResult>("POST", `/api/memory/redact/${encodeURIComponent(store)}`, { path, version, reason, ...(also.length > 0 ? { also } : {}), confirm_token: confirmToken }),
  /** memory.compact: thin the store's history by its retention, or only say what would go */
  memoryCompact: (store: string, dryRun: boolean) => call<MemoryCompactResult>("POST", `/api/memory/compact/${encodeURIComponent(store)}`, { dry_run: dryRun }),
  memoryConflicts: (store: string, open = true) => call<{ conflicts: MemoryConflictRow[] }>("GET", `/api/memory/conflicts/${encodeURIComponent(store)}?open=${open}&limit=100`),
  memoryConflict: (store: string, id: string) =>
    call<{ conflict: MemoryConflictRow; encoding?: "utf8" | "base64"; content?: string; deleted?: true }>("GET", `/api/memory/conflicts/${encodeURIComponent(store)}?id=${encodeURIComponent(id)}`),
  memoryResolve: (store: string, id: string, take: boolean) =>
    call<{ conflict: MemoryConflictRow; file?: MemoryFileRow }>("POST", `/api/memory/conflicts/${encodeURIComponent(store)}/${encodeURIComponent(id)}`, { take }),
  reload: () => call<unknown>("POST", "/api/reload"),
  // ---------- The handbook, in the UI's language ----------
  handbook: (lang: string) => call<{ lang: string; chapters: HandbookChapterInfo[] }>("GET", `/api/handbook?${query({ lang })}`),
  handbookChapter: (id: string, lang: string) => call<{ chapter: HandbookChapter }>("GET", `/api/handbook/${encodeURIComponent(id)}?${query({ lang })}`),
  handbookSearch: (text: string, lang: string, limit = 20) =>
    call<{ lang: string; query: string; hits: HandbookHit[] }>("GET", `/api/handbook/search?${query({ query: text, lang, limit })}`),
  // ---------- The assistant ----------
  assistantStatus: () => call<AssistantStatus>("GET", "/api/assistant"),
  /** assistant.ask: a message, the outcome of a proposal, or both; a new conversation under a client-chosen UUID */
  assistantAsk: (body: { conversation?: string; message?: string; place?: string; tz?: string; outcome?: ProposalOutcome }) =>
    call<{ conversation: AssistantConversation; reply: string; usage: AssistantUsage }>("POST", "/api/assistant/ask", body),
  assistantConversation: (id: string) => call<{ conversation: AssistantConversation }>("GET", `/api/assistant/conversations/${encodeURIComponent(id)}`),
  /** assistant.filter: "Filter with a sentence" above the runs and the agents */
  assistantFilter: (place: SentencePlace, sentence: string, tz?: string) =>
    call<SentenceFilter>("POST", "/api/assistant/filter", { place, sentence, ...(tz ? { tz } : {}) }),
  /** A proposal of the assistant, run by the person: its operation's own route; a delete's second step with the confirm_token */
  proposal: (route: ProposalRoute, confirmToken?: string) => {
    // Only the operation's own route: under /api/, and none a browser would resolve elsewhere ("." and ".." segments)
    if (!route.path.startsWith("/api/") || new URL(route.path, location.origin).pathname !== route.path) {
      return Promise.reject(new ApiError(400, route.path));
    }
    const params = new URLSearchParams(route.query ?? "");
    if (confirmToken) params.set("confirm_token", confirmToken);
    const q = params.toString();
    const body = route.method === "POST" || route.method === "PUT" ? (JSON.parse(route.body ?? "{}") as unknown) : undefined;
    return call<Record<string, unknown>>(route.method, `${route.path}${q ? `?${q}` : ""}`, body);
  },
  /** agents.list with the filters of a sentence */
  agentsWhere: (filter: Record<string, string>) => agentsWhere(filter),
};
