// What a caller reaches of the groups of its tenant: the one place
// where a token's groups are read. The start token and a client token without
// groups reach every group; a token limited to groups sees and changes only
// the agents, sources, external MCP servers, vaults and memory stores in them,
// and the runs, escalations, schedules and sandboxes of those agents. Whatever
// lies in another group is unknown to it, as if it did not exist (404, left
// out of lists), and what it makes goes into one of its groups.
//
// Each operation says how it stands to groups (Operation.groups): "gated" ones
// check the caller's groups themselves through the helpers below, "shared"
// ones read what belongs to the whole tenant (skill bundles, providers, the
// handbook) and are open to every token. Any other operation is refused to a
// token limited to groups (403 group_scope, src/api/access.ts doorOf): a new
// operation stays closed to such tokens until it says how it stands.

import { DEFAULT_GROUP, isGroupId, type GroupStore, type GroupedKind } from "../core/groups.js";
import type { SchedulerStatus } from "../engine/scheduler.js";
import { VAULT_REF_RE } from "../registry/names.js";
import { t } from "../i18n/index.js";
import { OpError, type Caller, type OpContext } from "./catalog.js";

/** The groups a caller is limited to; null: every group */
export function callerGroups(caller: Caller): readonly string[] | null {
  if (caller.kind !== "client") return null;
  return caller.scope?.groups ?? null;
}

/** The groups the call is limited to; null: every group */
export function groupsOf(ctx: Pick<OpContext, "caller">): readonly string[] | null {
  return callerGroups(ctx.caller);
}

/** Whether the caller reaches a group */
export function reaches(ctx: Pick<OpContext, "caller">, group: string | undefined): boolean {
  const groups = groupsOf(ctx);
  return groups === null || groups.includes(group ?? DEFAULT_GROUP);
}

/** What of a list the caller reaches; the list as it is for a caller without groups */
export function inReach<T extends { group?: string }>(ctx: Pick<OpContext, "caller">, items: readonly T[]): T[] {
  return groupsOf(ctx) === null ? [...items] : items.filter((i) => reaches(ctx, i.group));
}

/** The tenant's groups; a runtime without them (some tests) knows the default group alone */
export function groupStore(ctx: Pick<OpContext, "rt">): GroupStore | NoGroups {
  return ctx.rt.groups ?? NO_GROUPS;
}

/** What a runtime without a group store answers: there is the default group, and everything is in it */
interface NoGroups {
  exists(id: string): Promise<boolean>;
  groupOf(kind: GroupedKind, name: string): Promise<string | null>;
  namesIn(kind: GroupedKind, groups: readonly string[]): Promise<string[] | null>;
}
const NO_GROUPS: NoGroups = {
  exists: (id) => Promise.resolve(id === DEFAULT_GROUP),
  groupOf: () => Promise.resolve(DEFAULT_GROUP),
  // null: every name, as without groups
  namesIn: () => Promise.resolve(null),
};

function unknownGroup(ctx: Pick<OpContext, "locale">, id: string): OpError {
  return OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, "what.group"), name: id });
}

/**
 * The group a new thing goes into: the one asked for, which must exist and be within the caller's reach, else the
 * caller's first group, else the default group
 */
export async function groupForNew(ctx: Pick<OpContext, "rt" | "caller" | "locale">, requested: string | undefined): Promise<string> {
  const groups = groupsOf(ctx);
  const id = requested ?? groups?.[0] ?? DEFAULT_GROUP;
  if (!isGroupId(id) || !reaches(ctx, id) || !(await groupStore(ctx).exists(id))) throw unknownGroup(ctx, id);
  return id;
}

/**
 * The group a new thing would go into, without checking it (the assistant names the vault of its secrets before the
 * operation runs, which refuses a group out of reach): the one asked for, else the caller's first, else the default
 */
export function groupOfNew(ctx: Pick<OpContext, "caller">, requested: unknown): string {
  return isGroupId(requested) ? requested : (groupsOf(ctx)?.[0] ?? DEFAULT_GROUP);
}

/** A group the caller names to move something into: it must exist and be within reach */
export async function groupToMoveTo(ctx: Pick<OpContext, "rt" | "caller" | "locale">, id: string): Promise<string> {
  if (!isGroupId(id) || !reaches(ctx, id) || !(await groupStore(ctx).exists(id))) throw unknownGroup(ctx, id);
  return id;
}

