// The operations on external MCP servers: Ergando as an MCP
// client. A server is added with its address and how Ergando signs in there
// (none, a fixed key from the vault or the environment, or OAuth with an
// mcp_oauth entry); `test` connects and lists its tools with the difference
// to the pinned list, `pin` makes the live list what agents see, `login`
// hands out the one-time link a human signs in with. Writing a server,
// pinning and logging in are the start token's (or a token's with full rights,
// src/api/access.ts): a server decides where
// Ergando sends requests and with which login, and what its tools tell the
// model. They join the catalog in src/api/operations.ts, so REST, MCP and the
// remote CLI have them alike.

import { z } from "zod";
import { MCP_SERVER_NAME_MAX, NAME_RE, SECRET_REF_RE, VAULT_REF_RE } from "../registry/names.js";
import { keyed, localizeIssue, type RegistryIssue } from "../registry/issues.js";
import { t, type Locale, type MessageKey } from "../i18n/index.js";
import { SaidError, say } from "../i18n/said.js";
import { VaultError } from "../core/vault.js";
import { WrongMasterKey } from "../core/secret-box.js";
import { CONFIRM_MINUTES, localConfirmer } from "./confirm.js";
import { MAX_ISSUES, OpError, op, type OpContext, type Operation } from "./catalog.js";
import { actorText, mayAdminister, refuseEnvRefsInTenant, requireAdminister } from "./access.js";
import { groupForNew, reaches, vaultRefsInReach } from "./group-access.js";
import { DEFAULT_GROUP, groupOfDoc, groupVault } from "../core/groups.js";
import { mcpAddressProblem, type McpFetchProblem } from "../mcp-client/fetch.js";
import { isMcpToolName, mcpToolName, parseMcpToolName } from "../mcp-client/names.js";
import { entryRefOf } from "../mcp-client/oauth-entry.js";
import { DEFAULT_OAUTH_VAULT, DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S, MIN_TIMEOUT_S, type McpAuth, type McpServer } from "../mcp-client/store.js";
import { toolView, type McpService } from "../mcp-client/service.js";
import type { Agent } from "../registry/index.js";

const ServerName = z.string().min(1).max(64);
const ConfirmToken = z.string().max(200).optional();
/** Query strings carry "true"/"1"; JSON carries booleans */
const Flag = z.union([z.boolean(), z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1")]);
const AuthType = z.enum(["none", "bearer", "oauth"]);
const ToolClassEnum = z.enum(["none", "idempotent", "at_most_once"]);
const Ref = z.string().trim().max(200);

function notFound(locale: Locale, name: string): OpError {
  return OpError.translated(404, "not_found", locale, "error.not_found", { what: t(locale, "what.mcp_server"), name });
}

function invalid(locale: Locale, issues: RegistryIssue[]): OpError {
  return OpError.translated(400, "invalid_input", locale, "error.invalid_input", undefined, {
    issues: issues.slice(0, MAX_ISSUES).map((i) => localizeIssue(i, locale)),
  });
}

/** Who acts, for the log and the entry: the start token or a client token's name, with full rights when it has them */
function who(ctx: OpContext): string {
  return actorText(ctx.caller);
}

/** A server decides where Ergando sends requests, with which login, and what its tools tell the model */
function startTokenOnly(ctx: OpContext): void {
  requireAdminister(ctx, "error.forbidden_mcp_server");
}

function service(ctx: OpContext): McpService {
  if (!ctx.rt.mcp) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "no MCP client" });
  return ctx.rt.mcp;
}

async function loadServer(ctx: OpContext, name: string): Promise<McpServer> {
  const server = await service(ctx).servers.get(name);
  // One in a group out of the caller's reach is unknown
  if (!server || !reaches(ctx, groupOfDoc(server))) throw notFound(ctx.locale, name);
  return server;
}

/** The issue of each problem of an address */
const URL_ISSUES: Partial<Record<McpFetchProblem, MessageKey>> = {
  https: "issue.mcp_url_https",
  credentials: "issue.mcp_url_credentials",
  ip: "issue.mcp_url_ip",
  internal: "issue.mcp_url_internal",
  unresolved: "issue.mcp_url_unresolved",
};

