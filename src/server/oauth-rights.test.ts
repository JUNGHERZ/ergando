// Full rights through OAuth: the consent page has a box for them,
// unticked at first; only a consent with the right start token and the box
// ticked gives a grant full rights, which its access tokens and their renewals
// carry; without the box the grant has standard rights as before. A wrong
// start token gives nothing and keeps the box as it was; a box with another
// value, or twice, is no form of this page. Revoking ends a full grant at
// once; the audit and the log name the rights, never a value. With the
// official SDK client over real HTTP, as src/server/oauth.test.ts does.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FastifyInstance } from "fastify";
import type { Runtime } from "../engine/runtime.js";
import { TOKEN, withServer } from "../testing/server.js";

type Json = Record<string, unknown>;
const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") };

/** An MCP client's memory between the steps, as the SDK asks for it */
class Provider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier = "";
  authorizationUrl: URL | undefined;

  constructor(
    private readonly redirect: string,
    private readonly name: string,
  ) {}

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return { client_name: this.name, redirect_uris: [this.redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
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

async function consent(url: string | URL, lang = "de"): Promise<{ status: number; html: string; key: string }> {
  const res = await fetch(url, { redirect: "manual", headers: { "accept-language": lang } });
  const html = await res.text();
  return { status: res.status, html, key: /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "" };
}

/** The consent form as the browser sends it: the box adds rights=full when ticked */
async function decide(base: string, fields: Array<[string, string]>): Promise<Response> {
  return fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", "accept-language": "de" },
    body: new URLSearchParams(fields).toString(),
  });
}

/** The way an MCP client signs in: 401, discovery, registration, consent (box ticked or not), code, tokens */
async function signIn(base: string, provider: Provider, full: boolean): Promise<string> {
  const first = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
  const client = new Client({ name: "oauth-test", version: "1.0.0" });
  await assert.rejects(client.connect(first), UnauthorizedError);
  assert.ok(provider.authorizationUrl, "the client was sent to the consent page");
  const page = await consent(provider.authorizationUrl);
  assert.equal(page.status, 200, page.html);
  const done = await decide(base, [["request", page.key], ["decision", "allow"], ["start_token", TOKEN], ...(full ? [["rights", "full"] as [string, string]] : [])]);
  assert.equal(done.status, 303, await done.text());
  const code = new URL(done.headers.get("location") ?? "").searchParams.get("code") ?? "";
  await first.finishAuth(code);
  return page.html;
}

