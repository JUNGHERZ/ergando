// Replacing texts in what passes the egress proxy: placeholders by
// values in a request's headers and body, and values by placeholders in an
// answer, so that a server that echoes what it got (or a key it knows) does
// not hand the value to the sandbox. An answer streams: SwapStream holds back
// only the end of a piece that could be the start of a value, so an event of
// a stream (SSE) is not held up unless it ends in the middle of one.

import { Transform, type TransformCallback } from "node:stream";

export interface Swap {
  from: string;
  to: string;
}

/** The text with every `from` replaced by its `to`; which swaps hit */
export function swapText(text: string, swaps: readonly Swap[]): { text: string; hit: Set<number> } {
  const hit = new Set<number>();
  let out = text;
  swaps.forEach((s, i) => {
    if (s.from && out.includes(s.from)) {
      out = out.split(s.from).join(s.to);
      hit.add(i);
    }
  });
  return { text: out, hit };
}

/**
 * The buffer with every `from` replaced by its `to`, the earliest match first (the longer one where two begin at
 * the same place); which swaps hit. Each swap's next match is searched for again only once the replacements went
 * past it, and a swap without one is done with: linear in the length, however many matches or swaps.
 */
export function swapBuffer(data: Buffer, swaps: ReadonlyArray<{ from: Buffer; to: Buffer }>): { data: Buffer; hit: Set<number>; tail: number } {
  const hit = new Set<number>();
  const parts: Buffer[] = [];
  let at = 0;
  // Each swap's first match at or after `at`, or -1 when it has none left
  const next = swaps.map((s) => (s.from.length === 0 ? -1 : data.indexOf(s.from, 0)));
  for (;;) {
    let best = -1;
    let which = -1;
    for (let i = 0; i < swaps.length; i++) {
      let p = next[i]!;
      if (p < 0) continue;
      if (p < at) {
        p = data.indexOf(swaps[i]!.from, at);
        next[i] = p;
        if (p < 0) continue;
      }
      if (best < 0 || p < best || (p === best && swaps[i]!.from.length > swaps[which]!.from.length)) {
        best = p;
        which = i;
      }
    }
    if (best < 0) break;
    parts.push(data.subarray(at, best), swaps[which]!.to);
    hit.add(which);
    at = best + swaps[which]!.from.length;
  }
  if (hit.size === 0) return { data, hit, tail: 0 };
  const head = Buffer.concat(parts);
  // `tail`: where the text after the last replacement begins; only that may hold the start of another match
  return { data: Buffer.concat([head, data.subarray(at)]), hit, tail: head.length };
}

/** How many bytes at the end of `data` could begin one of the needles (a proper prefix of it) */
function heldBack(data: Buffer, needles: readonly Buffer[]): number {
  let keep = 0;
  for (const n of needles) {
    const max = Math.min(n.length - 1, data.length);
    for (let k = max; k > keep; k--) {
      if (data.subarray(data.length - k).equals(n.subarray(0, k))) {
        keep = k;
        break;
      }
    }
  }
  return keep;
}

/**
 * A stream that replaces every `from` by its `to`, also across pieces: the
 * end of a piece that could begin a `from` waits for the next piece (and goes
 * out unchanged at the end).
 */
export class SwapStream extends Transform {
  private held: Buffer = Buffer.alloc(0);
  private readonly swaps: Array<{ from: Buffer; to: Buffer }>;
  /** Whether any `from` was found */
  replaced = false;

  constructor(swaps: readonly Swap[]) {
    super();
    this.swaps = swaps.filter((s) => s.from.length > 0).map((s) => ({ from: Buffer.from(s.from, "utf8"), to: Buffer.from(s.to, "utf8") }));
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    if (this.swaps.length === 0) {
      cb(null, chunk);
      return;
    }
    const data = this.held.length > 0 ? Buffer.concat([this.held, chunk]) : chunk;
    // Matches first; what could begin one is held back only from the part after the last match
    const { data: swapped, hit, tail } = swapBuffer(data, this.swaps);
    if (hit.size > 0) this.replaced = true;
    const keep = heldBack(swapped.subarray(tail), this.swaps.map((s) => s.from));
    this.held = Buffer.from(swapped.subarray(swapped.length - keep));
    const out = swapped.subarray(0, swapped.length - keep);
    cb(null, out.length > 0 ? out : undefined);
  }

  override _flush(cb: TransformCallback): void {
    const rest = this.held;
    this.held = Buffer.alloc(0);
    cb(null, rest.length > 0 ? rest : undefined);
  }
}
