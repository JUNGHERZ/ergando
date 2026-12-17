// Tests for OAuth for Ergando's own MCP server and the name lookups it shares:
// anonymous document fetches cannot hold up the lookups of webhooks, watchers
// and the egress proxy, parallel refreshes of one client keep its grant,
// registrations cannot shut DCR, a trusted proxy keeps each client's limit its
// own and failed bearer tokens count, the consent page stores nothing before a
// wrong start token, and unknown scopes and secret based registrations are
// taken leniently.

import { strict as assert } from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import dnsPromises from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FastifyInstance } from "fastify";
import { load as loadYaml } from "js-yaml";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { OAuthStore } from "../core/oauth-store.js";
import { loadConfig } from "../core/config.js";
import { webhookAddresses } from "../engine/webhooks.js";
import { TOKEN, withServer } from "../testing/server.js";

type Json = Record<string, unknown>;

class Provider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier = "";
  authorizationUrl: URL | undefined;

  constructor(private readonly redirect: string) {}

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return { client_name: "Parallel", redirect_uris: [this.redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }

  state(): string {
    return "s";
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

async function open(rt: Runtime, app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  (rt.config as { publicUrl: string }).publicUrl = base;
  return base;
}

const keyOf = (html: string): string => /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "";

async function register(base: string, body: unknown): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Json };
}

