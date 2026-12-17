// The tenants of an installation: the admin token (ERGANDO_ADMIN_TOKEN)
// creates, lists, changes, pauses, resumes and deletes them and reads what each
// used, over REST, MCP and the remote CLI. It acts in none of them: every other
// operation refuses it, and these refuse every other token (doorOf in
// src/api/access.ts). A tenant's start token appears once, when it is created or
// renewed; only its hash is kept.
//
// system.whoami answers every token: which tenant it acts in and who it is.

import { z } from "zod";
import { OpError, op, type OpContext, type Operation } from "./catalog.js";
import { CONFIRM_MINUTES, localConfirmer } from "./confirm.js";
import { t } from "../i18n/index.js";
import { DEFAULT_TENANT, RESERVED_TENANTS, TENANT_RE, tenantNameFree } from "../core/tenant.js";
import { LIMIT_KEYS, TenantDeleting, TenantExists, type TenantLimits, type TenantSettings, type TenantView } from "../core/tenant-registry.js";
import type { TenantHost } from "../engine/host.js";
import { hasFullRights } from "../core/token-scope.js";
import { Email } from "../registry/schema.js";

const TenantId = z.string().trim().min(2).max(32).regex(TENANT_RE, "issue.tenant_id");
const ConfirmToken = z.string().max(200).optional();
const Address = Email;

/** A cap; null takes it away */
const Cap = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional();
const Limits = z
  .object({
    max_parallel: z.number().int().min(1).max(10_000).nullable().optional(),
    max_storage_bytes: Cap,
    max_sandboxes: Cap,
    max_runs_per_day: Cap,
    max_tokens_per_day: Cap,
  })
  .strict();
const Settings = z
  .object({
    notify_to: z.array(Address).max(20).optional(),
    shared_model: z.boolean().optional(),
  })
  .strict();

function host(ctx: OpContext): TenantHost {
  const h = ctx.rt.host;
  if (!h?.registry) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: t(ctx.locale, "tenant.no_host") });
  return h;
}

function notFound(ctx: OpContext, id: string): OpError {
  return OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, "what.tenant"), name: id });
}

/** The default tenant is the installation's own: it is neither paused nor deleted nor given new tokens here */
function notDefault(ctx: OpContext, id: string): void {
  if (id === DEFAULT_TENANT) throw OpError.translated(409, "tenant_default", ctx.locale, "error.tenant_default");
}

/** Caps as given over the ones there: a number sets, null takes away, absent keeps */
function mergeLimits(current: TenantLimits, given: z.output<typeof Limits> | undefined): TenantLimits | undefined {
  if (!given) return undefined;
  const next: Record<string, number> = { ...current } as Record<string, number>;
  for (const key of LIMIT_KEYS) {
    const value = given[key];
    if (value === null) delete next[key];
    else if (value !== undefined) next[key] = value;
  }
  return next as TenantLimits;
}

function mergeSettings(current: TenantSettings, given: z.output<typeof Settings> | undefined): TenantSettings | undefined {
  if (!given) return undefined;
  return { ...current, ...given };
}

/** The audit line of the admin's changes: what and which tenant, never a token */
function audit(line: string): void {
  console.log(`[mandanten] ${line} (Admin-Token)`);
}

