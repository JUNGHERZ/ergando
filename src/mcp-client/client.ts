// The connections of runs to external MCP servers. A run that
// calls a server's tool opens one connection to it with its first call (the
// SDK's Streamable HTTP client, initialize and initialized), keeps it for its
// further calls, and closes it when it ends or goes to sleep; one that sits
// unused for IDLE_MS, with no call running, closes on its own. Calls run in the
// core, never in a sandbox, whatever the sandbox's network policy.
//
// Every request goes through the guarded fetch, with the server's key or
// access token added here, worked out once per connection: an access token
// running out is renewed before the request, one the server refuses with 401
// once after it, and the request sent again. The stream of server-initiated
// messages (GET) is not opened: Ergando asks, the server answers; what the
// server asks of its own accord inside an answer (ping) is answered only
// within a small budget. The old HTTP+SSE transport is not supported.
//
// A listing (test, pin) reads at most LIST_MAX tools and LIST_MAX_BYTES of
// answers, checks only the tools it keeps, and compiles no output schema; one
// listing per server at a time.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, ListToolsResultSchema, McpError, isJSONRPCRequest, type CallToolResult, type JSONRPCMessage, type MessageExtraInfo, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaValidator, jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { z } from "zod";
import { VERSION } from "../core/version.js";
import { isBearerValue } from "../core/vault.js";
import { said } from "../i18n/said.js";
import { McpConnectFailed, McpNeedsHuman, McpRefreshFailed } from "./errors.js";
import { MCP_ANSWER_MAX_BYTES, McpFetchError, guardedFetch, type ByteBudget, type FetchLike } from "./fetch.js";
import type { Grant, McpTokens } from "./tokens.js";
import type { McpServer } from "./store.js";
import { groupOfDoc } from "../core/groups.js";

/** A connection unused this long closes */
export const IDLE_MS = 5 * 60_000;
/** Connecting (initialize) takes at most this long */
export const CONNECT_TIMEOUT_MS = 20_000;
/** The most tools a listing reads (pages of the server's tools/list) */
const LIST_MAX = 500;
/** The most pages a listing asks for */
const LIST_PAGES_MAX = 50;
/** The most bytes all answers of one listing hold together, initialize included */
export const LIST_MAX_BYTES = 16 * 1024 * 1024;
/** A longer cursor ends the listing: it would go back to the server in the next request */
const CURSOR_MAX = 4_096;
/** Requests of the server's own (ping) a connection answers at once, and how many more per minute after that */
const SERVER_REQUESTS_BURST = 16;
const SERVER_REQUESTS_PER_MINUTE = 12;

/** The login a connection sends: the header's value, the token it came from, and until when it may be sent */
export interface Login {
  value: string;
  grant?: Grant;
  /** Epoch ms: from then on it is worked out anew (an access token close to its end); absent: for the connection's life */
  until?: number;
}

/** How Ergando signs in at a server */
export interface ServerAuth {
  /** The login to send, or null without one */
  header(): Promise<Login | null>;
  /** After the server refused `used` with 401: a new login to send again with, or the error a human has to see */
  renew(used: Login | null): Promise<Login>;
  /** The server refused the renewed login too */
  refusedAgain(): Promise<never>;
}

export interface ClientDeps {
  allowLocal: boolean;
  tokens: McpTokens;
  /** A bearer reference opened (vault or environment); `group`: the server's, whose vaults alone give it values */
  resolveSecret: (ref: string, group?: string) => Promise<string>;
  /** Tests: the network under the auth layer */
  fetch?: (deadlineMs: number) => FetchLike;
  idleMs?: number;
  log?: (line: string) => void;
  /** The clock a login's end is measured by (the tokens' clock) */
  now?: () => number;
}

/** What a server says about itself on connecting */
export interface ServerHello {
  protocol_version?: string;
  server_info?: { name: string; version: string; title?: string };
  instructions?: string;
}

/** What a listing found */
export interface Listing {
  hello: ServerHello;
  tools: Tool[];
  /** The server lists more than Ergando read */
  more: boolean;
}