async function tokenRequest(base: string, params: Record<string, string>): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${base}/oauth/token`, { method: "POST", body: new URLSearchParams(params) });
  return { status: res.status, json: (await res.json()) as Json };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizePath(params: Record<string, string>): string {
  return `/oauth/authorize?${new URLSearchParams(params).toString()}`;
}

async function decide(base: string, key: string, decision: "allow" | "deny", startToken = TOKEN): Promise<Response> {
  return fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", "accept-language": "en" },
    body: new URLSearchParams({ request: key, decision, start_token: startToken }).toString(),
  });
}

/** The way through the consent page with a registered client: the token answer */
async function grantFor(base: string, clientId: string, redirect: string, scope?: string): Promise<{ status: number; json: Json }> {
  const { verifier, challenge } = pkce();
  const page = await fetch(
    `${base}${authorizePath({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "st", ...(scope !== undefined ? { scope } : {}) })}`,
    { redirect: "manual" },
  );
  const html = await page.text();
  assert.equal(page.status, 200, html.slice(0, 400));
  const done = await decide(base, keyOf(html), "allow");
  assert.equal(done.status, 303);
  const code = new URL(done.headers.get("location") ?? "").searchParams.get("code") ?? "";
  return tokenRequest(base, { grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier });
}

async function grants(base: string): Promise<Json[]> {
  const res = await fetch(`${base}/api/tokens`, { headers: { authorization: `Bearer ${TOKEN}` } });
  return (((await res.json()) as Json)["tokens"] as Json[]).filter((t) => t["kind"] === "oauth");
}

const dbOf = (rt: Runtime) => (rt.store as MongoStateStore).connection().db;

// ---------- Name lookups and client documents ----------

/** A name server of the test's own: *.fast.test answers at once (93.184.215.14), *.slow.test never, the rest NXDOMAIN */
async function fakeNameServer(): Promise<{ port: number; asked: string[]; close: () => Promise<void> }> {
  const socket = createSocket("udp4");
  const asked: string[] = [];
  socket.on("message", (msg, from) => {
    let i = 12;
    const labels: string[] = [];
    while (i < msg.length && msg[i] !== 0) {
      const len = msg[i]!;
      labels.push(msg.subarray(i + 1, i + 1 + len).toString("latin1"));
      i += len + 1;
    }
    const name = labels.join(".").toLowerCase();
    const type = msg.readUInt16BE(i + 1);
    asked.push(name);
    if (name.endsWith(".slow.test")) return;
    const fast = name.endsWith(".fast.test");
    const answers = fast && type === 1 ? 1 : 0;
    const header = Buffer.alloc(12);
    msg.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8180 | (fast ? 0 : 3), 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answers, 6);
    const parts = [header, msg.subarray(12, i + 5)];
    if (answers) {
      const rr = Buffer.alloc(16);
      rr.writeUInt16BE(0xc00c, 0);
      rr.writeUInt16BE(1, 2);
      rr.writeUInt16BE(1, 4);
      rr.writeUInt32BE(60, 6);
      rr.writeUInt16BE(4, 10);
      Buffer.from([93, 184, 215, 14]).copy(rr, 12);
      parts.push(rr);
    }
    socket.send(Buffer.concat(parts), from.port, from.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  return { port: socket.address().port, asked, close: () => new Promise<void>((resolve) => socket.close(() => resolve())) };
}

test("Sign-in pages naming documents on names that never answer do not hold up a webhook's address check; a failed host is remembered, and one address fetches only so many documents", { timeout: 120_000 }, async () => {
  const server = await fakeNameServer();
  // Ergando's own resolver asks the test's name server (names.js)
  const names = (await import("../tools/names.js").catch(() => null)) as { useNameServers?: (s: string[] | null) => void } | null;
  names?.useNameServers?.([`127.0.0.1:${server.port}`]);
  // The system resolver the same way, for a build that still asks it: *.slow.test answers after 20 s
  const realLookup = dnsPromises.lookup;
  const timers: NodeJS.Timeout[] = [];
  (dnsPromises as { lookup: unknown }).lookup = (host: string, opts: unknown) => {
    if (host.endsWith(".slow.test")) return new Promise((resolve) => timers.push(setTimeout(() => resolve([]), 20_000)));
    if (host.endsWith(".fast.test")) return Promise.resolve([{ address: "93.184.215.14", family: 4 }]);
    return (realLookup as (h: string, o: unknown) => Promise<unknown>)(host, opts);
  };
  syncBuiltinESMExports();
  try {
    await withServer(async (rt, app) => {
      (rt.config as { publicUrl: string }).publicUrl = "https://ergando.example.org";
      assert.equal(await webhookAddresses("https://hooks.fast.test/x", false), null, "before: the name resolves");

      // Anyone on the internet: four sign-in pages naming documents on names that never answer, no token needed
      const page = (n: number, path = "client.json", remoteAddress = "198.51.100.1") =>
        app.inject({ method: "GET", url: authorizePath({ client_id: `https://c${n}.slow.test/${path}`, redirect_uri: "https://app.example/cb" }), remoteAddress, headers: { "accept-language": "en" } });
      const pages = [1, 2, 3, 4].map((n) => page(n));
      await new Promise((resolve) => setTimeout(resolve, 300));

      // Meanwhile a webhook's address is checked as at once as before
      const t0 = Date.now();
      const during = await webhookAddresses("https://hooks.fast.test/x", false);
      const took = Date.now() - t0;
      assert.equal(during, null, `the webhook's name resolved: ${JSON.stringify(during)}`);
      assert.ok(took < 1000, `the webhook's check waited ${took} ms behind the documents`);

      const answered = await Promise.all(pages);
      for (const p of answered) {
        assert.equal(p.statusCode, 400);
        assert.match(p.body, /could not be fetched/);
      }

      // The same host again within ten minutes: answered at once from memory, no lookup
      const before = server.asked.filter((n) => n === "c1.slow.test").length;
      const t1 = Date.now();
      const again = await page(1, "other.json");
      assert.ok(Date.now() - t1 < 1000, "answered from memory");
      assert.equal(again.statusCode, 400);
      assert.match(again.body, /ten minutes/);
      assert.equal(server.asked.filter((n) => n === "c1.slow.test").length, before, "no second lookup");

      // One address fetches at most ten documents a minute; another address is not held up by it
      let fetched = 0;
      rt.oauthDocumentGet = async () => {
        fetched++;
        return { status: 404, contentType: "text/plain", cacheControl: "", body: "", tooLarge: false };
      };
      const of = (n: number, remoteAddress: string) =>
        app.inject({ method: "GET", url: authorizePath({ client_id: `https://d${n}.example.com/client.json`, redirect_uri: "https://app.example/cb" }), remoteAddress, headers: { "accept-language": "en" } });
      for (let n = 0; n < 10; n++) assert.equal((await of(n, "203.0.113.7")).statusCode, 400);
      assert.equal(fetched, 10);
      const eleventh = await of(10, "203.0.113.7");
      assert.equal(eleventh.statusCode, 429);
      assert.equal(fetched, 10, "the eleventh is not fetched");
      assert.equal((await of(11, "203.0.113.8")).statusCode, 400, "another address fetches");
      assert.equal(fetched, 11);
    });
  } finally {
    for (const timer of timers) clearTimeout(timer);
    (dnsPromises as { lookup: unknown }).lookup = realLookup;
    syncBuiltinESMExports();
    names?.useNameServers?.(null);
    await server.close();
  }
});

