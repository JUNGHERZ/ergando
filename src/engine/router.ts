// Router and dispatcher. The router turns every item in the
// inbox that has not been routed into one queued run per agent whose trigger
// takes it — the first matching trigger of each switched-on agent, also of a
// paused one or one over its budget, so no item is lost while an agent waits.
// A run is unique per item, agent and attempt: routing an item twice (after a
// crash between making the runs and marking the item) makes nothing twice.
// It decides from the item's head alone (sender, subject, folder, …).
//
// An item is routed once, when it arrives: an agent switched on later, or one
// whose trigger changes, does not get the items from before by itself. They
// come on request (offerAgain): a source's backfill offers them to every
// switched-on agent, an agent's backfill to that agent — each gets a run only
// for an item it has had none for.
//
// The dispatcher works the queued runs, oldest first, one after the other
// (the daemon's pool of workers is in dispatcher.ts), and at most a number
// per pass, so a long queue does not hold up polling. A run whose agent is
// switched off, paused, lacks a skill bundle or is over its daily budget keeps
// waiting; one whose agent, trigger or item is gone is cancelled. The agent is
// read anew before each run, so a change saved while the pass goes on (a
// recipient taken away) holds for the next run already.

import { uuidv7 } from "../core/ids.js";
import type { InboxHead, InboxStore } from "../core/inbox.js";
import type { RunRow, StateStore } from "../core/store.js";
import { BudgetExhausted, RunExists, RunTaken } from "../core/run-log.js";
import { endLineOf, rowLine } from "../core/row-lines.js";
import type { AgentRecord } from "../registry/store.js";
import { DEFAULT_GROUP, groupOfDoc } from "../core/groups.js";
import type { IncomingItem } from "../triggers/types.js";
import { agentJobs, heldReason, matches, type Job, type SkillText } from "./jobs.js";
import { joinedItemText, type Runner } from "./runner.js";
import { fireDueWaits, triggerOf } from "./waits.js";
import { fireDueSchedules } from "./schedules.js";

export interface RouterDeps {
  inbox: InboxStore;
  store: StateStore;
  log: (line: string) => void;
  /**
   * The group of each source: an agent takes items only from sources of its own group, whatever its
   * triggers name (saving refuses another group's source; this holds where one changed group since). Absent: no check.
   */
  sourceGroups?: ReadonlyMap<string, string>;
}

/** Runs a pass works at most; more go to the next pass, which polls first */
export const MAX_RUNS_PER_PASS = 25;

/** The jobs of the agents that take items: switched on (a paused one takes and waits); only `only` if given */
function takers(agents: readonly AgentRecord[], skills: ReadonlyMap<string, SkillText>, only?: string, sourceGroups?: ReadonlyMap<string, string>): Map<string, Job[]> {
  const byAgent = new Map<string, Job[]>();
  for (const record of agents) {
    if (record.archived_at || !record.spec.enabled) continue;
    if (only !== undefined && record.name !== only) continue;
    const group = groupOfDoc(record);
    const jobs = agentJobs(record, skills).jobs.filter((j) => !sourceGroups || (sourceGroups.get(j.effective.source) ?? DEFAULT_GROUP) === group);
    if (jobs.length > 0) byAgent.set(record.name, jobs);
  }
  return byAgent;
}

/** The value at a dotted path of a webhook's JSON body, as a key; empty when there is none */
function keyAt(body: string, path: string): string {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    return "";
  }
  for (const part of path.split(".")) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return "";
    value = (value as Record<string, unknown>)[part];
  }
  if (typeof value === "string") return value.trim().slice(0, 200);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

/**
 * The conversation keys of an item for a trigger: a mail's
 * Message-IDs (its own, In-Reply-To, References), a webhook's value at the
 * trigger's delivery_key, a Notion page's ID; each within its source.
 */
