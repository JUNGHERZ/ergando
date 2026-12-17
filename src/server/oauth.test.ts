// Tests for OAuth 2.1 at the MCP server (src/server/oauth.ts): the whole way
// claude.ai and Claude Code go, with the official SDK client over real HTTP
// (discovery from the 401, registration, consent page, code with PKCE, MCP
// calls, refresh with rotation), and every refusal that keeps it safe: unknown
// clients and foreign return addresses get a page and no redirect, codes work
// once and briefly, refresh tokens are replaced and a replaced one ends the
// grant, tokens count only for their resource, and no secret is stored as it is.

import { strict as assert } from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FastifyInstance } from "fastify";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { OAuthStore } from "../core/oauth-store.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { DocumentAnswer } from "./oauth-cimd.js";
import { checkRegistration, oauthIssuer, redirectMatches, resourceOf } from "./oauth-rules.js";

type Json = Record<string, unknown>;

/** An MCP client's memory, as the SDK asks for it: what claude.ai or Claude Code keep between the steps */
class Provider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier = "";
  authorizationUrl: URL | undefined;

  constructor(
    private readonly redirect: string,
    private readonly extra: Partial<OAuthClientMetadata> = {},
    readonly clientMetadataUrl?: string,
  ) {}

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Test-Client",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...this.extra,
    };
  }

  state(): string {
    return "zustand-1";
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.info;
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.info = info;
  }

  tokens(): OAuthTokens | undefined {
    return this.saved;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.saved = tokens;
  }

  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url;
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    return this.verifier;
  }
}

/** Listens on a free port and makes that the public address: OAuth's issuer */
async function open(rt: Runtime, app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  (rt.config as { publicUrl: string }).publicUrl = base;
  return base;
}

async function consent(url: string | URL, headers: Record<string, string> = {}): Promise<{ status: number; html: string; key: string; res: Response }> {
  const res = await fetch(url, { redirect: "manual", headers });
  const html = await res.text();
  return { status: res.status, html, key: /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "", res };
}

async function decide(base: string, key: string, decision: "allow" | "deny", startToken = TOKEN, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams({ request: key, decision, start_token: startToken }).toString(),
  });
}

/** A token request as a client sends it (form-urlencoded; fetch adds ;charset=UTF-8) */
async function tokenRequest(base: string, params: Record<string, string>): Promise<{ status: number; json: Json; res: Response }> {
  const res = await fetch(`${base}/oauth/token`, { method: "POST", body: new URLSearchParams(params) });
  return { status: res.status, json: (await res.json()) as Json, res };
}

async function register(base: string, body: unknown): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Json };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeUrl(base: string, params: Record<string, string>): string {
  return `${base}/oauth/authorize?${new URLSearchParams(params).toString()}`;
}

/** An MCP request with a bearer token: its status */
async function mcpStatus(base: string, token: string, path = "/mcp"): Promise<number> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  });
  await res.text();
  return res.status;
}

async function api(base: string, method: string, path: string, token = TOKEN): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Json) : {} };
}

