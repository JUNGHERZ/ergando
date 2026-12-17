// Dry runs: an agent works through the newest items of its
// sources as it would for real — the model is asked, the policy is checked —
// but nothing changes. The items come from the inbox, where every
// source delivers; the dry run collects nothing itself. The tools only report
// what they would do (their own check plus an inert mailbox from the tool
// registry), and every write to the store stays in memory: no run, no event,
// no idempotency entry and no escalation appears in the database.
//
// A dry run also says what each item cost
// and took: the model turns, the tokens and the cost as a real run would book
// them (the run's end figures, kept in memory here), and its duration. And it
// can take a task and files instead of the inbox: an item of the agent's
// manual trigger, made up in memory and never stored, so an agent that only
// takes manual input can be tried too.

import { randomUUID } from "node:crypto";
import type { StateStore } from "../core/store.js";
import { MAIN_THREAD, type ActivityRow, type NewEvent, type RunSummary } from "../core/run-log.js";
import type { MailAttachment } from "../core/types.js";
import type { AgentRecord } from "../registry/store.js";
import type { IncomingItem } from "../triggers/types.js";
import { itemId } from "../core/ids.js";
import { manualSubject } from "../triggers/manual.js";
import { sanitizeFilename } from "../tools/storage.js";
import type { Runtime } from "./runtime.js";
import { groupOfDoc } from "../core/groups.js";
import { jobFromAgent, matches, type Job, type SkillText } from "./jobs.js";

/** What a dry run's store saw of one run: the figures its end would have written, and its model turns */
export interface DrySeen {
  summary: RunSummary;
  turns: number;
}

/**
 * The store as the runner sees it in a dry run: reads go through, writes stay
 * here. With `seen`, the figures each run would have written are kept there.
 */
export function dryRunStore(real: StateStore, seen?: Map<string, DrySeen>): StateStore {
  const ignore = async (): Promise<void> => {};
  // Numbers as the store would give them, so the activity reads the same
  const seqs = new Map<string, number>();
  const overrides: Partial<Record<keyof StateStore, unknown>> = {
    // Every item counts as new: a dry run shows what the agent would do with it
    isProcessed: async () => false,
    markProcessed: ignore,
    createRun: async (run: { runId: string }) => {
      seqs.set(run.runId, 1);
    },
    claimRun: async (runId: string) => {
      seqs.set(runId, (seqs.get(runId) ?? 1) + 1);
      return { epoch: 1, resumes: 0 };
    },
    // A dry run holds no lease and books nothing on the daily budget
    renewLease: async () => true,
    bookTokens: ignore,
    // Nobody cancels a dry run, and it ends no run of the store
    cancelRequested: async () => null,
    requestCancel: async () => null,
    skipRun: ignore,
    decideApproval: async () => null,
    // Nor does it wait for an answer (human.ask says what it would ask)
    answerQuestion: async () => null,
    // Nobody writes into a dry run, and it takes nothing from a real run
    addRunMessage: async () => null,
    joinRun: async () => null,
    takeRunMessages: async () => [],
    // A dry run never sleeps
    fireWait: async () => null,
    rescheduleWait: async () => false,
    signal: async () => ({ woke: [], kept: [], duplicate: false }),
    takeSignal: async () => null,
    wakeRun: async () => null,
    // A dry run makes, ends and fires no schedule (self-scheduled runs: its tools only say what they would do)
    createSchedule: async () => {
      throw new Error("Ein Trockenlauf legt keinen Zeitplan an");
    },
    cancelOwnSchedule: async () => null,
    cancelSchedule: async () => null,
    endSchedules: async () => 0,
    fireSchedule: async () => null,
    // A dry run changes nothing: no effect, no lock, no mail in the outbox
    beginEffect: async () => ({ begun: true }),
    effectsOf: async () => [],
    claimOutbox: async () => [],
    finishOutbox: ignore,
    appendEvent: async (runId: string, _epoch: number, event: NewEvent) => {
      const seq = (seqs.get(runId) ?? 0) + 1;
      seqs.set(runId, seq);
      if (seen) {
        // The figures a run writes with its events, at its end above all
        const s = seen.get(runId) ?? { summary: {}, turns: 0 };
        if (event.type === "model.response") s.turns += 1;
        if (event.summary) Object.assign(s.summary, event.summary);
        seen.set(runId, s);
      }
      return { seq, rev: seq };
    },
    insertEscalation: async () => 0,
  };
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in overrides) return overrides[prop as keyof StateStore];
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/**
 * What an item of a dry run cost and took, as a
 * real run would book it: tokens as a run counts them (input with what went
 * into the cache, apart from what was read from it), the cost from the
 * provider's price table or as it reports it.
 */
