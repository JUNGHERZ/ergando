// The operations on self-made schedules (self-scheduled runs): an agent makes
// them in its runs with schedule.create; here people and their clients list
// them, read one with its next occurrences and the runs it started, and end
// one. They join the catalog in src/api/operations.ts, so REST, MCP and the
// remote CLI have them alike.

import { z } from "zod";
import { delivered, occurrencesIn, parseCron, SCHEDULE_STATES, type ScheduleRow } from "../core/schedule.js";
import { cronTimes, StepBudget } from "../core/occurrences.js";
import { standing } from "../engine/schedules.js";
import type { SaveOrigin } from "../registry/store.js";
import { t, type Locale } from "../i18n/index.js";
import { OpError, op, type OpContext, type Operation } from "./catalog.js";
import { actorText, tokenOrigin } from "./access.js";
import { assistantLocks, maskSchedule } from "./locked.js";
import { agentsInReach } from "./group-access.js";

const Name = z.string().min(1).max(64);
const Limit = z.coerce.number().int().min(1).max(200).default(50);
const ScheduleId = z.string().min(1).max(64);

/** The occurrences schedules.get names ahead */
const NEXT_SHOWN = 10;
/** The runs schedules.get names, newest first */
const RUNS_SHOWN = 20;
/** Schedules read at a time where all of them are counted */
const READ_PAGE = 500;

function notFound(locale: Locale, id: string): OpError {
  return OpError.translated(404, "not_found", locale, "error.not_found", { what: t(locale, "what.schedule"), name: id });
}

/** Who ends a schedule through the API, as versions and the trash name it: the door and the token, never as German text */
function origin(ctx: OpContext): SaveOrigin {
  return { via: ctx.via ?? "rest", token: tokenOrigin(ctx.caller) };
}

/** Who called, for the log */
function who(ctx: OpContext): string {
  return actorText(ctx.caller);
}

/** The occurrences a schedule still has, from its next one on, at most `max`: up to its end and its max_runs */
export function upcoming(s: ScheduleRow, max: number): number[] {
  if (s.state !== "active" || !s.next_at) return [];
  const left = s.max_runs !== undefined ? Math.max(0, s.max_runs - delivered(s)) : max;
  return occurrencesIn(s, Date.parse(s.next_at), Date.parse(s.ends_at) + 1, Math.min(max, left)).at;
}

/** One self-made schedule in a span: the occurrences it will deliver there (each one run, or one message into the run that made it) */
export interface SelfPlanned {
  schedule: ScheduleRow;
  /** Epoch milliseconds, at most `max` */
  at: number[];
  /** The span holds more than `max`: the count stopped there */
  capped: boolean;
}

/**
 * A schedule's occurrences from `from` (included) to `to` (excluded), at most `max`, as occurrencesIn counts them,
 * but stepped in slices within the call's `steps` and kept by the day: `cut` when the steps ran out.
 */
async function occurrencesOf(s: ScheduleRow, from: number, to: number, max: number, steps: StepBudget): Promise<{ at: number[]; capped: boolean; cut: boolean }> {
  if (s.kind === "at") return { ...occurrencesIn(s, from, to, max), cut: false };
  if (from >= to) return { at: [], capped: false, cut: false };
  // An expression croner refuses has no occurrences, as the schedule's stepper has none
  if ("error" in parseCron(s.cron ?? "", s.tz)) return { at: [], capped: false, cut: false };
  return cronTimes((s.cron ?? "").trim().split(/\s+/).join(" "), s.tz, from, to, max, steps, s.offset_min * 60_000);
}

/**
 * What the active self-made schedules will deliver between two instants (agents.month, system.metrics): the
 * occurrences from each one's next on, up to its end and its max_runs, at most `max` of one schedule. Only those of
 * schedules whose agent, trigger and tools let them deliver now; with `agent`, that agent's alone. The occurrences
 * are stepped in slices with the event loop in between, within `steps` for the whole call: a schedule
 * whose count the steps cut short is capped, its count at least that.
 */
