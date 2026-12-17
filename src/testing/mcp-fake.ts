// A small external MCP server with its own authorization server, for the
// tests of Ergando's MCP client: on 127.0.0.1, one port for
// both, like many hosted servers. The MCP endpoint is the SDK's server over
// Streamable HTTP, stateless with JSON answers or, as hosted servers mostly
// are, with sessions and answers as event streams; in front of it the login
// is checked (none, a fixed key, or the access tokens the fake authorization
// server issued). The
// authorization server can be set to behave like real ones do, and to fail
// the way they fail: no expires_in, a refused refresh token, a wrong iss, a
// metadata issuer other than the one asked, slow token answers.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export interface FakeTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  run?: (args: Record<string, unknown>, signal: AbortSignal) => Promise<CallToolResult> | CallToolResult;
}

export interface FakeAsOptions {
  /** The issuer the metadata names; default the origin (the one asked) */
  metadataIssuer?: string;
  /** Dynamic registration offered (default true) */
  registration?: boolean;
  /** Client metadata documents taken (default false) */
  cimd?: boolean;
  /** Seconds an access token lives; null: the answer says nothing (default 3600) */
  expiresIn?: number | null;
  /** What comes back as iss: the issuer, another one, or nothing (default the issuer, announced) */
  iss?: "right" | "wrong" | "none";
  /** Refresh tokens are refused with invalid_grant */
  refuseRefresh?: boolean;
  /** A new refresh token with every refresh, the old one refused from then on (default true) */
  rotate?: boolean;
  /** code_challenge_methods_supported; default ["S256"] */
  pkce?: string[];
  /** A token answer comes this late */
  tokenDelayMs?: number;
  /** PRM leaves out; the server is its own authorization server (2025-03-26) */
  noPrm?: boolean;
  /** The scope the 401 asks for */
  scope?: string;
}

export interface FakeMcpOptions {
  /** How the MCP endpoint checks the login (default oauth) */
  auth?: "none" | "oauth" | { bearer: string };
  as?: FakeAsOptions;
  tools: FakeTool[];
  /** Where the endpoint is (default /mcp) */
  path?: string;
  /** Answers every POST with this status instead (a server of the old transport answers POST with 405) */
  postStatus?: number;
  /** GET answers with an event stream, as the old HTTP+SSE transport (2024-11-05) does */
  oldSse?: boolean;
  /** Answers as event streams (SSE) instead of JSON, as most hosted servers do */
  sse?: boolean;
  /** Keeps sessions (Mcp-Session-Id) and offers the GET stream, as most hosted servers do */
  sessions?: boolean;
  /** The clock access tokens live and end by (default the real one): a test moves it on, as Ergando's */
  clock?: () => number;
}

interface Code {
  client_id: string;
  redirect_uri: string;
  challenge: string;
  resource: string;
  scope?: string;
}

