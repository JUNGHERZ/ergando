// The operations on runners: runners are data like model
// providers. Each one has a name, its address, its token as a reference
// (${vault:…} or ${env:…}, never a value), whether it takes new sandboxes,
// attributes (node, location, labels), the most sandboxes it holds and a
// priority; the list shows what each runner reports (state, version, the
// network allowlist, its load). The runner of RUNNER_URL (or the Docker of
// this machine) is the implicit runner `default`: it is always there, and
// runners.update gives it a description, attributes and limits. Writing a
// runner is the start token's (or a token's with full rights,
// src/api/access.ts): a runner decides where agents' commands run and where
// Ergando sends a token. They join the catalog in src/api/operations.ts.
//
// Runners belong to the installation: they are managed in the
// default tenant, and a runner names the tenants it serves ("*": every tenant;
// none: the default tenant; the implicit runner serves every
// tenant until runners.update names some). A runner sees the data and the run
// tokens of the tenants it serves. Another tenant, and a token limited to
// groups, read only the runners the tenant may use, without address, token
// reference and tenants, and only the agents and sandboxes within their reach;
// adding, changing, testing and deleting answer 403 there. A runner is deleted
// only while no agent of any tenant names it.

import { z } from "zod";
import { NAME_RE, SECRET_REF_RE } from "../registry/names.js";
import { keyed, localizeIssue, type RegistryIssue } from "../registry/issues.js";
import { t, type Locale } from "../i18n/index.js";
import { say } from "../i18n/said.js";
import { egressOn, sayEgress } from "../egress/service.js";
import { CONFIRM_MINUTES, localConfirmer } from "./confirm.js";
import { MAX_ISSUES, OpError, op, type OpContext, type Operation } from "./catalog.js";
import { actorText, requireAdminister } from "./access.js";
import { agentsInReach, groupsOf } from "./group-access.js";
import { DEFAULT_TENANT, TENANT_RE } from "../core/tenant.js";
import { DEFAULT_RUNNER, LABEL_RE, LABELS_MAX, runnerUrlProblem, type RunnerAttributes, type RunnerRecord } from "../sandbox/runners.js";
import { ALL_TENANTS, tenantsServed, type RunnerPool, type RunnerState } from "../sandbox/pool.js";

const RunnerName = z.string().min(1).max(64);
const ConfirmToken = z.string().max(200).optional();
/** Query strings carry "true"/"1"; JSON carries booleans */
const Flag = z.union([z.boolean(), z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1")]);
/** An attribute; empty removes it (update) */
const Attribute = z.string().trim().max(64);
/** Labels as a list, or comma-separated (the remote CLI) */
const Labels = z.union([z.array(z.string().trim().max(64)).max(LABELS_MAX), z.string().max(1_000).transform((v) => v.split(",").map((x) => x.trim()).filter((x) => x !== ""))]);

function notFound(locale: Locale, name: string): OpError {
  return OpError.translated(404, "not_found", locale, "error.not_found", { what: t(locale, "what.runner"), name });
}

function invalid(locale: Locale, issues: RegistryIssue[]): OpError {
  return OpError.translated(400, "invalid_input", locale, "error.invalid_input", undefined, {
    issues: issues.slice(0, MAX_ISSUES).map((i) => localizeIssue(i, locale)),
  });
}

/** The tenant of the call */
function tenantOf(ctx: OpContext): string {
  return ctx.rt.tenant?.id ?? DEFAULT_TENANT;
}

/** Runners are managed in the installation's own tenant: another tenant reads only those it may use */
function inInstallation(ctx: OpContext): void {
  if (tenantOf(ctx) !== DEFAULT_TENANT) throw OpError.translated(403, "installation_scope", ctx.locale, "error.installation_scope");
}

/** A runner decides where agents' commands run and where Ergando sends a token */
function startTokenOnly(ctx: OpContext): void {
  inInstallation(ctx);
  requireAdminister(ctx, "error.forbidden_runner");
}

/** Whether the caller sees runners as their manager does: in the default tenant, with a token that reaches every group */
function manages(ctx: OpContext): boolean {
  return tenantOf(ctx) === DEFAULT_TENANT && groupsOf(ctx) === null;
}

/** Tenants as a list, or comma-separated (the remote CLI); "*": every tenant; empty: the default tenant (the implicit runner: every tenant) */
const Tenants = z.union([z.array(z.string().trim().max(32)).max(100), z.string().max(4_000).transform((v) => v.split(",").map((x) => x.trim()).filter((x) => x !== ""))]);

/** The tenants a runner names, each once, "*" alone where it is among them; issues for those that are not there */
async function tenantsOf(ctx: OpContext, names: string[]): Promise<{ tenants: string[]; issues: RegistryIssue[] }> {
  const named = [...new Set(names)];
  const known = new Set([DEFAULT_TENANT, ...((await ctx.rt.host?.list().catch(() => [])) ?? []).map((t) => t.id)]);
  const issues = named
    .filter((t) => t !== ALL_TENANTS && (!known.has(t) || (t !== DEFAULT_TENANT && !TENANT_RE.test(t))))
    .map((t) => keyed(["tenants"], "invalid", "issue.runner_tenant", { value: t.slice(0, 32) }));
  return { tenants: named.includes(ALL_TENANTS) ? [ALL_TENANTS] : named, issues };
}

/** The agents within the caller's reach; undefined: every agent of the tenant */
async function reachOf(ctx: OpContext): Promise<readonly string[] | undefined> {
  if (groupsOf(ctx) === null) return undefined;
  return (await agentsInReach(ctx)) ?? undefined;
}

export function poolOf(ctx: OpContext): RunnerPool {
  if (!ctx.rt.runners) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "no runners" });
  return ctx.rt.runners;
}

