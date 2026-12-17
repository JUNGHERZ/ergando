// The accesses of one run through the egress proxy, until its worker
// writes them: the proxy works beside the run and knows no epoch, so it hands
// its records here, and the worker writes them as `sandbox.egress` events with
// the output of a command (at least every second) and before the run's status
// changes. A run logs at most EGRESS_EVENTS_MAX accesses one by one; the rest
// it counts, and one summary says how many.

import type { SandboxEgressData } from "../core/run-log.js";

/** The most accesses a run logs one by one */
export const EGRESS_EVENTS_MAX = 500;

export class EgressJournal {
  private pending: SandboxEgressData[] = [];
  private logged = 0;
  private dropped = 0;
  private droppedBlocked = 0;

  /** `logged`: accesses the run logged before (a resumed run), counted towards its most */
  constructor(
    private readonly max = EGRESS_EVENTS_MAX,
    logged = 0,
  ) {
    this.logged = logged;
  }

  /** An access (or a note about the run) to be written */
  push(record: SandboxEgressData): void {
    // Notes about the run (a shadowed entry) are few, once per variable: they always go in
    if (record.kind === "shadowed" || this.logged < this.max) {
      this.logged++;
      this.pending.push(record);
      return;
    }
    this.dropped++;
    if (record.blocked) this.droppedBlocked++;
  }

  /** What waits to be written, taken out */
  drain(): SandboxEgressData[] {
    const out = this.pending;
    this.pending = [];
    return out;
  }

  /** At the end: what waits, and the summary of what was not logged one by one */
  final(): SandboxEgressData[] {
    const out = this.drain();
    if (this.dropped > 0) {
      out.push({ kind: "summary", dropped: this.dropped, ...(this.droppedBlocked > 0 ? { dropped_blocked: this.droppedBlocked } : {}) });
      this.dropped = 0;
      this.droppedBlocked = 0;
    }
    return out;
  }
}