async function threadKeys(job: Job, head: InboxHead, item: () => Promise<IncomingItem | undefined>): Promise<string[]> {
  if (head.thread && head.thread.length > 0) {
    const kind = head.kind === "notion" ? "notion" : "mail";
    return head.thread.map((id) => `${kind}:${head.source}:${id}`);
  }
  if (head.kind === "webhook" && job.deliveryKey) {
    const full = await item();
    const key = full ? keyAt(full.payload.bodyText, job.deliveryKey) : "";
    return key ? [`wh:${head.source}:${key}`] : [];
  }
  return [];
}

/**
 * One queued run for every taker whose trigger takes the item; none for an
 * agent that has had a run for it. A trigger with delivery join_running puts
 * an item of a conversation with an open run into that run instead; one with
 * overlap skip drops the item while a run of it is open.
 */
async function offer(deps: RouterDeps, byAgent: ReadonlyMap<string, Job[]>, head: InboxHead, only?: readonly string[]): Promise<string[]> {
  const runs: string[] = [];
  let full: Promise<IncomingItem | undefined> | undefined;
  const item = (): Promise<IncomingItem | undefined> => (full ??= deps.inbox.get(head.id));
  for (const [agent, jobs] of byAgent) {
    if (only && !only.includes(agent)) continue;
    const job = jobs.find((j) => matches(j, head));
    if (!job) continue;
    const keys = await threadKeys(job, head, item);
    if (job.delivery === "join_running" && keys.length > 0) {
      const it = await item();
      const joined = it ? await deps.store.joinRun({ agent, itemId: head.id, keys, from: head.from || head.source, text: joinedItemText(it) }) : null;
      if (joined && "routed" in joined) continue;
      if (joined) {
        deps.log(`✉️  ${job.label}: „${head.subject}“ geht in den laufenden Lauf ${joined.joined} desselben Vorgangs`);
        continue;
      }
    }
    if (job.overlap === "skip" && (await deps.store.hasOpenRun(agent, job.trigger))) {
      deps.log(`⏭  ${job.label}: ein Lauf ist noch nicht fertig, „${head.subject}“ übersprungen (overlap: skip)`);
      continue;
    }
    const runId = uuidv7();
    try {
      await deps.store.createRun({
        runId,
        skill: job.label,
        agent,
        trigger: job.trigger,
        agentVersion: job.agentVersion,
        source: head.source,
        itemId: head.id,
        subject: head.subject,
        mode: job.effective.fast_path ? "fast_path" : "agent",
        attempt: 1,
        ...(keys.length > 0 ? { threadKeys: keys } : {}),
      });
      runs.push(runId);
    } catch (err) {
      // Routed before (up to a crash, or by an earlier offer): the run is there already
      if (!(err instanceof RunExists)) throw err;
    }
  }
  return runs;
}

/** Makes the runs for the items not routed yet; returns how many runs it queued. */
export async function routeInbox(deps: RouterDeps, agents: readonly AgentRecord[], skills: ReadonlyMap<string, SkillText>): Promise<number> {
  const byAgent = takers(agents, skills, undefined, deps.sourceGroups);
  let queued = 0;
  for (const head of await deps.inbox.unrouted()) {
    // An item a run gave back unread goes again to that agent only, not to every agent there is
    const runs = await offer(deps, byAgent, head, head.reoffer);
    queued += runs.length;
    // A manual run is meant for one agent: say so when it found no taker
    if (head.addressee !== undefined && runs.length === 0) {
      deps.log(
        agents.some((a) => a.name === head.addressee && !a.archived_at)
          ? `⚠️  Manuelles Item ${head.id} für "${head.addressee}": kein Trigger des Agenten nimmt es an, verworfen`
          : `⚠️  Manuelles Item ${head.id} für "${head.addressee}": den Agenten gibt es nicht mehr, verworfen`,
      );
    }
    await deps.inbox.markRouted(head.id, runs, head.route_gen ?? 0);
  }
  return queued;
}