/** What is wrong with the fields of a runner, as issues */
function checkFields(input: { name?: string; url?: string; token?: string; node?: string; location?: string; labels?: string[] }): RegistryIssue[] {
  const issues: RegistryIssue[] = [];
  if (input.name !== undefined && !NAME_RE.test(input.name)) issues.push(keyed(["name"], "invalid", "issue.name_format"));
  if (input.url !== undefined) {
    const problem = runnerUrlProblem(input.url);
    if (problem) issues.push(keyed(["url"], "invalid", problem === "https" ? "issue.runner_url_https" : problem === "credentials" ? "issue.runner_url_credentials" : "issue.runner_url_invalid"));
  }
  if (input.token !== undefined && !SECRET_REF_RE.test(input.token)) issues.push(keyed(["token"], "invalid", "issue.runner_token_ref"));
  for (const field of ["node", "location"] as const) {
    const v = input[field];
    if (v !== undefined && v !== "" && !LABEL_RE.test(v)) issues.push(keyed([field], "invalid", "issue.runner_label", { value: v.slice(0, 64) }));
  }
  for (const label of input.labels ?? []) if (!LABEL_RE.test(label)) issues.push(keyed(["labels"], "invalid", "issue.runner_label", { value: label.slice(0, 64) }));
  return issues;
}

/** The attributes from the input over those before; empty removes one */
function attributesOf(input: { node?: string | undefined; location?: string | undefined; labels?: string[] | undefined }, before: RunnerAttributes = {}): RunnerAttributes {
  const out: RunnerAttributes = { ...before };
  for (const field of ["node", "location"] as const) {
    const v = input[field];
    if (v === undefined) continue;
    if (v === "") delete out[field];
    else out[field] = v;
  }
  if (input.labels !== undefined) {
    const labels = [...new Set(input.labels)];
    if (labels.length > 0) out.labels = labels;
    else delete out.labels;
  }
  return out;
}

/** The tenant's agents whose sandbox or a trigger's names the runner; to a token limited to groups those of its groups only */
async function usedBy(ctx: OpContext, runner: string, reach?: readonly string[]): Promise<Array<{ agent: string; triggers: string[] }>> {
  const out: Array<{ agent: string; triggers: string[] }> = [];
  const allowed = reach ? new Set(reach) : null;
  for (const a of await ctx.rt.agentRegistry.listAgents()) {
    if (allowed && !allowed.has(a.name)) continue;
    const own = (a.spec.sandbox?.runners ?? []).includes(runner);
    const triggers = a.spec.triggers.filter((tr) => (tr.sandbox?.runners ?? []).includes(runner)).map((tr) => tr.id);
    if (own || triggers.length > 0) out.push({ agent: a.name, triggers });
  }
  return out;
}

/**
 * A runner as lists show it: references and states in the caller's language, never a value. Outside the default
 * tenant, or to a token limited to groups, without its address, token reference, tenants and what the operator noted
 * (its name, attributes, state and load, and the tenant's own sandboxes on it, to a token limited to groups those of
 * the agents in its groups)
 */
