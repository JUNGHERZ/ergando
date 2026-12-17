// IDs in one place: run IDs (UUIDv7, sortable by time) and item IDs with
// source. Whoever builds an ID takes a function from here — so there is no
// second notation that could undermine idempotency or ordering.

import { createHash, randomBytes } from "node:crypto";

/**
 * UUIDv7 (RFC 9562): 48-bit millisecond timestamp, followed by randomness.
 * Sorts by creation time and practically never collides — unlike the previous
 * 8 hex characters (32 bits) as the history grows.
 */
export function uuidv7(now: number = Date.now()): string {
  const b = randomBytes(16);
  // 48-bit timestamp, big-endian; the division preserves the upper bits above 2^32
  b[0] = Math.floor(now / 2 ** 40) & 0xff;
  b[1] = Math.floor(now / 2 ** 32) & 0xff;
  b[2] = Math.floor(now / 2 ** 24) & 0xff;
  b[3] = Math.floor(now / 2 ** 16) & 0xff;
  b[4] = Math.floor(now / 2 ** 8) & 0xff;
  b[5] = now & 0xff;
  b[6] = (b[6]! & 0x0f) | 0x70; // Version 7
  b[8] = (b[8]! & 0x3f) | 0x80; // Variant 10xx
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Item ID with source: `<kind>:<source>:<sha256(key), 32 characters>`.
 * The same mail in two mailboxes (e.g. via CC) yields two items; special characters
 * from message IDs never end up in keys or paths.
 */
export function itemId(kind: string, source: string, key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return `${kind}:${source}:${hash}`;
}
