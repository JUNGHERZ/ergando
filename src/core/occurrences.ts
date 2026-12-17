// The occurrences the month views count (agents.month, system.metrics): of
// the self-made schedules and of the cron sources, from now to a month's end,
// often thousands of each. croner takes some 40 µs for one, and counted in one
// go fifty schedules every 15 minutes would hold the event loop for seconds.
// So a call steps in slices of a few milliseconds with the event loop
// in between, within a budget of steps (past it the count stops, and the
// answer says so as it does at PLANNED_MAX), and what it stepped through stays
// in a cache by the day: many schedules share an expression and a zone (every
// 15 minutes in Europe/Berlin) and differ only in their offset, and a day of
// an expression, once stepped through, is the same for every later call.

import { Cron } from "croner";

const DAY_MS = 86_400_000;
/** Occurrences the cache keeps at most, over all its days (8 bytes each), and days at most */
const MAX_KEPT = 250_000;
const MAX_DAYS = 20_000;
/** The longest stretch a call steps before the event loop gets its turn */
const SLICE_MS = 8;
/** The steps one call may take (some 40 µs each): about two seconds of stepping, in slices */
export const STEP_BUDGET = 50_000;

/** The steps one call may still take, and when it last gave the event loop its turn */
export class StepBudget {
  private left: number;
  private since = performance.now();
  constructor(max = STEP_BUDGET) {
    this.left = max;
  }

  /** One step; false when none is left */
  take(): boolean {
    if (this.left <= 0) return false;
    this.left--;
    return true;
  }

  /** The event loop's turn, once the call has held it for a slice */
  async pause(): Promise<void> {
    if (performance.now() - this.since < SLICE_MS) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.since = performance.now();
  }
}

/** The occurrences of an expression in a zone on a day (from 00:00 UTC), oldest first; least recently used first */
const days = new Map<string, number[]>();
let kept = 0;

function recall(key: string): number[] | undefined {
  const times = days.get(key);
  if (times) {
    days.delete(key);
    days.set(key, times);
  }
  return times;
}

function remember(key: string, times: number[]): void {
  const before = days.get(key);
  if (before) {
    days.delete(key);
    kept -= before.length;
  }
  days.set(key, times);
  kept += times.length;
  while (kept > MAX_KEPT || days.size > MAX_DAYS) {
    const oldest = days.keys().next();
    if (oldest.done) break;
    kept -= days.get(oldest.value)?.length ?? 0;
    days.delete(oldest.value);
  }
}

/** The cache emptied (tests) */
export function forgetOccurrences(): void {
  days.clear();
  kept = 0;
}

/** A day stepped through from its first occurrence: its occurrences, and the first one after it (null: none ever) */
async function stepDay(cron: Cron, day: number, first: number | null, steps: StepBudget): Promise<{ times: number[]; after: number | null } | null> {
  const end = day + DAY_MS;
  const times: number[] = [];
  let next = first;
  while (next !== null && next < end) {
    times.push(next);
    await steps.pause();
    if (!steps.take()) return null;
    next = cron.nextRun(new Date(next))?.getTime() ?? null;
  }
  return { times, after: next };
}

/**
 * The occurrences of a cron expression (as croner reads it) in a zone from `from` (included) to `to` (excluded),
 * each `shift` milliseconds later (a self-made schedule's offset), at most `max`: from the days the cache keeps,
 * the others stepped through within `steps`. `capped`: the span holds more than `max`; `cut`: the steps ran out
 * first, and the count stopped there.
 */
export async function cronTimes(
  expr: string,
  tz: string,
  from: number,
  to: number,
  max: number,
  steps: StepBudget,
  shift = 0,
): Promise<{ at: number[]; capped: boolean; cut: boolean }> {
  const at: number[] = [];
  const lo = from - shift;
  const hi = to - shift;
  let cron: Cron | undefined;
  // The first occurrence from the next day on, where stepping the day before told it: days before it have none
  let after: number | null | undefined;
  for (let day = Math.floor(lo / DAY_MS) * DAY_MS; day < hi; day += DAY_MS) {
    const key = `${tz}\u0000${expr}\u0000${day}`;
    let times = recall(key);
    if (times) after = undefined;
    else if (after !== undefined && (after === null || after >= day + DAY_MS)) {
      times = [];
      remember(key, times);
    } else {
      cron ??= new Cron(expr, { timezone: tz, paused: true });
      let first: number | null;
      if (after !== undefined) first = after;
      else {
        if (!steps.take()) return { at, capped: true, cut: true };
        first = cron.nextRun(new Date(day - 1))?.getTime() ?? null;
      }
      const stepped = await stepDay(cron, day, first, steps);
      if (!stepped) return { at, capped: true, cut: true };
      times = stepped.times;
      after = stepped.after;
      remember(key, times);
    }
    for (const t of times) {
      if (t < lo || t >= hi) continue;
      if (at.length >= max) return { at, capped: true, cut: false };
      at.push(t + shift);
    }
    await steps.pause();
  }
  return { at, capped: false, cut: false };
}
