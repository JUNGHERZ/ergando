// Ergando's MCP client as one service of the core: the
// servers, their mcp_oauth entries, the tokens, the logins and the runs'
// connections, and the pinned tools in the tool registry. The runner asks it
// to refresh the tools before a run's first request and to close a run's
// connections when the run ends or sleeps; every call reads its server as it
// is stored, at most FRESH_MS old.

import type { Db } from "mongodb";
import type { SecretBox } from "../core/secret-box.js";
import type { ToolRegistry } from "../tools/registry.js";
import { resolveSecretRefs, type SecretVault } from "../triggers/specs.js";
import { SaidError, say, said } from "../i18n/said.js";
import type { Locale } from "../i18n/locales.js";
import { McpConnections, type ServerHello } from "./client.js";
import { MCP_ANSWER_MAX_BYTES, OAUTH_ANSWER_MAX_BYTES, OAUTH_TIMEOUT_MS, guardedFetch, type FetchLike } from "./fetch.js";
import { McpLogins } from "./login.js";
import { OAuthEntries, entryRefOf } from "./oauth-entry.js";
import { diffTools, listHash, pinTools, type LiveTool, type PinDiff } from "./pin.js";
import { McpServerStore, classOfTool, type McpServer, type PinnedList, type PinnedTool, type SkippedTool } from "./store.js";
import { McpTokens } from "./tokens.js";
import { externalTools } from "./tools.js";
import { discover, shortReason } from "./oauth.js";
import { mcpToolName } from "./names.js";
import { McpNeedsHuman } from "./errors.js";

/** How long a server read for a call serves the calls after it */
export const FRESH_MS = 2_000;

export interface McpServiceDeps {
  db: Db;
  box: SecretBox | null;
  registry: ToolRegistry;
  vault: SecretVault | null;
  allowLocal: boolean;
  publicUrl: () => string;
  /** Client metadata documents where the authorization server reads them (ERGANDO_MCP_CIMD, default true) */
  cimd?: boolean;
  /** Where ${env:…} references are looked up */
  environment?: NodeJS.ProcessEnv;
  owner: string;
  /** The tenant whose servers these are; its login links and states name it */
  tenant?: string;
  log?: (line: string) => void;
  now?: () => number;
  /** Tests: the network of the client (calls, listings) and of OAuth (discovery, registration, tokens) */
  fetch?: (deadlineMs: number) => FetchLike;
  idleMs?: number;
}

/** A tool as `test` shows it: what pinning would make of it */
export interface ToolView {
  name: string;
  original: string;
  title?: string;
  description: string;
  description_cut?: boolean;
  schema_cut?: boolean;
  class: PinnedTool["class"];
  annotations?: PinnedTool["annotations"];
  input_schema: Record<string, unknown>;
}

/** What a test says of an OAuth server's authorization server: whether a login there takes its answers (RFC 9207) */
export interface AuthorizationServerView {
  issuer: string;
  /** It announces iss in its answers (authorization_response_iss_parameter_supported) */
  iss_supported: boolean;
  /** The server allows answers without iss (auth.iss_optional) */
  iss_optional: boolean;
  /** In the caller's language, when an answer without iss would fail the login: none announced, none allowed */
  note?: string;
}

export type TestResult = (
  | ({
      ok: true;
      duration_ms: number;
      tools: ToolView[];
      skipped: SkippedTool[];
      /** Against the pinned list: what is new, what changed, what is gone (by the server's names) */
      diff: PinDiff;
      /** The hash of the live list: mcp_servers.pin with it pins only this list */
      live_hash: string;
      /** The server lists more tools than Ergando reads */
      more?: true;
    } & ServerHello)
  | { ok: false; duration_ms: number; error: string; transport?: "sse" }
) & { authorization_server?: AuthorizationServerView };

/** The view of a pinned or live tool */
export function toolView(server: Pick<McpServer, "classes">, t: PinnedTool): ToolView {
  return {
    name: t.name,
    original: t.original,
    ...(t.title ? { title: t.title } : {}),
    description: t.description,
    ...(t.description_cut ? { description_cut: true } : {}),
    ...(t.schema_cut ? { schema_cut: true } : {}),
    class: classOfTool(server, t),
    ...(t.annotations ? { annotations: t.annotations } : {}),
    input_schema: t.input_schema,
  };
}

