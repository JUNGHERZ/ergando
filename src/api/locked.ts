// Locked work and the assistant. `restricted` marks work that no
// model may ever see (CONCEPTS.md, "Lock flag"); the runner keeps it from a
// run's model. The assistant is a model too: whatever it reads of such work
// through the operations — subjects, senders, texts, details, arguments,
// attachment names and notes of runs, items, escalations, waits and schedules —
// is replaced with a marker that names the lock's reason. Whether work is
// locked goes by the agents and triggers as they are now (a run keeps no lock
// of its own): the agent's lock, else its trigger's; an item is locked when one
// of its runs is, or when a locked trigger takes it. Every other caller reads
// all of it as before.

import type { OpContext } from "./catalog.js";
import type { ActivityRow, ThreadRow, WaitRow } from "../core/run-log.js";
import type { EscalationRow, RunRow } from "../core/store.js";
import type { ScheduleRow } from "../core/schedule.js";
import { matchesCriteria } from "../engine/jobs.js";
import type { Restricted, Trigger } from "../registry/index.js";
import type { ItemHead } from "../triggers/types.js";

/** What the assistant reads in place of locked content: unmistakable for content, with the lock's reason */
export function withheld(lock: Restricted): string {
  return `[locked: ${lock.reason} — withheld from the assistant]`;
}

export interface Locks {
  /** The lock of what an agent's trigger did (a run, an escalation, a schedule): the agent's, else the trigger's */
  of(agent: string | null | undefined, trigger: string | null | undefined): Restricted | undefined;
  /** The lock of an agent or of any of its triggers: for what the agent keeps across its runs (its sandbox) */
  anyOf(agent: string): Restricted | undefined;
  /** The lock of an item: one of its runs is locked, or a locked trigger takes it */
  item(head: ItemHead, runs?: ReadonlyArray<{ agent: string; trigger: string }>): Restricted | undefined;
  /** The lock of a locked trigger on a source, whatever it takes: for an item whose head is not known whole */
  source(name: string): Restricted | undefined;
}

/** Whether a trigger of an agent takes an item, read or unread */
function takes(agent: string, trigger: Trigger, head: ItemHead): boolean {
  // An occurrence of a self-made schedule is for its agent and the trigger whose run made it
  if (head.kind === "schedule" && head.source.startsWith("schedule:")) return head.addressee === agent && head.trigger === trigger.id;
  if (head.source !== trigger.source) return false;
  if (head.addressee !== undefined && head.addressee !== agent) return false;
  try {
    return matchesCriteria({ ...trigger.match, unseen_only: false }, head);
  } catch {
    // A pattern that does not compile takes nothing in a run either; here it withholds rather than shows
    return true;
  }
}

/** The locks for a call of the assistant; null for every other caller, who reads everything as it is */
export async function assistantLocks(ctx: OpContext): Promise<Locks | null> {
  if (ctx.via !== "assistant") return null;
  const [live, trash] = await Promise.all([ctx.rt.agentRegistry.listAgents(), ctx.rt.agentRegistry.listAgents({ archived: true })]);
  const agents = new Map<string, { lock: Restricted | undefined; triggers: Map<string, Restricted | undefined> }>();
  // An agent in the trash still has its runs; one of the same name in use is the one that counts
  for (const a of [...trash, ...live]) {
    agents.set(a.name, { lock: a.spec.restricted, triggers: new Map(a.spec.triggers.map((tr) => [tr.id, tr.restricted])) });
  }
  // Only agents in use take items
  const takers = live.flatMap((a) =>
    a.spec.triggers.flatMap((tr) => {
      const lock = a.spec.restricted ?? tr.restricted;
      return lock ? [{ agent: a.name, trigger: tr, lock }] : [];
    }),
  );
  const of = (agent: string | null | undefined, trigger: string | null | undefined): Restricted | undefined => {
    const a = agent ? agents.get(agent) : undefined;
    if (!a) return undefined;
    return a.lock ?? (trigger ? a.triggers.get(trigger) : undefined);
  };
  return {
    of,
    anyOf(agent) {
      const a = agents.get(agent);
      return a?.lock ?? [...(a?.triggers.values() ?? [])].find((lock) => lock !== undefined);
    },
    item(head, runs = []) {
      for (const r of runs) {
        const lock = of(r.agent, r.trigger);
        if (lock) return lock;
      }
      return takers.find((t) => takes(t.agent, t.trigger, head))?.lock;
    },
    source(name) {
      return takers.find((t) => t.trigger.source === name)?.lock;
    },
  };
}

/** The trigger of a run's skill name (agent/trigger) */
export function triggerOfSkill(skill: string): string | undefined {
  const i = skill.indexOf("/");
  return i === -1 ? undefined : skill.slice(i + 1);
}

/** A run as the assistant reads it */
export function maskRun<T extends Pick<RunRow, "agent" | "trigger" | "subject" | "detail"> & { detail_line?: unknown }>(locks: Locks | null, run: T): T {
  const lock = locks?.of(run.agent, run.trigger);
  if (!lock) return run;
  // The end's line goes with its detail: its parameters hold what the detail was about
  const { detail_line: _line, ...rest } = run;
  return { ...rest, subject: withheld(lock), detail: withheld(lock) } as T;
}

/** Activity rows of a locked run: what happened stays, what it was about goes */
export function maskRows<T extends Pick<ActivityRow, "detail" | "args" | "input" | "choice" | "line">>(lock: Restricted | undefined, rows: T[]): T[] {
  if (!lock) return rows;
  return rows.map((row) => {
    // The line goes too: its parameters hold what the row was about (a subject, a note, a title)
    const { args: _args, input: _input, choice: _choice, line: _line, ...rest } = row;
    return { ...rest, detail: withheld(lock) } as T;
  });
}

/** The threads of a locked run: their titles go */
export function maskThreads(lock: Restricted | undefined, threads: ThreadRow[]): ThreadRow[] {
  return lock ? threads.map((th) => ({ ...th, title: th.title === null ? null : withheld(lock) })) : threads;
}

/** The waits of a locked run: the agent's note and what a watcher saw go */
export function maskWaits(lock: Restricted | undefined, waits: WaitRow[]): WaitRow[] {
  if (!lock) return waits;
  return waits.map((w) => {
    const { last_seen: _seen, baseline: _baseline, ...rest } = w;
    return { ...rest, note: withheld(lock) };
  });
}

/** An escalation as the assistant reads it */
export function maskEscalation(locks: Locks | null, e: EscalationRow): EscalationRow {
  const lock = locks?.of(e.agent ?? e.skill.split("/")[0], triggerOfSkill(e.skill));
  if (!lock) return e;
  return { ...e, subject: withheld(lock), reason: withheld(lock), ...(e.note !== undefined ? { note: withheld(lock) } : {}) };
}

/** A self-made schedule as the assistant reads it: the task and note its run wrote */
export function maskSchedule(locks: Locks | null, s: ScheduleRow): ScheduleRow {
  const lock = locks?.of(s.agent, s.trigger);
  if (!lock) return s;
  return { ...s, task: withheld(lock), ...(s.note !== undefined ? { note: withheld(lock) } : {}) };
}