export async function runnerRow(ctx: OpContext, s: RunnerState) {
  const pool = poolOf(ctx);
  const health = s.health;
  const egress = health ? egressOn(ctx.rt.egress, health.egress) : undefined;
  if (!manages(ctx)) {
    return {
      name: s.name,
      implicit: s.implicit,
      kind: s.kind,
      enabled: s.enabled,
      attributes: s.attributes,
      state: s.state,
      ...(health?.version ? { version: health.version } : {}),
      egress: egress ? sayEgress(ctx.locale, egress) : null,
      public: health?.public ?? null,
      arch: s.load?.arch ?? null,
      load: s.load,
      sandboxes: await pool.store.countOwnOn(s.name, await reachOf(ctx)),
      checked_at: s.checked_at,
      down_since: s.down_since,
    };
  }
  return {
    name: s.name,
    implicit: s.implicit,
    kind: s.kind,
    url: s.url,
    token: s.token,
    ...(s.description ? { description: s.description } : {}),
    enabled: s.enabled,
    attributes: s.attributes,
    ...(s.max_sandboxes !== undefined ? { max_sandboxes: s.max_sandboxes } : {}),
    priority: s.priority,
    // The tenants it serves as they hold: "*" for every tenant
    tenants: tenantsServed(s.record, s.implicit),
    state: s.state,
    ...(s.detail !== null ? { detail: say(ctx.locale, s.detail) } : {}),
    ...(health?.version ? { version: health.version } : {}),
    ...(health ? { image: health.image } : {}),
    egress: egress ? sayEgress(ctx.locale, egress) : null,
    public: health?.public ?? null,
    arch: s.load?.arch ?? null,
    load: s.load,
    sandboxes: await pool.store.countOn(s.name),
    checked_at: s.checked_at,
    down_since: s.down_since,
    ...(s.record ? { created_at: s.record.created_at, updated_at: s.record.updated_at, updated_by: s.record.updated_by } : {}),
    rev: s.record?.rev ?? 0,
  };
}

/**
 * The runners' states, looked at again where the last look is old, waiting at most 3 s: every runner of the
 * installation to their manager, else those that serve the caller's tenant
 */
async function statesOf(ctx: OpContext, pool: RunnerPool): Promise<RunnerState[]> {
  const all = manages(ctx);
  let timer: NodeJS.Timeout | undefined;
  const fresh = await Promise.race([
    pool.states(true, all),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 3_000);
    }),
  ]);
  clearTimeout(timer);
  return fresh ?? pool.states(false, all);
}

async function loadRecord(ctx: OpContext, name: string): Promise<RunnerRecord | null> {
  return poolOf(ctx).store.get(name);
}

