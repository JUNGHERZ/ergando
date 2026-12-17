// A sliding time window in the process's memory: how often one key (a
// client address) may come within the window. No database: the limits here
// keep a single loud sender off one entry point — counts are gone after a
// restart, and that is fine for what they are for.

export interface LimiterOptions {
  max: number;
  windowMs: number;
}

export class SlidingWindowLimiter {
  private readonly windows = new Map<string, number[]>();
  private lastSweep = 0;

  constructor(private readonly opts: LimiterOptions) {}

  /** Counts a hit of `key` and says whether it is still within the limit, and else when to try again */
  check(key: string, now = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    this.sweep(now);
    const cutoff = now - this.opts.windowMs;
    const hits = (this.windows.get(key) ?? []).filter((at) => at > cutoff);
    if (hits.length >= this.opts.max) {
      this.windows.set(key, hits);
      const oldest = hits[0] ?? now;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.opts.windowMs - now) / 1000)) };
    }
    hits.push(now);
    this.windows.set(key, hits);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** Drops windows without a hit in them, so a stream of new keys (every address a new one) does not grow the map; once per window */
  private sweep(now: number): void {
    if (now - this.lastSweep < this.opts.windowMs) return;
    this.lastSweep = now;
    const cutoff = now - this.opts.windowMs;
    for (const [key, hits] of this.windows) if (hits.every((at) => at <= cutoff)) this.windows.delete(key);
  }
}