// ---------- Parallel refreshes ----------

test("Three parallel calls of one SDK client after its access token ran out all succeed and keep the grant; a refresh token replaced 61 s ago still ends it", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const mcpUrl = `${base}/mcp`;
    const provider = new Provider("http://127.0.0.1:4721/callback");
    const first = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
    await assert.rejects(new Client({ name: "p", version: "1" }).connect(first), UnauthorizedError);
    const page = await (await fetch(provider.authorizationUrl!, { redirect: "manual" })).text();
    const done = await decide(base, keyOf(page), "allow");
    await first.finishAuth(new URL(done.headers.get("location") ?? "").searchParams.get("code") ?? "");

    const client = new Client({ name: "p", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
    try {
      assert.ok((await client.listTools()).tools.length > 0);
      // An hour later: the access token has run out, the refresh token not
      await dbOf(rt).collection("oauth_tokens").updateMany({ kind: "access" }, { $set: { expires_at: new Date(Date.now() - 1000) } });
      // Three requests at once, as parallel tool calls send them: each refreshes with the same refresh token
      const results = await Promise.allSettled([client.listTools(), client.listTools(), client.listTools()]);
      assert.deepEqual(
        results.map((r) => (r.status === "fulfilled" ? "ok" : String((r.reason as Error)?.message).slice(0, 120))),
        ["ok", "ok", "ok"],
      );
      const [grant] = await grants(base);
      assert.equal(grant?.["revoked_at"], null, "the grant stays");
      assert.ok((await client.listTools()).tools.length > 0, "and the client goes on");
    } finally {
      await client.close();
    }

    // With a clock: a refresh token presented again within a minute gives a fresh pair; using one of the pairs ends
    // the others; presented again after 61 s it ends the grant (reuse, RFC 9700)
    let now = Date.now();
    const store = new OAuthStore(dbOf(rt), { now: () => now });
    await store.init();
    rt.oauth = store;
    const reg = await register(base, { client_name: "Uhr", redirect_uris: ["http://127.0.0.1:4722/cb"] });
    const clientId = String(reg.json["client_id"]);
    const start = await grantFor(base, clientId, "http://127.0.0.1:4722/cb");
    assert.equal(start.status, 200);
    const refresh = (token: unknown) => tokenRequest(base, { grant_type: "refresh_token", refresh_token: String(token), client_id: clientId });
    const one = await refresh(start.json["refresh_token"]);
    assert.equal(one.status, 200);
    now += 30_000;
    const two = await refresh(start.json["refresh_token"]);
    assert.equal(two.status, 200, "within the minute: a fresh pair");
    assert.notEqual(two.json["refresh_token"], one.json["refresh_token"]);
    const onward = await refresh(two.json["refresh_token"]);
    assert.equal(onward.status, 200, "one of the pairs goes on");
    const sibling = await refresh(one.json["refresh_token"]);
    assert.equal(sibling.json["error"], "invalid_grant", "its sibling has ended");
    let [grant] = (await grants(base)).filter((g) => g["name"] === "Uhr");
    assert.equal(grant?.["revoked_at"], null, "ending a sibling is no theft");

    const later = await refresh(onward.json["refresh_token"]);
    assert.equal(later.status, 200);
    now += 61_000;
    const reused = await refresh(onward.json["refresh_token"]);
    assert.equal(reused.json["error"], "invalid_grant");
    [grant] = (await grants(base)).filter((g) => g["name"] === "Uhr");
    assert.ok(grant?.["revoked_at"], "replaced 61 s ago: the grant ends");
    assert.equal((await refresh(later.json["refresh_token"])).json["error"], "invalid_grant");
  }));