/** Whether the caller reaches a thing by its group; a thing that does not exist counts as reached (its operation answers 404) */
export async function reachesThing(ctx: Pick<OpContext, "rt" | "caller">, kind: GroupedKind, name: string): Promise<boolean> {
  if (groupsOf(ctx) === null) return true;
  const group = await groupStore(ctx).groupOf(kind, name);
  return group === null || reaches(ctx, group);
}

/**
 * The agents the caller reaches, those in the trash included, for the runs, escalations, schedules and sandboxes
 * that belong to them; null: every agent
 */
export async function agentsInReach(ctx: Pick<OpContext, "rt" | "caller">): Promise<string[] | null> {
  const groups = groupsOf(ctx);
  if (groups === null) return null;
  if (!ctx.rt.groups) return groups.includes(DEFAULT_GROUP) ? null : [];
  return ctx.rt.groups.namesIn("agents", groups);
}

/** Whether the caller reaches the runs of an agent (and its escalations, schedules and sandboxes) */
export async function reachesAgent(ctx: Pick<OpContext, "rt" | "caller">, agent: string | undefined | null): Promise<boolean> {
  if (groupsOf(ctx) === null) return true;
  if (!agent) return false;
  const group = await groupStore(ctx).groupOf("agents", agent);
  return group !== null && reaches(ctx, group);
}

/** The vaults a document names in ${vault:…} references */
export function vaultsNamed(doc: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      for (const m of v.matchAll(/\$\{vault:[^}]*\}/g)) {
        const ref = VAULT_REF_RE.exec(m[0]);
        if (ref) out.add(ref[1]!);
      }
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(doc);
  return [...out];
}

/**
 * A token limited to groups names in a source or an MCP server only vaults of its groups: a reference to one out of
 * reach would hand another group's secret to what the token controls. Unknown to it, as if it did not exist (404).
 */
export async function vaultRefsInReach(ctx: Pick<OpContext, "rt" | "caller" | "locale">, doc: unknown, opts: { missingOk?: boolean } = {}): Promise<void> {
  if (groupsOf(ctx) === null) return;
  const named = vaultsNamed(doc);
  if (named.length === 0) return;
  const rows = ctx.rt.vault ? await ctx.rt.vault.listVaults() : [];
  for (const name of named) {
    const row = rows.find((r) => r.name === name);
    // A vault the call makes itself (an OAuth login's) goes into the thing's group; one in the trash keeps its group
    // and comes back only for those who reach it
    if (!row && opts.missingOk) continue;
    if (row?.archived_at && opts.missingOk && reaches(ctx, row.group)) continue;
    if (!row || row.archived_at || !reaches(ctx, row.group)) {
      throw OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, "what.vault"), name });
    }
  }
}

/**
 * The owners of the assistant's conversations a caller limited to groups reaches: the tokens limited to
 * groups it reaches all of, revoked ones and OAuth grants among them, as the assistant names them (`client:<id>`, see
 * ownerOf in src/assistant/service.ts). Undefined for a caller without groups: every conversation of the tenant.
 */
export async function conversationOwnersInReach(ctx: Pick<OpContext, "rt" | "caller">): Promise<string[] | undefined> {
  const groups = groupsOf(ctx);
  if (groups === null) return undefined;
  const rows = ctx.rt.tokens ? await ctx.rt.tokens.list() : [];
  return rows.filter((r) => r.scope.groups && r.scope.groups.length > 0 && r.scope.groups.every((g) => groups.includes(g))).map((r) => `client:${r.id}`);
}

/**
 * The scheduler's state as a caller limited to groups sees it: the pass under way names its agent and its
 * sources only as far as they lie in the caller's groups
 */
export async function schedulerInReach(ctx: Pick<OpContext, "rt" | "caller">, status: SchedulerStatus): Promise<SchedulerStatus> {
  const job = status.currentJob;
  if (groupsOf(ctx) === null || !job) return status;
  const { onlyAgent, sources, ...rest } = job;
  const near: string[] = [];
  for (const source of sources ?? []) {
    const group = await groupStore(ctx).groupOf("sources", source);
    if (group !== null && reaches(ctx, group)) near.push(source);
  }
  const shownAgent = onlyAgent !== undefined && (await reachesAgent(ctx, onlyAgent));
  return { ...status, currentJob: { ...rest, ...(shownAgent ? { onlyAgent } : {}), ...(sources ? { sources: near } : {}) } };
}
