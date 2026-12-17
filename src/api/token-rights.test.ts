// Full rights for client tokens (src/api/access.ts): a token made with
// rights full may do what only the start token may otherwise (providers,
// webhooks, the vault, sources with references, a sandbox's network and
// vaults, external MCP servers and their tools with a login, libraries, the
// same in an agent draft's dry run), but never manage tokens or rekey; a
// standard token keeps every 403; older tokens without a scope, or with one
// that makes no sense, count as standard; the audit names the rights, the log
// names who made or revoked a full token and never a value.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { startFakeMcp } from "../testing/mcp-fake.js";
import { actorText, mayAdminister, tokenOrigin } from "./access.js";
import { tokenScope } from "../core/token-scope.js";

type Json = Record<string, unknown>;
const KEY = "schluessel-0123456789";
const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64"), ERGANDO_MCP_ALLOW_LOCAL: "true", ERGANDO_WEBHOOK_ALLOW_LOCAL: "true" };

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: Json, token = TOKEN, lang = "en") {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": lang }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

/** Collects what the daemon logs while fn runs */
async function logged(fn: () => Promise<void>): Promise<string[]> {
  const said: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => said.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = log;
  }
  return said;
}

/**
 * One sample of each start-token rule, as the calls a client would make; each runs against fresh names so the
 * same list serves the standard token (all refused) and the full token (all allowed).
 */
function samples(tag: string, mcpUrl: string): Array<[string, "POST" | "PUT", string, Json]> {
  const hand = { id: "t", source: "hand", match: { unseen_only: false } };
  return [
    ["providers.create", "POST", "/api/providers", { provider: { name: `p-${tag}`, kind: "openai", base_url: "http://localhost:11434/v1" } }],
    ["webhooks.create", "POST", "/api/webhooks", { url: `http://127.0.0.1:9/hook-${tag}`, events: ["run.finished"] }],
    ["vaults.create", "POST", "/api/vaults", { name: `v-${tag}` }],
    ["credentials.set", "PUT", `/api/credentials/kunde/eintrag-${tag}`, { type: "secret", value: `wert-${tag}-0123456789` }],
    ["sources.create (vault reference)", "POST", "/api/sources", { source: { name: `mail-${tag}`, kind: "imap", params: { host: "imap.example.com", user: "x@example.com", password: "${vault:kunde/imap}" } } }],
    ["sources.create (env reference)", "POST", "/api/sources", { source: { name: `env-${tag}`, kind: "imap", params: { host: "imap.example.com", user: "x@example.com", password: "${env:LLM_API_KEY}" } } }],
    ["agents.create (network public)", "POST", "/api/agents", { agent: { name: `netz-${tag}`, description: "Test", tools: ["sandbox.exec"], policy: { network: "public" }, triggers: [hand] } }],
    ["agents.create (vaults)", "POST", "/api/agents", { agent: { name: `tresor-${tag}`, description: "Test", tools: ["sandbox.exec"], vaults: ["kunde"], triggers: [hand] } }],
    ["agents.create (MCP tool with a login)", "POST", "/api/agents", { agent: { name: `wissen-${tag}`, description: "Test", tools: ["mcp.fremd.suchen"], triggers: [hand] } }],
    ["mcp_servers.create", "POST", "/api/mcp-servers", { name: `m-${tag}`, url: mcpUrl }],
    ["libraries.create", "POST", "/api/libraries", { library: { name: `lib-${tag}`, kind: "notion", params: { token: "${vault:kunde/imap}", database: "0123456789abcdef0123456789abcdef" } } }],
    [
      "agents.dryrun (draft with network, vaults and an MCP tool with a login)",
      "POST",
      "/api/agents/basis/dryrun",
      { agent: { description: "Test", tools: ["sandbox.exec", "mcp.fremd.suchen"], policy: { network: "public" }, vaults: ["kunde"], triggers: [hand] }, text: "Bitte nachsehen." },
    ],
  ];
}

