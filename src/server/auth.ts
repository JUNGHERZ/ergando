// Token check for the API, webhook and (from 2.4) MCP in one place.

import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Compares an Authorization header in constant time with `Bearer <token>`.
 * Both sides are hashed first: that way they have equal length, and neither the
 * running time nor a length comparison reveals how many characters already match.
 */
export function bearerMatches(header: string | undefined, token: string): boolean {
  if (!token || typeof header !== "string") return false;
  const given = createHash("sha256").update(header).digest();
  const expected = createHash("sha256").update(`Bearer ${token}`).digest();
  return timingSafeEqual(given, expected);
}