export const runnerOps: Operation[] = [
  op({
    name: "runners.list",
    description:
      "List the runners sandboxes run on: the implicit runner default first (RUNNER_URL with RUNNER_TOKEN, or the Docker of this machine: kind local), then those added with runners.create. Each with its address, its token as a reference (never a value), whether it takes new sandboxes (enabled; one switched off keeps serving the sandboxes it has), attributes (node, location, labels), max_sandboxes, priority, and what the last look found: state (ready, starting while its image is built, down, unusable when its token cannot be opened, unknown), detail, version, egress (whether it offers the network allowlist: enforced, cooperative or off with why), public (whether it offers the public network), arch, load (sandboxes, running, commands, cpus, load1, memory and disk in bytes) and how many sandboxes are placed on it. strategy is how a new sandbox chooses among the runners an agent allows (ERGANDO_RUNNER_STRATEGY: least_loaded, first_fit or round_robin). Runners belong to the installation: in its own tenant (the default tenant) the list holds every runner with tenants, the tenants it serves (* for every tenant; a runner added without tenants serves the default tenant only, the implicit runner default every tenant until runners.update names some); in another tenant, and to a token limited to groups, only the runners the tenant may use, with name, attributes, state, version, egress, public, arch, load and the tenant's own sandboxes on it, to a token limited to groups those of the agents in its groups (no address, token, tenants, description, limits or priority). manage says whether the caller manages runners (the default tenant, a token that reaches every group). Waits at most 3 s for fresh looks.",
    method: "GET",
    path: "/api/runners",
    effect: "read",
    input: z.object({}),
    async run(ctx) {
      const pool = poolOf(ctx);
      await pool.refresh();
      const states = await statesOf(ctx, pool);
      return { strategy: pool.strategy, manage: manages(ctx), runners: await Promise.all(states.map((s) => runnerRow(ctx, s))) };
    },
  }),
  op({
    name: "runners.get",
    description:
      "Get one runner as runners.list shows it, with the tenant's sandboxes placed on it (id, agent, scope, since when; at most 200) and the tenant's agents whose sandbox or a trigger's names it (used_by); to a token limited to groups only those of the agents in its groups. Another tenant gets only a runner it may use.",
    method: "GET",
    path: "/api/runners/:name",
    effect: "read",
    input: z.object({ name: RunnerName }),
    async run(ctx, input) {
      const pool = poolOf(ctx);
      await pool.refresh();
      const state = (await statesOf(ctx, pool)).find((s) => s.name === input.name);
      if (!state) throw notFound(ctx.locale, input.name);
      // A token limited to groups sees the agents and sandboxes of its groups only
      const reach = await reachOf(ctx);
      const placements = await pool.store.placementsOf({ runner: input.name, ...(reach ? { agent: reach } : {}) }, 200);
      return {
        runner: await runnerRow(ctx, state),
        placements: placements.map((p) => ({ id: p.id, agent: p.agent, scope: p.scope, at: p.at })),
        used_by: await usedBy(ctx, input.name, reach),
      };
    },
  }),
  op({
    name: "runners.create",
    description:
      "Add a runner: a runner process on another host (npm run runner, or the image's target runner) whose API Ergando reaches. name: lowercase letters, digits and single hyphens (not default, the implicit runner's). url: https (the reverse proxy on its host terminates TLS); plain http only inside a private network (a name without a dot, localhost, private addresses, .internal, .local, .lan, .home.arpa). token: the runner's RUNNER_TOKEN as a reference ${vault:<vault>/<entry>} or ${env:NAME}, never the value: set the value with credentials.set first. Optional: description, enabled (default true), node, location, labels (attributes an agent's sandbox.requires can ask for; lowercase letters and digits, inside also . _ -), max_sandboxes (the most sandboxes it holds; none: no limit but its load), priority (lower first where the order counts, default 100) and tenants (the tenants whose sandboxes it takes, as a list or comma-separated; * for every tenant; none: the default tenant only). A runner sees the data and the run tokens of the tenants it serves. runners.test looks at it. Only in the installation's own tenant (the default tenant), with the start token (API_TOKEN) or a token with full rights; another tenant gets 403 installation_scope.",
    method: "POST",
    path: "/api/runners",
    effect: "write",
    input: z.object({
      name: RunnerName,
      description: z.string().trim().max(300).optional(),
      url: z.string().trim().min(1).max(500),
      token: z.string().trim().max(200),
      enabled: Flag.optional(),
      node: Attribute.optional(),
      location: Attribute.optional(),
      labels: Labels.optional(),
      max_sandboxes: z.coerce.number().int().min(1).max(10_000).optional(),
      priority: z.coerce.number().int().min(0).max(1_000).optional(),
      tenants: Tenants.optional(),
    }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const pool = poolOf(ctx);
      if (input.name === DEFAULT_RUNNER || (await loadRecord(ctx, input.name))) {
        throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.runner"), name: input.name });
      }
      const served = await tenantsOf(ctx, input.tenants ?? []);
      const issues = [...checkFields(input), ...served.issues];
      if (issues.length > 0) throw invalid(ctx.locale, issues);
      const now = new Date().toISOString();
      const created = await pool.store.create({
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        url: input.url.replace(/\/+$/, ""),
        token: input.token,
        enabled: input.enabled ?? true,
        attributes: attributesOf(input),
        ...(input.max_sandboxes !== undefined ? { max_sandboxes: input.max_sandboxes } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(served.tenants.length > 0 ? { tenants: served.tenants } : {}),
        created_at: now,
        created_by: actorText(ctx.caller),
        updated_at: now,
        updated_by: actorText(ctx.caller),
      });
      if (!created) throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.runner"), name: input.name });
      await pool.refresh();
      ctx.rt.bus.emit("log", { line: `🖥️  Runner ${input.name} angelegt (${actorText(ctx.caller)})` });
      const state = await pool.state(input.name, false, true);
      return { runner: state ? await runnerRow(ctx, state) : { name: input.name } };
    },
  }),
  op({
    name: "runners.update",
    description:
      "Change a runner: description, url, token (a reference), enabled, node, location, labels, max_sandboxes (0 removes the limit) and priority; what is left out stays, an empty text removes an attribute. A runner switched off takes no new sandboxes and keeps serving those it has (an agent's sandbox stays where its home is). The implicit runner default takes only description, enabled, the attributes, max_sandboxes, priority and tenants: its address and token are RUNNER_URL and RUNNER_TOKEN. tenants: the tenants whose sandboxes it takes (* for every tenant; empty: the default tenant only, the implicit runner default every tenant again); an agent's sandbox of a tenant it no longer serves stays where it is, stranded until sandboxes.reset. With expected_rev, a change over someone else's is refused (409). Only in the installation's own tenant (the default tenant), with the start token (API_TOKEN) or a token with full rights; another tenant gets 403 installation_scope.",
    method: "PUT",
    path: "/api/runners/:name",
    effect: "write",
    input: z.object({
      name: RunnerName,
      description: z.string().trim().max(300).optional(),
      url: z.string().trim().min(1).max(500).optional(),
      token: z.string().trim().max(200).optional(),
      enabled: Flag.optional(),
      node: Attribute.optional(),
      location: Attribute.optional(),
      labels: Labels.optional(),
      max_sandboxes: z.coerce.number().int().min(0).max(10_000).optional(),
      priority: z.coerce.number().int().min(0).max(1_000).optional(),
      tenants: Tenants.optional(),
      expected_rev: z.coerce.number().int().min(0).optional(),
    }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const pool = poolOf(ctx);
      const implicit = input.name === DEFAULT_RUNNER;
      let record = await loadRecord(ctx, input.name);
      if (!record && !implicit) throw notFound(ctx.locale, input.name);
      if (implicit && (input.url !== undefined || input.token !== undefined)) {
        throw invalid(ctx.locale, [keyed([input.url !== undefined ? "url" : "token"], "invalid", "issue.runner_default_env")]);
      }
      const rev = record?.rev ?? 0;
      if (input.expected_rev !== undefined && input.expected_rev !== rev) {
        throw OpError.translated(409, "conflict", ctx.locale, "error.runner_conflict", { name: input.name, rev }, { current_rev: rev });
      }
      const served = input.tenants !== undefined ? await tenantsOf(ctx, input.tenants) : null;
      const issues = [
        ...checkFields({
          ...(input.url !== undefined ? { url: input.url } : {}),
          ...(input.token !== undefined ? { token: input.token } : {}),
          ...(input.node !== undefined ? { node: input.node } : {}),
          ...(input.location !== undefined ? { location: input.location } : {}),
          ...(input.labels !== undefined ? { labels: input.labels } : {}),
        }),
        ...(served?.issues ?? []),
      ];
      if (issues.length > 0) throw invalid(ctx.locale, issues);
      const now = new Date().toISOString();
      // The implicit runner's record is made with its first change
      if (!record) {
        await pool.store.create({ name: DEFAULT_RUNNER, enabled: true, attributes: {}, created_at: now, created_by: actorText(ctx.caller), updated_at: now, updated_by: actorText(ctx.caller) });
        record = await loadRecord(ctx, DEFAULT_RUNNER);
        if (!record) throw OpError.translated(409, "conflict", ctx.locale, "error.runner_conflict", { name: input.name, rev });
      }
      const unset: Array<keyof RunnerRecord> = [];
      if (input.description === "") unset.push("description");
      if (input.max_sandboxes === 0) unset.push("max_sandboxes");
      if (served && served.tenants.length === 0) unset.push("tenants");
      const saved = await pool.store.update(
        record.name,
        record.rev,
        {
          ...(input.description ? { description: input.description } : {}),
          ...(input.url !== undefined ? { url: input.url.replace(/\/+$/, "") } : {}),
          ...(input.token !== undefined ? { token: input.token } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          attributes: attributesOf(input, record.attributes),
          ...(input.max_sandboxes ? { max_sandboxes: input.max_sandboxes } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(served && served.tenants.length > 0 ? { tenants: served.tenants } : {}),
          updated_at: now,
          updated_by: actorText(ctx.caller),
        },
        unset,
      );
      if (!saved) throw OpError.translated(409, "conflict", ctx.locale, "error.runner_conflict", { name: input.name, rev: record.rev });
      await pool.refresh();
      const state = await pool.state(input.name, false, true);
      return { runner: state ? await runnerRow(ctx, state) : { name: input.name } };
    },
  }),
  op({
    name: "runners.delete",
    description:
      "Delete a runner no agent and no trigger of any tenant names (in_use: change them first; used_by names the default tenant's, other_tenant_agents counts those of other tenants without naming them). Two calls: the preview names the sandboxes placed on it (an agent's sandbox there is stranded afterwards: its agent's runs escalate until a human resets it with sandboxes.reset, which starts it anew on another runner; a run's sandbox begins anew elsewhere); then confirm with confirm_token. The runner itself and its sandboxes' files stay on its host. The implicit runner default cannot be deleted. Only in the installation's own tenant (the default tenant), with the start token (API_TOKEN) or a token with full rights; other tenants' sandboxes on it are counted in the preview (other_tenants), not named.",
    method: "DELETE",
    path: "/api/runners/:name",
    effect: "delete",
    input: z.object({ name: RunnerName, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const pool = poolOf(ctx);
      if (input.name === DEFAULT_RUNNER) throw OpError.translated(400, "invalid_input", ctx.locale, "error.runner_default_delete");
      const record = await loadRecord(ctx, input.name);
      if (!record) throw notFound(ctx.locale, input.name);
      // An agent of any tenant that names it holds it: its own named, another tenant's counted
      const naming = await pool.store.agentsNaming(input.name);
      const used = naming.filter((u) => u.tenant === DEFAULT_TENANT).map((u) => ({ agent: u.agent, triggers: u.triggers }));
      const foreign = naming.length - used.length;
      if (naming.length > 0) {
        const users = [...used.map((u) => u.agent), ...(foreign > 0 ? [t(ctx.locale, "runner.other_tenant_agents", { count: foreign })] : [])].join(", ");
        throw OpError.translated(409, "in_use", ctx.locale, "error.in_use", { what: t(ctx.locale, "what.runner"), name: input.name, users }, { used_by: used, ...(foreign > 0 ? { other_tenant_agents: foreign } : {}) });
      }
      const placements = await pool.store.placementsOf({ runner: input.name }, 200);
      // Other tenants' sandboxes there are theirs: counted, not named
      const others = Math.max(0, (await pool.store.countOn(input.name)) - (await pool.store.countOwnOn(input.name)));
      if (input.confirm_token === undefined) {
        return {
          done: false,
          preview: {
            name: record.name,
            url: record.url ?? null,
            sandboxes: placements.map((p) => ({ id: p.id, agent: p.agent, scope: p.scope })),
            ...(others > 0 ? { other_tenants: others } : {}),
            effect: placements.some((p) => p.scope === "agent") ? "the agent sandboxes placed on it are stranded until each is reset (sandboxes.reset)" : "the runner is forgotten; it and its files stay on its host",
          },
          confirm_token: (ctx.rt.confirm ?? localConfirmer).token("runners.delete", record.name, String(record.rev)),
          hint: t(ctx.locale, "error.confirm_required", { minutes: CONFIRM_MINUTES }),
        };
      }
      if (!(await (ctx.rt.confirm ?? localConfirmer).consume("runners.delete", record.name, input.confirm_token, String(record.rev)))) throw OpError.translated(400, "confirm_invalid", ctx.locale, "error.confirm_invalid");
      if (!(await pool.store.delete(record.name, record.rev))) throw OpError.translated(409, "conflict", ctx.locale, "error.runner_conflict", { name: record.name, rev: record.rev });
      await pool.refresh();
      ctx.rt.bus.emit("log", { line: `🖥️  Runner ${record.name} gelöscht (${actorText(ctx.caller)})` });
      return { done: true, name: record.name, stranded: placements.filter((p) => p.scope === "agent").map((p) => p.id) };
    },
  }),
  op({
    name: "runners.test",
    description:
      "Look at a runner now with its token: ok when its sandboxes can start, how long the look took (ms), and what runners.list shows of it (state, detail, version, egress, public, arch, load). Fails with ok: false and why (unreachable, a token it does not take, a token that cannot be opened from the vault, its image not ready). Only in the installation's own tenant (the default tenant); another tenant gets 403 installation_scope.",
    method: "POST",
    path: "/api/runners/:name/test",
    effect: "read",
    external: true,
    input: z.object({ name: RunnerName }),
    async run(ctx, input) {
      inInstallation(ctx);
      const pool = poolOf(ctx);
      await pool.refresh();
      const tested = await pool.test(input.name);
      if (!tested) {
        const state = await pool.state(input.name, false, true);
        if (!state) throw notFound(ctx.locale, input.name);
        return { ok: false, ms: 0, runner: await runnerRow(ctx, state) };
      }
      return { ok: tested.state.state === "ready", ms: tested.ms, runner: await runnerRow(ctx, tested.state) };
    },
  }),
];
