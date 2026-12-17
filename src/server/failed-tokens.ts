// Failed tokens per client address: wrong start tokens at the
// OAuth consent page and bearer tokens that /api and /mcp do not know count in
// one table. Past the limit an address gets 429 before anything is compared,
// also for a right token, until its oldest failure leaves the window; other
// addresses go on as before, and a request without a token counts nothing.
// The address is the client's only when the proxy in front is trusted
// (ERGANDO_TRUST_PROXY): else every client behind it shares the proxy's.
// The counters live in the process: with several processes each counts its own.

/** Failed tokens of one address within the window, beyond which it gets 429 */
export const FAILED_TOKEN_LIMIT = 20;
/** The window of the limit */
export const FAILED_TOKEN_WINDOW_MS = 60_000;
/** Addresses kept at most: a flood of addresses does not grow the table without end (the oldest entry goes) */
const MAX_ADDRESSES = 10_000;

export class FailedTokens {
  private readonly seen = new Map<string, number[]>();

  constructor(
    private readonly limit = FAILED_TOKEN_LIMIT,
    private readonly windowMs = FAILED_TOKEN_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  private recent(ip: string): number[] {
    const since = this.now() - this.windowMs;
    const hits = (this.seen.get(ip) ?? []).filter((at) => at > since);
    if (hits.length === 0) this.seen.delete(ip);
    else this.seen.set(ip, hits);
    return hits;
  }

  /** 0 when the address may try; else the seconds until it may again */
  blocked(ip: string): number {
    const hits = this.recent(ip);
    if (hits.length < this.limit) return 0;
    return Math.max(1, Math.ceil((hits[hits.length - this.limit]! + this.windowMs - this.now()) / 1000));
  }

  /** A failed token from this address */
  note(ip: string): void {
    const hits = this.recent(ip);
    if (!this.seen.has(ip) && this.seen.size >= MAX_ADDRESSES) this.seen.delete(this.seen.keys().next().value!);
    // Only as many as the limit needs: the table stays small whatever an address sends
    this.seen.set(ip, [...hits, this.now()].slice(-this.limit));
  }
}
