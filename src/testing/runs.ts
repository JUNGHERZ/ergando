// Runs for tests: a run is written only through its events, so
// a test that needs a finished run queues it, takes it and ends it here, with
// whatever events and figures it wants to see.

import type { NewRun, StateStore } from "../core/store.js";
import { fromLegacyStatus, type NewEvent, type RunOutcome, type RunStatus, type RunSummary } from "../core/run-log.js";

export interface SeedRun extends NewRun {
  /** The end: a status of the status model, or one of the older short words (ok, escalated, error, interrupted, skipped) */
  status?: RunStatus | "ok" | "escalated" | "error" | "interrupted" | "skipped";
  outcome?: RunOutcome | null;
  /** Events between the start and the end, e.g. a model answer and a tool result */
  events?: NewEvent[];
  summary?: RunSummary;
}

/** Queues, takes and (unless the status is running or queued) ends a run; returns the epoch it was written with. */
export async function seedRun(store: StateStore, run: SeedRun): Promise<{ epoch: number }> {
  const { status = "succeeded", outcome, events = [], summary, ...base } = run;
  await store.createRun(base);
  if (status === "queued") return { epoch: 0 };
  const { epoch } = await store.claimRun(base.runId, "test");
  for (const ev of events) await store.appendEvent(base.runId, epoch, ev);
  if (status === "running") return { epoch };
  const legacy = fromLegacyStatus(status);
  const to = legacy ? legacy.status : (status as RunStatus);
  await store.appendEvent(base.runId, epoch, {
    type: "run.status",
    data: {},
    status: to,
    outcome: outcome !== undefined ? outcome : (legacy?.outcome ?? null),
    ...(summary ? { summary } : {}),
  });
  return { epoch };
}