export interface FakeMcp {
  origin: string;
  url: string;
  tools: FakeTool[];
  /** The tool calls that reached a tool, with the Authorization they came with */
  calls: Array<{ tool: string; args: Record<string, unknown>; authorization?: string }>;
  /** Every JSON-RPC message the endpoint received (cancellations too) */
  messages: Array<{ method?: string; params?: unknown }>;
  /** Requests refused for their login (401) */
  refusals: number;
  /** Every token is refused from now on, a renewed one too (revoked at the server) */
  refuseAll: boolean;
  as: {
    registered: Array<Record<string, unknown>>;
    authorizations: Array<Record<string, string>>;
    /** Token requests by grant type, with their resource */
    tokenRequests: Array<{ grant_type: string; resource?: string; client_id?: string; refresh_token?: string }>;
    /** The refresh token that is valid now (rotation) */
    currentRefresh: Set<string>;
    access: Map<string, number>;
  };
  /** Every access token ends now: the next request is refused with 401 */
  expireAll(): void;
  /** With sessions: the ids the server gave, and the ones a client ended with DELETE */
  sessions: { started: string[]; ended: string[] };
  /** With sessions: the server forgets them all, as after a restart (the next request gets 404) */
  dropSessions(): void;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

const s256 = (v: string): string => createHash("sha256").update(v).digest("base64url");

export async function startFakeMcp(opts: FakeMcpOptions): Promise<FakeMcp> {
  const as = opts.as ?? {};
  const path = opts.path ?? "/mcp";
  const clients = new Map<string, { redirect_uris: string[] }>();
  const codes = new Map<string, Code>();
  /** The sessions the server keeps, by id */
  const live = new Map<string, StreamableHTTPServerTransport>();
  const now = opts.clock ?? Date.now;
  let origin = "";
  const fake: FakeMcp = {
    origin: "",
    url: "",
    tools: opts.tools,
    calls: [],
    messages: [],
    refusals: 0,
    refuseAll: false,
    as: { registered: [], authorizations: [], tokenRequests: [], currentRefresh: new Set(), access: new Map() },
    expireAll: () => {
      for (const k of fake.as.access.keys()) fake.as.access.set(k, 0);
    },
    sessions: { started: [], ended: [] },
    dropSessions: () => {
      for (const t of live.values()) void t.close();
      live.clear();
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const issue = (scope?: string): Record<string, unknown> => {
    const access = `fake-at-${randomBytes(12).toString("hex")}`;
    const life = as.expiresIn === undefined ? 3600 : as.expiresIn;
    fake.as.access.set(access, life === null ? Number.MAX_SAFE_INTEGER : now() + life * 1000);
    return {
      access_token: access,
      token_type: "bearer",
      ...(life !== null ? { expires_in: life } : {}),
      ...(scope ? { scope } : {}),
    };
  };

  const allowed = (req: IncomingMessage): boolean => {
    const mode = opts.auth ?? "oauth";
    if (mode === "none") return true;
    if (fake.refuseAll) return false;
    const header = req.headers.authorization ?? "";
    if (typeof mode === "object") return header === `Bearer ${mode.bearer}`;
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const until = fake.as.access.get(token);
    return until !== undefined && until > now();
  };

  const mcp = async (req: IncomingMessage, res: ServerResponse, body: string): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
      if (m && typeof m === "object") fake.messages.push({ method: (m as { method?: string }).method, params: (m as { params?: unknown }).params });
    }
    const server = new Server({ name: "fake-mcp", version: "1.2.3" }, { capabilities: { tools: {} }, instructions: "Ein Testserver." });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: fake.tools.map(({ run: _run, ...t }) => ({ inputSchema: { type: "object", properties: {} }, ...t })) as never,
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const tool = fake.tools.find((t) => t.name === request.params.name);
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const authorization = extra.requestInfo?.headers.authorization;
      fake.calls.push({ tool: request.params.name, args, ...(typeof authorization === "string" ? { authorization } : {}) });
      if (!tool) return { content: [{ type: "text", text: `Unbekanntes Werkzeug ${request.params.name}` }], isError: true };
      return tool.run ? await tool.run(args, extra.signal) : { content: [{ type: "text", text: `${tool.name} erledigt` }] };
    });
    if (opts.sessions) {
      const id = req.headers["mcp-session-id"];
      let transport = typeof id === "string" ? live.get(id) : undefined;
      if (typeof id === "string" && !transport) {
        json(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
        return;
      }
      if (!transport) {
        const opened = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: !opts.sse,
          onsessioninitialized: (sid) => {
            live.set(sid, opened);
            fake.sessions.started.push(sid);
          },
          onsessionclosed: (sid) => {
            live.delete(sid);
            fake.sessions.ended.push(sid);
          },
        });
        await server.connect(opened);
        transport = opened;
      }
      await transport.handleRequest(req, res, parsed);
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: !opts.sse });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", origin);
    const body = req.method === "POST" ? await readBody(req) : "";
    // ---------- The MCP endpoint ----------
    if (url.pathname === path) {
      if (req.method === "GET" && !opts.sessions) {
        if (opts.oldSse) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          res.write(`event: endpoint\ndata: ${path}/messages\n\n`);
          return;
        }
        res.writeHead(405).end();
        return;
      }
      if (opts.postStatus) {
        res.writeHead(opts.postStatus, { "content-type": "text/plain" }).end("nicht hier");
        return;
      }
      if (!allowed(req)) {
        fake.refusals++;
        const params = [
          `realm="fake"`,
          ...(as.noPrm ? [] : [`resource_metadata="${origin}/.well-known/oauth-protected-resource${path}"`]),
          ...(as.scope ? [`scope="${as.scope}"`] : []),
          `error="invalid_token"`,
        ];
        res.writeHead(401, { "www-authenticate": `Bearer ${params.join(", ")}`, "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_token" }));
        return;
      }
      await mcp(req, res, body);
      return;
    }
    // ---------- Protected Resource Metadata (RFC 9728) ----------
    if (url.pathname === `/.well-known/oauth-protected-resource${path}` && !as.noPrm) {
      json(res, 200, { resource: `${origin}${path}`, authorization_servers: [origin], scopes_supported: ["lesen", "schreiben"], bearer_methods_supported: ["header"] });
      return;
    }
    // ---------- The authorization server ----------
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      json(res, 200, {
        issuer: as.metadataIssuer ?? origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        ...(as.registration === false ? {} : { registration_endpoint: `${origin}/register` }),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: as.pkce ?? ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
        ...(as.iss === "none" ? {} : { authorization_response_iss_parameter_supported: true }),
        ...(as.cimd ? { client_id_metadata_document_supported: true } : {}),
      });
      return;
    }
    if (url.pathname === "/register" && req.method === "POST" && as.registration !== false) {
      const meta = JSON.parse(body) as Record<string, unknown>;
      fake.as.registered.push(meta);
      const id = `client-${randomBytes(6).toString("hex")}`;
      clients.set(id, { redirect_uris: (meta.redirect_uris as string[]) ?? [] });
      json(res, 201, { ...meta, client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000) });
      return;
    }
    if (url.pathname === "/authorize" && req.method === "GET") {
      const q = Object.fromEntries(url.searchParams);
      fake.as.authorizations.push(q);
      // A client metadata document (CIMD) is taken by its https address; the fake does not fetch it
      const client = clients.get(q.client_id ?? "") ?? (as.cimd && q.client_id?.startsWith("https://") ? { redirect_uris: [q.redirect_uri ?? ""] } : undefined);
      if (!client || !client.redirect_uris.includes(q.redirect_uri ?? "") || q.code_challenge_method !== "S256" || !q.code_challenge || !q.resource || q.response_type !== "code") {
        json(res, 400, { error: "invalid_request" });
        return;
      }
      const code = `code-${randomBytes(12).toString("hex")}`;
      codes.set(code, { client_id: q.client_id!, redirect_uri: q.redirect_uri!, challenge: q.code_challenge, resource: q.resource, ...(q.scope ? { scope: q.scope } : {}) });
      const back = new URL(q.redirect_uri!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.state ?? "");
      if (as.iss !== "none") back.searchParams.set("iss", as.iss === "wrong" ? "https://fremd.example" : (as.metadataIssuer ?? origin));
      res.writeHead(302, { location: back.href }).end();
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const p = Object.fromEntries(new URLSearchParams(body));
      fake.as.tokenRequests.push({
        grant_type: p.grant_type ?? "",
        ...(p.resource ? { resource: p.resource } : {}),
        ...(p.client_id ? { client_id: p.client_id } : {}),
        ...(p.refresh_token ? { refresh_token: p.refresh_token } : {}),
      });
      if (as.tokenDelayMs) await new Promise((resolve) => setTimeout(resolve, as.tokenDelayMs));
      if (p.grant_type === "authorization_code") {
        const code = codes.get(p.code ?? "");
        codes.delete(p.code ?? "");
        if (!code || code.redirect_uri !== p.redirect_uri || code.client_id !== p.client_id || s256(p.code_verifier ?? "") !== code.challenge || code.resource !== p.resource) {
          json(res, 400, { error: "invalid_grant", error_description: "code unbekannt oder verbraucht" });
          return;
        }
        const refresh = `fake-rt-${randomBytes(12).toString("hex")}`;
        fake.as.currentRefresh.add(refresh);
        json(res, 200, { ...issue(code.scope), refresh_token: refresh });
        return;
      }
      if (p.grant_type === "refresh_token") {
        if (as.refuseRefresh || !fake.as.currentRefresh.has(p.refresh_token ?? "")) {
          json(res, 400, { error: "invalid_grant", error_description: "refresh_token abgelaufen" });
          return;
        }
        const out = issue();
        if (as.rotate === false) {
          json(res, 200, out);
          return;
        }
        fake.as.currentRefresh.delete(p.refresh_token ?? "");
        const next = `fake-rt-${randomBytes(12).toString("hex")}`;
        fake.as.currentRefresh.add(next);
        json(res, 200, { ...out, refresh_token: next });
        return;
      }
      json(res, 400, { error: "unsupported_grant_type" });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.origin = origin;
  fake.url = `${origin}${path}`;
  return fake;
}

/** Follows a login link as a browser does, to the fake authorization server and back: the callback's query */
export async function followLogin(link: string, open: (key: string) => Promise<{ redirect: string } | { problem: string }>): Promise<Record<string, string>> {
  const key = link.split("/").pop() ?? "";
  const opened = await open(key);
  if (!("redirect" in opened)) throw new Error(`Anmelde-Link: ${opened.problem}`);
  const res = await fetch(opened.redirect, { redirect: "manual" });
  const location = res.headers.get("location");
  if (res.status !== 302 || !location) throw new Error(`Autorisierung: ${res.status} ${await res.text()}`);
  return Object.fromEntries(new URL(location).searchParams);
}
