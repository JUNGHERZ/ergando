// Firing self-made schedules (self-scheduled runs). A schedule an agent made
// in a run (schedule.create) comes due in the pool's round, next to the
// sleeping runs' timers, and in the router's pass where no pool works. Each
// occurrence is handled exactly once, also with two processes at it: the store
// moves the schedule on in the same transaction as it delivers the occurrence.
// After a pause of the daemon a schedule fires once, then its next occurrence
// is counted from now, not once per occurrence it missed.
//
// An occurrence goes into the run that made the schedule while that is open
// (queued, running, sleeping, waiting for an approval): a message on the
// join_running way in a fixed form, the task in a data block; a sleeping run
// wakes. Otherwise it starts a new run of that run's trigger: an item from the
// schedule into the inbox, routed to this agent and trigger alone, the task as
// the item's text. Its rights are the agent's narrowed by that trigger as they
// are then, and it counts to the agent's daily budget like any run (a paused
// agent's or one over its budget waits in the queue). The open run holds one
// unread occurrence of a schedule at most: the next ones are skipped (pending)
// until it has read it; and one it never reads, because it ends other than
// plainly, starts that run at its end.
//
// What the agent is now decides: in the trash, the schedule ends
// (agent_deleted); without schedule.create among its tools, as narrowed by the
// trigger, it ends at its next occurrence (revoked). A trigger that is gone,
// switched off, on a fast path or no longer valid, a switched-off agent, or a
// run of the trigger still open where the trigger skips then: the occurrence
// is skipped and counted with its reason.

import { randomBytes } from "node:crypto";
import { itemId, uuidv7 } from "../core/ids.js";
import {
  delivered,
  nextOccurrence,
  occurrenceText,
  type OccurrenceText,
  type ScheduleEndReason,
  type ScheduleRow,
  type ScheduleSkipReason,
} from "../core/schedule.js";
import type { ScheduleFire, ScheduleFired, StateStore } from "../core/store.js";
import { TERMINAL } from "../core/run-log.js";
import { effectiveTrigger } from "../registry/narrow.js";
import type { AgentRecord } from "../registry/store.js";
import type { IncomingItem } from "../triggers/types.js";
import type { EventBus } from "./bus.js";

/** The kind of item an occurrence starts a run with */
export const SCHEDULE_ITEM_KIND = "schedule";

export interface ScheduleDeps {
  /** The agent as saved now, the trash included */
  agent: (name: string) => Promise<AgentRecord | null | undefined>;
  now?: Date;
  bus?: EventBus;
  log?: (line: string) => void;
}

/** Due schedules read at a time */
const PAGE = 50;

/** The item an occurrence starts a run with: from the schedule, for its agent and trigger alone, the task as its text */
export function scheduleItem(s: ScheduleRow, occurrence: string): IncomingItem {
  return {
    source: `schedule:${s.id}`,
    kind: SCHEDULE_ITEM_KIND,
    id: itemId("sch", s.id, occurrence),
    folder: "schedule",
    payload: {
      from: `schedule:${s.id}`,
      to: [],
      subject: `Termin des Zeitplans ${s.id}`,
      date: occurrence,
      bodyText: s.task,
      seen: false,
      attachments: [],
      meta: {
        agent: s.agent,
        trigger: s.trigger,
        schedule: s.id,
        occurrence,
        tz: s.tz,
        kind: s.kind,
        ...(s.cron !== undefined ? { cron: s.cron } : {}),
        ...(s.run_no !== null ? { run_no: String(s.run_no) } : {}),
        created_in: s.run_id,
        ...(s.note !== undefined ? { note: s.note } : {}),
      },
    },
  };
}

/** The occurrence an item of a schedule carries; null for any other item */
export function occurrenceOfItem(item: IncomingItem): OccurrenceText | null {
  if (item.kind !== SCHEDULE_ITEM_KIND) return null;
  const m = item.payload.meta;
  const no = Number(m.run_no);
  return {
    id: m.schedule ?? "",
    occurrence: m.occurrence ?? item.payload.date,
    tz: m.tz ?? "UTC",
    kind: m.kind === "at" ? "at" : "cron",
    ...(m.cron !== undefined ? { cron: m.cron } : {}),
    run_no: m.run_no !== undefined && Number.isInteger(no) ? no : null,
    task: item.payload.bodyText,
    ...(m.note !== undefined ? { note: m.note } : {}),
  };
}

function textOf(s: ScheduleRow, occurrence: string): OccurrenceText {
  return {
    id: s.id,
    occurrence,
    tz: s.tz,
    kind: s.kind,
    ...(s.cron !== undefined ? { cron: s.cron } : {}),
    run_no: s.run_no,
    task: s.task,
    ...(s.note !== undefined ? { note: s.note } : {}),
  };
}

export type ScheduleStanding = { kind: "deliver"; version: number } | { kind: "skip"; reason: ScheduleSkipReason } | { kind: "end"; reason: ScheduleEndReason };

/**
 * What becomes of a schedule's next occurrence by its agent as saved now (the trash included), without the runs
 * that are open: delivered, skipped with a reason, or the schedule ends. agents.month and system.metrics count
 * the occurrences of those it delivers.
 */
