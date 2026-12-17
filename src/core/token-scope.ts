// What a client token or an OAuth grant may do: its scope. First of all that
// is its rights. A token with standard rights reads everything and changes
// agents, triggers, runs, skill bundles and memory; a token with full rights
// may also do what only the start token (API_TOKEN) may, except managing
// tokens and re-sealing the vault under a new master key (src/api/access.ts
// checks it). Only the start token gives full rights: with tokens.create, or
// on the OAuth consent page.
//
// The scope is data on purpose. It also names the groups of its tenant a token
// is limited to (src/core/groups.ts): without them a token reaches every
// group, with them only the agents, sources, MCP servers, vaults and memory
// stores in those groups (src/api/group-access.ts).

import { isGroupId, MAX_TOKEN_GROUPS } from "./groups.js";

export const RIGHTS = ["standard", "full"] as const;
export type TokenRights = (typeof RIGHTS)[number];

export interface TokenScope {
  rights: TokenRights;
  /** The groups the token is limited to; absent: every group of its tenant */
  groups?: string[];
}

/**
 * A stored or given scope as it counts: full rights only when they say exactly so, anything else (none, as with
 * tokens and grants from before 0.8.6, an unknown value, a damaged document) is standard. Groups that are there but
 * not a list of group ids limit the token to none: fails closed too.
 */
export function tokenScope(raw: unknown): TokenScope {
  const obj = raw && typeof raw === "object" ? (raw as { rights?: unknown; groups?: unknown }) : {};
  const scope: TokenScope = { rights: obj.rights === "full" ? "full" : "standard" };
  if (obj.groups !== undefined) {
    const list = Array.isArray(obj.groups) && obj.groups.length <= MAX_TOKEN_GROUPS && obj.groups.every(isGroupId) ? [...new Set(obj.groups)].sort() : [];
    scope.groups = list;
  }
  return scope;
}

/** Whether a scope gives full rights */
export function hasFullRights(raw: unknown): boolean {
  return tokenScope(raw).rights === "full";
}
