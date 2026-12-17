// How each operation stands to the groups of a tenant, in one
// table: an operation named here neither as shared nor as gated stays closed
// to a token limited to groups (403 group_scope, access.ts doorOf), so a new
// operation is refused to such tokens until someone decides how it stands.
//
// Shared operations read what belongs to the whole tenant: skill bundles and
// libraries, model providers, the handbook, the trigger kinds. Gated ones
// check the caller's groups; most do it in their own code (lists leave out
// what is out of reach, new things go into the caller's groups), and those
// that take the id of a run, an escalation or a schedule, or the name of an
// agent, get a guard here that answers 404 for what belongs to an agent out of
// reach, before the operation runs. A caller without groups never meets a
// guard: for it nothing changes.

import { t } from "../i18n/index.js";
import { OpError, type OpContext, type Operation } from "./catalog.js";
import { groupsOf, reachesAgent } from "./group-access.js";

type Guard = (ctx: OpContext, input: Record<string, unknown>) => Promise<void>;

function unknown(ctx: OpContext, what: "run" | "agent" | "escalation" | "schedule", name: string | number): OpError {
  return OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, `what.${what}`), name: String(name) });
}

/** A run of an agent out of reach is unknown */
const runById: Guard = async (ctx, input) => {
  const id = typeof input.id === "string" ? input.id : "";
  const run = id ? await ctx.rt.store.getRun(id).catch(() => null) : null;
  if (run && !(await reachesAgent(ctx, run.agent))) throw unknown(ctx, "run", id);
};

/** An agent named as a filter or a target must be in reach */
const agentNamed: Guard = async (ctx, input) => {
  if (typeof input.agent === "string" && input.agent !== "" && !(await reachesAgent(ctx, input.agent))) throw unknown(ctx, "agent", input.agent);
};

/** An escalation of an agent out of reach (or of none) is unknown */
const escalationById: Guard = async (ctx, input) => {
  const id = Number(input.id);
  const row = (await ctx.rt.store.listEscalations(false)).find((e) => e.id === id);
  if (row && !(await reachesAgent(ctx, row.agent))) throw unknown(ctx, "escalation", id);
};

/** A schedule of an agent out of reach is unknown */
const scheduleById: Guard = async (ctx, input) => {
  const id = typeof input.id === "string" ? input.id : "";
  const row = id ? await ctx.rt.store.getSchedule(id) : null;
  if (row && !(await reachesAgent(ctx, row.agent))) throw unknown(ctx, "schedule", id);
};

/** Open to every token of the tenant: what belongs to the whole tenant */
const SHARED: readonly string[] = [
  "system.whoami",
  "uploads.create",
  "skills.list",
  "skills.get",
  "skills.file",
  "skills.download",
  "skills.validate",
  "skills.versions",
  "libraries.list",
  "libraries.get",
  "providers.list",
  "providers.get",
  "models.list",
  "triggers.kinds",
  "handbook.list",
  "handbook.search",
  "handbook.get",
  "assistant.status",
];

/** Open to a token limited to groups within its groups; a guard where the operation does not check itself */
const GATED: Readonly<Record<string, Guard | null>> = {
  // Agents, sources, vaults, memory stores and external MCP servers check in their own code
  "agents.list": null,
  "agents.get": null,
  "agents.create": null,
  "agents.update": null,
  "agents.validate": null,
  "agents.versions": null,
  "agents.restore": null,
  "agents.copy": null,
  "agents.dryrun": null,
  "agents.run": null,
  "agents.backfill": null,
  "agents.month": null,
  "agents.enable": null,
  "agents.disable": null,
  "agents.pause": null,
  "agents.delete": null,
  "sources.list": null,
  "sources.get": null,
  "sources.items": null,
  "sources.create": null,
  "sources.update": null,
  "sources.delete": null,
  "sources.test": null,
  "sources.backfill": null,
  "vaults.list": null,
  "vaults.create": null,
  "vaults.archive": null,
  "credentials.list": null,
  "credentials.set": null,
  "credentials.archive": null,
  "memory.stores": null,
  "memory.define": null,
  "memory.list": null,
  "memory.read": null,
  "memory.write": null,
  "memory.delete": null,
  "memory.conflicts": null,
  "memory.resolve": null,
  "memory.history": null,
  "memory.revert": null,
  "memory.redact": null,
  "memory.compact": null,
  "mcp_servers.list": null,
  "mcp_servers.get": null,
  "mcp_servers.create": null,
  "mcp_servers.update": null,
  "mcp_servers.delete": null,
  "mcp_servers.test": null,
  "mcp_servers.pin": null,
  "mcp_servers.login": null,
  "tools.list": null,
  "groups.list": null,
  "groups.move": null,
  // Runs and what hangs on them belong to their agent's group
  "runs.list": agentNamed,
  "runs.summary": agentNamed,
  "runs.signal": agentNamed,
  "runs.get": runById,
  "runs.events": runById,
  "runs.export": runById,
  "runs.artifacts": runById,
  "runs.waits": runById,
  "runs.retry": runById,
  "runs.cancel": runById,
  "runs.message": runById,
  "runs.wake": runById,
  "runs.extend": runById,
  "runs.approve": runById,
  "runs.deny": runById,
  "runs.answer": runById,
  "escalations.list": null,
  "escalations.resolve": escalationById,
  "schedules.list": agentNamed,
  "schedules.get": scheduleById,
  "schedules.cancel": scheduleById,
  "sandboxes.list": agentNamed,
  "sandboxes.get": null,
  "sandboxes.stop": null,
  "sandboxes.delete": null,
  "sandboxes.files": null,
  // A stranded sandbox started anew: only one of an agent in reach (the operation checks)
  "sandboxes.reset": null,
  // The installation's runners as the tenant may use them, without address, token or tenants (the operations
  // reduce them for such a token); adding, changing, testing and deleting stay closed
  "runners.list": null,
  "runners.get": null,
  // The overview counts what the caller reaches
  "system.stats": null,
  "system.metrics": null,
  "system.graph": agentNamed,
  // The assistant works with the caller's identity: its groups go with every operation it calls
  "assistant.ask": null,
  "assistant.conversation": null,
  "assistant.filter": null,
};

/** The operations with their stance to groups, and the guards in front of those that need one */
export function withGroupStances(ops: readonly Operation[]): Operation[] {
  return ops.map((o) => {
    if (o.groups) return o;
    if (SHARED.includes(o.name)) return { ...o, groups: "shared" };
    if (!Object.hasOwn(GATED, o.name)) return o;
    const guard = GATED[o.name];
    if (!guard) return { ...o, groups: "gated" };
    const run = o.run.bind(o);
    return {
      ...o,
      groups: "gated",
      async run(ctx: OpContext, input: Record<string, unknown>) {
        if (groupsOf(ctx) !== null) await guard(ctx, input);
        return run(ctx, input);
      },
    } as Operation;
  });
}

/** For the isolation test: the names this table gives a stance */
export const GROUP_STANCES = { shared: SHARED, gated: Object.keys(GATED) };