/** The start token's groundwork: a manual source, a vault with entries, a pinned MCP server that signs in with a key */
async function groundwork(rt: Runtime, app: FastifyInstance, fakeUrl: string): Promise<void> {
  assert.equal((await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).status, 200);
  assert.equal((await call(app, "POST", "/api/vaults", { name: "kunde" })).status, 200);
  assert.equal((await call(app, "PUT", "/api/credentials/kunde/imap", { type: "secret", value: "imap-passwort-0123456789" })).status, 200);
  await rt.vault!.createVault({ name: "anbindungen", by: "Test" });
  await rt.vault!.setCredential({ vault: "anbindungen", name: "fremd-key", type: "static_bearer", value: KEY, by: "Test" });
  const created = await call(app, "POST", "/api/mcp-servers", { name: "fremd", url: fakeUrl, auth: "bearer", bearer: "${vault:anbindungen/fremd-key}", timeout: 20 });
  assert.equal(created.status, 200, created.text);
  const tested = await call(app, "POST", "/api/mcp-servers/fremd/test");
  assert.equal(tested.json.ok, true, tested.text);
  assert.equal((await call(app, "POST", "/api/mcp-servers/fremd/pin", { hash: tested.json.live_hash })).status, 200);
  const basis = await call(app, "POST", "/api/agents", { agent: { name: "basis", description: "Test", tools: [], triggers: [{ id: "t", source: "hand", match: { unseen_only: false } }] } });
  assert.equal(basis.status, 200, basis.text);
}

test("Volle Rechte: die Regeln lesen den Scope; ältere oder unsinnige Scopes zählen als Standard", () => {
  assert.deepEqual(tokenScope(undefined), { rights: "standard" });
  assert.deepEqual(tokenScope({ rights: "full" }), { rights: "full" });
  assert.deepEqual(tokenScope({ rights: "admin" }), { rights: "standard" }, "an unknown value fails closed");
  assert.deepEqual(tokenScope("full"), { rights: "standard" });
  assert.deepEqual(tokenScope({ rights: ["full"] }), { rights: "standard" });
  const start = { caller: { kind: "start" as const } };
  const full = { caller: { kind: "client" as const, id: "1", name: "admin", scope: { rights: "full" as const } } };
  const standard = { caller: { kind: "client" as const, id: "2", name: "n8n", scope: { rights: "standard" as const } } };
  const older = { caller: { kind: "client" as const, id: "3", name: "alt" } };
  assert.equal(mayAdminister(start), true);
  assert.equal(mayAdminister(full), true);
  assert.equal(mayAdminister(standard), false);
  assert.equal(mayAdminister(older), false);
  assert.equal(actorText(start.caller), "Start-Token");
  assert.equal(actorText(full.caller), "Token „admin“ (volle Rechte)");
  assert.equal(actorText(standard.caller), "Token „n8n“");
  assert.deepEqual(tokenOrigin(full.caller), { kind: "client", name: "admin", rights: "full" });
  assert.deepEqual(tokenOrigin(standard.caller), { kind: "client", name: "n8n" }, "a standard token's record stays as before");
});

