// Trigger loop: a pass polls every source into the inbox, the
// router turns each new item into one queued run per agent whose trigger
// takes it, and the dispatcher works the queued runs one after the other,
// leaving those of paused, switched-off or over-budget agents waiting — at
// most a number per pass, so a long queue goes on in the next pass, which
// polls first. Last, items past the retention whose runs have all ended leave
// the inbox. Agents and skill bundles are read fresh on every pass (and the
// agent once more before each run), so a saved change takes effect without a
// restart. A routing pass (routeOnce) only routes and works the queue: a mail
// that came in by itself wakes one.

import type { InboxStore } from "../core/inbox.js";
import type { RunRow, StateStore } from "../core/store.js";
import type { Runner } from "./runner.js";
import type { TriggerRegistry } from "../triggers/index.js";
import type { Registry } from "../registry/store.js";
import { dispatchQueued, routeInbox } from "./router.js";
import { skillTexts } from "./jobs.js";
import { groupOfDoc } from "../core/groups.js";

export interface LoopDeps {
  triggers: TriggerRegistry;
  store: StateStore;
  /** Agents and sources (src/registry/) */
  agentRegistry: Registry;
  runner: Runner;
  /** Where collected items wait for the router */
  inbox: InboxStore;
  log: (line: string) => void;
  /** Asked before each run: true ends the pass there (the daemon is stopping) */
  shouldStop?: () => boolean;
  /** Days an item stays in the inbox once its runs have ended (0 or absent: for ever) */
  retentionDays?: number;
  /** Runs a worker of an ended process had: this pass resumes them first */
  resume?: readonly RunRow[];
  /** The daemon's pool of workers: it works the queue, the pass only wakes it */
  dispatcher?: { wake(): void };
  /**
   * A pass a person asked for: it collects from every source, also from those another core process holds
   * and collects on its timer; a timed pass collects only from this process's own
   */
  everySource?: boolean;
}

export interface TriggerRunSummary {
  /** Runs worked in this pass (without those that ended with nothing to do) */
  runs: number;
  byStatus: Record<string, number>;
  /** Agents with a run worked in this pass */
  agentsActive: number;
  /** Sources that delivered items */
  sources: string[];
  /** Items collected (new ones and those the inbox has already) */
  items: number;
  /** Runs the router queued in this pass */
  queued: number;
  /** Queued runs left waiting for their agent */
  waiting: number;
  /** Runs are left that this pass did not get to: the next pass should come at once */
  more: boolean;
}

/**
 * One pass. `onlyAgent` (a pass someone started for one agent) only checks that
 * the agent exists: since the inbox keeps every item, polling all sources and
 * working every queued run takes nothing away from anyone.
 */
export async function runTriggersOnce(deps: LoopDeps, onlyAgent?: string, sources?: readonly string[]): Promise<TriggerRunSummary> {
  const agents = await deps.agentRegistry.listAgents();
  if (onlyAgent !== undefined && !agents.some((a) => a.name === onlyAgent && !a.archived_at)) {
    deps.log(`⚠️  Agent "${onlyAgent}" gibt es nicht`);
  }
  const skills = skillTexts(await deps.agentRegistry.listSkills());

  // 1) Every source into the inbox (news in a mailbox: that one only); a source moves on only once its
  // items are there. The inbox answers with the items new to it: the rest it had already (counted per source)
  const polled = await deps.triggers.pollAll((items) => deps.inbox.ingest(items), sources ? new Set(sources) : undefined, deps.everySource ? { everySource: true } : {});
  // 2) The router queues one run per item and agent; 3) the dispatcher works the queue
  const { queued, ...done } = await routeAndDispatch(deps, agents, skills);
  // Mails of the outbox that are still waiting (an escalation mail whose process ended before it went)
  await deps.runner.flushOutbox();
  // 4) Items past the retention whose runs have all ended leave the inbox
  if (deps.retentionDays && deps.retentionDays > 0) {
    const before = new Date(Date.now() - deps.retentionDays * 86_400_000).toISOString();
    // Counted from when its runs ended: an item whose run waited long stays as long again after it
    const removed = await deps.inbox.prune(before, (ids) => deps.store.itemsInUse(ids, before));
    if (removed > 0) deps.log(`🧹 ${removed} Item(s) älter als ${deps.retentionDays} Tage aus der Inbox entfernt`);
  }
  return { ...done, sources: polled.sources, items: polled.items, queued };
}

/**
 * The router queues one run per new item and agent; the dispatcher works the
 * queue, with each run's agent as it is saved now: the daemon's pool of workers
 * beside the pass, or one run after the other here (the CLI, tests).
 */
async function routeAndDispatch(
  deps: Omit<LoopDeps, "triggers">,
  agents: Awaited<ReturnType<Registry["listAgents"]>>,
  skills: ReturnType<typeof skillTexts>,
): Promise<Pick<TriggerRunSummary, "runs" | "byStatus" | "agentsActive" | "waiting" | "more" | "queued">> {
  // Each source's group: an agent takes items from those of its own group alone
  const sourceGroups = new Map((await deps.agentRegistry.listSources()).map((s) => [s.name, groupOfDoc(s)] as const));
  const queued = await routeInbox({ ...deps, sourceGroups }, agents, skills);
  if (deps.dispatcher) {
    deps.dispatcher.wake();
    return { runs: 0, byStatus: {}, agentsActive: 0, waiting: 0, more: false, queued };
  }
  return { ...(await dispatchQueued({ ...deps, agent: (name) => deps.agentRegistry.getAgent(name) }, agents, skills)), queued };
}

/**
 * A routing pass: what is in the inbox and not routed yet is routed, and the
 * queue worked. It collects from no source and does nothing else — a mail that
 * came in by itself (over SMTP or Mailverse) is in the inbox already, and
 * every arriving mail starting a whole pass would poll every mailbox and feed
 * each time.
 */
export async function routeOnce(deps: Omit<LoopDeps, "triggers">): Promise<TriggerRunSummary> {
  const agents = await deps.agentRegistry.listAgents();
  const skills = skillTexts(await deps.agentRegistry.listSkills());
  const done = await routeAndDispatch(deps, agents, skills);
  return { ...done, sources: [], items: 0 };
}