/** The address of a server, checked as it is now: https to public addresses (http and localhost with ERGANDO_MCP_ALLOW_LOCAL) */
async function checkUrl(ctx: OpContext, raw: string): Promise<void> {
  const host = hostOf(raw);
  const problem = await mcpAddressProblem(raw, ctx.rt.config.mcpAllowLocal);
  if (problem) throw invalid(ctx.locale, [keyed(["url"], "invalid", URL_ISSUES[problem.code] ?? "issue.mcp_url_invalid", { host })]);
  // A fragment never reaches a server; an address with one is a mistake
  if (new URL(raw).hash) throw invalid(ctx.locale, [keyed(["url"], "invalid", "issue.mcp_url_invalid", { host })]);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url.slice(0, 80);
  }
}

/** The name of a server: the Ergando name rule, at most 30 characters (its tools' names stay within 64 on the wire) */
function checkName(ctx: OpContext, name: string): void {
  if (!NAME_RE.test(name)) throw invalid(ctx.locale, [keyed(["name"], "invalid", "issue.name_format")]);
  if (name.length > MCP_SERVER_NAME_MAX) throw invalid(ctx.locale, [keyed(["name"], "invalid", "issue.mcp_name_length", { max: MCP_SERVER_NAME_MAX })]);
}

interface AuthInput {
  auth?: "none" | "bearer" | "oauth" | undefined;
  bearer?: string | undefined;
  credential?: string | undefined;
  scope?: string | undefined;
  client_id?: string | undefined;
  client_secret_ref?: string | undefined;
  iss_optional?: boolean | undefined;
}

