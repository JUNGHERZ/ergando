// Looks for a promise in a response before Fastify turns it into JSON.
// JSON.stringify silently turns a promise into `{}` — a forgotten `await`
// on a store access then produced empty fields instead of an error.

const MAX_DEPTH = 8;

function isThenable(v: unknown): boolean {
  return (
    (typeof v === "object" || typeof v === "function") &&
    v !== null &&
    typeof (v as { then?: unknown }).then === "function"
  );
}

/** Path to the first promise (e.g. `$.agents[2].usageToday`) or null. */
export function findPromise(value: unknown, path = "$", depth = 0): string | null {
  if (isThenable(value)) return path;
  if (depth >= MAX_DEPTH || typeof value !== "object" || value === null) return null;
  if (Buffer.isBuffer(value) || value instanceof Date) return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findPromise(value[i], `${path}[${i}]`, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value)) {
    const hit = findPromise(v, `${path}.${k}`, depth + 1);
    if (hit) return hit;
  }
  return null;
}
