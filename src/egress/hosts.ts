// Host patterns of the egress proxy: where a sandbox with the
// network `allowlist` may send (policy.allow_hosts) and where the proxy puts an
// entry's value in (allowed_hosts of an environment_variable). A pattern is a
// host name (api.example.com: that host only) or `*.` and a host name
// (*.example.com: every subdomain, at any depth, but not example.com itself,
// as in Anthropic's Managed Agents). No IP addresses, no ports, no bare `*`:
// the proxy resolves names itself and connects to public addresses only.
//
// Pure functions without imports: the registry's schema, the vault and the
// proxy all use them.

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";

/**
 * A host pattern, already trimmed and in lower case: optional `*.`, then at
 * least two labels, at most 253 characters for the name; the last label is
 * not all digits (1.2.3.4 is an address, not a name).
 */
export const HOST_PATTERN_RE = new RegExp(`^(?:\\*\\.)?(?=[^*]{1,253}$)${LABEL}(?:\\.${LABEL})+(?<!\\.[0-9]+)$`);

/** What the schema says when a pattern is none */
export const HOST_PATTERN_MESSAGE = "a host name like api.example.com, or *.example.com for every subdomain (no IP address, no port)";

/** Whether the text is a host pattern (lower case, trimmed) */
export function isHostPattern(text: string): boolean {
  return HOST_PATTERN_RE.test(text);
}

/** A host as a request names it: lower case, without a trailing dot and without IPv6 brackets */
export function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/, "").replace(/^\[(.*)\]$/, "$1");
}

/** Whether one pattern covers a concrete host name */
function coversHost(pattern: string, host: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    return host.length > suffix.length && host.endsWith(suffix);
  }
  return host === pattern;
}

/** Whether any of the patterns covers the host (a concrete name, normalized) */
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => coversHost(p, host));
}

/**
 * Whether everything a pattern stands for is covered by the patterns: a host
 * by a pattern that covers it, `*.a.example.com` by `*.a.example.com` or
 * `*.example.com`, never by `a.example.com` or `example.com`.
 */
export function patternCovered(pattern: string, patterns: readonly string[]): boolean {
  if (!pattern.startsWith("*.")) return hostAllowed(pattern, patterns);
  const base = pattern.slice(2);
  return patterns.some((q) => q.startsWith("*.") && (q.slice(2) === base || base.endsWith(`.${q.slice(2)}`)));
}

/** The patterns of `list` that `within` does not cover, in their order: what `list` would widen */
export function uncovered(list: readonly string[], within: readonly string[]): string[] {
  return list.filter((p) => !patternCovered(p, within));
}

/**
 * What two lists of patterns both allow, as patterns: two patterns are either
 * nested or apart, so the narrower of each nested pair is the intersection.
 * In the order of `a`, then what only `b` adds; without duplicates.
 */
export function intersectPatterns(a: readonly string[], b: readonly string[]): string[] {
  const out: string[] = [];
  for (const p of [...a.filter((p) => patternCovered(p, b)), ...b.filter((p) => patternCovered(p, a))]) {
    if (!out.includes(p)) out.push(p);
  }
  return out;
}