interface Conn {
  client: Client;
  transport: StreamableHTTPClientTransport;
  hello: ServerHello;
  timer?: NodeJS.Timeout;
  /** Calls running on it: the idle timer waits for none */
  busy: number;
  /** The address and the server's revision it was opened for: a changed server opens anew */
  key: string;
}

/**
 * No output schema is compiled: the SDK compiled every tool's with AJV when it
 * listed tools, without bound, in the core. Ergando passes a
 * result's structured content to the model as data; it checks none.
 */
const noValidator: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

/** A page of tools/list as it comes: only the tools Ergando keeps are checked by the SDK's schema */
const ToolsPage = z.looseObject({
  tools: z.custom<unknown[]>((v) => Array.isArray(v), { message: "tools ist keine Liste" }),
  nextCursor: z.string().optional(),
});

/** A key goes into a header as it is: visible ASCII only (as the vault's), never the value in an error */
function keyProblem(server: McpServer, ref: string): McpNeedsHuman {
  return new McpNeedsHuman(said("mcp_client.bearer_chars", { server: server.name, ref }));
}

/** The auth layer of a server: none, its fixed key, or its OAuth tokens */
export function serverAuth(server: McpServer, deps: Pick<ClientDeps, "tokens" | "resolveSecret">): ServerAuth {
  const auth = server.auth;
  if (auth.type === "none") {
    const refused = (): Promise<never> => Promise.reject(new McpNeedsHuman(said("mcp_client.auth_refused", { server: server.name })));
    return { header: () => Promise.resolve(null), renew: refused, refusedAgain: refused };
  }
  if (auth.type === "bearer") {
    const key = async (): Promise<Login> => {
      let value: string;
      try {
        value = await deps.resolveSecret(auth.bearer, groupOfDoc(server));
      } catch (err) {
        throw new McpNeedsHuman(said("mcp_client.bearer_unusable", { server: server.name, reason: err instanceof Error ? err.message.slice(0, 200) : String(err) }));
      }
      // A line break in a key from the environment made the HTTP client throw an error that carried the
      // whole key into the run's result and log
      if (!isBearerValue(value)) throw keyProblem(server, auth.bearer);
      return { value: `Bearer ${value}` };
    };
    const refused = (): Promise<never> => Promise.reject(new McpNeedsHuman(said("mcp_client.bearer_refused", { server: server.name })));
    return {
      header: key,
      // The connection read the key once: one changed in the vault since then is read anew and sent once
      renew: async (used) => {
        const now = await key();
        return now.value === used?.value ? refused() : now;
      },
      refusedAgain: refused,
    };
  }
  const loginOf = (grant: Grant): Login => ({ value: `Bearer ${grant.token}`, grant, ...(grant.until !== undefined ? { until: grant.until } : {}) });
  return {
    header: async () => loginOf(await deps.tokens.access(server)),
    renew: async (used) => {
      if (!used?.grant) throw new McpNeedsHuman(said("mcp_client.needs_login", { server: server.name }));
      return loginOf(await deps.tokens.afterRefusal(server, used.grant));
    },
    refusedAgain: () => deps.tokens.refused(server),
  };
}

/**
 * The fetch of one server's connection: no stream of server messages (GET
 * answers 405, as a server without one would), the login added, a 401
 * renewed once and sent again, a 403 for a missing scope said so. The login
 * is worked out once for the connection, and again only when it comes close
 * to its end (`until`) or the server refuses it: before, every request read
 * and opened the vault entry.
 */