test("Volle Rechte über REST: was das Start-Token darf, außer Tokens verwalten und rekey; ein Standard-Token bekommt weiter 403", () =>
  withServer(async (rt, app) => {
    const fake = await startFakeMcp({ auth: { bearer: KEY }, tools: [{ name: "suchen", description: "Sucht.", annotations: { readOnlyHint: true } }] });
    try {
      await groundwork(rt, app, fake.url);
      const values: string[] = [];
      const said = await logged(async () => {
        // Only the start token makes them; the answer names the rights and warns
        const full = await call(app, "POST", "/api/tokens", { name: "admin", rights: "full" });
        assert.equal(full.status, 200, full.text);
        assert.deepEqual(full.json.scope, { rights: "full" });
        assert.match(String(full.json.hint), /full rights/);
        const standard = await call(app, "POST", "/api/tokens", { name: "n8n" });
        assert.deepEqual(standard.json.scope, { rights: "standard" });
        assert.doesNotMatch(String(standard.json.hint), /full rights/);
        assert.equal((await call(app, "POST", "/api/tokens", { name: "x", rights: "admin" })).status, 400, "only standard or full");
        const fullToken = String(full.json.token);
        const standardToken = String(standard.json.token);
        values.push(fullToken, standardToken);

        // The standard token: every sample refused as before, the text names both ways
        for (const [what, method, url, body] of samples("std", fake.url)) {
          const res = await call(app, method, url, body, standardToken);
          assert.equal(res.status, 403, `${what}: ${res.text}`);
          assert.equal(res.json.code, "forbidden", what);
          assert.match(String(res.json.error), /start token \(API_TOKEN\) or a token with full rights/, what);
        }
        const german = await call(app, "POST", "/api/providers", { provider: { name: "de", kind: "openai", base_url: "http://localhost:11434/v1" } }, standardToken, "de");
        assert.match(String(german.json.error), /Start-Token \(API_TOKEN\) oder ein Token mit vollen Rechten/);
        // Pinning and signing in at an MCP server too
        assert.equal((await call(app, "POST", "/api/mcp-servers/fremd/pin", {}, standardToken)).status, 403);

        // The full token: every sample allowed
        for (const [what, method, url, body] of samples("voll", fake.url)) {
          const res = await call(app, method, url, body, fullToken);
          assert.equal(res.status, 200, `${what}: ${res.text}`);
        }
        const tested = await call(app, "POST", "/api/mcp-servers/fremd/test", {}, fullToken);
        assert.equal((await call(app, "POST", "/api/mcp-servers/fremd/pin", { hash: tested.json.live_hash }, fullToken)).status, 200);

        // Never managing tokens: no spare that outlives its revocation, no other token cut off, no full one made
        for (const [what, method, url, body] of [
          ["tokens.create", "POST", "/api/tokens", { name: "ersatz" }],
          ["tokens.create (full)", "POST", "/api/tokens", { name: "ersatz", rights: "full" }],
          ["tokens.revoke", "DELETE", `/api/tokens/${String(standard.json.id)}`, undefined],
          ["tokens.revoke (itself)", "DELETE", `/api/tokens/${String(full.json.id)}`, undefined],
        ] as const) {
          const res = await call(app, method, url, body, fullToken);
          assert.equal(res.status, 403, `${what}: ${res.text}`);
          assert.match(String(res.json.error), /not a token with full rights either/, what);
        }
        // Nor rekey: setting a value is fine, sealing anew under another master key is not
        const rekey = await call(app, "PUT", "/api/credentials/kunde/imap", { type: "secret", value: "neu-0123456789abcdef", rekey: true }, fullToken, "de");
        assert.equal(rekey.status, 403, rekey.text);
        assert.match(String(rekey.json.error), /rekey/);
        assert.match(String(rekey.json.error), /auch kein Token mit vollen Rechten/);
        assert.equal((await call(app, "PUT", "/api/credentials/kunde/imap", { type: "secret", value: "neu-0123456789abcdef", rekey: true })).status, 200, "the start token may");
        assert.equal(((await call(app, "GET", "/api/tokens")).json.tokens as Json[]).length, 2, "no token was made by the full one");

        // The audit names the rights: versions, the vault, the log
        const versions = (await call(app, "GET", "/api/agents/netz-voll/versions")).json.versions as Json[];
        assert.deepEqual((versions[0]!.by as Json).token, { kind: "client", name: "admin", rights: "full" });
        assert.equal((await call(app, "PUT", "/api/agents/basis", { agent: { name: "basis", description: "Neu", tools: [], triggers: [{ id: "t", source: "hand", match: { unseen_only: false } }] } }, standardToken)).status, 200);
        const basis = (await call(app, "GET", "/api/agents/basis/versions")).json.versions as Json[];
        assert.deepEqual((basis[0]!.by as Json).token, { kind: "client", name: "n8n" });
        const entries = (await call(app, "GET", "/api/credentials")).json.credentials as Json[];
        assert.equal(entries.find((e) => e.name === "eintrag-voll")?.set_by, "Token „admin“ (volle Rechte)");
        const vaults = (await call(app, "GET", "/api/vaults")).json.vaults as Json[];
        assert.equal(vaults.find((v) => v.name === "v-voll")?.created_by, "Token „admin“ (volle Rechte)");

        // The list shows the rights; revoking works as before and ends the token at once
        const listed = (await call(app, "GET", "/api/tokens")).json.tokens as Json[];
        assert.deepEqual(
          listed.map((t) => [t.name, t.scope]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
          [
            ["admin", { rights: "full" }],
            ["n8n", { rights: "standard" }],
          ],
        );
        const preview = await call(app, "DELETE", `/api/tokens/${String(full.json.id)}`);
        const done = await call(app, "DELETE", `/api/tokens/${String(full.json.id)}?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
        assert.equal(done.json.done, true, done.text);
        assert.equal((await call(app, "POST", "/api/vaults", { name: "danach" }, fullToken)).status, 401);
        for (const value of [fullToken, standardToken, TOKEN]) assert.ok(!JSON.stringify(listed).includes(value));
      });
      assert.ok(said.includes("[tokens] Token „admin“ angelegt mit vollen Rechten (Start-Token)"), said.join("\n"));
      assert.ok(said.includes("[tokens] Token „n8n“ angelegt (Start-Token)"));
      assert.ok(said.includes("[tokens] Token „admin“ mit vollen Rechten widerrufen (Start-Token)"), said.join("\n"));
      assert.ok(said.some((l) => l === "[vault] kunde/eintrag-voll gesetzt durch Token „admin“ (volle Rechte)"), said.join("\n"));
      for (const value of [...values, TOKEN]) assert.ok(!said.join("\n").includes(value), "no token value in the log");
    } finally {
      await fake.close();
    }
  }, ENV));

test("Volle Rechte: ein Token von vor 0.8.6 ohne Scope, oder mit einem unsinnigen, zählt als Standard", () =>
  withServer(async (rt, app) => {
    const old = await rt.tokens!.create("alt");
    const odd = await rt.tokens!.create("komisch", { rights: "full" });
    const tokens = (rt.store as MongoStateStore).connection().db.collection<{ _id: unknown; name: string }>("api_tokens");
    await tokens.updateOne({ name: "alt" }, { $unset: { scope: "" } });
    await tokens.updateOne({ name: "komisch" }, { $set: { scope: { rights: "admin" } } });
    const listed = (await call(app, "GET", "/api/tokens")).json.tokens as Json[];
    assert.deepEqual(listed.find((t) => t.name === "alt")?.scope, { rights: "standard" });
    assert.deepEqual(listed.find((t) => t.name === "komisch")?.scope, { rights: "standard" });
    for (const token of [old.token, odd.token]) {
      assert.equal((await call(app, "POST", "/api/vaults", { name: "kunde" }, token)).status, 403);
      assert.equal((await call(app, "GET", "/api/agents", undefined, token)).status, 200, "still a working client token");
    }
  }, ENV));

test("Volle Rechte über MCP: ein Client-Token mit vollen Rechten schreibt dort, was sonst das Start-Token schreibt", () =>
  withServer(async (rt, app) => {
    const made = await rt.tokens!.create("claude-code", { rights: "full" });
    const plain = await rt.tokens!.create("n8n");
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const connect = async (token: string) => {
      const client = new Client({ name: "ergando-test", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      return client;
    };
    const full = await connect(made.token);
    const standard = await connect(plain.token);
    try {
      const provider = { provider: { name: "lokal", kind: "openai", base_url: "http://localhost:11434/v1" } };
      const refused = await standard.callTool({ name: "providers_create", arguments: provider });
      assert.equal(refused.isError, true);
      assert.match((refused.content as Array<{ text: string }>)[0]!.text, /or a token with full rights/);
      const allowed = await full.callTool({ name: "providers_create", arguments: provider });
      assert.notEqual(allowed.isError, true, JSON.stringify(allowed.content));
      const vault = await full.callTool({ name: "vaults_create", arguments: { name: "kunde" } });
      assert.notEqual(vault.isError, true, JSON.stringify(vault.content));
      const spare = await full.callTool({ name: "tokens_create", arguments: { name: "ersatz", rights: "full" } });
      assert.equal(spare.isError, true);
    } finally {
      await full.close();
      await standard.close();
    }
  }, ENV));
