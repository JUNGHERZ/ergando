// The groups of a tenant: groups.list for every token (a token
// limited to groups sees its own), groups.create, rename and delete (only an
// empty group, in two steps) for a token that reaches every group, and
// groups.move, which moves an agent, a source, an external MCP server, a vault
// or a memory store into another group when everything that uses it, and that
// it uses, stays within one group.

import { z } from "zod";
import { OpError, op, type OpContext, type Operation } from "./catalog.js";
import { CONFIRM_MINUTES, localConfirmer } from "./confirm.js";
import { actorText, tokenOrigin } from "./access.js";
import { groupStore, groupToMoveTo, groupsOf, reaches, vaultsNamed } from "./group-access.js";
import { DEFAULT_GROUP, GROUPED, GroupError, groupOfDoc, type GroupRow, type GroupStore, type GroupedKind } from "../core/groups.js";
import { NAME_RE, MCP_TOOL_RE } from "../registry/names.js";
import { localizeIssue } from "../registry/issues.js";
import { MAX_ISSUES } from "./catalog.js";
import { t, type Locale } from "../i18n/index.js";
import type { AgentRecord } from "../registry/store.js";

const GroupId = z.string().trim().min(1).max(64).regex(NAME_RE, "use lowercase letters, digits and single hyphens (at most 64 characters)");
const GroupName = z.string().trim().min(1).max(100);
const ConfirmToken = z.string().max(200).optional();

/** What the API calls a kind of thing, and what its collection is */
const KINDS = { agent: "agents", source: "sources", mcp_server: "mcp_servers", vault: "vaults", memory_store: "memory_stores" } as const satisfies Record<string, GroupedKind>;
type Kind = keyof typeof KINDS;

/** A group as the API shows it: the default group without a name of its own named in the caller's language */
export function groupView(locale: Locale, row: GroupRow): GroupRow & { name: string; default: boolean } {
  return { ...row, name: row.name ?? t(locale, "group.default_name"), default: row.id === DEFAULT_GROUP };
}

function notFound(ctx: OpContext, id: string): OpError {
  return OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, "what.group"), name: id });
}

function thingNotFound(ctx: OpContext, kind: Kind, name: string): OpError {
  return OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, `what.${kind}`), name });
}

function translateGroupError(ctx: OpContext, err: unknown): never {
  if (err instanceof GroupError) {
    if (err.code === "exists") throw OpError.translated(409, "exists", ctx.locale, "error.group_exists", { name: String(err.details["group"] ?? "") });
    if (err.code === "unknown") throw notFound(ctx, String(err.details["group"] ?? ""));
    if (err.code === "default") throw OpError.translated(409, "group_default", ctx.locale, "error.group_default");
    if (err.code === "in_use") throw OpError.translated(409, "group_in_use", ctx.locale, "error.group_in_use", { name: String(err.details["group"] ?? "") }, { contents: err.details["contents"] });
  }
  throw err;
}

/** The tokens that name a group: a group they name is not deleted, so a group of the same id made later is not theirs */
async function tokensNaming(ctx: OpContext, id: string): Promise<string[]> {
  const rows = ctx.rt.tokens ? await ctx.rt.tokens.list() : [];
  return rows.filter((r) => !r.revoked_at && (r.scope.groups ?? []).includes(id)).map((r) => r.name);
}

/** The tenant's group store, for what only it does */
function store(ctx: OpContext): GroupStore {
  if (!ctx.rt.groups) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "groups" });
  return ctx.rt.groups;
}

/** The agents that use a thing (the trash left out): a source by its triggers and Notion targets, a store, a vault, a server's tools */
function usersOf(agents: readonly AgentRecord[], kind: Kind, name: string): AgentRecord[] {
  return agents.filter((a) => {
    const s = a.spec;
    switch (kind) {
      case "source":
        return s.triggers.some((tr) => tr.source === name || (tr.policy?.notion_targets ?? []).includes(name)) || (s.policy.notion_targets ?? []).includes(name);
      case "memory_store":
        return (s.memory ?? []).some((b) => b.store === name);
      case "vault":
        return (s.vaults ?? []).includes(name);
      case "mcp_server":
        return s.tools.some((tool) => MCP_TOOL_RE.exec(tool)?.[1] === name);
      case "agent":
        return a.name !== name && [...(s.policy.delegate_to ?? []), ...s.triggers.flatMap((tr) => tr.policy?.delegate_to ?? [])].includes(name);
    }
    return false;
  });
}