/** The login of a server from the flat input; references only, each checked for its shape */
function authOf(ctx: OpContext, name: string, input: AuthInput, before?: McpAuth, group: string = DEFAULT_GROUP): McpAuth {
  const type = input.auth ?? before?.type ?? "none";
  const issues: RegistryIssue[] = [];
  const stray = (fields: Array<keyof AuthInput>): void => {
    // A switch that is off belongs to every login, as an empty field does
    for (const f of fields) if (input[f] !== undefined && input[f] !== "" && input[f] !== false) issues.push(keyed([f], "invalid", "issue.mcp_auth_field", { field: f, auth: type }));
  };
  let auth: McpAuth;
  if (type === "none") {
    stray(["bearer", "credential", "scope", "client_id", "client_secret_ref", "iss_optional"]);
    auth = { type: "none" };
  } else if (type === "bearer") {
    stray(["credential", "scope", "client_id", "client_secret_ref", "iss_optional"]);
    const bearer = input.bearer ?? (before?.type === "bearer" ? before.bearer : undefined);
    if (!bearer) issues.push(keyed(["bearer"], "missing", "issue.mcp_bearer_ref"));
    else if (!SECRET_REF_RE.test(bearer)) issues.push(keyed(["bearer"], "invalid", "issue.mcp_bearer_ref"));
    auth = { type: "bearer", bearer: bearer ?? "" };
  } else {
    stray(["bearer"]);
    const was = before?.type === "oauth" ? before : undefined;
    // Without one named, the login's entry lies in the vault of the server's group
    const credential = input.credential || was?.credential || `\${vault:${groupVault(DEFAULT_OAUTH_VAULT, group)}/mcp-${name}}`;
    if (!VAULT_REF_RE.test(credential)) issues.push(keyed(["credential"], "invalid", "issue.mcp_credential_ref"));
    const scope = input.scope !== undefined ? input.scope.trim() : was?.scope;
    if (scope !== undefined && (scope.length > 1_000 || /[\u0000-\u001f"\\]/.test(scope))) issues.push(keyed(["scope"], "invalid", "issue.mcp_scope"));
    const clientId = input.client_id !== undefined ? input.client_id.trim() : was?.client_id;
    if (clientId !== undefined && clientId !== "" && (clientId.length > 512 || /[\u0000-\u001f]/.test(clientId))) issues.push(keyed(["client_id"], "invalid", "issue.mcp_client_id"));
    const secretRef = input.client_secret_ref !== undefined ? input.client_secret_ref.trim() : was?.client_secret_ref;
    if (secretRef !== undefined && secretRef !== "" && !SECRET_REF_RE.test(secretRef)) issues.push(keyed(["client_secret_ref"], "invalid", "issue.mcp_bearer_ref"));
    if (secretRef && !clientId) issues.push(keyed(["client_secret_ref"], "invalid", "issue.mcp_secret_without_client"));
    const issOptional = input.iss_optional ?? was?.iss_optional ?? false;
    auth = {
      type: "oauth",
      credential,
      ...(scope ? { scope } : {}),
      ...(clientId ? { client_id: clientId } : {}),
      ...(clientId && secretRef ? { client_secret_ref: secretRef } : {}),
      ...(issOptional ? { iss_optional: true } : {}),
    };
  }
  if (issues.length > 0) throw invalid(ctx.locale, issues);
  return auth;
}

/** The agents whose tools name a server's tools, with those tools */
async function usedBy(ctx: OpContext, server: string): Promise<Array<{ agent: string; tools: string[] }>> {
  const out: Array<{ agent: string; tools: string[] }> = [];
  for (const a of await ctx.rt.agentRegistry.listAgents()) {
    const tools = a.spec.tools.filter((x) => parseMcpToolName(x)?.server === server);
    if (tools.length > 0) out.push({ agent: a.name, tools });
  }
  return out;
}

/** The vault the oauth entry goes to exists (made when missing, in the server's group); the entry is the server's, waiting for a login */
async function prepareEntry(ctx: OpContext, name: string, auth: McpAuth, group?: string): Promise<void> {
  if (auth.type !== "oauth") return;
  const svc = service(ctx);
  if (!ctx.rt.vault || !ctx.rt.secretBox) throw OpError.translated(503, "no_master_key", ctx.locale, "error.vault_no_key");
  const ref = entryRefOf(auth.credential)!;
  try {
    const vault = await ctx.rt.vault.getVault(ref.vault);
    if (!vault || vault.archived_at) {
      // One in the trash comes back only in its own group, the server's: createVault refuses another
      await ctx.rt.vault.createVault({ name: ref.vault, by: who(ctx), group: group ?? DEFAULT_GROUP }).catch((err: unknown) => {
        // Made at the same moment by another call: it is there
        if (!(err instanceof VaultError && err.code === "exists")) throw err;
      });
    }
    await svc.entries.ensure(ref, name, who(ctx));
  } catch (err) {
    if (err instanceof VaultError && err.code === "other_group") {
      throw OpError.translated(409, "other_group", ctx.locale, "error.vault_other_group", { name: err.params["vault"] ?? "", group: err.params["group"] ?? "" });
    }
    if (err instanceof VaultError) {
      throw OpError.translated(409, "entry_unusable", ctx.locale, "error.mcp_entry", { ref: auth.credential, reason: err.message });
    }
    throw err;
  }
}

/** A server as lists show it: references and states, never a value */
async function row(ctx: OpContext, server: McpServer, used?: Array<{ agent: string; tools: string[] }>) {
  const login = await service(ctx).login(server);
  return {
    name: server.name,
    // Its group in the tenant
    group: groupOfDoc(server),
    ...(server.description ? { description: server.description } : {}),
    url: server.url,
    auth: server.auth,
    enabled: server.enabled,
    timeout_s: server.timeout_s,
    pinned: server.pinned
      ? {
          at: server.pinned.at,
          by: server.pinned.by,
          tools: server.pinned.tools.length,
          ...(server.pinned.protocol_version ? { protocol_version: server.pinned.protocol_version } : {}),
          ...(server.pinned.server_info ? { server_info: server.pinned.server_info } : {}),
          ...(server.pinned.skipped?.length ? { skipped: server.pinned.skipped.length } : {}),
        }
      : null,
    ...(login ? { login } : {}),
    ...(server.last_login ? { last_login: server.last_login } : {}),
    used_by: (used ?? (await usedBy(ctx, server.name))).map((u) => u.agent),
    updated_at: server.updated_at,
    updated_by: server.updated_by,
    rev: server.rev,
  };
}

/** What a failure of the MCP client says to the caller, in their language */
function clientFailure(ctx: OpContext, err: unknown, name: string): never {
  if (err instanceof OpError) throw err;
  if (err instanceof WrongMasterKey) throw OpError.translated(409, "wrong_master_key", ctx.locale, "error.vault_wrong_key", { sealed: err.sealedWith });
  if (err instanceof SaidError) throw OpError.translated(502, "mcp_failed", ctx.locale, "error.mcp_failed", { name, reason: say(ctx.locale, err.said) });
  if (err instanceof VaultError) throw OpError.translated(409, "entry_unusable", ctx.locale, "error.mcp_failed", { name, reason: err.message });
  throw err;
}

const AuthFields = {
  auth: AuthType.optional(),
  bearer: Ref.optional(),
  credential: Ref.optional(),
  scope: z.string().max(1_000).optional(),
  client_id: z.string().max(512).optional(),
  client_secret_ref: Ref.optional(),
  iss_optional: Flag.optional(),
};

export const mcpServerOps: Operation[] = [
  op({
    name: "mcp_servers.list",
    description:
      "List the external MCP servers Ergando calls as a client: name, group (a token limited to groups sees those of its groups; group narrows the list to one), address, how Ergando signs in there (auth: none; bearer with a reference ${vault:…} or ${env:…}; oauth with its mcp_oauth entry, never a token, and iss_optional where answers without iss are allowed), whether it is switched on, the call timeout, the pinned tool list (when, by whom, how many tools, the server's name and version), the login's state for OAuth (ok, needs_login, refresh_failed, wrong_key; issuer, scope, expiry) and the agents that use its tools.",
    method: "GET",
    path: "/api/mcp-servers",
    effect: "read",
    input: z.object({ group: z.string().max(64).optional() }),
    async run(ctx, input) {
      // Those of the groups the caller reaches, or of the one asked for
      const servers = (await service(ctx).servers.list()).filter((s) => reaches(ctx, groupOfDoc(s)) && (input.group === undefined || groupOfDoc(s) === input.group));
      return { servers: await Promise.all(servers.map((s) => row(ctx, s))) };
    },
  }),
  op({
    name: "mcp_servers.get",
    description:
      "Get an external MCP server with its pinned tools as agents see them: Ergando's name (mcp.<server>.<tool>, what an agent's tools, a trigger's tools, policy.approval and a skill bundle's allowed-tools name), the server's own name, title, description (cut at 8,000 characters, description_cut), the argument schema, the annotations and the class (none: read only, runs in dry runs too; idempotent: may run again; at_most_once: never twice, like a sent mail), the tools the pin skipped and why, the per-tool class overrides, and per agent which of its tools it uses.",
    method: "GET",
    path: "/api/mcp-servers/:name",
    effect: "read",
    input: z.object({ name: ServerName }),
    async run(ctx, input) {
      const server = await loadServer(ctx, input.name);
      const used = await usedBy(ctx, server.name);
      return {
        server: await row(ctx, server, used),
        tools: (server.pinned?.tools ?? []).map((tool) => ({ ...toolView(server, tool), tool: mcpToolName(server.name, tool.name) })),
        skipped: server.pinned?.skipped ?? [],
        classes: server.classes ?? {},
        used_by: used,
      };
    },
  }),
  op({
    name: "mcp_servers.create",
    description:
      `Add an external MCP server (Streamable HTTP; the old HTTP+SSE transport is not supported). name: lowercase letters, digits and single hyphens, at most ${MCP_SERVER_NAME_MAX} characters. url: https to a public address (plain http and localhost only with ERGANDO_MCP_ALLOW_LOCAL=true, for tests). auth: none; bearer with bearer, a reference \${vault:<vault>/<entry>} (static_bearer or secret) or \${env:NAME}, sent as Authorization: Bearer; oauth with credential, the mcp_oauth entry that will hold the login (default \${vault:${DEFAULT_OAUTH_VAULT}/mcp-<name>}; the vault is made if missing), optionally scope, client_id with client_secret_ref (a reference) for an authorization server that offers neither a client metadata document nor dynamic registration, and iss_optional: true for an authorization server whose answers carry no iss (RFC 9207); without it such a login fails, because an answer of another authorization server (a mix-up) cannot be told apart, so set it only for a server you trust. timeout: seconds a call may take (${MIN_TIMEOUT_S} to ${MAX_TIMEOUT_S}, default ${DEFAULT_TIMEOUT_S}). A new server has no pinned tools: mcp_servers.test shows them, mcp_servers.pin makes them visible to agents, mcp_servers.login signs in with OAuth. Only the start token (API_TOKEN) or a token with full rights may do this.`,
    method: "POST",
    path: "/api/mcp-servers",
    effect: "write",
    input: z.object({
      name: ServerName,
      description: z.string().trim().max(300).optional(),
      url: z.string().trim().min(1).max(2_000),
      ...AuthFields,
      enabled: Flag.optional(),
      timeout: z.coerce.number().int().min(MIN_TIMEOUT_S).max(MAX_TIMEOUT_S).optional(),
      group: z.string().max(64).optional(),
    }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      refuseEnvRefsInTenant(ctx, input);
      checkName(ctx, input.name);
      const svc = service(ctx);
      if (await svc.servers.get(input.name)) throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.mcp_server"), name: input.name });
      const group = await groupForNew(ctx, input.group);
      await checkUrl(ctx, input.url);
      const auth = authOf(ctx, input.name, input, undefined, group);
      // A token limited to groups names only vaults of its groups
      await vaultRefsInReach(ctx, auth, { missingOk: auth.type === "oauth" });
      await prepareEntry(ctx, input.name, auth, group);
      const now = new Date().toISOString();
      const created = await svc.servers.create({
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        url: input.url,
        auth,
        enabled: input.enabled ?? true,
        timeout_s: input.timeout ?? DEFAULT_TIMEOUT_S,
        created_at: now,
        created_by: who(ctx),
        updated_at: now,
        updated_by: who(ctx),
        group,
      });
      if (!created) throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.mcp_server"), name: input.name });
      await svc.refresh();
      ctx.rt.bus.emit("log", { line: `🔌 MCP-Server ${input.name} angelegt (${who(ctx)})` });
      return { server: await row(ctx, (await svc.servers.get(input.name))!) };
    },
  }),
  op({
    name: "mcp_servers.update",
    description:
      "Change an external MCP server: description, url, auth and its fields (as mcp_servers.create; what is left out stays), enabled, timeout, and classes: per tool (its name after mcp.<server>.) the class that counts instead of the one its annotations give (none, idempotent, at_most_once; null removes an override). A changed address keeps the pinned tools (test and pin again); OAuth tokens count only for the address they were issued for. With expected_rev, a change over someone else's is refused (409). Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "PUT",
    path: "/api/mcp-servers/:name",
    effect: "write",
    input: z.object({
      name: ServerName,
      description: z.string().trim().max(300).optional(),
      url: z.string().trim().min(1).max(2_000).optional(),
      ...AuthFields,
      enabled: Flag.optional(),
      timeout: z.coerce.number().int().min(MIN_TIMEOUT_S).max(MAX_TIMEOUT_S).optional(),
      classes: z.record(z.string().max(64), ToolClassEnum.nullable()).optional(),
      expected_rev: z.coerce.number().int().min(1).optional(),
    }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      refuseEnvRefsInTenant(ctx, input);
      const svc = service(ctx);
      const server = await loadServer(ctx, input.name);
      if (input.expected_rev !== undefined && input.expected_rev !== server.rev) {
        throw OpError.translated(409, "conflict", ctx.locale, "error.mcp_conflict", { name: server.name, rev: server.rev }, { current_rev: server.rev });
      }
      if (input.url !== undefined && input.url !== server.url) await checkUrl(ctx, input.url);
      const authChanged = ["auth", "bearer", "credential", "scope", "client_id", "client_secret_ref", "iss_optional"].some((k) => (input as Record<string, unknown>)[k] !== undefined);
      const auth = authChanged ? authOf(ctx, server.name, input, server.auth, groupOfDoc(server)) : server.auth;
      if (authChanged) {
        await vaultRefsInReach(ctx, auth, { missingOk: auth.type === "oauth" });
        await prepareEntry(ctx, server.name, auth, groupOfDoc(server));
      }
      let classes = server.classes;
      if (input.classes) {
        const known = new Set((server.pinned?.tools ?? []).map((x) => x.name));
        const unknown = Object.keys(input.classes).filter((k) => !known.has(k));
        if (unknown.length > 0) throw invalid(ctx.locale, unknown.map((k) => keyed(["classes", k], "unknown_reference", "issue.mcp_unknown_tool", { name: k, server: server.name })));
        classes = { ...(server.classes ?? {}) };
        for (const [k, v] of Object.entries(input.classes)) {
          if (v === null) delete classes[k];
          else classes[k] = v;
        }
      }
      const now = new Date().toISOString();
      const saved = await svc.servers.update(
        server.name,
        server.rev,
        {
          // An empty description removes it
          ...(input.description ? { description: input.description } : {}),
          ...(input.url !== undefined ? { url: input.url } : {}),
          auth,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.timeout !== undefined ? { timeout_s: input.timeout } : {}),
          ...(classes ? { classes } : {}),
          updated_at: now,
          updated_by: who(ctx),
        },
        input.description === "" ? ["description"] : [],
      );
      if (!saved) throw OpError.translated(409, "conflict", ctx.locale, "error.mcp_conflict", { name: server.name, rev: server.rev });
      await svc.refresh();
      return { server: await row(ctx, saved) };
    },
  }),
  op({
    name: "mcp_servers.delete",
    description:
      "Delete an external MCP server. Two calls: the preview names the agents whose tools name its tools (they keep the names, and saving them shows the tools as unknown until they are removed) and the mcp_oauth entry that is archived with it (its tokens deleted); then confirm with confirm_token. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "DELETE",
    path: "/api/mcp-servers/:name",
    effect: "delete",
    input: z.object({ name: ServerName, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const svc = service(ctx);
      const server = await loadServer(ctx, input.name);
      const used = await usedBy(ctx, server.name);
      const entry = server.auth.type === "oauth" ? server.auth.credential : undefined;
      if (input.confirm_token === undefined) {
        return {
          done: false,
          preview: { name: server.name, url: server.url, tools: server.pinned?.tools.length ?? 0, used_by: used, ...(entry ? { archives_entry: entry } : {}) },
          confirm_token: (ctx.rt.confirm ?? localConfirmer).token("mcp_servers.delete", server.name, String(server.rev)),
          hint: t(ctx.locale, "error.confirm_required", { minutes: CONFIRM_MINUTES }),
        };
      }
      if (!(await (ctx.rt.confirm ?? localConfirmer).consume("mcp_servers.delete", server.name, input.confirm_token, String(server.rev)))) throw OpError.translated(400, "confirm_invalid", ctx.locale, "error.confirm_invalid");
      if (!(await svc.servers.delete(server.name, server.rev))) throw OpError.translated(409, "conflict", ctx.locale, "error.mcp_conflict", { name: server.name, rev: server.rev });
      const ref = entry ? entryRefOf(entry) : null;
      if (ref) await svc.entries.archive(ref, who(ctx)).catch(() => undefined);
      await svc.refresh();
      ctx.rt.bus.emit("log", { line: `🔌 MCP-Server ${server.name} gelöscht (${who(ctx)})` });
      return { done: true, name: server.name, used_by: used };
    },
  }),
  op({
    name: "mcp_servers.test",
    description:
      "Connect to an external MCP server now (initialize, then tools/list) with its login: the protocol version, the server's name and version, how long it took, the tools as pinning would make them (Ergando's names, the cut descriptions, the classes), the tools pinning would skip and why, and diff against the pinned list (added, changed, removed, by the server's names); live_hash names this list for mcp_servers.pin. For OAuth also the login's state and authorization_server: its issuer, whether it announces iss in its answers (iss_supported, RFC 9207), whether the server allows answers without iss (iss_optional), and a note when a login whose answer has no iss would fail. Fails with ok: false and the reason (transport: sse for a server of the old HTTP+SSE transport, which Ergando does not support). Nothing is pinned.",
    method: "POST",
    path: "/api/mcp-servers/:name/test",
    effect: "read",
    external: true,
    input: z.object({ name: ServerName }),
    async run(ctx, input) {
      const svc = service(ctx);
      const server = await loadServer(ctx, input.name);
      const result = await svc.test(server, ctx.locale);
      const login = await svc.login(server);
      return { ...result, ...(login ? { login } : {}), pinned: Boolean(server.pinned) };
    },
  }),
  op({
    name: "mcp_servers.pin",
    description:
      "Pin the tool list an external MCP server offers now: from the next run on, agents see exactly these tools with these descriptions and schemas; a server that changes them later changes nothing until someone tests and pins again. With hash (live_hash of mcp_servers.test) only if the list is still the one the test showed (409 changed otherwise). Limits: 100 tools per server, a description at most 8,000 characters and one inside a schema at most 1,000 (cut with a visible mark), a schema at most 32 KB (else the tool is skipped). Tools that stay keep their names. Answers how many tools are pinned, the diff, and the agents that use a tool that is gone (saving them names it as unknown until it is removed). Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "POST",
    path: "/api/mcp-servers/:name/pin",
    effect: "write",
    external: true,
    input: z.object({ name: ServerName, hash: z.string().regex(/^[0-9a-f]{64}$/).optional() }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const svc = service(ctx);
      const server = await loadServer(ctx, input.name);
      const res = await svc.pin(server, who(ctx), input.hash, ctx.locale);
      if ("error" in res) throw OpError.translated(502, "mcp_failed", ctx.locale, "error.mcp_failed", { name: server.name, reason: res.error });
      if ("changed" in res) throw OpError.translated(409, "changed", ctx.locale, "error.mcp_changed", { name: server.name }, { live_hash: res.changed });
      const gone = new Set(res.removed);
      const affected = (await usedBy(ctx, server.name)).map((u) => ({ agent: u.agent, tools: u.tools.filter((x) => gone.has(x)) })).filter((u) => u.tools.length > 0);
      ctx.rt.bus.emit("log", { line: `📌 MCP-Server ${server.name}: ${res.server.pinned?.tools.length ?? 0} Werkzeuge angeheftet (${who(ctx)})` });
      return { server: await row(ctx, res.server), pinned: res.server.pinned?.tools.length ?? 0, diff: res.diff, removed: res.removed, affected };
    },
  }),
  op({
    name: "mcp_servers.login",
    description:
      "Start signing in at an external MCP server with OAuth: Ergando finds the server's authorization server (the 401 with WWW-Authenticate, Protected Resource Metadata by RFC 9728, the server's metadata by RFC 8414 or OpenID Connect Discovery), checks PKCE with S256, registers itself if needed (its client metadata document under ERGANDO_PUBLIC_URL where the server takes one, else dynamic registration, else client_id set on the server) and answers a one-time link to Ergando (link, valid 15 minutes, once): a human opens it in the browser, signs in at the authorization server, and Ergando keeps and renews the tokens in the server's mcp_oauth entry. How that sign-in ended shows on the server as last_login in mcp_servers.get and list (at, ok, and for a failure its problem and detail). The link is for a human only; never pass it to an agent or a run. Needs ERGANDO_PUBLIC_URL and ERGANDO_MASTER_KEY. Only the start token (API_TOKEN) or a token with full rights may do this.",
    method: "POST",
    path: "/api/mcp-servers/:name/login",
    effect: "write",
    external: true,
    input: z.object({ name: ServerName }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const svc = service(ctx);
      const server = await loadServer(ctx, input.name);
      if (server.auth.type !== "oauth") throw OpError.translated(400, "not_oauth", ctx.locale, "error.mcp_not_oauth", { name: server.name, auth: server.auth.type });
      try {
        const started = await svc.logins.start(server, who(ctx));
        ctx.rt.bus.emit("log", { line: `🔑 MCP-Server ${server.name}: Anmelde-Link ausgegeben (${who(ctx)})` });
        return { ...started, server: server.name, hint: t(ctx.locale, "hint.mcp_login_link") };
      } catch (err) {
        clientFailure(ctx, err, server.name);
      }
    },
  }),
];

/**
 * Binding tools of an external MCP server that signs in (a key or OAuth) is
 * the start token's or a full token's: such a tool acts with someone's login.
 * A client token may save an agent that keeps the tools its current version
 * has, but not add one.
 */
export async function mcpToolsStartTokenOnly(ctx: OpContext, doc: unknown, current: Pick<Agent, "tools"> | null): Promise<void> {
  if (mayAdminister(ctx) || !ctx.rt.mcp) return;
  const tools = (doc as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) return;
  const had = new Set(current?.tools ?? []);
  const added = tools.filter((x): x is string => typeof x === "string" && isMcpToolName(x) && !had.has(x));
  if (added.length === 0) return;
  const servers = new Map((await ctx.rt.mcp.servers.list()).map((s) => [s.name, s] as const));
  const credentialed = added.filter((x) => {
    const server = servers.get(parseMcpToolName(x)!.server);
    return server !== undefined && server.auth.type !== "none";
  });
  if (credentialed.length > 0) throw OpError.translated(403, "forbidden", ctx.locale, "error.forbidden_mcp_tools", { list: credentialed.join(", ") });
}