/** Registers a client by DCR, opens the consent page and allows: the code, as the app gets it */
async function codeFor(
  base: string,
  opts: { redirect?: string; requested?: string; resource?: string; state?: string } = {},
): Promise<{ clientId: string; redirect: string; verifier: string; code: string; location: URL }> {
  const redirect = opts.redirect ?? "http://127.0.0.1:4711/callback";
  const reg = await register(base, { client_name: "Handarbeit", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none" });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const clientId = String(reg.json["client_id"]);
  const { verifier, challenge } = pkce();
  const requested = opts.requested ?? redirect;
  const page = await consent(
    authorizeUrl(base, {
      response_type: "code",
      client_id: clientId,
      redirect_uri: requested,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: opts.state ?? "s-42",
      scope: "ergando",
      resource: opts.resource ?? `${base}/mcp`,
    }),
  );
  assert.equal(page.status, 200, page.html);
  const done = await decide(base, page.key, "allow");
  assert.equal(done.status, 303);
  const location = new URL(done.headers.get("location") ?? "");
  return { clientId, redirect: requested, verifier, code: location.searchParams.get("code") ?? "", location };
}

/** The way an MCP client signs in: 401, discovery, registration (or its document), consent, code, tokens */
async function signIn(base: string, provider: Provider, mcpUrl = `${base}/mcp`): Promise<{ code: string; location: URL; page: string }> {
  const first = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
  const client = new Client({ name: "oauth-test", version: "1.0.0" });
  await assert.rejects(client.connect(first), UnauthorizedError);
  assert.ok(provider.authorizationUrl, "the client was sent to the consent page");
  const page = await consent(provider.authorizationUrl);
  assert.equal(page.status, 200, page.html);
  const done = await decide(base, page.key, "allow");
  assert.equal(done.status, 303);
  const location = new URL(done.headers.get("location") ?? "");
  const code = location.searchParams.get("code") ?? "";
  await first.finishAuth(code);
  return { code, location, page: page.html };
}

async function connected(mcpUrl: string, provider: Provider): Promise<Client> {
  const client = new Client({ name: "oauth-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
  return client;
}

async function grants(base: string): Promise<Json[]> {
  const list = await api(base, "GET", "/api/tokens");
  return (list.json["tokens"] as Json[]).filter((t) => t["kind"] === "oauth");
}

// ---------- The rules ----------

test("OAuth: Aussteller, Ressource, Rücksprungadressen und Registrierung nach den Regeln", () => {
  assert.equal(oauthIssuer("https://ergando.example.org"), "https://ergando.example.org");
  assert.equal(oauthIssuer("http://localhost:8787"), "http://localhost:8787");
  assert.equal(oauthIssuer("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.equal(oauthIssuer("http://ergando.example.org"), null, "http only on loopback");
  assert.equal(oauthIssuer("https://ergando.example.org/ergando"), null, "no path");
  assert.equal(oauthIssuer(""), null);

  const issuer = "https://ergando.example.org";
  assert.equal(resourceOf("https://ergando.example.org/mcp", issuer), `${issuer}/mcp`);
  assert.equal(resourceOf("HTTPS://ERGANDO.example.org/mcp?lang=de", issuer), `${issuer}/mcp`, "scheme and host in any case");
  assert.equal(resourceOf("https://ergando.example.org/mcp?lang=fr", issuer), null);
  assert.equal(resourceOf("https://ergando.example.org/api", issuer), null);
  assert.equal(resourceOf("https://other.example.org/mcp", issuer), null);
  assert.equal(resourceOf("https://ergando.example.org/mcp#x", issuer), null);

  assert.ok(redirectMatches(["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback"));
  assert.ok(!redirectMatches(["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback/"), "exact");
  assert.ok(!redirectMatches(["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback?x=1"));
  assert.ok(redirectMatches(["http://localhost:1234/callback"], "http://localhost:59123/callback"), "loopback: any port");
  assert.ok(redirectMatches(["http://127.0.0.1/callback"], "http://127.0.0.1:59123/callback"));
  assert.ok(!redirectMatches(["http://localhost:1234/callback"], "http://localhost:59123/other"));
  assert.ok(!redirectMatches(["http://localhost:1234/callback"], "http://127.0.0.1:1234/callback"), "the host stays");
  assert.ok(!redirectMatches(["https://a.example/cb"], "https://a.example:444/cb"), "not loopback: the port stays");

  const base = { redirect_uris: ["https://a.example/cb"] };
  assert.equal(checkRegistration(base).ok, true);
  const no = (body: unknown): string => {
    const r = checkRegistration(body);
    assert.equal(r.ok, false, JSON.stringify(body));
    return r.ok ? "" : r.error;
  };
  assert.equal(no({ redirect_uris: ["http://a.example/cb"] }), "invalid_redirect_uri", "plain http to another host");
  assert.equal(no({ redirect_uris: ["https://a.example/cb#x"] }), "invalid_redirect_uri");
  assert.equal(no({ redirect_uris: ["https://user:pw@a.example/cb"] }), "invalid_redirect_uri");
  assert.equal(no({ redirect_uris: ["claude://callback"] }), "invalid_redirect_uri");
  assert.equal(no({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) }), "invalid_redirect_uri");
  assert.equal(no({ redirect_uris: [] }), "invalid_redirect_uri");
  assert.equal(no({ ...base, token_endpoint_auth_method: "private_key_jwt" }), "invalid_client_metadata", "public clients only");
  // A client asking for a secret it would send itself is registered as a public one
  const secretBasic = checkRegistration({ ...base, token_endpoint_auth_method: "client_secret_basic" });
  assert.equal(secretBasic.ok && secretBasic.metadata["token_endpoint_auth_method"], "none");
  assert.equal(no({ ...base, grant_types: ["client_credentials"] }), "invalid_client_metadata");
  assert.equal(no({ ...base, response_types: ["token"] }), "invalid_client_metadata");
  assert.equal(no({ ...base, client_name: "Claude‮gnirts" }), "invalid_client_metadata", "no marks that turn text around");
  assert.equal(no({ ...base, ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`x${i}`, 1])) }), "invalid_client_metadata");
});

// ---------- Discovery ----------

test("OAuth: Metadaten, 401 mit resource_metadata, ?lang= im resource", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const prm = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(prm.status, 200);
    assert.equal(prm.headers.get("cache-control"), "no-store");
    assert.deepEqual(await prm.json(), {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: ["ergando"],
      bearer_methods_supported: ["header"],
      resource_name: "Ergando",
      resource_documentation: `${base}/ui/?place=handbook&chapter=claude-code&section=connect`,
    });
    // RFC 9728 §3.1: the query stays; only lang, and only de or en
    const de = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp?lang=de&x=1`)).json()) as Json;
    assert.equal(de["resource"], `${base}/mcp?lang=de`);
    const fr = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp?lang=fr`)).json()) as Json;
    assert.equal(fr["resource"], `${base}/mcp`);
    const root = (await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json()) as Json;
    assert.equal(root["resource"], `${base}/mcp`);

    const as = await fetch(`${base}/.well-known/oauth-authorization-server`);
    assert.equal(as.status, 200);
    const meta = (await as.json()) as Json;
    assert.equal(meta["issuer"], base);
    assert.equal(meta["authorization_endpoint"], `${base}/oauth/authorize`);
    assert.equal(meta["token_endpoint"], `${base}/oauth/token`);
    assert.equal(meta["registration_endpoint"], `${base}/oauth/register`);
    assert.equal(meta["revocation_endpoint"], `${base}/oauth/revoke`);
    assert.deepEqual(meta["code_challenge_methods_supported"], ["S256"]);
    assert.deepEqual(meta["token_endpoint_auth_methods_supported"], ["none"]);
    assert.deepEqual(meta["grant_types_supported"], ["authorization_code", "refresh_token"]);
    assert.equal(meta["client_id_metadata_document_supported"], true);
    assert.equal(meta["authorization_response_iss_parameter_supported"], true);

    // The 401 of /mcp names the metadata, with the address's language; its body stays as it was
    const without = await fetch(`${base}/mcp?lang=de`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(without.status, 401);
    assert.equal(without.headers.get("www-authenticate"), `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp?lang=de", scope="ergando"`);
    assert.deepEqual(await without.json(), { error: "Ungültiger oder fehlender API-Token.", code: "unauthorized" });
    const wrong = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer falsch", "content-type": "application/json" }, body: "{}" });
    assert.equal(wrong.headers.get("www-authenticate"), `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="ergando", error="invalid_token"`);
    // The REST API is unchanged
    const rest = await fetch(`${base}/api/agents`);
    assert.equal(rest.status, 401);
    assert.equal(rest.headers.get("www-authenticate"), null);
  }));

test("OAuth: ohne taugliche ERGANDO_PUBLIC_URL aus (404, kein resource_metadata)", () =>
  withServer(async (_rt, app) => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"]) {
      assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    }
    const page = await fetch(`${base}/oauth/authorize?client_id=x`, { headers: { "accept-language": "de" } });
    assert.equal(page.status, 404);
    assert.match(await page.text(), /ERGANDO_PUBLIC_URL/);
    assert.equal((await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 404);
    assert.equal((await fetch(`${base}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token" }) })).status, 404);
    const mcp = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(mcp.status, 401);
    assert.equal(mcp.headers.get("www-authenticate"), null);
  }, { ERGANDO_PUBLIC_URL: "https://ergando.example.org/unter-pfad" }));

// ---------- The whole way ----------

test("OAuth: ganzer Ablauf mit dem SDK-Client (DCR, Zustimmung, PKCE, MCP, Refresh mit Rotation, Wiederverwendung beendet)", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const provider = new Provider("http://127.0.0.1:4711/callback");
    const { location, page } = await signIn(base, provider);
    // The answer carries state and iss (RFC 9207), and the client registered by DCR
    assert.equal(location.origin + location.pathname, "http://127.0.0.1:4711/callback");
    assert.equal(location.searchParams.get("state"), "zustand-1");
    assert.equal(location.searchParams.get("iss"), base);
    assert.match(String(provider.info?.client_id), /^dcr_/);
    assert.match(page, /Test-Client/);
    assert.match(page, /type="password"/);
    assert.doesNotMatch(page, /<script/i);

    const tokens = provider.saved!;
    assert.match(tokens.access_token, /^erg_oat_/);
    assert.match(String(tokens.refresh_token), /^erg_ort_/);
    assert.equal(tokens.token_type, "Bearer");
    assert.equal(tokens.expires_in, 3600);
    assert.equal(tokens.scope, "ergando");

    // MCP with the access token: the tools of a client token
    const client = await connected(`${base}/mcp`, provider);
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === "agents_list"));
      const listed = await client.callTool({ name: "agents_list", arguments: {} });
      assert.notEqual(listed.isError, true);
      // A client token may not make tokens
      const made = await client.callTool({ name: "tokens_create", arguments: { name: "spare" } });
      assert.equal(made.isError, true);
    } finally {
      await client.close();
    }

    // In the token list as a client token of the kind oauth
    let [grant] = await grants(base);
    assert.ok(grant);
    assert.equal(grant["name"], "Test-Client");
    assert.equal(grant["client_host"], "127.0.0.1");
    assert.equal(grant["client_verified"], false);
    assert.equal(grant["last_used_via"], "mcp");
    assert.equal(grant["revoked_at"], null);

    // Refresh: a new pair, the refresh token rotated
    const before = provider.saved!;
    assert.equal(await auth(provider, { serverUrl: new URL(`${base}/mcp`) }), "AUTHORIZED");
    const after = provider.saved!;
    assert.notEqual(after.access_token, before.access_token);
    assert.notEqual(after.refresh_token, before.refresh_token);
    assert.equal(await mcpStatus(base, after.access_token), 200);
    assert.equal((await grants(base)).length, 1, "one grant, renewed");

    // The replaced refresh token once more, a minute after it was replaced (within the minute it gives parallel
    // requests pairs of their own): refused, and the whole grant ends
    await (rt.store as MongoStateStore)
      .connection()
      .db.collection<{ _id: string }>("oauth_tokens")
      .updateOne({ _id: createHash("sha256").update(String(before.refresh_token)).digest("hex") }, { $set: { rotated_at: new Date(Date.now() - 61_000) } });
    const reused = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: String(before.refresh_token), client_id: String(provider.info?.client_id) });
    assert.equal(reused.status, 400);
    assert.equal(reused.json["error"], "invalid_grant");
    assert.equal(reused.res.headers.get("cache-control"), "no-store");
    assert.equal(await mcpStatus(base, after.access_token), 401);
    const again = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: String(after.refresh_token), client_id: String(provider.info?.client_id) });
    assert.equal(again.json["error"], "invalid_grant");
    [grant] = await grants(base);
    assert.ok(grant?.["revoked_at"]);
  }));

test("OAuth: tokens.revoke beendet den Zugang; das Access-Token gilt nicht an /api", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const provider = new Provider("http://localhost:4712/callback", { client_name: "Claude" });
    await signIn(base, provider);
    const access = provider.saved!.access_token;
    assert.equal(await mcpStatus(base, access), 200);
    // Only at /mcp: the REST API takes it for an unknown token
    const rest = await api(base, "GET", "/api/agents", access);
    assert.equal(rest.status, 401);
    assert.equal(rest.json["code"], "unauthorized");
    // Nor at /mcp under another path
    assert.equal((await api(base, "GET", "/api/tokens", access)).status, 401);

    const [grant] = await grants(base);
    assert.equal(grant?.["name"], "Claude");
    assert.equal(grant?.["client_host"], "localhost");
    const id = String(grant?.["id"]);
    const preview = await api(base, "DELETE", `/api/tokens/${id}`);
    assert.equal(preview.status, 200);
    assert.equal(typeof preview.json["confirm_token"], "string");
    const done = await api(base, "DELETE", `/api/tokens/${id}?confirm_token=${encodeURIComponent(String(preview.json["confirm_token"]))}`);
    assert.equal(done.json["done"], true);
    assert.equal(await mcpStatus(base, access), 401, "the access token ends at once");
    const refreshed = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: String(provider.saved!.refresh_token), client_id: String(provider.info?.client_id) });
    assert.equal(refreshed.json["error"], "invalid_grant", "and its refresh token with it");
  }));

test("OAuth: ?lang=de bleibt im resource, das Token gilt an /mcp mit und ohne Sprache", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const provider = new Provider("http://127.0.0.1:4713/callback");
    await signIn(base, provider, `${base}/mcp?lang=de`);
    assert.equal(provider.authorizationUrl?.searchParams.get("resource"), `${base}/mcp?lang=de`);
    const client = await connected(`${base}/mcp?lang=de`, provider);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.find((t) => t.name === "agents_list")?.title, "Agenten auflisten");
    } finally {
      await client.close();
    }
    assert.equal(await mcpStatus(base, provider.saved!.access_token, "/mcp"), 200);
  }));

test("OAuth: Loopback-Rücksprung mit anderem Port; Code einmal, kurz, nur mit dem richtigen Verifier", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    // Registered with port 4711, asked with 50123: a native client picks its port when it starts (RFC 8252)
    const a = await codeFor(base, { redirect: "http://127.0.0.1:4711/callback", requested: "http://127.0.0.1:50123/callback" });
    assert.equal(a.location.origin, "http://127.0.0.1:50123");
    assert.equal(a.location.searchParams.get("state"), "s-42");
    // The wrong verifier: refused, and the code is used up
    const wrongVerifier = await tokenRequest(base, { grant_type: "authorization_code", code: a.code, redirect_uri: a.redirect, client_id: a.clientId, code_verifier: pkce().verifier });
    assert.equal(wrongVerifier.json["error"], "invalid_grant");
    const late = await tokenRequest(base, { grant_type: "authorization_code", code: a.code, redirect_uri: a.redirect, client_id: a.clientId, code_verifier: a.verifier });
    assert.equal(late.json["error"], "invalid_grant", "a code works once, even after a failed try");

    // A second use of a code that worked ends its grant
    const b = await codeFor(base);
    const first = await tokenRequest(base, { grant_type: "authorization_code", code: b.code, redirect_uri: b.redirect, client_id: b.clientId, code_verifier: b.verifier, resource: `${base}/mcp` });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(await mcpStatus(base, String(first.json["access_token"])), 200);
    const second = await tokenRequest(base, { grant_type: "authorization_code", code: b.code, redirect_uri: b.redirect, client_id: b.clientId, code_verifier: b.verifier });
    assert.equal(second.json["error"], "invalid_grant");
    assert.equal(await mcpStatus(base, String(first.json["access_token"])), 401);
    const refresh = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: String(first.json["refresh_token"]), client_id: b.clientId });
    assert.equal(refresh.json["error"], "invalid_grant");

    // Another return address, another client, another resource at the token endpoint
    const c = await codeFor(base);
    const otherRedirect = await tokenRequest(base, { grant_type: "authorization_code", code: c.code, redirect_uri: "http://127.0.0.1:4711/other", client_id: c.clientId, code_verifier: c.verifier });
    assert.equal(otherRedirect.json["error"], "invalid_grant");
    const d = await codeFor(base);
    const wrongResource = await tokenRequest(base, { grant_type: "authorization_code", code: d.code, redirect_uri: d.redirect, client_id: d.clientId, code_verifier: d.verifier, resource: `${base}/api` });
    assert.equal(wrongResource.status, 400);
    assert.equal(wrongResource.json["error"], "invalid_target");
    const e = await codeFor(base);
    const otherClient = await tokenRequest(base, { grant_type: "authorization_code", code: e.code, redirect_uri: e.redirect, client_id: d.clientId, code_verifier: e.verifier });
    assert.equal(otherClient.json["error"], "invalid_grant");
    // A parameter twice is malformed (RFC 6749 §3.1)
    const twice = await fetch(`${base}/oauth/token`, { method: "POST", body: `grant_type=authorization_code&code=a&code=b&client_id=${d.clientId}` });
    assert.equal(((await twice.json()) as Json)["error"], "invalid_request");
    const unsupported = await tokenRequest(base, { grant_type: "password", client_id: d.clientId });
    assert.equal(unsupported.json["error"], "unsupported_grant_type");
  }));

test("OAuth: ein Code verfällt nach 60 Sekunden", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    let now = Date.now();
    const db = (rt.store as MongoStateStore).connection().db;
    rt.oauth = new OAuthStore(db, { now: () => now });
    rt.tokens!.useGrants(rt.oauth);
    const a = await codeFor(base);
    now += 61_000;
    const late = await tokenRequest(base, { grant_type: "authorization_code", code: a.code, redirect_uri: a.redirect, client_id: a.clientId, code_verifier: a.verifier });
    assert.equal(late.json["error"], "invalid_grant");
  }));

// ---------- Refusals on the way ----------

test("OAuth: unbekannter Client und fremde Rücksprungadresse zeigen eine Seite und leiten nirgends hin", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const { challenge } = pkce();
    const unknown = await consent(
      authorizeUrl(base, { response_type: "code", client_id: "dcr_gibtsnicht", redirect_uri: "https://evil.example/cb", code_challenge: challenge, code_challenge_method: "S256" }),
      { "accept-language": "de" },
    );
    assert.equal(unknown.status, 400);
    assert.equal(unknown.res.headers.get("location"), null);
    assert.match(unknown.html, /nicht \(mehr\) registriert/);
    assert.doesNotMatch(unknown.html, /evil\.example/);

    const reg = await register(base, { client_name: "Echt", redirect_uris: ["https://app.example/cb"] });
    const clientId = String(reg.json["client_id"]);
    const foreign = await consent(
      authorizeUrl(base, { response_type: "code", client_id: clientId, redirect_uri: "https://evil.example/cb", code_challenge: challenge, code_challenge_method: "S256" }),
      { "accept-language": "en" },
    );
    assert.equal(foreign.status, 400);
    assert.equal(foreign.res.headers.get("location"), null);
    assert.match(foreign.html, /did not register the return address/);
    assert.equal(foreign.key, "", "no consent request");

    // A scope Ergando does not have is dropped, not refused: the consent page comes
    const scope = await consent(
      authorizeUrl(base, { response_type: "code", client_id: clientId, redirect_uri: "https://app.example/cb", code_challenge: challenge, code_challenge_method: "S256", state: "st", scope: "admin" }),
    );
    assert.equal(scope.status, 200);
    // A registered remote return address: before the start token, errors and a denial get a page with the way back
    const noPkce = await consent(authorizeUrl(base, { response_type: "code", client_id: clientId, redirect_uri: "https://app.example/cb", state: "st" }));
    assert.equal(noPkce.status, 400);
    assert.equal(noPkce.res.headers.get("location"), null);
    assert.match(noPkce.html, /href="https:\/\/app\.example\/cb\?error=invalid_request&amp;error_description=[^"]*&amp;state=st&amp;iss=/);
    const plain = await consent(authorizeUrl(base, { response_type: "code", client_id: clientId, redirect_uri: "https://app.example/cb", code_challenge: challenge, code_challenge_method: "plain" }));
    assert.match(plain.html, /error=invalid_request/);
    const target = await consent(
      authorizeUrl(base, { response_type: "code", client_id: clientId, redirect_uri: "https://app.example/cb", code_challenge: challenge, code_challenge_method: "S256", resource: "https://other.example/mcp" }),
    );
    assert.match(target.html, /error=invalid_target/);
    const page = await consent(authorizeUrl(base, { response_type: "code", client_id: clientId, redirect_uri: "https://app.example/cb", code_challenge: challenge, code_challenge_method: "S256", state: "st" }));
    assert.equal(page.status, 200);
    const csp = page.res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /form-action 'self' https:\/\/app\.example/);
    assert.equal(page.res.headers.get("x-frame-options"), "DENY");
    assert.equal(page.res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(page.res.headers.get("cache-control"), "no-store");
    assert.match(page.html, /Calls itself “Echt” \(not checked\)/);
    assert.match(page.html, /app\.example/);
    const denied = await decide(base, page.key, "deny", "");
    assert.equal(denied.status, 200);
    assert.equal(denied.headers.get("location"), null);
    assert.match(await denied.text(), /href="https:\/\/app\.example\/cb\?error=access_denied/);

    // On the user's own computer the answer goes there at once
    const local = await register(base, { redirect_uris: ["http://localhost:4714/cb"] });
    const localScope = await consent(
      authorizeUrl(base, { response_type: "code", client_id: String(local.json["client_id"]), redirect_uri: "http://localhost:4714/cb", code_challenge: challenge, code_challenge_method: "S256", state: "st", resource: "https://other.example/mcp" }),
    );
    assert.equal(localScope.status, 302);
    const back = new URL(localScope.res.headers.get("location") ?? "");
    assert.equal(back.searchParams.get("error"), "invalid_target");
    assert.equal(back.searchParams.get("state"), "st");
    assert.equal(back.searchParams.get("iss"), base);
    const localPage = await consent(
      authorizeUrl(base, { response_type: "code", client_id: String(local.json["client_id"]), redirect_uri: "http://localhost:4714/cb", code_challenge: challenge, code_challenge_method: "S256", state: "st" }),
    );
    assert.match(localPage.html, /a program on the computer this browser runs on/);
    const localDeny = await decide(base, localPage.key, "deny", "");
    assert.equal(localDeny.status, 303);
    assert.equal(new URL(localDeny.headers.get("location") ?? "").searchParams.get("error"), "access_denied");
    // A request decides once
    assert.equal((await decide(base, localPage.key, "allow")).status, 400);
  }));

test("OAuth: falsches Start-Token, fünfmal, beendet die Anfrage", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const reg = await register(base, { client_name: "Probe", redirect_uris: ["http://127.0.0.1:4715/cb"] });
    const { challenge } = pkce();
    const page = await consent(
      authorizeUrl(base, { response_type: "code", client_id: String(reg.json["client_id"]), redirect_uri: "http://127.0.0.1:4715/cb", code_challenge: challenge, code_challenge_method: "S256" }),
      { "accept-language": "de" },
    );
    for (let i = 1; i <= 4; i++) {
      const wrong = await decide(base, page.key, "allow", `falsch-${i}`, { "accept-language": "de" });
      assert.equal(wrong.status, 403);
      assert.equal(wrong.headers.get("location"), null);
      const html = await wrong.text();
      assert.match(html, new RegExp(`Noch ${5 - i} Versuch`));
      assert.doesNotMatch(html, /falsch-/, "the page never repeats what was typed");
    }
    const fifth = await decide(base, page.key, "allow", "falsch-5", { "accept-language": "de" });
    assert.equal(fifth.status, 403);
    assert.match(await fifth.text(), /Fünf falsche Start-Tokens/);
    const right = await decide(base, page.key, "allow");
    assert.equal(right.status, 400, "the request is gone");
    assert.equal(right.headers.get("location"), null);
  }));

test("OAuth: Registrierung nur für öffentliche Clients mit erlaubten Adressen, ohne etwas zu speichern", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const plainHttp = await register(base, { redirect_uris: ["http://app.example/cb"] });
    assert.equal(plainHttp.status, 400);
    assert.equal(plainHttp.json["error"], "invalid_redirect_uri");
    // A client asking for client_secret_post gets none and no secret
    const secret = await register(base, { redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "client_secret_post" });
    assert.equal(secret.status, 201);
    assert.equal(secret.json["token_endpoint_auth_method"], "none");
    assert.equal(secret.json["client_secret"], undefined);
    const jwt = await register(base, { redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "private_key_jwt" });
    assert.equal(jwt.json["error"], "invalid_client_metadata");
    const ok = await register(base, { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], jwks_uri: "https://x.example/jwks" });
    assert.equal(ok.status, 201);
    assert.equal(ok.json["token_endpoint_auth_method"], "none");
    assert.deepEqual(ok.json["grant_types"], ["authorization_code", "refresh_token"]);
    assert.equal(ok.json["client_secret"], undefined);
    assert.equal(ok.json["jwks_uri"], undefined, "what Ergando does not use is not kept");
    assert.equal(typeof ok.json["client_id_issued_at"], "number");

    // Nothing is stored: the client_id carries the client, signed, so there is nothing to cap
    const db = (rt.store as MongoStateStore).connection().db;
    assert.equal(await db.collection("oauth_clients").countDocuments({}), 0);
    assert.match(String(ok.json["client_id"]), /^dcr_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
  }));

// ---------- Clients described by a document (CIMD) ----------

test("OAuth: Client mit Metadaten-Dokument (CIMD), geprüft; abgelehnt bei fremder client_id, interner Adresse, Weiterleitung", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const clientId = "https://client.example.com/oauth/client.json";
    const redirect = "http://127.0.0.1:4716/callback";
    let document: Json = { client_id: clientId, client_name: "Beschriebener Client", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none" };
    let answer: Partial<DocumentAnswer> = {};
    const fetched: string[] = [];
    rt.oauthDocumentGet = async (url) => {
      fetched.push(url);
      return { status: 200, contentType: "application/json; charset=utf-8", cacheControl: "", body: JSON.stringify(document), tooLarge: false, ...answer };
    };
    const provider = new Provider(redirect, {}, clientId);
    const { page } = await signIn(base, provider);
    assert.equal(provider.info?.client_id, clientId, "no registration: the address is the client_id");
    assert.match(page, /Beschriebener Client, described at client\.example\.com \(checked\)/);
    assert.equal(await mcpStatus(base, provider.saved!.access_token), 200);
    const [grant] = await grants(base);
    assert.equal(grant?.["client_host"], "client.example.com");
    assert.equal(grant?.["client_verified"], true);
    assert.equal(fetched.length, 1, "a good document is kept");

    const { challenge } = pkce();
    const ask = async (id: string): Promise<{ status: number; html: string; res: Response }> =>
      consent(authorizeUrl(base, { response_type: "code", client_id: id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256" }), { "accept-language": "en" });
    // A document that names another client_id: anyone could copy another's
    const other = "https://client.example.com/oauth/other.json";
    document = { ...document, client_id: "https://client.example.com/oauth/client.json" };
    const copied = await ask(other);
    assert.equal(copied.status, 400);
    assert.equal(copied.res.headers.get("location"), null);
    assert.match(copied.html, /not exactly the address it came from/);
    // A redirect when fetching it is not followed
    answer = { status: 302 };
    const moved = await ask("https://client.example.com/oauth/moved.json");
    assert.match(moved.html, /answered with a redirect/);
    answer = { contentType: "text/html" };
    assert.match((await ask("https://client.example.com/oauth/html.json")).html, /not served as JSON/);
    answer = { tooLarge: true };
    assert.match((await ask("https://client.example.com/oauth/big.json")).html, /larger than 64 KB/);
    answer = {};
    document = { client_id: "https://client.example.com/oauth/secret.json", redirect_uris: [redirect], token_endpoint_auth_method: "client_secret_basic" };
    assert.match((await ask("https://client.example.com/oauth/secret.json")).html, /client with a secret/);
    // The return address must be one the document lists
    document = { client_id: "https://client.example.com/oauth/narrow.json", redirect_uris: ["https://client.example.com/cb"] };
    const narrow = await ask("https://client.example.com/oauth/narrow.json");
    assert.match(narrow.html, /did not register the return address/);

    // Internal addresses are never fetched: an IP address in the client_id, and a host name that points inside
    delete rt.oauthDocumentGet;
    const count = fetched.length;
    const ip = await ask("https://10.1.2.3/client.json");
    assert.match(ip.html, /internal address/);
    const loopback = await ask("https://localhost/client.json");
    assert.match(loopback.html, /internal address/);
    const port = await ask("https://client.example.com:8443/client.json");
    assert.match(port.html, /https on port 443/);
    assert.equal(fetched.length, count);
  }));

// ---------- Revocation and storage ----------

test("OAuth: /oauth/revoke beendet Access-Token oder ganzen Zugang, antwortet immer 200", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const a = await codeFor(base);
    const issued = await tokenRequest(base, { grant_type: "authorization_code", code: a.code, redirect_uri: a.redirect, client_id: a.clientId, code_verifier: a.verifier });
    const access = String(issued.json["access_token"]);
    const refresh = String(issued.json["refresh_token"]);
    const revoke = (token: string, clientId?: string): Promise<Response> =>
      fetch(`${base}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token, ...(clientId ? { client_id: clientId } : {}) }) });
    assert.equal((await revoke("erg_ort_unbekannt")).status, 200);
    assert.equal((await revoke(refresh, "dcr_anderer")).status, 200, "another client's token: answered the same");
    assert.equal(await mcpStatus(base, access), 200, "and changed nothing");
    assert.equal((await revoke(access, a.clientId)).status, 200);
    assert.equal(await mcpStatus(base, access), 401);
    // The refresh token still renews, until it is revoked itself: then the grant ends
    const renewed = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: refresh, client_id: a.clientId });
    assert.equal(renewed.status, 200);
    assert.equal((await revoke(String(renewed.json["refresh_token"]))).status, 200);
    assert.equal(await mcpStatus(base, String(renewed.json["access_token"])), 401);
    const [grant] = await grants(base);
    assert.ok(grant?.["revoked_at"]);
    assert.equal((await fetch(`${base}/oauth/revoke`, { method: "POST", body: new URLSearchParams({}) })).status, 400);
  }));