// ---------- Registrations ----------

test("Registrations store nothing, so 600 of them do not shut DCR; a changed client_id is unknown, and a client stored by 0.7.2 still signs in", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const db = dbOf(rt);
    for (let i = 0; i < 600; i++) {
      const res = await app.inject({ method: "POST", url: "/oauth/register", headers: { "content-type": "application/json" }, payload: JSON.stringify({ client_name: `spam-${i}`, redirect_uris: [`https://spam.example/${i}`] }) });
      assert.equal(res.statusCode, 201, `registration ${i}: ${res.body}`);
    }
    assert.equal(await db.collection("oauth_clients").countDocuments({}), 0, "nothing stored");

    // The owner's client after the flood: registers and signs in
    const owner = await register(base, { client_name: "Claude", redirect_uris: ["http://127.0.0.1:4741/cb"], grant_types: ["authorization_code", "refresh_token"] });
    assert.equal(owner.status, 201, JSON.stringify(owner.json));
    const clientId = String(owner.json["client_id"]);
    assert.match(clientId, /^dcr_/);
    assert.ok(clientId.length <= 1500);
    // The same registration once more is another client (RFC 7591 §3.2.1): a code of one is no code of the other
    const twin = await register(base, { client_name: "Claude", redirect_uris: ["http://127.0.0.1:4741/cb"], grant_types: ["authorization_code", "refresh_token"] });
    assert.notEqual(String(twin.json["client_id"]), clientId);
    const tokens = await grantFor(base, clientId, "http://127.0.0.1:4741/cb");
    assert.equal(tokens.status, 200, JSON.stringify(tokens.json));
    assert.match(String(tokens.json["refresh_token"]), /^erg_ort_/);
    const [grant] = await grants(base);
    assert.equal(grant?.["name"], "Claude");

    // A client_id changed by one character is unknown, at the consent page and at the token endpoint
    const at = 10;
    const changed = `${clientId.slice(0, at)}${clientId[at] === "A" ? "B" : "A"}${clientId.slice(at + 1)}`;
    const { challenge } = pkce();
    const page = await app.inject({ method: "GET", url: authorizePath({ response_type: "code", client_id: changed, redirect_uri: "http://127.0.0.1:4741/cb", code_challenge: challenge, code_challenge_method: "S256" }), headers: { "accept-language": "en" } });
    assert.equal(page.statusCode, 400);
    assert.match(page.body, /not registered here/);
    const token = await tokenRequest(base, { grant_type: "authorization_code", code: "x", redirect_uri: "http://127.0.0.1:4741/cb", client_id: changed, code_verifier: pkce().verifier });
    assert.equal(token.json["error"], "invalid_client");

    // A registration too large for a client_id is refused with a reason
    const large = await register(base, { redirect_uris: Array.from({ length: 10 }, (_, i) => `https://large.example/${i}/${"x".repeat(200)}`) });
    assert.equal(large.status, 400);
    assert.equal(large.json["error"], "invalid_client_metadata");

    // A client 0.7.2 stored keeps working
    const old = `dcr_${randomBytes(18).toString("base64url")}`;
    await db.collection<{ _id: string } & Record<string, unknown>>("oauth_clients").insertOne({
      _id: old,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      name: "Alt",
      redirect_uris: ["http://127.0.0.1:4742/cb"],
      grant_types: ["authorization_code", "refresh_token"],
      metadata: { client_name: "Alt" },
      registered_via: "dcr",
      created_at: new Date(),
      expires_at: new Date(Date.now() + 86_400_000),
    });
    const oldTokens = await grantFor(base, old, "http://127.0.0.1:4742/cb");
    assert.equal(oldTokens.status, 200, JSON.stringify(oldTokens.json));
  }));

// ---------- Failed tokens behind a trusted proxy ----------