export interface DryFigures {
  /** Model turns; 0 without a model (fast path, demo heuristic, a lock) */
  turns: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  /** US dollars; 0 without a model, null when a price or the usage was missing */
  cost_usd: number | null;
  /** Milliseconds, measured on the server */
  duration_ms: number;
  /** The provider and model that answered, when the model was asked */
  provider?: string;
  model?: string;
}

export interface DryRunItem {
  item: { id: string; source: string; subject: string; from: string; folder: string; received_at: string };
  /** The trigger that would take the item; null if none matches */
  trigger: string | null;
  mode?: "fast_path" | "agent";
  status?: string;
  /** thread_id only for a row of a thread the run delegated to */
  events: Array<Pick<ActivityRow, "tool" | "status" | "detail" | "args" | "simulated" | "turn" | "line"> & { thread_id?: string }>;
  /** What it cost and took; absent when no trigger took it */
  figures?: DryFigures;
}

export interface DryRunResult {
  agent: string;
  version: number;
  items: DryRunItem[];
  /** The caller's time ran out (the assistant's message): the item under way stopped, the rest were not tried */
  stopped?: true;
  /** Sources of the agent's triggers with no item in the inbox yet, and why */
  skipped: Array<{ source: string; reason: string }>;
  /**
   * When the oldest item a trigger took arrived: agents.backfill with it hands
   * the items shown here to the agent for real, once it is switched on.
   */
  since?: string;
  /** The items together, the duration the whole dry run's */
  totals: DryFigures & { items: number };
  /** The dry run took the task and files given, not the inbox */
  input?: true;
}

/** Jobs for every trigger, also of an agent that is still switched off: testing it is the point. */
async function dryJobs(rt: Runtime, record: AgentRecord): Promise<Job[]> {
  const { paused_reason: _paused, ...spec } = record.spec;
  const testable = { ...spec, enabled: true, triggers: spec.triggers.map((t) => ({ ...t, enabled: true })) };
  const bundles = new Map((await rt.agentRegistry.listSkills()).map((s) => [s.name, s]));
  const skills: SkillText[] = spec.skills.flatMap((name) => {
    const s = bundles.get(name);
    return s ? [{ name, version: s.version, body: s.body }] : [];
  });
  return spec.triggers.map((t) => {
    const job = jobFromAgent(testable, t.id, record.version);
    return skills.length > 0 ? { ...job, skills } : job;
  });
}

/** The figures of one run as the dry store saw them */
function figuresOf(seen: DrySeen | undefined, ms: number): DryFigures {
  const s = seen?.summary ?? {};
  const turns = seen?.turns ?? 0;
  return {
    turns,
    tokens_in: s.tokens_in ?? 0,
    tokens_out: s.tokens_out ?? 0,
    cache_read: s.cache_read ?? 0,
    cache_write: s.cache_write ?? 0,
    // Without a model nothing was paid; with one, unknown stays unknown (never 0)
    cost_usd: turns === 0 ? 0 : (s.cost_usd ?? null),
    duration_ms: ms,
    ...(s.provider !== undefined ? { provider: s.provider } : {}),
    ...(s.model !== undefined ? { model: s.model } : {}),
  };
}

/** The items together: a cost is unknown as soon as one item's is */
function totalsOf(items: DryRunItem[], ms: number): DryFigures & { items: number } {
  const all = items.flatMap((i) => (i.figures ? [i.figures] : []));
  const sum = (key: "turns" | "tokens_in" | "tokens_out" | "cache_read" | "cache_write"): number => all.reduce((n, f) => n + f[key], 0);
  return {
    items: all.length,
    turns: sum("turns"),
    tokens_in: sum("tokens_in"),
    tokens_out: sum("tokens_out"),
    cache_read: sum("cache_read"),
    cache_write: sum("cache_write"),
    cost_usd: all.some((f) => f.cost_usd === null) ? null : all.reduce((n, f) => n + (f.cost_usd ?? 0), 0),
    duration_ms: ms,
  };
}