export function standing(record: AgentRecord | null | undefined, s: Pick<ScheduleRow, "trigger">): ScheduleStanding {
  if (!record || record.archived_at) return { kind: "end", reason: "agent_deleted" };
  const spec = record.spec;
  if (!spec.tools.includes("schedule.create")) return { kind: "end", reason: "revoked" };
  const trigger = spec.triggers.find((t) => t.id === s.trigger);
  if (!trigger) return { kind: "skip", reason: "trigger_gone" };
  const { effective, issues } = effectiveTrigger(spec, trigger);
  // The trigger narrowed the tool away: the agent may no longer make schedules there
  if (!effective.tools.includes("schedule.create")) return { kind: "end", reason: "revoked" };
  if (issues.length > 0) return { kind: "skip", reason: "trigger_invalid" };
  if (!spec.enabled) return { kind: "skip", reason: "agent_off" };
  if (!trigger.enabled) return { kind: "skip", reason: "trigger_off" };
  // Restricted (agent or trigger): a run would reach no model and only escalate, each occurrence anew; lifted, they deliver again
  if (effective.restricted) return { kind: "skip", reason: "restricted" };
  if (trigger.fast_path) return { kind: "skip", reason: "fast_path" };
  return { kind: "deliver", version: record.version };
}

/**
 * What becomes of an occurrence, by the agent as it is now and the runs that are open. The open run that made
 * the schedule holds one unread occurrence of it at most: while it has not read the last one, the
 * next is skipped (pending), so a run waiting days for an approval gathers no heap of them that would all start
 * runs at its end. Into that run an occurrence starts no run; otherwise a trigger with overlap: skip skips while
 * one of its runs is open, and so does a message the run then never reads (`overlapSkip`).
 */
async function decide(store: StateStore, s: ScheduleRow, deps: ScheduleDeps): Promise<ScheduleStanding | { kind: "deliver"; version: number; overlapSkip: boolean }> {
  const record = await deps.agent(s.agent);
  const now = standing(record, s);
  if (now.kind !== "deliver") return now;
  const creator = await store.getRun(s.run_id);
  const open = creator !== undefined && !TERMINAL.has(creator.status);
  if (open && (await store.hasUnreadOccurrence(s.run_id, s.id))) return { kind: "skip", reason: "pending" };
  const overlapSkip = record?.spec.triggers.find((t) => t.id === s.trigger)?.overlap === "skip";
  if (overlapSkip && !open && (await store.hasOpenRun(s.agent, s.trigger))) return { kind: "skip", reason: "overlap" };
  return { ...now, overlapSkip };
}

/** One due schedule: decided, then handed to the store, which handles it once */
async function fireOne(store: StateStore, s: ScheduleRow, nowMs: number, deps: ScheduleDeps): Promise<ScheduleFired | null> {
  const due = s.next_at;
  if (!due) return null;
  const decision = await decide(store, s, deps);
  if (decision.kind === "end") return store.fireSchedule(s.id, { due, action: decision, next: null });
  // The next occurrence counts from now: after a pause one occurrence fired, not each one missed
  const nextMs = nextOccurrence(s, Math.max(nowMs, Date.parse(due)));
  const count = delivered(s) + (decision.kind === "deliver" ? 1 : 0);
  const end: ScheduleEndReason | undefined =
    s.kind === "at"
      ? decision.kind === "deliver"
        ? "max_runs"
        : "expired"
      : s.max_runs !== undefined && count >= s.max_runs
        ? "max_runs"
        : nextMs === null || nextMs > Date.parse(s.ends_at)
          ? "expired"
          : undefined;
  const moveOn: Pick<ScheduleFire, "next" | "end"> = end !== undefined || nextMs === null ? { next: null, ...(end ? { end } : { end: "expired" }) } : { next: new Date(nextMs).toISOString() };
  if (decision.kind === "skip") return store.fireSchedule(s.id, { due, action: decision, ...moveOn });
  const nonce = randomBytes(6).toString("hex");
  return store.fireSchedule(s.id, {
    due,
    action: {
      kind: "deliver",
      message: { from: `Zeitplan ${s.id}`, text: occurrenceText(textOf(s, due), nonce, "open") },
      run: { runId: uuidv7(), item: scheduleItem(s, due), skill: `${s.agent}/${s.trigger}`, agentVersion: decision.version, ...("overlapSkip" in decision && decision.overlapSkip ? { overlapSkip: true } : {}) },
    },
    ...moveOn,
  });
}

/**
 * Handles every schedule due by now, each occurrence once (also with another
 * process at it); one that breaks is logged and tried again in the next call.
 * Returns how many occurrences it handled.
 */
export async function fireDueSchedules(store: StateStore, deps: ScheduleDeps): Promise<number> {
  const nowMs = (deps.now ?? new Date()).getTime();
  const now = new Date(nowMs).toISOString();
  const seen = new Set<string>();
  let handled = 0;
  for (;;) {
    const page = await store.dueSchedules(now, PAGE);
    const due = page.filter((s) => !seen.has(s.id));
    for (const s of due) {
      seen.add(s.id);
      try {
        const fired = await fireOne(store, s, nowMs, deps);
        if (!fired) continue;
        handled++;
        const label = `${s.agent}/${s.trigger}`;
        if (fired.kind === "run") deps.log?.(`🗓  Zeitplan ${s.id} (${label}): Termin ${s.next_at} startet Lauf ${fired.run_id}`);
        else if (fired.kind === "message") {
          deps.log?.(`🗓  Zeitplan ${s.id} (${label}): Termin ${s.next_at} geht in den Lauf ${fired.run_id}, der ihn anlegte`);
          if (fired.woke) deps.bus?.emit("run:changed", { runId: fired.run_id, status: "queued", why: "woken" });
        } else if (fired.kind === "skipped") deps.log?.(`⏭  Zeitplan ${s.id} (${label}): Termin ${s.next_at} ausgelassen (${fired.reason})`);
        else deps.log?.(`⏹  Zeitplan ${s.id} (${label}) beendet (${fired.reason})`);
      } catch (err) {
        deps.log?.(`✖ Zeitplan ${s.id} (${s.agent}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (page.length < PAGE || due.length === 0) break;
  }
  return handled;
}