async function connected(base: string, provider: Provider): Promise<Client> {
  const client = new Client({ name: "oauth-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider }));
  return client;
}

async function api(base: string, method: string, path: string): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` } });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Json) : {} };
}

async function grant(base: string, name: string): Promise<Json | undefined> {
  const list = await api(base, "GET", "/api/tokens");
  return (list.json["tokens"] as Json[]).find((t) => t["kind"] === "oauth" && t["name"] === name && !t["revoked_at"]);
}

/** The text of a tool's answer, and whether it is an error */
async function tool(client: Client, name: string, args: Json): Promise<{ error: boolean; text: string }> {
  const res = await client.callTool({ name, arguments: args });
  return { error: res.isError === true, text: (res.content as Array<{ text: string }>)[0]?.text ?? "" };
}

async function mcpStatus(base: string, token: string): Promise<number> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  });
  await res.text();
  return res.status;
}

test("OAuth mit vollen Rechten: das Häkchen auf der Zustimmungsseite gibt sie, ohne bleibt es beim Standard; Erneuern behält sie, Widerrufen beendet sie", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const said: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => said.push(args.map(String).join(" "));
    const values: string[] = [TOKEN];
    try {
      // Without the box: standard rights
      const plain = new Provider("http://127.0.0.1:4721/callback", "Notion AI");
      const page = await signIn(base, plain, false);
      // The box is there, unticked, with its warning; in English too
      assert.match(page, /<input type="checkbox" name="rights" value="full" aria-describedby="rights_warning">/);
      assert.match(page, /Volle Rechte wie das Start-Token/);
      assert.match(page, /Geheimnisse setzen/);
      assert.match((await consent(plain.authorizationUrl!, "en")).html, /Full rights like the start token/);
      assert.deepEqual((await grant(base, "Notion AI"))?.["scope"], { rights: "standard" });
      const standard = await connected(base, plain);
      try {
        const refused = await tool(standard, "providers_create", { provider: { name: "lokal", kind: "openai", base_url: "http://localhost:11434/v1" } });
        assert.equal(refused.error, true);
        assert.match(refused.text, /Start-Token|start token/);
      } finally {
        await standard.close();
      }

      // With the box: full rights, for the grant and every access token it gives
      const trusted = new Provider("http://127.0.0.1:4722/callback", "Claude Code");
      await signIn(base, trusted, true);
      values.push(trusted.saved!.access_token, String(trusted.saved!.refresh_token));
      const row = await grant(base, "Claude Code");
      assert.deepEqual(row?.["scope"], { rights: "full" });
      let full = await connected(base, trusted);
      try {
        assert.equal((await tool(full, "providers_create", { provider: { name: "lokal", kind: "openai", base_url: "http://localhost:11434/v1" } })).error, false);
        // Not managing tokens: no spare, no other access cut off
        const spare = await tool(full, "tokens_create", { name: "ersatz" });
        assert.equal(spare.error, true);
        assert.match(spare.text, /auch kein Token mit vollen Rechten|not a token with full rights either/);
        assert.equal((await tool(full, "tokens_revoke", { id: String((await grant(base, "Notion AI"))?.["id"]) })).error, true);
      } finally {
        await full.close();
      }

      // A renewal keeps the rights
      const before = trusted.saved!;
      assert.equal(await auth(trusted, { serverUrl: new URL(`${base}/mcp`) }), "AUTHORIZED");
      assert.notEqual(trusted.saved!.access_token, before.access_token);
      values.push(trusted.saved!.access_token, String(trusted.saved!.refresh_token));
      full = await connected(base, trusted);
      try {
        const vault = await tool(full, "vaults_create", { name: "kunde" });
        assert.equal(vault.error, false, vault.text);
        const agent = await tool(full, "agents_create", {
          agent: { name: "netz", description: "Test", tools: ["sandbox.exec"], policy: { network: "public" }, triggers: [{ id: "t", source: "hand", match: {} }] },
        });
        // The source is missing: the document's issue, not a 403
        assert.equal(agent.error, true);
        assert.doesNotMatch(agent.text, /forbidden|Start-Token/);
        assert.equal((await tool(full, "sources_create", { source: { name: "hand", kind: "manual" } })).error, false);
        assert.equal(
          (await tool(full, "agents_create", { agent: { name: "netz", description: "Test", tools: ["sandbox.exec"], policy: { network: "public" }, triggers: [{ id: "t", source: "hand", match: {} }] } })).error,
          false,
        );
      } finally {
        await full.close();
      }
      // The audit names the access and its rights
      const versions = (await api(base, "GET", "/api/agents/netz/versions")).json["versions"] as Json[];
      assert.deepEqual((versions[0]!["by"] as Json)["token"], { kind: "client", name: "Claude Code", rights: "full" });
      const vaults = (await api(base, "GET", "/api/vaults")).json["vaults"] as Json[];
      assert.equal(vaults.find((v) => v["name"] === "kunde")?.["created_by"], "Token „Claude Code“ (volle Rechte)");

      // Revoking: two steps, as before; the access ends at once
      const id = String(row?.["id"]);
      const preview = await api(base, "DELETE", `/api/tokens/${id}`);
      const done = await api(base, "DELETE", `/api/tokens/${id}?confirm_token=${encodeURIComponent(String(preview.json["confirm_token"]))}`);
      assert.equal(done.json["done"], true);
      assert.equal(await mcpStatus(base, trusted.saved!.access_token), 401);

      // The app itself ends a full access (RFC 7009): at once, and the log says which
      const leaving = new Provider("http://127.0.0.1:4725/callback", "Kurzbesuch");
      await signIn(base, leaving, true);
      values.push(leaving.saved!.access_token, String(leaving.saved!.refresh_token));
      const ended = await fetch(`${base}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: String(leaving.saved!.refresh_token), client_id: String(leaving.info?.client_id) }) });
      assert.equal(ended.status, 200);
      assert.equal(await mcpStatus(base, leaving.saved!.access_token), 401);
    } finally {
      console.log = log;
    }
    assert.ok(said.includes("[oauth] Zugang erteilt: Notion AI (127.0.0.1)"), said.join("\n"));
    assert.ok(said.includes("[oauth] Zugang erteilt mit vollen Rechten: Claude Code (127.0.0.1)"), said.join("\n"));
    assert.ok(said.includes("[tokens] Zugang „Claude Code“ mit vollen Rechten widerrufen (Start-Token)"), said.join("\n"));
    assert.ok(said.includes("[oauth] Zugang „Kurzbesuch“ mit vollen Rechten von der App beendet"), said.join("\n"));
    const all = said.join("\n");
    for (const value of values) assert.ok(!all.includes(value), "no value in the log");
  }, ENV));

