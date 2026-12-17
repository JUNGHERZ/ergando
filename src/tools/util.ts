// Small arg helpers (model output is always untrusted → read defensively).

/** A call the policy refuses, thrown where a check sits deep in a tool: the registry reports it as `policy: true` */
export class PolicyRefusal extends Error {}

export function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
