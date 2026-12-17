// What a caller may do: the one place where the start token's rules
// are read. The start token (API_TOKEN) may do everything. A client token or
// an OAuth grant with standard rights reads everything and changes agents,
// triggers, runs, skill bundles and memory. What can read secrets, make the
// server send data to an address of the caller's choosing, or widen what agents
// reach takes the start token or a token with full rights (mayAdminister):
// model providers, webhooks, the vault, sources and providers with references,
// the network and vaults of a sandbox, external MCP servers and their tools
// with a login, skills libraries, and the same in a draft's dry run.
//
// Two things stay with the start token itself, a token with full rights
// included (requireStartToken): managing tokens, because a full token must not
// mint access that outlives its own revocation or cut off the others, and
// re-sealing the vault under a new master key (credentials.set with rekey).
//
// The assistant acts with the caller's identity, but its tool
// calls carry the cap "standard": they never get more than a standard token's
// rights, not even when the person signed in with the start token or a token
// with full rights. Both checks below read the cap.
//
// Groups: a token's scope may name the groups of its tenant it
// reaches; src/api/group-access.ts reads that part, and doorOf below keeps
// every operation that does not say how it stands to groups closed to such a
// token.

import type { MessageKey } from "../i18n/index.js";
import { DEFAULT_TENANT } from "../core/tenant.js";
import { hasFullRights } from "../core/token-scope.js";
import { callerGroups } from "./group-access.js";
import type { SaveOrigin } from "../registry/store.js";
import { OpError, type Caller, type OpContext } from "./catalog.js";

/** The rights a token can be given (tokens.create's input) */
export { RIGHTS } from "../core/token-scope.js";

/**
 * Whether the caller may do what the start token may, except managing tokens and rekey: the start token, or a token
 * with full rights; never a call capped at standard rights (the assistant's tool calls)
 */
export function mayAdminister(ctx: Pick<OpContext, "caller" | "cap">): boolean {
  if (ctx.cap === "standard") return false;
  // The admin token acts in no tenant: it never reaches a tenant's operations
  if (ctx.caller.kind === "admin") return false;
  return ctx.caller.kind === "start" || hasFullRights(ctx.caller.scope);
}

/** 403 forbidden with the rule's text, unless the caller may administer */
export function requireAdminister(ctx: Pick<OpContext, "caller" | "locale" | "cap">, key: MessageKey): void {
  if (!mayAdminister(ctx)) throw OpError.translated(403, "forbidden", ctx.locale, key);
}

/** 403 forbidden with the rule's text, unless the caller is the start token itself (managing tokens, rekey) and the call is not capped */
export function requireStartToken(ctx: Pick<OpContext, "caller" | "locale" | "cap">, key: MessageKey): void {
  if (ctx.caller.kind !== "start" || ctx.cap === "standard") throw OpError.translated(403, "forbidden", ctx.locale, key);
}

/**
 * Who acts, for the log and the audit texts kept as they are (German, as the run log): "Start-Token",
 * `Token „n8n“`, `Token „claude.ai“ (volle Rechte)`. The web UI words them in its language (ui/src/versions.ts).
 */
export function actorText(caller: Caller): string {
  if (caller.kind === "start") return "Start-Token";
  if (caller.kind === "admin") return "Admin-Token";
  return `Token „${caller.name}“${hasFullRights(caller.scope) ? " (volle Rechte)" : ""}`;
}

/** The token as versions and the trash keep it: the start token, or a client token by its name, with full rights when it had them */
export function tokenOrigin(caller: Caller): NonNullable<SaveOrigin["token"]> {
  if (caller.kind === "start") return { kind: "start" };
  // Never saves anything in a tenant; named for completeness
  if (caller.kind === "admin") return { kind: "client", name: "admin" };
  return hasFullRights(caller.scope) ? { kind: "client", name: caller.name, rights: "full" } : { kind: "client", name: caller.name };
}

/**
 * ${env:…} references read the installation's environment: only the default tenant's sources, providers,
 * skills libraries and external MCP servers name them, whatever the token's rights; any other tenant keeps its
 * secrets in its vault. Its runtime finds no environment either (src/engine/runtime.ts), so this is the clear answer
 * at saving, not the only guard.
 */
export function refuseEnvRefsInTenant(ctx: Pick<OpContext, "rt" | "locale">, ...docs: unknown[]): void {
  const tenant = ctx.rt.tenant?.id ?? DEFAULT_TENANT;
  if (tenant === DEFAULT_TENANT) return;
  if (docs.some((d) => JSON.stringify(d ?? null).includes("${env:"))) throw OpError.translated(403, "tenant_env_ref", ctx.locale, "error.tenant_env_ref");
}

/**
 * Whether the caller may call this operation at all: the admin token only the tenants' operations and
 * system.whoami, every other token only a tenant's operations, and a token limited to groups only those that say how
 * they stand to groups (src/api/group-access.ts). A refusal is 403 with its code.
 */
export function doorOf(op: { name: string; admin?: boolean; groups?: "gated" | "shared" }, caller: Caller): "ok" | "admin_only" | "tenant_only" | "group_scope" {
  if (op.name === "system.whoami") return "ok";
  if (op.admin) return caller.kind === "admin" ? "ok" : "admin_only";
  if (caller.kind === "admin") return "tenant_only";
  if (callerGroups(caller) !== null && op.groups === undefined) return "group_scope";
  return "ok";
}