test("OAuth mit vollen Rechten: ein falsches Start-Token gibt nichts und lässt das Häkchen stehen; ein anderes Häkchen ist kein Formular dieser Seite", () =>
  withServer(async (rt, app) => {
    const base = await open(rt, app);
    const provider = new Provider("http://127.0.0.1:4723/callback", "Fremd");
    const first = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
    await assert.rejects(new Client({ name: "oauth-test", version: "1.0.0" }).connect(first), UnauthorizedError);
    const page = await consent(provider.authorizationUrl!);

    // Another value of the box, or the box twice: refused, the request stays
    for (const rights of [["admin"], ["full", "full"], [""]]) {
      const odd = await decide(base, [["request", page.key], ["decision", "allow"], ["start_token", TOKEN], ...rights.map((r) => ["rights", r] as [string, string])]);
      assert.equal(odd.status, 400, `rights=${rights.join(",")}`);
      assert.equal(odd.headers.get("location"), null);
    }

    // A wrong start token with the box ticked: no code, the page comes back with the box still ticked
    const wrong = await decide(base, [["request", page.key], ["decision", "allow"], ["start_token", "falsch"], ["rights", "full"]]);
    assert.equal(wrong.status, 403);
    const again = await wrong.text();
    assert.match(again, /<input type="checkbox" name="rights" value="full" aria-describedby="rights_warning" checked>/);
    assert.equal(wrong.headers.get("location"), null);
    assert.equal(((await api(base, "GET", "/api/tokens")).json["tokens"] as Json[]).length, 0, "no grant");

    // The right token, the box left out this time: standard rights; nothing carried over from the try before
    const done = await decide(base, [["request", page.key], ["decision", "allow"], ["start_token", TOKEN]]);
    assert.equal(done.status, 303);
    await first.finishAuth(new URL(done.headers.get("location") ?? "").searchParams.get("code") ?? "");
    assert.deepEqual((await grant(base, "Fremd"))?.["scope"], { rights: "standard" });

    // Denying with the box ticked gives nothing either
    const other = new Provider("http://127.0.0.1:4724/callback", "Abgelehnt");
    await assert.rejects(new Client({ name: "oauth-test", version: "1.0.0" }).connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: other })), UnauthorizedError);
    const second = await consent(other.authorizationUrl!);
    const denied = await decide(base, [["request", second.key], ["decision", "deny"], ["start_token", ""], ["rights", "full"]]);
    assert.equal(denied.status, 303);
    assert.equal(new URL(denied.headers.get("location") ?? "").searchParams.get("error"), "access_denied");
    assert.equal(await grant(base, "Abgelehnt"), undefined);
  }, ENV));
