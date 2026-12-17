// What a run shows as: the status model queued → running ⇄
// waiting_approval → succeeded | failed | cancelled, with the outcome beside
// a finished run, read as one word for badges, icons, filters and figures.

export type RunState = "queued" | "running" | "waiting" | "sleeping" | "ok" | "escalated" | "skipped" | "error" | "interrupted" | "cancelled";

export function runState(r: { status: string; outcome?: string | null }): RunState {
  switch (r.status) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "waiting_approval":
      return "waiting";
    // Asleep on a wait tool until something wakes it
    case "waiting":
      return "sleeping";
    case "succeeded":
      return r.outcome === "escalated" ? "escalated" : r.outcome === "skipped" ? "skipped" : "ok";
    case "failed":
      return r.outcome === "interrupted" ? "interrupted" : "error";
    case "cancelled":
      return "cancelled";
    // The words of runs and live rows from older versions
    case "ok":
    case "escalated":
    case "skipped":
    case "error":
    case "interrupted":
      return r.status;
    default:
      return "error";
  }
}

/** Still going: queued, running, waiting for an approval or asleep */
export const isOpen = (s: RunState): boolean => s === "queued" || s === "running" || s === "waiting" || s === "sleeping";