/** The items through the agent's jobs, one dry run each, with what each cost and took; `signal` stops them */
async function runItems(
  rt: Runtime,
  jobs: Job[],
  items: Array<{ item: IncomingItem; received_at: string }>,
  signal?: AbortSignal,
): Promise<{ results: DryRunItem[]; since?: string; stopped?: true }> {
  const seen = new Map<string, DrySeen>();
  const runner = rt.runner.forDryRun(dryRunStore(rt.store, seen), signal);
  const results: DryRunItem[] = [];
  let since: string | undefined;
  for (const { item, received_at } of items) {
    if (signal?.aborted) return { results, ...(since ? { since } : {}), stopped: true };
    const job = jobs.find((j) => matches(j, item));
    const head = { id: item.id, source: item.source, subject: item.payload.subject, from: item.payload.from, folder: item.folder, received_at };
    if (!job) {
      results.push({ item: head, trigger: null, events: [] });
      continue;
    }
    if (since === undefined || received_at < since) since = received_at;
    const started = Date.now();
    const res = await runner.processWithItem(job, item);
    results.push({
      item: head,
      trigger: job.trigger,
      mode: job.effective.fast_path ? "fast_path" : "agent",
      status: res.status,
      events: res.events.map((e) => ({
        tool: e.tool,
        status: e.status,
        detail: e.detail,
        ...(e.args ? { args: e.args } : {}),
        ...(e.simulated ? { simulated: true as const } : {}),
        ...(e.turn !== undefined ? { turn: e.turn } : {}),
        ...(e.thread_id !== MAIN_THREAD ? { thread_id: e.thread_id } : {}),
        ...(e.line ? { line: e.line } : {}),
      })),
      figures: figuresOf(seen.get(res.runId ?? ""), Date.now() - started),
    });
  }
  return { results, ...(since ? { since } : {}) };
}

/**
 * The agent on the newest items of its sources, as the inbox holds them
 * (newest first). It collects nothing itself: what a source delivers reaches
 * the inbox with the next pass, so a dry run never takes an item from a queue
 * or moves a source on — and it sees webhook, manual and schedule items too.
 */
export async function dryRunAgent(rt: Runtime, record: AgentRecord, limit: number, signal?: AbortSignal): Promise<DryRunResult> {
  const started = Date.now();
  const jobs = await dryJobs(rt, record);
  // The agent's own group's sources as they are now, each from when it was made: never the items a deleted
  // source of the same name left, nor those of another group's source
  const records = new Map((await rt.agentRegistry.listSources()).map((s) => [s.name, s] as const));
  const group = groupOfDoc(record);
  const from = new Map([...records.values()].map((s) => [s.name, s.created_at] as const));
  const sources = [...new Set(jobs.map((j) => j.effective.source))];
  const usable = sources.filter((name) => {
    const source = records.get(name);
    return source !== undefined && groupOfDoc(source) === group;
  });
  const stored = await rt.inbox.latest(usable, limit, from);
  const skipped = sources
    .filter((name) => !stored.some((s) => s.item.source === name))
    .map((source) => ({ source, reason: "no items in the inbox yet: the next pass collects what the source delivers" }));
  const { results, since, stopped } = await runItems(rt, jobs, stored, signal);
  return {
    agent: record.name,
    version: record.version,
    items: results,
    ...(stopped || signal?.aborted ? { stopped: true as const } : {}),
    skipped,
    ...(since ? { since } : {}),
    totals: totalsOf(results, Date.now() - started),
  };
}

/** A task and files for a dry run, as agents.run takes them */
export interface DryInput {
  subject?: string;
  text?: string;
  files: Array<{ filename: string; contentType?: string; data: Buffer }>;
}

/**
 * The item agents.run would hand in on a manual source, made up in memory: it
 * never reaches the queue, the inbox or DATA_DIR/uploads (its files travel as
 * attachments, as a manual item's do once it is collected).
 */
export function manualItem(source: string, agent: string, input: DryInput): IncomingItem {
  const used = new Set<string>();
  const attachments: MailAttachment[] = input.files.map((f) => {
    // Named as the queue names them on disk
    let name = sanitizeFilename(f.filename);
    while (used.has(name)) name = `_${name}`;
    used.add(name);
    return { filename: name, contentType: f.contentType ?? "application/octet-stream", size: f.data.length, content: f.data.toString("base64") };
  });
  return {
    source,
    kind: "manual",
    id: itemId("manual", source, `dryrun:${randomUUID()}`),
    folder: "manual",
    payload: {
      from: "manual:api",
      to: [],
      subject: manualSubject(source, input.subject),
      date: new Date().toISOString(),
      bodyText: input.text ?? "",
      seen: false,
      attachments,
      meta: { by: "api", agent, ...(attachments.length > 0 ? { uploads: attachments.map((a) => a.filename).join(", ") } : {}) },
    },
  };
}

/**
 * The agent on one item made up from a task and files (manualItem), as the
 * trigger that takes it would work it; nothing of it is stored. The caller
 * picked a trigger that takes it, so the item's source decides the job.
 */
export async function dryRunInput(rt: Runtime, record: AgentRecord, item: IncomingItem, signal?: AbortSignal): Promise<DryRunResult> {
  const started = Date.now();
  const jobs = await dryJobs(rt, record);
  const { results, stopped } = await runItems(rt, jobs, [{ item, received_at: item.payload.date }], signal);
  return {
    agent: record.name,
    version: record.version,
    items: results,
    ...(stopped || signal?.aborted ? { stopped: true as const } : {}),
    skipped: [],
    totals: totalsOf(results, Date.now() - started),
    input: true,
  };
}