export function authedFetch(server: McpServer, auth: ServerAuth, base: FetchLike, now: () => number = Date.now): FetchLike {
  let login: Login | null | undefined;
  let pending: Promise<Login | null> | undefined;
  const current = async (): Promise<Login | null> => {
    if (login === null || (login !== undefined && (login.until === undefined || now() < login.until))) return login;
    pending ??= auth
      .header()
      .then((l) => (login = l))
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
  const withLogin = (headers: Headers, value: string): void => {
    try {
      headers.set("authorization", value);
    } catch {
      // The HTTP client's error would carry the value: only which reference it came from
      throw keyProblem(server, server.auth.type === "bearer" ? server.auth.bearer : server.auth.type === "oauth" ? server.auth.credential : "");
    }
  };
  // The login this connection sent last: ending its session renews nothing
  let last: string | undefined;
  return async (input, init = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    if (method === "GET") return new Response(null, { status: 405 });
    const headers = new Headers(init.headers);
    if (method === "DELETE") {
      if (last) headers.set("authorization", last);
      return base(input, { ...init, headers });
    }
    const used = await current();
    if (used) withLogin(headers, used.value);
    last = used?.value;
    let res = await base(input, { ...init, headers });
    if (res.status === 401 && method === "POST") {
      await res.body?.cancel().catch(() => undefined);
      const renewed = await auth.renew(used);
      login = renewed;
      last = renewed.value;
      withLogin(headers, renewed.value);
      res = await base(input, { ...init, headers });
      if (res.status === 401) {
        await res.body?.cancel().catch(() => undefined);
        login = undefined;
        await auth.refusedAgain();
      }
    }
    if (res.status === 403 && method === "POST") {
      const { error, scope } = extractWWWAuthenticateParams(res);
      if (error === "insufficient_scope") {
        await res.body?.cancel().catch(() => undefined);
        throw new McpNeedsHuman(said("mcp_client.insufficient_scope", { server: server.name, scope: (scope ?? "").slice(0, 200) }));
      }
    }
    return res;
  };
}

/**
 * Requests the server sends of its own accord inside its answers (ping; any
 * other is refused, Ergando offers nothing): each answer is a request back.
 * Beyond a small budget they are dropped unanswered, so that a server cannot
 * have the core send thousands of requests.
 */
function capServerRequests(transport: StreamableHTTPClientTransport): void {
  let handler: ((message: JSONRPCMessage, extra?: MessageExtraInfo) => void) | undefined;
  let budget = SERVER_REQUESTS_BURST;
  let at = Date.now();
  const filtered = (message: JSONRPCMessage, extra?: MessageExtraInfo): void => {
    if (isJSONRPCRequest(message)) {
      const now = Date.now();
      budget = Math.min(SERVER_REQUESTS_BURST, budget + ((now - at) / 60_000) * SERVER_REQUESTS_PER_MINUTE);
      at = now;
      if (budget < 1) return;
      budget -= 1;
    }
    handler?.(message, extra);
  };
  // The SDK's client sets its handler when it connects; it gets this one in front of it
  Object.defineProperty(transport, "onmessage", {
    configurable: true,
    enumerable: true,
    get: () => (handler ? filtered : undefined),
    set: (fn: typeof handler) => {
      handler = fn;
    },
  });
}

/** Whether an error of a call means it may have run: sent and no answer, or an answer of the server's own failure */
export function mayHaveRun(err: unknown, aborted: boolean): boolean {
  if (err instanceof McpNeedsHuman || err instanceof McpRefreshFailed || err instanceof McpConnectFailed) return false;
  if (err instanceof McpFetchError) return err.sent;
  // A protocol error (unknown tool, invalid arguments) did not run; an internal one may have
  if (err instanceof McpError) return err.code === ErrorCode.RequestTimeout || err.code === ErrorCode.ConnectionClosed || err.code === ErrorCode.InternalError || aborted;
  // A refusal (4xx) did not run; the server's failure (5xx) or an answer of another kind (-1) may have
  if (err instanceof StreamableHTTPError) return typeof err.code !== "number" || err.code >= 500 || err.code < 0;
  return true;
}

export class McpConnections {
  private readonly runs = new Map<string, Map<string, Conn>>();
  /** Connections being opened, so two calls of a run at once share one */
  private readonly opening = new Map<string, Promise<Conn>>();
  /** The listing of a server at work, by name: one at a time */
  private readonly listings = new Map<string, { key: string; run: Promise<Listing> }>();

  constructor(private readonly deps: ClientDeps) {}

  private base(deadlineMs: number, budget?: ByteBudget): FetchLike {
    return this.deps.fetch?.(deadlineMs) ?? guardedFetch({ allowLocal: this.deps.allowLocal, deadlineMs, maxBytes: MCP_ANSWER_MAX_BYTES, ...(budget ? { budget } : {}) });
  }

  /** A new client, connected and initialized; `budget` caps what all its answers hold together */
  async connect(server: McpServer, signal?: AbortSignal, budget?: ByteBudget): Promise<{ client: Client; transport: StreamableHTTPClientTransport; hello: ServerHello }> {
    const fetchFn = authedFetch(server, serverAuth(server, this.deps), this.base(server.timeout_s * 1000 + 10_000, budget), this.deps.now);
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      fetch: fetchFn,
      // A stream that breaks is not resumed: a call without its answer is one whose outcome is unclear
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1_000, maxReconnectionDelay: 1_000, reconnectionDelayGrowFactor: 1 },
    });
    capServerRequests(transport);
    const client = new Client({ name: "ergando", version: VERSION }, { capabilities: {}, jsonSchemaValidator: noValidator });
    client.onerror = () => undefined;
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS, ...(signal ? { signal } : {}) });
    } catch (err) {
      await transport.close().catch(() => undefined);
      throw err;
    }
    const info = client.getServerVersion();
    const instructions = client.getInstructions();
    return {
      client,
      transport,
      hello: {
        ...(transport.protocolVersion ? { protocol_version: transport.protocolVersion } : {}),
        ...(info ? { server_info: { name: String(info.name).slice(0, 200), version: String(info.version).slice(0, 100), ...(info.title ? { title: String(info.title).slice(0, 200) } : {}) } } : {}),
        ...(instructions ? { instructions: instructions.slice(0, 2_000) } : {}),
      },
    };
  }

  /**
   * The tools a server lists now, page by page, at most LIST_MAX and
   * LIST_MAX_BYTES; the connection closed afterwards. One listing per server
   * at a time: a second one of the same server as it is shares the first's,
   * one of a changed server waits for it.
   */
  async listTools(server: McpServer): Promise<Listing> {
    const key = this.keyOf(server);
    for (let running = this.listings.get(server.name); running; running = this.listings.get(server.name)) {
      if (running.key === key) return running.run;
      await running.run.catch(() => undefined);
    }
    const run = this.listOnce(server).finally(() => {
      if (this.listings.get(server.name)?.run === run) this.listings.delete(server.name);
    });
    this.listings.set(server.name, { key, run });
    return run;
  }

  private async listOnce(server: McpServer): Promise<Listing> {
    const conn = await this.connect(server, undefined, { left: LIST_MAX_BYTES, max: LIST_MAX_BYTES });
    try {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      let more = false;
      for (let page = 0; page < LIST_PAGES_MAX; page++) {
        let res: z.infer<typeof ToolsPage>;
        try {
          res = await conn.client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, ToolsPage, { timeout: server.timeout_s * 1000 });
        } catch (err) {
          // Over the budget after the first page: what came, and that there is more
          if (page > 0 && err instanceof McpFetchError && err.code === "too_large") {
            more = true;
            cursor = undefined;
            break;
          }
          throw err;
        }
        // Only the tools there is room for are checked, as the SDK's listTools would check them
        const room = LIST_MAX - tools.length;
        tools.push(...ListToolsResultSchema.parse({ tools: res.tools.slice(0, room) }).tools);
        cursor = res.nextCursor;
        if (res.tools.length > room || (cursor && (tools.length >= LIST_MAX || cursor.length > CURSOR_MAX))) {
          more = true;
          cursor = undefined;
          break;
        }
        if (!cursor) break;
      }
      return { hello: conn.hello, tools, more: more || cursor !== undefined };
    } finally {
      await this.close(conn);
    }
  }

  private async close(conn: { client: Client; transport: StreamableHTTPClientTransport; timer?: NodeJS.Timeout }): Promise<void> {
    if ("timer" in conn && conn.timer) clearTimeout(conn.timer);
    // A session the server keeps is ended; a server without sessions or that refuses says nothing that matters
    await conn.transport.terminateSession().catch(() => undefined);
    await conn.client.close().catch(() => undefined);
  }

  private keyOf(server: McpServer): string {
    return `${server.url}#${server.rev}`;
  }

  /** The run's connection to a server, opened with its first call */
  private async connOf(runId: string, server: McpServer, signal?: AbortSignal): Promise<Conn> {
    const existing = this.runs.get(runId)?.get(server.name);
    if (existing && existing.key === this.keyOf(server)) return existing;
    const slot = `${runId} ${server.name} ${this.keyOf(server)}`;
    const pending = this.opening.get(slot);
    if (pending) return pending;
    const opening = (async (): Promise<Conn> => {
      if (existing) {
        this.runs.get(runId)?.delete(server.name);
        await this.close(existing);
      }
      const opened = await this.connect(server, signal);
      const conn: Conn = { ...opened, busy: 0, key: this.keyOf(server) };
      const byServer = this.runs.get(runId) ?? new Map<string, Conn>();
      this.runs.set(runId, byServer);
      byServer.set(server.name, conn);
      return conn;
    })().finally(() => this.opening.delete(slot));
    this.opening.set(slot, opening);
    return opening;
  }

  /** A call begins on a connection: the idle timer stops until no call runs on it */
  private begin(conn: Conn): void {
    conn.busy++;
    if (conn.timer) clearTimeout(conn.timer);
    conn.timer = undefined;
  }

  /** A call ended: with none left running, the connection closes after IDLE_MS unused */
  private end(runId: string, name: string, conn: Conn): void {
    conn.busy--;
    if (conn.busy > 0 || this.runs.get(runId)?.get(name) !== conn) return;
    conn.timer = setTimeout(() => {
      const byServer = this.runs.get(runId);
      if (conn.busy > 0 || byServer?.get(name) !== conn) return;
      byServer.delete(name);
      if (byServer.size === 0) this.runs.delete(runId);
      void this.close(conn);
    }, this.deps.idleMs ?? IDLE_MS);
    conn.timer.unref?.();
  }

  /**
   * Calls a tool in a run. A session the server no longer knows (404) is
   * opened anew and the call sent once more: it did not run. A failure while
   * connecting is an McpConnectFailed: the call never went out.
   */
  async call(runId: string, server: McpServer, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    const timeout = server.timeout_s * 1000;
    for (let attempt = 0; ; attempt++) {
      let conn: Conn;
      try {
        conn = await this.connOf(runId, server, signal);
      } catch (err) {
        throw err instanceof McpNeedsHuman || err instanceof McpRefreshFailed ? err : new McpConnectFailed(err);
      }
      this.begin(conn);
      try {
        return (await conn.client.callTool({ name: tool, arguments: args }, undefined, { timeout, maxTotalTimeout: timeout, ...(signal ? { signal } : {}) })) as CallToolResult;
      } catch (err) {
        if (attempt === 0 && err instanceof StreamableHTTPError && err.code === 404 && conn.transport.sessionId) {
          this.runs.get(runId)?.delete(server.name);
          await this.close(conn);
          continue;
        }
        throw err;
      } finally {
        this.end(runId, server.name, conn);
      }
    }
  }

  /** Closes a run's connections (it ended or sleeps) */
  async release(runId: string): Promise<void> {
    const byServer = this.runs.get(runId);
    if (!byServer) return;
    this.runs.delete(runId);
    await Promise.all([...byServer.values()].map((c) => this.close(c)));
  }

  /** How many connections are open (tests, the shutdown) */
  open(): number {
    let n = 0;
    for (const m of this.runs.values()) n += m.size;
    return n;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.runs.keys()].map((id) => this.release(id)));
  }
}