/**
 * Offers the items of `sources` that arrived at or after `since` again: to every
 * switched-on agent, or to `agent` alone. An agent gets a run only for an item
 * it has had none for, so offering twice makes nothing twice. `from` names when
 * each source was made: none of its items from before then (those
 * of a deleted source of the same name, perhaps another group's). Returns how
 * many runs it queued.
 */
export async function offerAgain(
  deps: RouterDeps,
  agents: readonly AgentRecord[],
  skills: ReadonlyMap<string, SkillText>,
  opts: { sources: readonly string[]; since: string; agent?: string; from?: ReadonlyMap<string, string> },
): Promise<number> {
  const byAgent = takers(agents, skills, opts.agent, deps.sourceGroups);
  if (byAgent.size === 0) return 0;
  let queued = 0;
  let after: InboxHead | undefined;
  for (;;) {
    const page = await deps.inbox.since(opts.sources, opts.since, 200, after, opts.from);
    for (const head of page) {
      const runs = await offer(deps, byAgent, head);
      queued += runs.length;
      await deps.inbox.addRuns(head.id, runs);
    }
    if (page.length < 200) break;
    after = page[page.length - 1];
  }
  return queued;
}

export interface DispatchDeps extends RouterDeps {
  runner: Runner;
  /** Runs a worker of an ended process had: resumed before the queue */
  resume?: readonly RunRow[];
  /** The agent as saved now, read before each run; without it, the pass's list holds */
  agent?: (name: string) => Promise<AgentRecord | null>;
  /** Asked before each run: true ends the pass there (the daemon is stopping) */
  shouldStop?: () => boolean;
}

export interface DispatchSummary {
  /** Runs worked in this pass (without those that ended with nothing to do) */
  runs: number;
  byStatus: Record<string, number>;
  /** Queued runs left waiting for their agent */
  waiting: number;
  /** Agents with a run worked in this pass */
  agentsActive: number;
  /** Runs are left that this pass did not get to: the next pass should come at once */
  more: boolean;
}

/** A queued run that can never run: cancelled from the queue, with the reason. */
/** Ends a queued run that cannot run any more (its agent, trigger or item is gone) */
export async function cancelQueued(store: StateStore, run: RunRow, reason: string): Promise<void> {
  // The words the router and the dispatcher give, in the reader's language beside them
  const line = endLineOf(reason, [
    rowLine("end.agent_gone", { agent: run.agent }),
    rowLine("end.trigger_gone", { trigger: run.trigger, agent: run.agent }),
    rowLine("end.trigger_off", { trigger: run.trigger }),
    rowLine("end.item_missing"),
  ]);
  // With the run's own epoch: one back in the queue after a decision has one above 0
  await store.cancelQueued(run.run_id, reason, line);
}

