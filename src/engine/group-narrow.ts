// The groups of a tenant at run time: a run uses only what lies in
// its agent's group. Saving an agent already refuses another group's memory
// stores, vaults, external MCP servers and agents to delegate to, and moving
// something refuses while an agent of another group uses it; this is the
// last line, for whatever changed group since the agent was saved. What lies
// in another group drops out of the run's rights, the way a memory store's
// access list narrows them.

import { DEFAULT_GROUP, type GroupedKind } from "../core/groups.js";
import { parseMcpToolName } from "../mcp-client/names.js";
import type { EffectiveTrigger } from "../registry/narrow.js";

/** A thing's group; null when there is no such thing */
export type GroupOf = (kind: GroupedKind, name: string) => Promise<string | null>;

/** What of an agent's effective trigger lies in its own group; the same object when nothing lies elsewhere */
export async function narrowToGroup(agent: string, effective: EffectiveTrigger, groupOf: GroupOf): Promise<{ effective: EffectiveTrigger; dropped: string[] }> {
  const mine = (await groupOf("agents", agent)) ?? DEFAULT_GROUP;
  const dropped: string[] = [];
  const keep = async <T>(items: readonly T[], kind: GroupedKind, nameOf: (x: T) => string | null): Promise<T[]> => {
    const out: T[] = [];
    for (const x of items) {
      const name = nameOf(x);
      const group = name === null ? null : await groupOf(kind, name);
      if (group !== null && group !== mine) dropped.push(`${kind}:${name}`);
      else out.push(x);
    }
    return out;
  };
  const policy = effective.policy;
  const tools = await keep(effective.tools, "mcp_servers", (t) => parseMcpToolName(t)?.server ?? null);
  const memory = await keep(policy.memory, "memory_stores", (b) => b.store);
  const vaults = await keep(policy.vaults, "vaults", (v) => v);
  const delegateTo = await keep(policy.delegate_to, "agents", (a) => (a === agent ? null : a));
  // Notion targets name sources; "item" is the item's own source, which the trigger's check keeps in the group
  const targets = policy.notion_targets as readonly string[] | undefined;
  const notionTargets = targets ? await keep(targets, "sources", (x) => (x === "item" ? null : x)) : undefined;
  if (dropped.length === 0) return { effective, dropped };
  return {
    effective: {
      ...effective,
      tools,
      policy: { ...policy, memory, vaults, delegate_to: delegateTo, ...(notionTargets ? { notion_targets: notionTargets } : {}) },
    },
    dropped,
  };
}

/** Whether an agent may borrow another's role in a thread (agent.delegate): only within its group */
export async function sameGroup(groupOf: GroupOf, agent: string, other: string): Promise<boolean> {
  const [a, b] = await Promise.all([groupOf("agents", agent), groupOf("agents", other)]);
  return (a ?? DEFAULT_GROUP) === (b ?? DEFAULT_GROUP);
}