/** The sources and external MCP servers that name a vault in a reference */
async function namingVault(ctx: OpContext, vault: string): Promise<Array<{ kind: "source" | "mcp_server"; name: string; group: string }>> {
  const sources = (await ctx.rt.agentRegistry.listSources()).filter((s) => vaultsNamed(s.spec).includes(vault)).map((s) => ({ kind: "source" as const, name: s.name, group: groupOfDoc(s) }));
  const servers = ctx.rt.mcp ? (await ctx.rt.mcp.servers.list()).filter((s) => vaultsNamed(s.auth).includes(vault)).map((s) => ({ kind: "mcp_server" as const, name: s.name, group: groupOfDoc(s) })) : [];
  return [...sources, ...servers];
}

export const groupOps: Operation[] = [
  op({
    name: "groups.list",
    description:
      "List the groups of the tenant: id, name, who made and renamed it. Agents, sources, external MCP servers, vaults and memory stores belong to one group each; the group default holds what was there before other groups and cannot be deleted. A token limited to groups sees its own groups only; `limited` says whether it is, `groups` are the ones it reaches.",
    method: "GET",
    path: "/api/groups",
    effect: "read",
    groups: "gated",
    input: z.object({}),
    async run(ctx) {
      const rows = ctx.rt.groups ? await ctx.rt.groups.list() : [{ id: DEFAULT_GROUP, name: null, created_at: null, created_by: null }];
      const shown = rows.filter((g) => reaches(ctx, g.id));
      return { groups: shown.map((g) => groupView(ctx.locale, g)), limited: groupsOf(ctx) !== null };
    },
  }),
  op({
    name: "groups.create",
    description:
      "Create a group in the tenant: id (lowercase letters, digits and single hyphens, fixed) and name (shown, changeable with groups.rename). Things go into it when they are made with group, or with groups.move; a client token made with groups reaches only those (tokens.create). Only a token that reaches every group may do this.",
    method: "POST",
    path: "/api/groups",
    effect: "write",
    input: z.object({ id: GroupId, name: GroupName }),
    async run(ctx, input) {
      try {
        const row = await store(ctx).create(input.id, input.name, actorText(ctx.caller));
        console.log(`[gruppen] Gruppe „${input.id}“ angelegt (${actorText(ctx.caller)})`);
        return { group: groupView(ctx.locale, row) };
      } catch (err) {
        translateGroupError(ctx, err);
      }
    },
  }),
  op({
    name: "groups.rename",
    description: "Give a group a new name; its id stays, and so does everything in it. The default group too. Only a token that reaches every group may do this.",
    method: "PUT",
    path: "/api/groups/:id",
    effect: "write",
    input: z.object({ id: GroupId, name: GroupName }),
    async run(ctx, input) {
      if (!(await store(ctx).exists(input.id))) throw notFound(ctx, input.id);
      try {
        return { group: groupView(ctx.locale, await store(ctx).rename(input.id, input.name, actorText(ctx.caller))) };
      } catch (err) {
        translateGroupError(ctx, err);
      }
    },
  }),
  op({
    name: "groups.delete",
    description:
      "Delete an empty group: no agent, source, external MCP server, vault or memory store in it (409 group_in_use names what is), and no token that is not revoked limited to it (409 group_in_use names the tokens): a group of the same id made later must not be theirs. Agents and vaults in the trash of it go to the default group. The default group stays (409 group_default). Two calls: preview with confirm_token, then confirm. Only a token that reaches every group may do this.",
    method: "DELETE",
    path: "/api/groups/:id",
    effect: "delete",
    input: z.object({ id: GroupId, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      const groups = store(ctx);
      const row = await groups.get(input.id);
      if (!row) throw notFound(ctx, input.id);
      if (input.id === DEFAULT_GROUP) throw OpError.translated(409, "group_default", ctx.locale, "error.group_default");
      const contents = await groups.contents(input.id, 20);
      const tokens = await tokensNaming(ctx, input.id);
      if (GROUPED.some((k) => contents[k].length > 0) || tokens.length > 0) {
        // The message names the group as people see it, the details its id
        throw OpError.translated(409, "group_in_use", ctx.locale, "error.group_in_use", { name: row.name ?? input.id }, { group: input.id, contents, tokens });
      }
      if (input.confirm_token === undefined) {
        return {
          done: false,
          preview: { group: groupView(ctx.locale, row), effect: "the group goes; agents and vaults in its trash go to the default group" },
          confirm_token: (ctx.rt.confirm ?? localConfirmer).token("groups.delete", input.id, row.created_at ?? ""),
          hint: t(ctx.locale, "error.confirm_required", { minutes: CONFIRM_MINUTES }),
        };
      }
      if (!(await (ctx.rt.confirm ?? localConfirmer).consume("groups.delete", input.id, input.confirm_token, row.created_at ?? ""))) throw OpError.translated(400, "confirm_invalid", ctx.locale, "error.confirm_invalid");
      try {
        await groups.remove(input.id);
      } catch (err) {
        translateGroupError(ctx, err);
      }
      console.log(`[gruppen] Gruppe „${input.id}“ gelöscht (${actorText(ctx.caller)})`);
      return { done: true, id: input.id };
    },
  }),
  op({
    name: "groups.move",
    description:
      "Move an agent, a source, an external MCP server, a vault or a memory store into another group of the tenant. An agent uses only sources, memory stores, vaults, MCP servers and agents to delegate to of its own group: an agent moves only when everything it uses is in the new group (400 with issues otherwise) and no agent of its old group delegates to it; a source, MCP server, vault or memory store moves only when no agent of another group would use it then, and a vault only when no source or MCP server of another group names it (409 group_users names them). A token limited to groups moves only within its groups.",
    method: "POST",
    path: "/api/groups/:id/move",
    effect: "write",
    groups: "gated",
    input: z.object({ id: GroupId, kind: z.enum(["agent", "source", "mcp_server", "vault", "memory_store"]), name: z.string().min(1).max(120) }),
    async run(ctx, input) {
      const kind = input.kind;
      const from = await groupStore(ctx).groupOf(KINDS[kind], input.name);
      // A thing in a group out of reach is unknown, as one that does not exist
      if (from === null || !reaches(ctx, from)) throw thingNotFound(ctx, kind, input.name);
      const to = await groupToMoveTo(ctx, input.id);
      if (from === to) return { done: true, kind, name: input.name, group: to, moved: false };
      const agents = await ctx.rt.agentRegistry.listAgents();
      if (kind === "agent") {
        const record = agents.find((a) => a.name === input.name);
        if (!record) throw thingNotFound(ctx, kind, input.name);
        const blocking = usersOf(agents, "agent", input.name).filter((a) => groupOfDoc(a) !== to);
        if (blocking.length > 0) throw usersError(ctx, blocking.map((a) => ({ kind: "agent", name: a.name, group: groupOfDoc(a) })));
        const result = await ctx.rt.agentRegistry.saveAgent(record.spec, { group: to, visible: groupsOf(ctx), origin: { via: ctx.via ?? "rest", token: tokenOrigin(ctx.caller) } });
        if (!result.ok) {
          if ("issues" in result) {
            throw OpError.translated(400, "invalid_input", ctx.locale, "error.group_move_issues", { name: input.name, group: to }, {
              issues: result.issues.slice(0, MAX_ISSUES).map((i) => localizeIssue(i, ctx.locale)),
            });
          }
          throw OpError.translated(409, "conflict", ctx.locale, "error.conflict");
        }
        return { done: true, kind, name: input.name, group: to, moved: true };
      }
      const users = usersOf(agents, kind, input.name)
        .filter((a) => groupOfDoc(a) !== to)
        .map((a) => ({ kind: "agent" as const, name: a.name, group: groupOfDoc(a) }));
      const naming = kind === "vault" ? (await namingVault(ctx, input.name)).filter((n) => n.group !== to) : [];
      if (users.length > 0 || naming.length > 0) throw usersError(ctx, [...users, ...naming]);
      await store(ctx).move(KINDS[kind], input.name, to);
      if (kind === "source") await ctx.rt.triggers.refresh().catch(() => undefined);
      if (kind === "mcp_server") await ctx.rt.mcp?.refresh().catch(() => undefined);
      console.log(`[gruppen] ${kind} „${input.name}“ von „${from}“ nach „${to}“ verschoben (${actorText(ctx.caller)})`);
      return { done: true, kind, name: input.name, group: to, moved: true };
    },
  }),
];

/** Who would use a thing across groups: named only as far as the caller reaches them */
function usersError(ctx: OpContext, users: Array<{ kind: string; name: string; group: string }>): OpError {
  const shown = users.filter((u) => reaches(ctx, u.group));
  return OpError.translated(409, "group_users", ctx.locale, "error.group_users", { count: users.length }, { users: shown.slice(0, 20), users_total: users.length });
}