test("Behind a trusted proxy each client has its own limit of failed tokens, at the consent page, /api and /mcp; a short start token is named", async (t) => {
  await t.test("ERGANDO_TRUST_PROXY=1: an attacker's twenty wrong tries do not lock out the owner behind the same proxy", () =>
    withServer(
      async (rt, app) => {
        (rt.config as { publicUrl: string }).publicUrl = "https://ergando.example.org";
        const reg = await app.inject({ method: "POST", url: "/oauth/register", headers: { "content-type": "application/json" }, payload: JSON.stringify({ redirect_uris: ["https://app.example/cb"] }) });
        const clientId = String(reg.json<Json>()["client_id"]);
        const { challenge } = pkce();
        const proxy = "10.0.0.2";
        const open = async (): Promise<string> => {
          const page = await app.inject({ method: "GET", url: authorizePath({ response_type: "code", client_id: clientId, redirect_uri: "https://app.example/cb", code_challenge: challenge, code_challenge_method: "S256" }), remoteAddress: proxy, headers: { "x-forwarded-for": "198.51.100.30" } });
          assert.equal(page.statusCode, 200, page.body.slice(0, 300));
          return keyOf(page.body);
        };
        const post = (key: string, token: string, client: string) =>
          app.inject({ method: "POST", url: "/oauth/authorize", remoteAddress: proxy, headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": client }, payload: new URLSearchParams({ request: key, decision: "allow", start_token: token }).toString() });
        // The attacker: four requests, five wrong tries each
        for (let k = 0; k < 4; k++) {
          const key = await open();
          for (let i = 0; i < 5; i++) assert.equal((await post(key, `falsch-${k}-${i}`, "203.0.113.9")).statusCode, 403);
        }
        // The owner, from another address behind the same proxy, with the right start token
        const owner = await post(await open(), TOKEN, "198.51.100.30");
        assert.equal(owner.statusCode, 303, owner.body.slice(0, 300));
        // The attacker's next try: 429 before any comparison, also with the right token
        assert.equal((await post(await open(), TOKEN, "203.0.113.9")).statusCode, 429);

        // Bearer tokens: twenty wrong ones at /api from one address, then 429 there, also for the right one
        const apiCall = (token: string | null, client: string, url = "/api/agents") =>
          app.inject({ method: "GET", url, remoteAddress: proxy, headers: { "x-forwarded-for": client, ...(token !== null ? { authorization: `Bearer ${token}` } : {}) } });
        for (let i = 0; i < 20; i++) assert.equal((await apiCall(`falsch-${i}`, "203.0.113.50")).statusCode, 401);
        const blocked = await apiCall(TOKEN, "203.0.113.50");
        assert.equal(blocked.statusCode, 429);
        assert.equal(blocked.json<Json>()["code"], "too_many_failures");
        assert.ok(Number(blocked.headers["retry-after"]) > 0);
        assert.equal((await apiCall(TOKEN, "198.51.100.31")).statusCode, 200, "the right token from another address");
        // The same at /mcp
        const mcpCall = (token: string, client: string) =>
          app.inject({
            method: "POST",
            url: "/mcp",
            remoteAddress: proxy,
            headers: { "x-forwarded-for": client, authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
            payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
          });
        for (let i = 0; i < 20; i++) assert.equal((await mcpCall(`erg_oat_falsch-${i}`, "203.0.113.51")).statusCode, 401);
        assert.equal((await mcpCall(TOKEN, "203.0.113.51")).statusCode, 429);
        // No token at all is no failed try: an MCP client asks without one to learn where to sign in
        for (let i = 0; i < 30; i++) assert.equal((await apiCall(null, "203.0.113.52")).statusCode, 401);
        assert.equal((await apiCall(TOKEN, "203.0.113.52")).statusCode, 200);
      },
      { ERGANDO_TRUST_PROXY: "1" },
    ));

  await t.test("without ERGANDO_TRUST_PROXY an X-Forwarded-For changes nothing", () =>
    withServer(async (_rt, app) => {
      for (let i = 0; i < 20; i++) {
        const res = await app.inject({ method: "GET", url: "/api/agents", headers: { "x-forwarded-for": `203.0.113.${i}`, authorization: `Bearer falsch-${i}` } });
        assert.equal(res.statusCode, 401);
      }
      const res = await app.inject({ method: "GET", url: "/api/agents", headers: { "x-forwarded-for": "198.51.100.99", authorization: `Bearer ${TOKEN}` } });
      assert.equal(res.statusCode, 429, "all of them came from the one address");
    }));

  await t.test("ERGANDO_TRUST_PROXY takes a number of hops or addresses, never true", async () => {
    assert.equal(loadConfig({}).trustProxy, false);
    assert.equal(loadConfig({ ERGANDO_TRUST_PROXY: "" }).trustProxy, false, "empty from a compose file: not set");
    assert.equal(loadConfig({ ERGANDO_TRUST_PROXY: "1" }).trustProxy, 1);
    assert.deepEqual(loadConfig({ ERGANDO_TRUST_PROXY: "10.0.0.0/8, 172.18.0.5,loopback" }).trustProxy, ["10.0.0.0/8", "172.18.0.5", "loopback"]);
    assert.throws(() => loadConfig({ ERGANDO_TRUST_PROXY: "true" }), /ERGANDO_TRUST_PROXY/);
    assert.throws(() => loadConfig({ ERGANDO_TRUST_PROXY: "10.0.0.0/33" }), /ERGANDO_TRUST_PROXY/);
    // Both compose files hand it to the core
    for (const [file, service] of [["compose.split.yaml", "core"], ["compose.single.yaml", "ergando"]] as const) {
      const doc = loadYaml(await readFile(new URL(`../../deploy/${file}`, import.meta.url), "utf8")) as { services: Record<string, { environment?: Record<string, string> }> };
      assert.equal(doc.services[service]?.environment?.["ERGANDO_TRUST_PROXY"], "${ERGANDO_TRUST_PROXY:-}", file);
    }
  });

  await t.test("a start token shorter than 32 characters is named in /health, to whoever presents it", () =>
    withServer(async (_rt, app) => {
      const own = (await app.inject({ method: "GET", url: "/health", headers: { authorization: `Bearer ${TOKEN}` } })).json<Json>();
      assert.deepEqual(own["warnings"], ["start_token_short"]);
      const anyone = (await app.inject({ method: "GET", url: "/health" })).json<Json>();
      assert.equal(anyone["warnings"], undefined, "not to anyone on the internet");
    }));
});

// ---------- The consent page ----------

test("The consent page stores nothing; its request travels signed in the form, and only a wrong start token makes a record", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const db = dbOf(rt);
    const reg = await register(base, { client_name: "Flut", redirect_uris: ["https://app.example/cb"] });
    const clientId = String(reg.json["client_id"]);
    const { challenge } = pkce();
    const path = authorizePath({ response_type: "code", client_id: clientId, redirect_uri: "https://app.example/cb", code_challenge: challenge, code_challenge_method: "S256", state: "s".repeat(1000) });
    const keys: string[] = [];
    for (let i = 0; i < 300; i++) {
      const page = await app.inject({ method: "GET", url: path, headers: { "accept-language": "en" } });
      assert.equal(page.statusCode, 200);
      if (i === 0) {
        assert.match(String(page.headers["content-security-policy"]), /frame-ancestors 'none'/);
        assert.equal(page.headers["cache-control"], "no-store");
        assert.equal(page.headers["referrer-policy"], "no-referrer");
        assert.equal(page.headers["x-frame-options"], "DENY");
      }
      keys.push(keyOf(page.body));
    }
    assert.equal(await db.collection("oauth_requests").countDocuments({}), 0, "three hundred pages stored nothing");
    assert.equal(new Set(keys).size, 300, "every page its own request");

    const post = (key: string, decision: "allow" | "deny", token = TOKEN) =>
      app.inject({ method: "POST", url: "/oauth/authorize", headers: { "content-type": "application/x-www-form-urlencoded", "accept-language": "en" }, payload: new URLSearchParams({ request: key, decision, start_token: token }).toString() });
    // A request changed by one character is unknown
    const k = keys[0]!;
    const changed = `${k.slice(0, 10)}${k[10] === "A" ? "B" : "A"}${k.slice(11)}`;
    const forged = await post(changed, "allow");
    assert.equal(forged.statusCode, 400);
    assert.equal(forged.headers["location"], undefined);

    // A wrong start token: the first record, with the tries counted; five end the request
    const wrong = await post(keys[1]!, "allow", "falsch");
    assert.equal(wrong.statusCode, 403);
    assert.match(wrong.body, /4 more tries/);
    assert.equal(keyOf(wrong.body), keys[1], "the page keeps its request");
    assert.equal(await db.collection("oauth_requests").countDocuments({}), 1);
    for (let i = 0; i < 3; i++) assert.equal((await post(keys[1]!, "allow", "falsch")).statusCode, 403);
    const fifth = await post(keys[1]!, "allow", "falsch");
    assert.equal(fifth.statusCode, 403);
    assert.match(fifth.body, /Five wrong start tokens/);
    assert.equal((await post(keys[1]!, "allow")).statusCode, 400, "ended");

    // The right start token: a code, once
    const allowed = await post(keys[2]!, "allow");
    assert.equal(allowed.statusCode, 303);
    assert.ok(new URL(String(allowed.headers["location"])).searchParams.get("code"));
    assert.equal((await post(keys[2]!, "allow")).statusCode, 400, "a request decides once");
    // A denial decides too
    assert.equal((await post(keys[3]!, "deny", "")).statusCode, 200);
    assert.equal((await post(keys[3]!, "allow")).statusCode, 400);

    // Ten minutes later a request has ended
    const store = new OAuthStore(db, { now: () => Date.now() + 10 * 60_000 + 1000 });
    await store.init();
    rt.oauth = store;
    assert.equal((await post(keys[4]!, "allow")).statusCode, 400);
  }));

// ---------- Scopes and secret based registrations ----------

test("Unknown scopes are dropped, offline_access is granted when asked, the token answer names the scope, and a registration asking client_secret_post or client_secret_basic becomes a public client", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    for (const method of ["client_secret_post", "client_secret_basic"]) {
      const reg = await register(base, { client_name: method, redirect_uris: ["http://127.0.0.1:4751/cb"], token_endpoint_auth_method: method });
      assert.equal(reg.status, 201, JSON.stringify(reg.json));
      assert.equal(reg.json["token_endpoint_auth_method"], "none", "registered as a public client");
      assert.equal(reg.json["client_secret"], undefined);
    }
    // What Ergando cannot honour stays refused
    assert.equal((await register(base, { redirect_uris: ["http://127.0.0.1:4751/cb"], token_endpoint_auth_method: "private_key_jwt" })).json["error"], "invalid_client_metadata");
    assert.equal((await register(base, { redirect_uris: ["http://127.0.0.1:4751/cb"], response_types: ["token"] })).json["error"], "invalid_client_metadata");

    const reg = await register(base, { client_name: "Weit", redirect_uris: ["http://127.0.0.1:4752/cb"], token_endpoint_auth_method: "client_secret_basic" });
    const clientId = String(reg.json["client_id"]);
    const wide = await grantFor(base, clientId, "http://127.0.0.1:4752/cb", "ergando offline_access profile admin");
    assert.equal(wide.status, 200, JSON.stringify(wide.json));
    assert.equal(wide.json["scope"], "ergando offline_access");
    assert.match(String(wide.json["refresh_token"]), /^erg_ort_/);
    const renewed = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: String(wide.json["refresh_token"]), client_id: clientId, scope: "ergando email" });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.json));
    assert.equal(renewed.json["scope"], "ergando offline_access");

    const plain = await grantFor(base, clientId, "http://127.0.0.1:4752/cb");
    assert.equal(plain.json["scope"], "ergando");
    const only = await grantFor(base, clientId, "http://127.0.0.1:4752/cb", "mcp:tools");
    assert.equal(only.json["scope"], "ergando");
  }));