test("OAuth: kein Token, Code oder Start-Token landet ungehasht in der Datenbank, im Log oder auf dem Bus", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const said: string[] = [];
    const unsubscribe = rt.bus.subscribe((event) => said.push(JSON.stringify(event)));
    const log = console.log;
    const error = console.error;
    console.log = (...args: unknown[]) => said.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => said.push(args.map(String).join(" "));
    const secrets: string[] = [TOKEN];
    let code = "";
    try {
      const reg = await register(base, { client_name: "Geheimnisträger", redirect_uris: ["http://127.0.0.1:4717/cb"] });
      const clientId = String(reg.json["client_id"]);
      const { verifier, challenge } = pkce();
      const page = await consent(authorizeUrl(base, { response_type: "code", client_id: clientId, redirect_uri: "http://127.0.0.1:4717/cb", code_challenge: challenge, code_challenge_method: "S256", state: "s" }));
      secrets.push(page.key);
      await decide(base, page.key, "allow", "falsches-start-token");
      secrets.push("falsches-start-token");
      const done = await decide(base, page.key, "allow");
      code = new URL(done.headers.get("location") ?? "").searchParams.get("code") ?? "";
      secrets.push(code, verifier);
      const first = await tokenRequest(base, { grant_type: "authorization_code", code, redirect_uri: "http://127.0.0.1:4717/cb", client_id: clientId, code_verifier: verifier });
      secrets.push(String(first.json["access_token"]), String(first.json["refresh_token"]));
      await mcpStatus(base, String(first.json["access_token"]));
      const second = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: String(first.json["refresh_token"]), client_id: clientId });
      secrets.push(String(second.json["access_token"]), String(second.json["refresh_token"]));
      // A second use of the code and of the replaced refresh token: what they log names no value
      await tokenRequest(base, { grant_type: "authorization_code", code, redirect_uri: "http://127.0.0.1:4717/cb", client_id: clientId, code_verifier: verifier });
      await tokenRequest(base, { grant_type: "refresh_token", refresh_token: String(first.json["refresh_token"]), client_id: clientId });
    } finally {
      console.log = log;
      console.error = error;
      unsubscribe();
    }
    assert.ok(secrets.slice(1).every((s) => s.length >= 20), "every value was handed out");
    const db = (rt.store as MongoStateStore).connection().db;
    let stored = "";
    for (const { name } of await db.listCollections().toArray()) {
      stored += JSON.stringify(await db.collection(name).find({}).toArray());
    }
    assert.match(stored, /oauth|dcr_/, "the store holds the flow");
    for (const s of secrets) {
      assert.ok(!stored.includes(s), "not in the database");
      assert.ok(!said.some((line) => line.includes(s)), "not in a log line or an event");
    }
    // The hash is there instead (the code stays an hour, to recognise a second use)
    assert.ok(stored.includes(createHash("sha256").update(code).digest("hex")));
  }));