export const tenantOps: Operation[] = [
  op({
    name: "tenants.list",
    description:
      "List the tenants of this installation: id, name, state (active, paused, deleting), limits, settings and the storage as last measured; a tenant being deleted with how far its deletion is (deletion). left_sandboxes names sandboxes of deleted tenants that were still on runners that could not be reached when their ids were freed: remove them there by hand. Only the admin token (ERGANDO_ADMIN_TOKEN); it never reads inside a tenant.",
    method: "GET",
    path: "/api/tenants",
    effect: "read",
    admin: true,
    input: z.object({}),
    async run(ctx) {
      const h = host(ctx);
      const left = await h.leftSandboxes();
      return { tenants: await h.list(), ...(left.length > 0 ? { left_sandboxes: left } : {}) };
    },
  }),
  op({
    name: "tenants.get",
    description:
      "One tenant: id, name, state, limits, settings, the start token's beginning, the storage as last measured. While it is being deleted, deletion says since when, how many core processes have let go of it, until when sandboxes on runners that cannot be reached are tried, and which are left. left_sandboxes names sandboxes an earlier tenant of this id left on such runners. Only the admin token.",
    method: "GET",
    path: "/api/tenants/:id",
    effect: "read",
    admin: true,
    input: z.object({ id: TenantId }),
    async run(ctx, input) {
      const tenant = await host(ctx).get(input.id);
      if (!tenant) throw notFound(ctx, input.id);
      return tenant;
    },
  }),
  op({
    name: "tenants.create",
    description:
      "Create a tenant: its own agents, sources, runs, vault (sealed with its own key derived from ERGANDO_MASTER_KEY), sandboxes and tokens, none of which another tenant sees. id: 2 to 32 lower-case letters, digits and single hyphens, beginning with a letter (it shows in its tokens and its public addresses /t/<id>/…); the id of a tenant being deleted is free once that is done (409 until then). The answer holds the tenant's start token and the token of its webhook sources, once: only their hashes are kept (tenants.renew makes new ones). limits caps runs at once, storage in bytes, sandboxes at once, runs and model tokens per day (UTC); settings.notify_to receives its escalations and approval mails, settings.shared_model lets its agents use the installation's model key from the environment (off by default: the tenant brings its own provider). Only the admin token.",
    method: "POST",
    path: "/api/tenants",
    effect: "write",
    admin: true,
    bodyOnly: ["id"],
    input: z.object({ id: TenantId, name: z.string().trim().min(1).max(100), limits: Limits.optional(), settings: Settings.optional() }),
    async run(ctx, input) {
      if (!tenantNameFree(input.id)) {
        throw OpError.translated(400, "tenant_reserved", ctx.locale, "error.tenant_reserved", { id: input.id, reserved: [...RESERVED_TENANTS].join(", ") });
      }
      try {
        const made = await host(ctx).create({
          id: input.id,
          name: input.name,
          ...(input.limits ? { limits: mergeLimits({}, input.limits)! } : {}),
          ...(input.settings ? { settings: mergeSettings({}, input.settings)! } : {}),
        });
        audit(`Mandant ${input.id} angelegt`);
        const left = made.tenant.left_sandboxes?.reduce((n, r) => n + r.sandboxes.length, 0) ?? 0;
        return { ...made, hint: [t(ctx.locale, "hint.tenant_tokens_once"), ...(left > 0 ? [t(ctx.locale, "hint.tenant_left_sandboxes", { count: left })] : [])].join(" ") };
      } catch (err) {
        if (err instanceof TenantExists) throw OpError.translated(409, "conflict", ctx.locale, "error.tenant_exists", { id: input.id });
        if (err instanceof TenantDeleting) throw OpError.translated(409, "conflict", ctx.locale, "error.tenant_deleting", { id: input.id, until: err.until });
        throw err;
      }
    },
  }),
  op({
    name: "tenants.update",
    description:
      "Change a tenant's name, limits or settings; what is not given stays, a limit set to null is taken away. Its runtime follows within seconds in every process (a change of settings rebuilds it; runs under way go on). Only the admin token.",
    method: "PUT",
    path: "/api/tenants/:id",
    effect: "write",
    admin: true,
    input: z.object({ id: TenantId, name: z.string().trim().min(1).max(100).optional(), limits: Limits.optional(), settings: Settings.optional() }),
    async run(ctx, input) {
      const h = host(ctx);
      const current = await h.registry!.get(input.id);
      if (!current || current.state === "deleting") throw notFound(ctx, input.id);
      const limits = mergeLimits(current.limits ?? {}, input.limits);
      const settings = mergeSettings(current.settings ?? {}, input.settings);
      const updated = await h.update(input.id, { ...(input.name !== undefined ? { name: input.name } : {}), ...(limits ? { limits } : {}), ...(settings ? { settings } : {}) });
      if (!updated) throw notFound(ctx, input.id);
      audit(`Mandant ${input.id} geändert`);
      return updated;
    },
  }),
  op({
    name: "tenants.pause",
    description:
      "Pause a tenant: nothing of it runs any more (no pass, no new run, no webhook delivery, batch or sync; runs under way end their step), its tokens get 403 tenant_paused, its public addresses 503 and its mail 451 (the sender tries again). tenants.resume goes on where it stopped. Not the default tenant. Only the admin token.",
    method: "POST",
    path: "/api/tenants/:id/pause",
    effect: "write",
    admin: true,
    input: z.object({ id: TenantId, reason: z.string().trim().max(200).optional() }),
    async run(ctx, input) {
      notDefault(ctx, input.id);
      const tenant = await host(ctx).pause(input.id, input.reason);
      if (!tenant) throw notFound(ctx, input.id);
      audit(`Mandant ${input.id} pausiert`);
      return tenant;
    },
  }),
  op({
    name: "tenants.resume",
    description: "Resume a paused tenant: its tokens work again, its passes and pool start, runs cut short by the pause go on. Only the admin token.",
    method: "POST",
    path: "/api/tenants/:id/resume",
    effect: "write",
    admin: true,
    input: z.object({ id: TenantId }),
    async run(ctx, input) {
      const tenant = await host(ctx).resume(input.id);
      if (!tenant) throw notFound(ctx, input.id);
      audit(`Mandant ${input.id} fortgesetzt`);
      return tenant;
    },
  }),
  op({
    name: "tenants.renew",
    description:
      "Give a tenant a new start token (start: true) or a new token for its webhook sources (webhook: true); the old one stops at once. The answer holds the new token once. Not the default tenant (its tokens are API_TOKEN and WEBHOOK_TOKEN). Only the admin token.",
    method: "POST",
    path: "/api/tenants/:id/renew",
    effect: "write",
    admin: true,
    destructive: true,
    input: z.object({ id: TenantId, start: z.boolean().default(false), webhook: z.boolean().default(false) }),
    async run(ctx, input) {
      notDefault(ctx, input.id);
      if (!input.start && !input.webhook) throw OpError.translated(400, "invalid_input", ctx.locale, "error.tenant_renew_none");
      const renewed = await host(ctx).renew(input.id, { start: input.start, webhook: input.webhook });
      if (!renewed) throw notFound(ctx, input.id);
      audit(`Mandant ${input.id}: ${[input.start ? "Start-Token" : "", input.webhook ? "Webhook-Token" : ""].filter(Boolean).join(" und ")} erneuert`);
      return { ...renewed, hint: t(ctx.locale, "hint.tenant_tokens_once") };
    },
  }),
  op({
    name: "tenants.delete",
    description:
      "Delete a tenant with everything it has: agents, sources, runs and their logs, inbox, vault, memory, files, tokens, its sandboxes and their volumes. It cannot be brought back. Two calls: preview with confirm_token (what it holds), then confirm. From the confirm on nothing of it serves; every core process ends its runtime and removes its data, and its id is free again once all have done so and its sandboxes are removed (deleted: true in the answer when that was at once; otherwise state deleting, until when sandboxes on runners that cannot be reached are tried, and tenants.get shows how far it is). Not the default tenant. Only the admin token.",
    method: "DELETE",
    path: "/api/tenants/:id",
    effect: "delete",
    admin: true,
    input: z.object({ id: TenantId, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      notDefault(ctx, input.id);
      const h = host(ctx);
      const tenant = await h.get(input.id);
      if (!tenant) throw notFound(ctx, input.id);
      if (tenant.state === "deleting") throw OpError.translated(409, "conflict", ctx.locale, "error.tenant_deleting", { id: input.id, until: tenant.deletion?.until ?? tenant.updated_at });
      if (input.confirm_token === undefined) {
        return {
          done: false,
          preview: { tenant: tenant.id, name: tenant.name, state: tenant.state, storage_bytes: tenant.storage?.bytes ?? null, effect: "every document, file, sandbox and token of the tenant is deleted for good" },
          confirm_token: (ctx.rt.confirm ?? localConfirmer).token("tenants.delete", input.id, tenant.updated_at),
          hint: t(ctx.locale, "error.confirm_required", { minutes: CONFIRM_MINUTES }),
        };
      }
      if (!(await (ctx.rt.confirm ?? localConfirmer).consume("tenants.delete", input.id, input.confirm_token, tenant.updated_at))) throw OpError.translated(400, "confirm_invalid", ctx.locale, "error.confirm_invalid");
      const removed = await h.remove(input.id);
      if (!removed) throw notFound(ctx, input.id);
      audit(`Mandant ${input.id} gelöscht`);
      // In one process the deletion is through by now; with several the others let go within seconds
      const after = await h.get(input.id);
      if (!after || after.state !== "deleting") return { done: true, id: input.id, deleted: true, hint: t(ctx.locale, "hint.tenant_deleted") };
      const until = after.deletion?.until ?? after.updated_at;
      return { done: true, id: input.id, deleted: false, state: after.state, ...(after.deletion ? { deletion: after.deletion } : {}), hint: t(ctx.locale, "hint.tenant_deleting", { until }) };
    },
  }),
  op({
    name: "tenants.usage",
    description:
      "What a tenant used, for billing: per day (UTC) over the last `days` (default 31, at most 400) the runs started, model tokens in and out and their cost in US dollars; its storage in bytes as last measured (measure: true measures it now) and its sandboxes running now. Only the admin token; it reads the figures, never a run.",
    method: "GET",
    path: "/api/tenants/:id/usage",
    effect: "read",
    admin: true,
    input: z.object({ id: TenantId, days: z.coerce.number().int().min(1).max(400).default(31), measure: z.coerce.boolean().default(false) }),
    async run(ctx, input) {
      const h = host(ctx);
      if (input.measure) await h.measure(input.id);
      const usage = await h.usage(input.id, input.days);
      if (!usage) throw notFound(ctx, input.id);
      return usage;
    },
  }),
  op({
    name: "system.whoami",
    description:
      "Who calls: the tenant the token acts in (id and name; none for the admin token) and the token itself (start, client with its name and rights, or admin), for a client token limited to groups of its tenant those groups. The web UI shows the tenant in its account menu.",
    method: "GET",
    path: "/api/whoami",
    effect: "read",
    input: z.object({}),
    async run(ctx) {
      const c = ctx.caller;
      // A token limited to groups names them; the web UI shows them in the account menu
      const groups = c.kind === "client" ? c.scope?.groups : undefined;
      const caller =
        c.kind === "client"
          ? { kind: "client" as const, name: c.name, rights: hasFullRights(c.scope) ? ("full" as const) : ("standard" as const), ...(groups ? { groups } : {}) }
          : { kind: c.kind };
      if (c.kind === "admin") return { caller, tenant: null };
      const doc = ctx.rt.tenant?.doc();
      const tenant: Pick<TenantView, "id" | "name"> = doc ? { id: doc._id, name: doc.name } : { id: DEFAULT_TENANT, name: "Default" };
      return { caller, tenant };
    },
  }),
];