export async function selfPlanned(ctx: OpContext, from: number, to: number, max: number, agent?: string, steps = new StepBudget()): Promise<SelfPlanned[]> {
  if (from >= to) return [];
  const records = new Map((await ctx.rt.agentRegistry.listAgents()).map((a) => [a.name, a]));
  const out: SelfPlanned[] = [];
  let before: string | undefined;
  for (;;) {
    const rows = await ctx.rt.store.listSchedules({ state: "active", ...(agent !== undefined ? { agent } : {}) }, READ_PAGE, before);
    for (const s of rows) {
      if (!s.next_at || standing(records.get(s.agent), s).kind !== "deliver") continue;
      const next = Date.parse(s.next_at);
      const end = Date.parse(s.ends_at) + 1;
      let left = s.max_runs !== undefined ? Math.max(0, s.max_runs - delivered(s)) : Infinity;
      // The occurrences before the span use up its max_runs first
      if (left !== Infinity && from > next) {
        const used = await occurrencesOf(s, next, Math.min(from, end), left, steps);
        if (used.cut) {
          out.push({ schedule: s, at: [], capped: true });
          continue;
        }
        left -= used.at.length;
      }
      const cap = Math.min(max, left);
      const { at, capped, cut } = await occurrencesOf(s, Math.max(from, next), Math.min(to, end), cap, steps);
      // Stopped by max_runs, the count is whole; stopped by `max` or by the steps, it is at least that
      out.push({ schedule: s, at, capped: cut || (capped && left > max) });
    }
    if (rows.length < READ_PAGE) break;
    before = rows[rows.length - 1]!.id;
  }
  return out;
}

export const scheduleOps: Operation[] = [
  op({
    name: "schedules.list",
    description:
      "List self-made schedules, newest first: those agents made in their runs with the tool schedule.create (cron or a single time, a task, an end). Of one agent or all, open (state=active) or ended (state=ended, with end_reason: expired, max_runs, cancelled_by_agent, cancelled, revoked, agent_deleted); pages through next_cursor. Each names its agent, the run and trigger that made it, its next occurrence, the runs it started, the occurrences it gave into the run that made it (messages) and those it skipped, with the last reason.",
    method: "GET",
    path: "/api/schedules",
    effect: "read",
    input: z.object({
      agent: Name.optional(),
      state: z.enum(SCHEDULE_STATES as [string, ...string[]]).optional(),
      limit: Limit,
      cursor: z.string().max(64).optional(),
    }),
    async run(ctx, input) {
      // Of the agents a token limited to groups reaches
      const reach = await agentsInReach(ctx);
      const filter = { ...(input.agent ? { agent: input.agent } : {}), ...(reach ? { agents: reach } : {}), ...(input.state ? { state: input.state as ScheduleRow["state"] } : {}) };
      const [rows, locks] = await Promise.all([ctx.rt.store.listSchedules(filter, input.limit + 1, input.cursor), assistantLocks(ctx)]);
      const schedules = rows.slice(0, input.limit);
      const last = schedules[schedules.length - 1];
      // Locked work reaches the assistant's model as a marker
      return { schedules: schedules.map((sc) => maskSchedule(locks, sc)), ...(rows.length > input.limit && last ? { next_cursor: last.id } : {}) };
    },
  }),
  op({
    name: "schedules.get",
    description:
      "A self-made schedule with its next ten occurrences (ISO-8601 in UTC; up to its end and its max_runs) and the newest twenty runs it started (number, start, status, outcome; an open run with the step it is at, `step` as runs.list names it).",
    method: "GET",
    path: "/api/schedules/:id",
    effect: "read",
    input: z.object({ id: ScheduleId }),
    async run(ctx, input) {
      const schedule = await ctx.rt.store.getSchedule(input.id);
      if (!schedule) throw notFound(ctx.locale, input.id);
      const runs = await ctx.rt.store.scheduleRuns(input.id, RUNS_SHOWN);
      return {
        schedule: maskSchedule(await assistantLocks(ctx), schedule),
        next: upcoming(schedule, NEXT_SHOWN).map((n) => new Date(n).toISOString()),
        runs: runs.map((r) => ({ run_id: r.run_id, no: r.no ?? null, ts_start: r.ts_start, status: r.status, outcome: r.outcome, ...(r.current ? { step: r.current.step } : {}) })),
      };
    },
  }),
  op({
    name: "schedules.cancel",
    description:
      "End a self-made schedule: it delivers no more occurrences (end_reason cancelled, with who ended it). Runs it started go on. Ending a schedule that has ended changes nothing (cancelled: false).",
    method: "POST",
    path: "/api/schedules/:id/cancel",
    effect: "write",
    input: z.object({ id: ScheduleId }),
    async run(ctx, input) {
      const res = await ctx.rt.store.cancelSchedule(input.id, origin(ctx));
      if (!res) throw notFound(ctx.locale, input.id);
      if (res.cancelled) console.log(`[schedule] ${input.id} (${res.schedule.agent}) beendet durch ${who(ctx)}`);
      return { schedule: res.schedule, cancelled: res.cancelled };
    },
  }),
];