export class McpService {
  readonly servers: McpServerStore;
  readonly entries: OAuthEntries;
  readonly tokens: McpTokens;
  readonly logins: McpLogins;
  readonly connections: McpConnections;
  private known = new Map<string, McpServer>();
  /** Refreshes begun, and the newest one whose list is in the registry */
  private started = 0;
  private applied = 0;
  /** The servers as calls read them, each with when */
  private readonly reads = new Map<string, { at: number; doc: Promise<McpServer | null> }>();

  constructor(private readonly deps: McpServiceDeps) {
    this.servers = new McpServerStore(deps.db);
    this.entries = new OAuthEntries(deps.db, deps.box);
    const resolveSecret = (ref: string, group?: string): Promise<string> => this.resolveSecret(ref, group);
    const oauthFetch = deps.fetch ? deps.fetch(10_000) : undefined;
    this.tokens = new McpTokens({
      entries: this.entries,
      allowLocal: deps.allowLocal,
      resolveSecret,
      owner: deps.owner,
      ...(deps.now ? { now: deps.now } : {}),
      ...(oauthFetch ? { fetch: oauthFetch } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    });
    this.logins = new McpLogins({
      db: deps.db,
      box: deps.box,
      entries: this.entries,
      servers: this.servers,
      publicUrl: deps.publicUrl,
      allowLocal: deps.allowLocal,
      ...(deps.cimd === false ? { cimd: false } : {}),
      resolveSecret,
      ...(deps.now ? { now: deps.now } : {}),
      ...(oauthFetch ? { fetch: oauthFetch } : {}),
      ...(deps.log ? { log: deps.log } : {}),
      ...(deps.tenant ? { tenant: deps.tenant } : {}),
    });
    this.connections = new McpConnections({
      allowLocal: deps.allowLocal,
      tokens: this.tokens,
      resolveSecret,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.idleMs !== undefined ? { idleMs: deps.idleMs } : {}),
      ...(deps.log ? { log: deps.log } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
  }

  async init(): Promise<void> {
    await this.servers.init();
    await this.logins.init();
    await this.refresh();
  }

  /**
   * A reference of a key or a client secret opened: ${vault:…} (static_bearer or secret) or ${env:…}; `group` is the
   * server's, and a vault of another group gives nothing
   */
  async resolveSecret(ref: string, group?: string): Promise<string> {
    const { params, errors } = await resolveSecretRefs({ api_key: ref }, this.deps.environment ?? process.env, this.deps.vault, group);
    if (errors.length > 0) throw new SaidError(errors[0]!);
    const value = params["api_key"];
    if (typeof value !== "string" || value === "") throw new SaidError(said("mcp_client.secret_empty", { ref }));
    return value;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * The servers as stored now, their pinned tools into the tool registry. A
   * refresh that began before another one and ends after it does not put back
   * what it read.
   */
  async refresh(): Promise<void> {
    const generation = ++this.started;
    const at = this.now();
    const list = await this.servers.list();
    if (generation < this.applied) return;
    this.applied = generation;
    this.known = new Map(list.map((s) => [s.name, s] as const));
    // What was just read serves calls as a read of their own would
    this.reads.clear();
    for (const s of list) this.reads.set(s.name, { at, doc: Promise.resolve(s) });
    this.deps.registry.replaceExternal(
      externalTools(
        list,
        (runId, server, tool, args, signal) => this.connections.call(runId, server, tool, args, signal),
        (name) => this.serverNow(name),
      ),
    );
  }

  /** A server as the last refresh read it */
  current(name: string): McpServer | undefined {
    return this.known.get(name);
  }

  /**
   * A server as it is stored now, for a call: read anew when the last read is
   * older than FRESH_MS, so that a server switched off, deleted, unpinned or
   * made stricter in another process is not called with what this process
   * knew. One that changed since the last refresh refreshes the
   * tools in the background: the next call goes by the new definition.
   */
  async serverNow(name: string): Promise<McpServer | undefined> {
    const now = this.now();
    let read = this.reads.get(name);
    if (!read || now - read.at >= FRESH_MS || now < read.at) {
      const doc = this.servers.get(name);
      read = { at: now, doc };
      this.reads.set(name, read);
      const mine = read;
      doc.catch(() => {
        if (this.reads.get(name) === mine) this.reads.delete(name);
      });
    }
    const doc = await read.doc;
    if ((doc?.rev ?? 0) !== (this.known.get(name)?.rev ?? 0)) void this.refresh().catch(() => undefined);
    return doc ?? undefined;
  }

  /** A run ended or sleeps: its connections close */
  async release(runId: string): Promise<void> {
    await this.connections.release(runId);
  }

  async close(): Promise<void> {
    await this.connections.closeAll();
  }

  /**
   * Connects, initializes and lists the tools: what pinning would make of
   * them, and the difference to the pinned list. A server Ergando cannot ask
   * says why; one that speaks the old HTTP+SSE transport says so.
   */
  async test(server: McpServer, locale: Locale = "de"): Promise<TestResult> {
    const started = Date.now();
    // An OAuth server's authorization server, asked beside the listing: also before anyone signed in
    const asked = this.authorizationServer(server, locale);
    let listed: Awaited<ReturnType<McpConnections["listTools"]>>;
    try {
      listed = await this.connections.listTools(server);
    } catch (err) {
      const error = McpService.reason(locale, err);
      const sse = err instanceof McpNeedsHuman ? false : await this.oldSse(server).catch(() => false);
      const authorization = await asked;
      return { ok: false, duration_ms: Date.now() - started, error, ...(sse ? { transport: "sse" as const } : {}), ...(authorization ? { authorization_server: authorization } : {}) };
    }
    const authorization = await asked;
    const live = listed.tools as unknown as LiveTool[];
    const { tools, skipped } = pinTools(server.name, live, server.pinned?.tools ?? []);
    return {
      ok: true,
      duration_ms: Date.now() - started,
      ...listed.hello,
      tools: tools.map((t) => toolView(server, t)),
      skipped,
      diff: diffTools(server.pinned, live),
      live_hash: listHash(live),
      ...(listed.more ? { more: true as const } : {}),
      ...(authorization ? { authorization_server: authorization } : {}),
    };
  }

  /**
   * Whether the authorization server of an OAuth server announces iss in its
   * answers (RFC 9207): without it, and without the server's iss_optional, a
   * login whose answer has none fails. Undefined for a server
   * without OAuth or where it cannot be found out (signing in says why).
   */
  private async authorizationServer(server: McpServer, locale: Locale): Promise<AuthorizationServerView | undefined> {
    if (server.auth.type !== "oauth") return undefined;
    const optional = server.auth.iss_optional === true;
    try {
      const fetchFn = this.deps.fetch?.(OAUTH_TIMEOUT_MS) ?? guardedFetch({ allowLocal: this.deps.allowLocal, deadlineMs: OAUTH_TIMEOUT_MS, maxBytes: OAUTH_ANSWER_MAX_BYTES });
      const { metadata } = await discover(server.url, fetchFn, server.auth.scope ? { scope: server.auth.scope } : {});
      const supported = metadata.authorization_response_iss_parameter_supported === true;
      return {
        issuer: metadata.issuer,
        iss_supported: supported,
        iss_optional: optional,
        ...(!supported && !optional ? { note: say(locale, said("mcp_client.iss_unsupported", { issuer: metadata.issuer })) } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /** The error of a test in the caller's language: a SaidError's words, else its first line */
  static reason(locale: Locale, err: unknown): string {
    return err instanceof SaidError ? say(locale, err.said) : shortReason(err);
  }

  /** Whether the address answers a GET with an event stream: the old HTTP+SSE transport (2024-11-05) */
  private async oldSse(server: McpServer): Promise<boolean> {
    const fetchFn = this.deps.fetch?.(5_000) ?? guardedFetch({ allowLocal: this.deps.allowLocal, deadlineMs: 5_000, maxBytes: MCP_ANSWER_MAX_BYTES });
    const res = await fetchFn(server.url, { method: "GET", headers: { accept: "text/event-stream" } });
    const type = res.headers.get("content-type") ?? "";
    await res.body?.cancel().catch(() => undefined);
    return res.status === 200 && type.toLowerCase().startsWith("text/event-stream");
  }

  /**
   * Pins the live list: the model sees it from the next run on. With `hash`,
   * only if the list is still the one a test showed. The tools' names stay
   * what they were for tools that stay.
   */
  async pin(server: McpServer, by: string, hash?: string, locale: Locale = "de"): Promise<{ server: McpServer; removed: string[]; diff: PinDiff } | { changed: string } | { error: string }> {
    let listed: Awaited<ReturnType<McpConnections["listTools"]>>;
    try {
      listed = await this.connections.listTools(server);
    } catch (err) {
      return { error: McpService.reason(locale, err) };
    }
    const live = listed.tools as unknown as LiveTool[];
    const liveHash = listHash(live);
    if (hash !== undefined && hash !== liveHash) return { changed: liveHash };
    const { tools, skipped } = pinTools(server.name, live, server.pinned?.tools ?? []);
    const pinned: PinnedList = {
      at: new Date().toISOString(),
      by,
      hash: liveHash,
      ...(listed.hello.protocol_version ? { protocol_version: listed.hello.protocol_version } : {}),
      ...(listed.hello.server_info ? { server_info: listed.hello.server_info } : {}),
      tools,
      ...(skipped.length > 0 ? { skipped } : {}),
    };
    const diff = diffTools(server.pinned, live);
    const names = new Set(tools.map((t) => mcpToolName(server.name, t.name)));
    const removed = (server.pinned?.tools ?? []).map((t) => mcpToolName(server.name, t.name)).filter((n) => !names.has(n));
    // Overrides of tools that are gone go with them
    const classes = Object.fromEntries(Object.entries(server.classes ?? {}).filter(([part]) => tools.some((t) => t.name === part)));
    const saved = await this.servers.update(server.name, server.rev, { pinned, classes, updated_at: pinned.at, updated_by: by });
    if (!saved) return { changed: liveHash };
    await this.refresh();
    return { server: saved, removed, diff };
  }

  /** The state of a server's login, for the lists: never a token */
  async login(server: McpServer): Promise<LoginView | null> {
    if (server.auth.type !== "oauth") return null;
    const ref = entryRefOf(server.auth.credential);
    if (!ref) return { state: "needs_login", entry: server.auth.credential };
    const m = await this.entries.meta(ref);
    if (!m || m.archived || m.type !== "mcp_oauth") return { state: "needs_login", entry: server.auth.credential, ...(m && m.type !== "mcp_oauth" ? { problem: "other_type" as const } : {}) };
    const meta = m.meta;
    const state: LoginView["state"] = m.wrongKey ? "wrong_key" : !m.set || meta.state === "needs_login" ? "needs_login" : meta.state;
    return {
      state,
      entry: server.auth.credential,
      ...(meta.issuer ? { issuer: meta.issuer } : {}),
      ...(meta.scope ? { scope: meta.scope } : {}),
      ...(meta.expires_at ? { expires_at: meta.expires_at.toISOString() } : {}),
      ...(meta.registration ? { registration: meta.registration } : {}),
      ...(meta.logged_in_at ? { logged_in_at: meta.logged_in_at.toISOString() } : {}),
      ...(meta.refreshed_at ? { refreshed_at: meta.refreshed_at.toISOString() } : {}),
      ...(meta.error ? { error: meta.error } : {}),
      ...(meta.server && meta.server !== server.name ? { problem: "other_server" as const } : {}),
    };
  }
}

/** A login's state as lists show it */
export interface LoginView {
  state: "ok" | "needs_login" | "refresh_failed" | "wrong_key";
  entry: string;
  issuer?: string;
  scope?: string;
  expires_at?: string;
  registration?: "cimd" | "dcr" | "manual";
  logged_in_at?: string;
  refreshed_at?: string;
  error?: string;
  problem?: "other_type" | "other_server";
}