/** Works the queued runs, oldest first, one after the other — at most `limit` of them. */
export async function dispatchQueued(
  deps: DispatchDeps,
  agents: readonly AgentRecord[],
  skills: ReadonlyMap<string, SkillText>,
  limit = MAX_RUNS_PER_PASS,
): Promise<DispatchSummary> {
  const records = new Map(agents.filter((a) => !a.archived_at).map((a) => [a.name, a]));
  // Sleeping runs whose time has come go back into the queue first
  await fireDueWaits(deps.store, {
    log: deps.log,
    inbox: deps.inbox,
    triggerNow: triggerOf(async (name) => (deps.agent ? await deps.agent(name) : records.get(name))),
  });
  // Self-made schedules whose occurrence has come: into the run that made them, or a new run in the queue below
  await fireDueSchedules(deps.store, { agent: async (name) => (deps.agent ? await deps.agent(name) : records.get(name)), log: deps.log }).catch((err: unknown) => {
    deps.log(`✖ Zeitpläne: ${err instanceof Error ? err.message : String(err)}`);
  });
  // Who waits, asked once per agent with queued runs (a budget used up stays used up in a pass)
  const held = new Map<string, string>();
  const offTriggers: Array<{ agent: string; trigger: string }> = [];
  const queuedBefore = await deps.store.queuedByTrigger();
  for (const name of new Set(queuedBefore.map((q) => q.agent))) {
    const record = records.get(name);
    if (!record) continue; // gone: its runs are cancelled when they come up
    const why = await heldReason(record, deps.store, skills);
    if (why) held.set(name, why);
  }
  for (const q of queuedBefore) {
    const trigger = records.get(q.agent)?.spec.triggers.find((t) => t.id === q.trigger);
    if (!held.has(q.agent) && trigger && !trigger.enabled) offTriggers.push({ agent: q.agent, trigger: q.trigger });
  }

  const byStatus: Record<string, number> = {};
  const active = new Set<string>();
  let runs = 0;

  // First the runs an ended process left running: resumed where they stopped, whatever waits in the queue
  for (const run of deps.resume ?? []) {
    try {
      const record = (deps.agent ? await deps.agent(run.agent) : records.get(run.agent)) ?? undefined;
      // A run that began goes on even when its trigger was switched off since
      const job = record && !record.archived_at ? agentJobs(record, skills, { includeDisabled: true }).jobs.find((j) => j.trigger === run.trigger) : undefined;
      const item = await deps.inbox.get(run.item_id);
      if (!job || !item) {
        await deps.runner.abandon(run.run_id, !job ? `Den Agenten oder Trigger von ${run.agent} gibt es nicht mehr; der Lauf lässt sich nicht fortsetzen` : "Das Item fehlt in der Inbox; der Lauf lässt sich nicht fortsetzen", { expiredOnly: true });
        continue;
      }
      // A skill bundle withdrawn since, or a pause, holds it in the queue as it holds a run from there
      const why = record ? await heldReason(record, deps.store, skills, { started: true }) : null;
      if (why) {
        if (await deps.store.requeueRun(run.run_id, why)) deps.log(`⏸  Lauf ${run.run_id} (${run.agent}) wartet wieder in der Warteschlange: ${why}`);
        continue;
      }
      active.add(run.agent);
      // Only once its lease ran out: a run another process still works on stays with it
      const res = await deps.runner.resumeRun(run, job, item, { expiredOnly: true });
      runs++;
      byStatus[res.status] = (byStatus[res.status] ?? 0) + 1;
    } catch (err) {
      // Another worker took it, or it ended in the meantime: nothing to do here
      if (err instanceof RunTaken) continue;
      deps.log(`✖ Fortsetzen von Lauf ${run.run_id} (${run.agent}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  /** Runs that broke in this pass: they stay queued, and the pass does not take them again */
  const seen: string[] = [];
  let more = false;
  // Runs back in the queue after a decision on an approval: they began, so they go on first, even when their
  // trigger or agent was switched off since or the day's runs are used up; a pause or a missing skill bundle
  // still holds them
  const heldStarted = new Set<string>();
  const startedSeen: string[] = [];
  started: for (;;) {
    // Page by page, past agents that wait and past runs seen: blocked ones never hide others
    const page = await deps.store.queuedRuns(20, { started: true, agents: [...heldStarted], runs: startedSeen });
    if (page.length === 0) break;
    for (const run of page) {
      if (runs >= limit || deps.shouldStop?.()) {
        more = true;
        break started;
      }
      startedSeen.push(run.run_id);
      try {
        const record = (deps.agent ? await deps.agent(run.agent) : records.get(run.agent)) ?? undefined;
        if (!record || record.archived_at) {
          await cancelQueued(deps.store, run, `Den Agenten "${run.agent}" gibt es nicht mehr`);
          continue;
        }
        if (await heldReason(record, deps.store, skills, { started: true })) {
          heldStarted.add(run.agent);
          continue;
        }
        const job = agentJobs(record, skills, { includeDisabled: true }).jobs.find((j) => j.trigger === run.trigger);
        const item = await deps.inbox.get(run.item_id);
        if (!job || !item) {
          await cancelQueued(deps.store, run, !job ? `Den Trigger "${run.trigger}" von "${run.agent}" gibt es nicht mehr` : "Das Item fehlt in der Inbox");
          continue;
        }
        active.add(run.agent);
        const res = await deps.runner.runQueued(run, job, item);
        runs++;
        byStatus[res.status] = (byStatus[res.status] ?? 0) + 1;
      } catch (err) {
        if (err instanceof RunTaken) continue;
        deps.log(`✖ Lauf ${run.run_id} (${run.agent}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (page.length < 20) break;
  }
  outer: for (;;) {
    if (more) break;
    const page = await deps.store.queuedRuns(20, { agents: [...held.keys()], triggers: offTriggers, runs: seen, started: false });
    if (page.length === 0) break;
    for (const run of page) {
      if (runs >= limit || deps.shouldStop?.()) {
        more = true;
        break outer;
      }
      // Held since the page was read (a budget used up by the run before)
      if (held.has(run.agent)) continue;
      try {
        const record = (deps.agent ? await deps.agent(run.agent) : records.get(run.agent)) ?? undefined;
        if (!record || record.archived_at) {
          await cancelQueued(deps.store, run, `Den Agenten "${run.agent}" gibt es nicht mehr`);
          continue;
        }
        const trigger = record.spec.triggers.find((t) => t.id === run.trigger);
        if (!trigger) {
          await cancelQueued(deps.store, run, `Den Trigger "${run.trigger}" von "${run.agent}" gibt es nicht mehr`);
          continue;
        }
        if (!trigger.enabled) {
          offTriggers.push({ agent: run.agent, trigger: run.trigger });
          continue;
        }
        const why = await heldReason(record, deps.store, skills);
        if (why) {
          held.set(run.agent, why);
          continue;
        }
        const job = agentJobs(record, skills).jobs.find((j) => j.trigger === run.trigger);
        const item = await deps.inbox.get(run.item_id);
        if (!job || !item) {
          await cancelQueued(deps.store, run, !job ? `Der Trigger "${run.trigger}" läuft nicht` : "Das Item fehlt in der Inbox");
          continue;
        }
        active.add(run.agent);
        const res = await deps.runner.runQueued(run, job, item);
        if (res.status === "skipped") continue;
        runs++;
        byStatus[res.status] = (byStatus[res.status] ?? 0) + 1;
      } catch (err) {
        // Another worker took it, or it ended in the meantime: nothing to do here
        if (err instanceof RunTaken) continue;
        // The agent's budget of the day ran out when the run was taken: it waits with the agent's other runs
        if (err instanceof BudgetExhausted) {
          held.set(run.agent, `Agent "${run.agent}": Tagesbudget erreicht (${err.max} Läufe)`);
          continue;
        }
        // One run that breaks does not stop the others; it stays queued for the next pass
        seen.push(run.run_id);
        deps.log(`✖ Lauf ${run.run_id} (${run.agent}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // What is left waiting, and why
  let waiting = 0;
  const offKeys = new Set(offTriggers.map((t) => `${t.agent}\u0000${t.trigger}`));
  const told = new Map<string, number>();
  for (const q of await deps.store.queuedByTrigger()) {
    const why = held.get(q.agent) ?? (offKeys.has(`${q.agent}\u0000${q.trigger}`) ? `Trigger "${q.agent}/${q.trigger}" ist ausgeschaltet` : undefined);
    if (!why) continue;
    waiting += q.count;
    told.set(why, (told.get(why) ?? 0) + q.count);
  }
  for (const [why, n] of told) deps.log(`⏸  ${why} — ${n} wartende(r) Lauf/Läufe bleiben stehen`);
  return { runs, byStatus, waiting, agentsActive: active.size, more };
}
