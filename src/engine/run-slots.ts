// The places for runs of one process, shared by the pools of its tenants:
// ERGANDO_MAX_PARALLEL holds for the process as it did before tenants,
// however many tenants' pools take from it. A place that frees wakes the
// pools, so another tenant's queued run takes it.

export class RunSlots {
  private used = 0;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly max: () => number) {}

  free(): number {
    return this.max() - this.used;
  }

  take(): void {
    this.used++;
  }

  /** Gives a place back; with `wake` (the default) the pools hear of it */
  give(wake = true): void {
    this.used = Math.max(0, this.used - 1);
    if (wake) for (const fn of this.waiting) fn();
  }

  /** Called when a place frees; the returned function ends that */
  onFree(wake: () => void): () => void {
    this.waiting.add(wake);
    return () => this.waiting.delete(wake);
  }
}
