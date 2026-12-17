// Tests for tenants at the doors: the admin token manages tenants and
// acts in none; a tenant's tokens see that tenant alone, paused it gets a clear
// error, deleted its data goes; public addresses /t/<tenant>/… find the tenant
// they name; and the isolation test: every operation of the catalog, called
// with tenant B's token on what tenant A has, reads, changes and deletes
// nothing of A. A new operation fails it until it has its probe here.

import { strict as assert } from "node:assert";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { OPERATIONS } from "../api/operations.js";
import { toolName, type Operation } from "../api/catalog.js";
import { AssistantStore } from "../assistant/store.js";
import { scopedDb } from "../core/tenant-db.js";
import { tenantKey } from "../core/tenant.js";
import { parseMasterKey, SecretBox, type Sealed } from "../core/secret-box.js";
import { seedRun } from "../testing/runs.js";
import { rawMail } from "../testing/fake-imap.js";
import { authFromMailverse } from "../triggers/sender-auth.js";
import { TOKEN } from "../testing/server.js";
import { ADMIN, withTenants, type TenantWorld } from "../testing/tenants.js";

type Json = Record<string, unknown>;

const MASTER = randomBytes(32).toString("base64");
const ENV = { ERGANDO_MASTER_KEY: MASTER, TRIGGER_WEBHOOK_ENABLED: "true", ERGANDO_WEBHOOK_ALLOW_LOCAL: "true", ERGANDO_MCP_ALLOW_LOCAL: "true" };

/** In every name of tenant alpha's, and the content its things hold: neither may reach tenant beta */
const A = "alphaonly";
const MARK = "Geheimnis-von-alpha-7f3a";

async function listen(app: FastifyInstance): Promise<string> {
  if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

async function mcpClient(base: string, token: string): Promise<Client> {
  const client = new Client({ name: "tenancy-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

test("Mandanten: das Admin-Token verwaltet Mandanten und handelt in keinem; ein Mandant sieht die Verwaltung nicht", () =>
  withTenants(
    ["alpha"],
    async ({ app, tenants, call }) => {
      const alpha = tenants["alpha"]!;
      const list = await call(ADMIN, "GET", "/api/tenants");
      assert.equal(list.status, 200, JSON.stringify(list.json));
      const ids = (list.json["tenants"] as Json[]).map((t) => t["id"]);
      assert.deepEqual(ids, ["default", "alpha"]);
      const listed = JSON.stringify(list.json);
      assert.ok(!listed.includes(alpha.start) && !listed.includes(alpha.webhook) && !listed.includes("hash"), "no token and no hash in the list, only a token's first characters");

      // The admin token acts in no tenant, at no door
      for (const [method, url] of [
        ["GET", "/api/agents"],
        ["GET", "/api/runs"],
        ["GET", "/api/triggers"],
        ["GET", "/api/stream"],
        ["POST", "/api/run"],
      ] as const) {
        const res = await call(ADMIN, method, url, method === "POST" ? {} : undefined);
        assert.equal(res.status, 403, `${method} ${url}: ${JSON.stringify(res.json)}`);
        assert.equal(res.json["code"], "tenant_only");
      }
      // And the tenants' tokens do not manage tenants
      for (const token of [TOKEN, alpha.start]) {
        const res = await call(token, "GET", "/api/tenants");
        assert.equal(res.status, 403);
        assert.equal(res.json["code"], "admin_only");
      }
      const meAdmin = await call(ADMIN, "GET", "/api/whoami");
      assert.deepEqual(meAdmin.json, { caller: { kind: "admin" }, tenant: null });
      const meAlpha = await call(alpha.start, "GET", "/api/whoami");
      assert.deepEqual(meAlpha.json["tenant"], { id: "alpha", name: "Tenant alpha" });
      const meDefault = await call(TOKEN, "GET", "/api/whoami", undefined, { "accept-language": "de" });
      assert.deepEqual(meDefault.json["tenant"], { id: "default", name: "Default" });

      // Names: reserved, taken, malformed; the default tenant is neither paused, nor renewed, nor deleted
      assert.equal((await call(ADMIN, "POST", "/api/tenants", { id: "admin", name: "x" })).json["code"], "tenant_reserved");
      assert.equal((await call(ADMIN, "POST", "/api/tenants", { id: "alpha", name: "x" })).status, 409);
      assert.equal((await call(ADMIN, "POST", "/api/tenants", { id: "Alpha_1", name: "x" })).status, 400);
      for (const [method, url] of [
        ["POST", "/api/tenants/default/pause"],
        ["POST", "/api/tenants/default/renew"],
        ["DELETE", "/api/tenants/default"],
      ] as const) {
        const res = await call(ADMIN, method, url, method === "POST" ? { start: true } : undefined);
        assert.equal(res.status, 409, `${method} ${url}`);
        assert.equal(res.json["code"], "tenant_default");
      }

      // Over MCP the same: the admin token's tools are the tenants' and who am I, a tenant's token has no tenants' tools
      const base = await listen(app);
      const admin = await mcpClient(base, ADMIN);
      try {
        const names = (await admin.listTools()).tools.map((t) => t.name).sort();
        assert.deepEqual(names, [...OPERATIONS.filter((o) => o.admin).map(toolName), "system_whoami"].sort());
        const res = await admin.callTool({ name: "tenants_list", arguments: {} });
        assert.ok(!res.isError);
        const resources = await admin.listResources();
        assert.ok(resources.resources.every((r) => r.uri.startsWith("ergando://handbook/")), "the admin token reads no run's artifacts");
      } finally {
        await admin.close();
      }
      const inAlpha = await mcpClient(base, alpha.start);
      try {
        const names = (await inAlpha.listTools()).tools.map((t) => t.name);
        assert.ok(!names.some((n) => n.startsWith("tenants_")));
        const refused = await inAlpha.callTool({ name: "tenants_list", arguments: {} });
        assert.equal(refused.isError, true);
      } finally {
        await inAlpha.close();
      }
    },
    ENV,
  ));

test("Mandanten: Start-Token nur einmal; pausiert heißt 403 tenant_paused, fortgesetzt geht es weiter; neue Tokens; Löschen in zwei Schritten nimmt alles mit", () =>
  withTenants(
    ["alpha", "beta"],
    async ({ host, dir, tenants, call }) => {
      const alpha = tenants["alpha"]!;
      assert.match(alpha.start, /^erg_alpha\./);
      const got = await call(ADMIN, "GET", "/api/tenants/alpha");
      assert.ok(!JSON.stringify(got.json).includes(alpha.start), "the start token is shown once, at creation; then only its first characters");

      assert.equal((await call(alpha.start, "POST", "/api/sources", { source: { name: "postfach", kind: "fake" } })).status, 200);
      const made = await call(alpha.start, "POST", "/api/agents", { agent: { name: "rechnungen", description: MARK, tools: ["notify.log"], triggers: [{ id: "alles", source: "postfach", match: {} }] } });
      assert.equal(made.status, 200, JSON.stringify(made.json));
      const client = await call(alpha.start, "POST", "/api/tokens", { name: "n8n" });
      const clientToken = String(client.json["token"]);
      assert.match(clientToken, /^erg_alpha\./, "a client token names its tenant");
      assert.equal((await call(clientToken, "GET", "/api/agents/rechnungen")).status, 200);
      // The default tenant and the other one do not see it
      assert.equal((await call(TOKEN, "GET", "/api/agents/rechnungen")).status, 404);
      assert.equal((await call(tenants["beta"]!.start, "GET", "/api/agents/rechnungen")).status, 404);
      // A token of one tenant at the address of another: unknown there
      assert.equal((await call(alpha.start, "GET", "/t/beta/api/agents")).json["code"], "tenant_unknown");
      assert.equal((await call(alpha.start, "GET", "/t/alpha/api/agents/rechnungen")).status, 200);

      // Paused: every token of the tenant gets 403 tenant_paused, the others go on
      const paused = await call(ADMIN, "POST", "/api/tenants/alpha/pause", { reason: "Rechnung offen" });
      assert.equal(paused.status, 200, JSON.stringify(paused.json));
      for (const token of [alpha.start, clientToken]) {
        const res = await call(token, "GET", "/api/agents");
        assert.equal(res.status, 403);
        assert.equal(res.json["code"], "tenant_paused");
      }
      assert.equal((await call(tenants["beta"]!.start, "GET", "/api/agents")).status, 200);
      const resumed = await call(ADMIN, "POST", "/api/tenants/alpha/resume");
      assert.equal(resumed.status, 200);
      assert.equal((await call(alpha.start, "GET", "/api/agents/rechnungen")).status, 200);

      // New start token: the old one stops, client tokens stay
      const renewed = await call(ADMIN, "POST", "/api/tenants/alpha/renew", { start: true });
      const fresh = String(renewed.json["start_token"]);
      assert.match(fresh, /^erg_alpha\./);
      assert.equal(renewed.json["webhook_token"], undefined);
      assert.equal((await call(alpha.start, "GET", "/api/agents")).status, 401);
      assert.equal((await call(fresh, "GET", "/api/agents")).status, 200);
      assert.equal((await call(clientToken, "GET", "/api/agents")).status, 200);

      // Usage for billing: runs per day, storage, sandboxes
      const usage = await call(ADMIN, "GET", "/api/tenants/alpha/usage?measure=true");
      assert.equal(usage.status, 200, JSON.stringify(usage.json));
      assert.ok(Number(usage.json["storage_bytes"]) > 0, JSON.stringify(usage.json));

      // Deleting: a preview, then everything goes
      const preview = await call(ADMIN, "DELETE", "/api/tenants/alpha");
      assert.equal(preview.json["done"], false);
      const done = await call(ADMIN, "DELETE", `/api/tenants/alpha?confirm_token=${encodeURIComponent(String(preview.json["confirm_token"]))}`);
      assert.equal(done.status, 200, JSON.stringify(done.json));
      assert.equal((await call(fresh, "GET", "/api/agents")).status, 401);
      assert.equal((await call(clientToken, "GET", "/api/agents")).status, 401);
      assert.equal((await call(ADMIN, "GET", "/api/tenants/alpha")).status, 404);
      const left = await host.installation.db.collection("agents").countDocuments({ tenant: "alpha" });
      assert.equal(left, 0);
      for (const name of await host.installation.db.listCollections({}, { nameOnly: true }).toArray()) {
        assert.equal(await host.installation.db.collection(name.name).countDocuments({ tenant: "alpha" }), 0, `${name.name}: nothing of alpha left`);
      }
      assert.equal(existsSync(join(dir, "tenants", "alpha")), false, "its files went too");
      // Its name is free again
      assert.equal((await call(ADMIN, "POST", "/api/tenants", { id: "alpha", name: "Neu" })).status, 200);
      assert.equal((await call(ADMIN, "GET", "/api/tenants/beta")).status, 200);
    },
    ENV,
  ));

test("Mandanten: öffentliche Adressen unter /t/<mandant>/ finden nur den genannten Mandanten", () =>
  withTenants(
    ["alpha", "beta"],
    async ({ host, tenants, call, app }) => {
      const alpha = tenants["alpha"]!;
      const beta = tenants["beta"]!;
      assert.equal((await call(alpha.start, "POST", "/api/sources", { source: { name: "shop", kind: "webhook" } })).status, 200);
      const post = (url: string, token: string) =>
        app.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, payload: { order: 1 } });
      // The tenant's own webhook token at its own address
      assert.equal((await post("/t/alpha/trigger/webhook/shop", alpha.webhook)).statusCode, 202);
      assert.equal((await post("/t/alpha/trigger/webhook/shop", beta.webhook)).statusCode, 401, "another tenant's webhook token");
      assert.equal((await post("/t/alpha/trigger/webhook/shop", alpha.start)).statusCode, 401, "the start token is no webhook token");
      assert.equal((await post("/t/beta/trigger/webhook/shop", beta.webhook)).statusCode, 404, "the other tenant has no such source");
      assert.notEqual((await post("/trigger/webhook/shop", alpha.webhook)).statusCode, 202, "the default tenant's address is another");
      const unknown = await post("/t/gamma/trigger/webhook/shop", alpha.webhook);
      assert.equal(unknown.statusCode, 404);
      assert.equal(unknown.json()["code"], "tenant_unknown");

      // Uploads: the address of uploads.create names the tenant; elsewhere the key is unknown
      const upload = await call(alpha.start, "POST", "/api/uploads", { filename: "a.txt" });
      const url = String(upload.json["url"]);
      assert.match(url, /^\/t\/alpha\/upload\//);
      const key = url.split("/").pop()!;
      const put = (path: string) => app.inject({ method: "PUT", url: path, headers: { "content-type": "application/octet-stream" }, payload: Buffer.from("hallo") });
      assert.equal((await put(`/t/beta/upload/${key}`)).statusCode, 404);
      assert.equal((await put(`/upload/${key}`)).statusCode, 404);
      assert.equal((await put(url)).statusCode, 200);

      // Approval and answer links: the key is looked up in the tenant the address names
      const rt = await host.runtime("alpha");
      assert.ok(!("refused" in rt));
      const runId = randomUUID();
      await seedRun(rt.store, { runId, skill: "x/y", agent: "x", trigger: "y", itemId: "i-1", mode: "agent", status: "running" });
      const view = scopedDb(host.installation.db, "alpha");
      const link = randomBytes(32).toString("base64url");
      const expires = new Date(Date.now() + 3_600_000);
      await view.collection("approval_links").insertOne({ _id: tokenHash(link) as never, run_id: runId, call_id: "c-1", decision: "approved", context: { tool: "mail.send" }, expires_at: expires, created_at: new Date().toISOString() });
      await view.collection("question_links").insertOne({ _id: tokenHash(link) as never, run_id: runId, call_id: "c-1", expires_at: expires, created_at: new Date().toISOString() });
      for (const kind of ["approve", "answer"]) {
        assert.equal((await app.inject({ method: "GET", url: `/t/beta/${kind}/${link}` })).statusCode, 404, `${kind}: another tenant`);
        assert.equal((await app.inject({ method: "GET", url: `/${kind}/${link}` })).statusCode, 404, `${kind}: the default tenant`);
        const own = await app.inject({ method: "GET", url: `/t/alpha/${kind}/${link}` });
        assert.notEqual(own.statusCode, 404, `${kind}: its own tenant knows the key (${own.statusCode})`);
      }

      // Over its storage, the tenant takes nothing in until it has room again
      assert.equal((await call(ADMIN, "PUT", "/api/tenants/alpha", { limits: { max_storage_bytes: 1 } })).status, 200);
      await host.measure("alpha");
      const full = await post("/t/alpha/trigger/webhook/shop", alpha.webhook);
      assert.equal(full.statusCode, 507);
      assert.equal(full.json()["code"], "tenant_storage_full");
      const another = await call(alpha.start, "POST", "/api/uploads", { filename: "b.txt" });
      assert.equal((await put(String(another.json["url"]))).statusCode, 507);
      assert.equal((await call(ADMIN, "PUT", "/api/tenants/alpha", { limits: { max_storage_bytes: null } })).status, 200);
      assert.equal((await post("/t/alpha/trigger/webhook/shop", alpha.webhook)).statusCode, 202);

      // Paused, the tenant takes nothing in and says why
      await call(ADMIN, "POST", "/api/tenants/alpha/pause", {});
      const held = await post("/t/alpha/trigger/webhook/shop", alpha.webhook);
      assert.equal(held.statusCode, 503);
      assert.equal(held.json()["code"], "tenant_paused");
      assert.equal((await app.inject({ method: "GET", url: `/t/alpha/approve/${link}` })).statusCode, 503);
    },
    ENV,
  ));

test("Mandanten: Tresorwerte mit dem Schlüssel des Mandanten versiegelt, die des Standard-Mandanten wie bisher; ${env:…} nur im Standard-Mandanten", () =>
  withTenants(
    ["alpha"],
    async ({ host, tenants, call }) => {
      const alpha = tenants["alpha"]!;
      for (const token of [TOKEN, alpha.start]) {
        assert.equal((await call(token, "POST", "/api/vaults", { name: "tresor" })).status, 200);
        const set = await call(token, "PUT", "/api/credentials/tresor/schluessel", { value: "wert-123456" });
        assert.equal(set.status, 200, JSON.stringify(set.json));
        assert.ok(!JSON.stringify(set.json).includes("wert-123456"));
      }
      const master = parseMasterKey(MASTER)!;
      const raw = host.installation.db.collection<{ sealed: Sealed }>("credentials");
      const inDefault = await raw.findOne({ tenant: "default", vault: "tresor" });
      const inAlpha = await raw.findOne({ tenant: "alpha", vault: "tresor" });
      const bound = "credential:tresor/schluessel";
      assert.equal(new SecretBox(master).open(inDefault!.sealed, bound), "wert-123456", "the default tenant's values: the master key as before");
      assert.throws(() => new SecretBox(master).open(inAlpha!.sealed, bound), "the master key alone does not open another tenant's values");
      assert.equal(new SecretBox(tenantKey(master, "alpha")).open(inAlpha!.sealed, bound), "wert-123456");

      // The installation's environment is the default tenant's: another one names its secrets in its vault
      const provider = { name: "eigen", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:LLM_API_KEY}" };
      const refused = await call(alpha.start, "POST", "/api/providers", { provider });
      assert.equal(refused.status, 403);
      assert.equal(refused.json["code"], "tenant_env_ref");
      assert.equal((await call(alpha.start, "POST", "/api/providers", { provider: { ...provider, api_key: "${vault:tresor/schluessel}" } })).status, 200);
      assert.equal((await call(TOKEN, "POST", "/api/providers", { provider })).status, 200, "the default tenant as before");
    },
    ENV,
  ));

test("Mandanten: Mail an <quelle>@<mandant>.<domain> geht in die Quelle dieses Mandanten; eine eigene Domain der Quelle zählt dort nicht", () =>
  withTenants(
    ["alpha", "beta"],
    async ({ host, tenants, call }) => {
      for (const token of [TOKEN, tenants["alpha"]!.start]) {
        // alpha's source names the default tenant's domain: it gets its own anyway
        const res = await call(token, "POST", "/api/sources", { source: { name: "eingang", kind: "smtp", params: { domain: "mail.example.org" } } });
        assert.equal(res.status, 200, JSON.stringify(res.json));
      }
      const got = await call(tenants["alpha"]!.start, "GET", "/api/sources/eingang");
      assert.match(JSON.stringify(got.json), /eingang@alpha\.mail\.example\.org/);
      const alpha = await host.runtime("alpha");
      assert.ok(!("refused" in alpha));
      await alpha.triggers.refresh();
      await host.main.triggers.refresh();
      assert.deepEqual(host.inboundTargets("eingang@mail.example.org"), ["eingang"]);
      assert.deepEqual(host.inboundTargets("Eingang@Alpha.Mail.Example.org"), ["alpha:eingang"]);
      assert.deepEqual(host.inboundTargets("eingang@beta.mail.example.org"), [], "beta has no such source");
      assert.deepEqual(host.inboundTargets("eingang@gamma.mail.example.org"), [], "no tenant gamma: nobody's");

      const receipt = await host.routeMail({
        targets: [{ source: "alpha:eingang", recipients: ["eingang@alpha.mail.example.org"] }],
        raw: rawMail("m-1@lieferant.example", "Rechnung 7"),
        transport: "mailverse",
        envelope: { mailFrom: "lieferant@example.de" },
        auth: authFromMailverse({ spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" }),
        authAuthor: "lieferant@example.de",
      });
      assert.deepEqual(receipt.items.map((i) => i.source), ["alpha:eingang"]);
      const id = receipt.items[0]!.id;
      assert.ok(await alpha.inbox?.get(id), "in alpha's inbox");
      assert.equal(await host.main.inbox?.get(id), undefined, "not in the default tenant's");

      // Paused, alpha takes no mail: the sender is told to try later
      await call(ADMIN, "POST", "/api/tenants/alpha/pause", {});
      assert.throws(() => host.inboundTargets("eingang@alpha.mail.example.org"), /pausiert/);
    },
    { ...ENV, ERGANDO_INBOUND_DOMAIN: "mail.example.org" },
  ));

test("Mandanten: OAuth über einen Autorisierungsserver; das Start-Token bei der Zustimmung wählt den Mandanten, seine Tokens gelten nur dort", () =>
  withTenants(
    ["alpha"],
    async ({ host, app, tenants, call }) => {
      const base = await listen(app);
      (host.config as { publicUrl: string }).publicUrl = base;
      const redirect = "http://127.0.0.1:4711/callback";
      const reg = await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Mandanten-Test", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none" }),
      });
      assert.equal(reg.status, 201);
      const clientId = String(((await reg.json()) as Json)["client_id"]);
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const params = { response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "s-1", scope: "ergando", resource: `${base}/mcp` };
      const page = await fetch(`${base}/oauth/authorize?${new URLSearchParams(params).toString()}`);
      const html = await page.text();
      assert.equal(page.status, 200, html);
      const key = /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "";
      const decided = await fetch(`${base}/oauth/authorize`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ request: key, decision: "allow", start_token: tenants["alpha"]!.start }).toString(),
      });
      assert.equal(decided.status, 303);
      const code = new URL(decided.headers.get("location") ?? "").searchParams.get("code") ?? "";
      assert.match(code, /^alpha\./, "the code names its tenant");
      const exchanged = await fetch(`${base}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource: `${base}/mcp` }),
      });
      const tokens = (await exchanged.json()) as Json;
      assert.equal(exchanged.status, 200, JSON.stringify(tokens));
      const access = String(tokens["access_token"]);
      assert.match(access, /^erg_oat_alpha\./);
      assert.match(String(tokens["refresh_token"]), /^erg_ort_alpha\./);

      const client = await mcpClient(base, access);
      try {
        const me = await client.callTool({ name: "system_whoami", arguments: {} });
        const text = (me.content as Array<{ text: string }>)[0]?.text ?? "{}";
        assert.equal(((JSON.parse(text) as Json)["tenant"] as Json)["id"], "alpha");
      } finally {
        await client.close();
      }
      // Its grant is alpha's, not the default tenant's
      const own = await call(tenants["alpha"]!.start, "GET", "/api/tokens");
      assert.equal((own.json["tokens"] as Json[]).filter((t) => t["kind"] === "oauth").length, 1);
      const theirs = await call(TOKEN, "GET", "/api/tokens");
      assert.equal((theirs.json["tokens"] as Json[]).filter((t) => t["kind"] === "oauth").length, 0);
      // Refreshing stays in the tenant
      const refreshed = await fetch(`${base}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: String(tokens["refresh_token"]), client_id: clientId }) });
      const again = (await refreshed.json()) as Json;
      assert.equal(refreshed.status, 200, JSON.stringify(again));
      assert.match(String(again["access_token"]), /^erg_oat_alpha\./);
      // Paused, the tenant's OAuth tokens are refused like its others
      await call(ADMIN, "POST", "/api/tenants/alpha/pause", {});
      const held = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${String(again["access_token"])}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
      });
      assert.equal(held.status, 403);
      assert.equal(((await held.json()) as Json)["code"], "tenant_paused");
    },
    { ...ENV, ERGANDO_PUBLIC_URL: "http://127.0.0.1:1" },
  ));

// ---------- The isolation test ----------

/** What tenant alpha has: one of every kind, made with its start token or written into its store */
interface Seeded {
  runId: string;
  tokenId: string;
  webhookId: string;
  conversationId: string;
  scheduleId: string;
  /** What must never show up for beta */
  secrets: string[];
}

async function seedAlpha(w: TenantWorld): Promise<Seeded> {
  const sa = w.tenants["alpha"]!.start;
  const ok = async (method: "POST" | "PUT", url: string, body: Json): Promise<Json> => {
    const res = await w.call(sa, method, url, body);
    assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.json)}`);
    return res.json;
  };
  await ok("POST", "/api/sources", { source: { name: `${A}-postfach`, kind: "fake" } });
  await ok("POST", "/api/sources", { source: { name: `${A}-hook`, kind: "webhook" } });
  await ok("POST", "/api/agents", { agent: { name: `${A}-agent`, description: MARK, tools: ["notify.log"], triggers: [{ id: "alles", source: `${A}-postfach`, match: {} }] } });
  await ok("POST", "/api/vaults", { name: `${A}-tresor`, description: MARK });
  await ok("PUT", `/api/credentials/${A}-tresor/${A}-geheimnis`, { value: `wert-${MARK}`, description: MARK });
  await ok("PUT", `/api/memory/stores/${A}-speicher`, { description: MARK });
  await ok("PUT", `/api/memory/file/${A}-speicher`, { path: "notizen/a.md", content: MARK });
  await ok("POST", "/api/skills", { files: { "SKILL.md": `---\nname: ${A}-skill\ndescription: ${MARK}\n---\n# ${MARK}\n` } });
  await ok("POST", "/api/providers", { provider: { name: `${A}-anbindung`, kind: "openai", base_url: "http://localhost:11434/v1", models: { "llama-test": { effort: ["low"] } } } });
  const hook = await ok("POST", "/api/webhooks", { url: "http://127.0.0.1:9/hook", events: ["run.finished"], description: MARK });
  const token = await ok("POST", "/api/tokens", { name: `${A}-token` });
  await ok("POST", "/api/mcp-servers", { name: `${A}-mcp`, url: "http://127.0.0.1:9/mcp", description: MARK });
  await ok("POST", "/api/libraries", { library: { name: `${A}-bibliothek`, kind: "notion", params: { token: `\${vault:${A}-tresor/${A}-geheimnis}`, database: "0123456789abcdef0123456789abcdef" } } });
  await ok("POST", "/api/groups", { id: `${A}-gruppe`, name: MARK });

  // What only runs make: a run with its artifact, an escalation, a schedule, a conversation with the assistant
  const rt = await w.host.runtime("alpha");
  assert.ok(!("refused" in rt));
  const runId = randomUUID();
  await seedRun(rt.store, { runId, skill: `${A}-agent/alles`, agent: `${A}-agent`, trigger: "alles", itemId: `item-${MARK}`, subject: MARK, mode: "agent", status: "running" });
  await rt.artifacts!.save(runId, [{ path: "bericht.txt", content: Buffer.from(MARK) }]);
  await rt.store.insertEscalation(`${A}-agent/alles`, "m-1", MARK, MARK);
  const scheduleId = "0193b3f0-0000-7000-8000-000000000001";
  await scopedDb(w.host.installation.db, "alpha")
    .collection("schedules")
    .insertOne({ _id: scheduleId as never, agent: `${A}-agent`, trigger: "alles", run_id: runId, call_id: "tu_1", kind: "at", at: new Date(Date.now() + 86_400_000).toISOString(), tz: "Europe/Berlin", task: MARK, offset_min: 0, next_at: new Date(Date.now() + 86_400_000).toISOString(), ends_at: new Date(Date.now() + 30 * 86_400_000).toISOString(), created_at: new Date().toISOString(), run_no: 1, runs: 0, messages: 0, skipped: 0, state: "active" });
  const conversation = await new AssistantStore(scopedDb(w.host.installation.db, "alpha")).create("start", new Date(), new Date());
  assert.ok(conversation);
  await scopedDb(w.host.installation.db, "alpha").collection("assistant_conversations").updateOne({ _id: conversation._id as never }, { $set: { title: MARK } });
  const tokenId = String(token["id"]);
  const webhookId = String((hook["webhook"] as Json)["id"]);
  return { runId, tokenId, webhookId, conversationId: conversation._id, scheduleId, secrets: [MARK, A, runId, tokenId, webhookId, conversation._id, scheduleId] };
}

/** One call of an operation over REST, the input placed as the route takes it */
async function callOp(w: TenantWorld, token: string, o: Operation, input: Json): Promise<{ status: number; json: Json }> {
  let path = o.path;
  const rest: Json = { ...input };
  for (const m of o.path.matchAll(/:([a-z_]+)/g)) {
    const key = m[1]!;
    path = path.replace(`:${key}`, encodeURIComponent(String(rest[key])));
    delete rest[key];
  }
  if (o.method === "GET" || o.method === "DELETE") {
    const query = new URLSearchParams(Object.entries(rest).map(([k, v]): [string, string] => [k, String(v)])).toString();
    return w.call(token, o.method, query ? `${path}?${query}` : path);
  }
  return w.call(token, o.method, path, rest);
}

/**
 * How beta probes each operation on alpha's things. `missing`: alpha's thing is unknown to beta (404); `list`: beta's
 * own view, without a trace of alpha; `own`: beta acts in its own space (whatever comes of it, alpha stays as it was).
 */
type Kind = "missing" | "list" | "own";
interface Probe {
  kind: Kind;
  input: (s: Seeded) => Json;
}

const AG = `${A}-agent`;
const PROBES: Record<string, Probe> = {
  "agents.list": { kind: "list", input: () => ({}) },
  "agents.get": { kind: "missing", input: () => ({ name: AG }) },
  "agents.create": { kind: "own", input: () => ({ agent: { name: AG, description: "beta", tools: ["notify.log"], triggers: [] } }) },
  "agents.update": { kind: "own", input: () => ({ name: AG, agent: { name: AG, description: "beta", tools: ["notify.log"], triggers: [] } }) },
  "agents.validate": { kind: "own", input: () => ({ agent: { name: AG, description: "beta", tools: ["notify.log"], triggers: [{ id: "t", source: `${A}-postfach`, match: {} }] } }) },
  "agents.versions": { kind: "missing", input: () => ({ name: AG }) },
  "agents.month": { kind: "missing", input: () => ({ name: AG }) },
  "agents.enable": { kind: "missing", input: () => ({ name: AG }) },
  "agents.disable": { kind: "missing", input: () => ({ name: AG }) },
  "agents.backfill": { kind: "missing", input: () => ({ name: AG, since: "2026-01-01T00:00:00Z" }) },
  "agents.pause": { kind: "missing", input: () => ({ name: AG, reason: "beta" }) },
  "agents.delete": { kind: "missing", input: () => ({ name: AG }) },
  "agents.restore": { kind: "missing", input: () => ({ name: AG, version: 1 }) },
  "agents.dryrun": { kind: "missing", input: () => ({ name: AG }) },
  "agents.run": { kind: "missing", input: () => ({ name: AG }) },
  "agents.copy": { kind: "missing", input: () => ({ name: AG, new_name: "beta-kopie" }) },
  "groups.list": { kind: "list", input: () => ({}) },
  "groups.create": { kind: "own", input: () => ({ id: `${A}-gruppe`, name: "beta" }) },
  "groups.rename": { kind: "missing", input: () => ({ id: `${A}-gruppe`, name: "beta" }) },
  "groups.delete": { kind: "missing", input: () => ({ id: `${A}-gruppe` }) },
  "groups.move": { kind: "missing", input: () => ({ id: "default", kind: "agent", name: AG }) },
  "uploads.create": { kind: "own", input: () => ({ filename: "b.txt" }) },
  "sources.list": { kind: "list", input: () => ({}) },
  "sources.get": { kind: "missing", input: () => ({ name: `${A}-postfach` }) },
  "sources.items": { kind: "missing", input: () => ({ name: `${A}-postfach` }) },
  "sources.create": { kind: "own", input: () => ({ source: { name: `${A}-postfach`, kind: "fake" } }) },
  "sources.update": { kind: "own", input: () => ({ name: `${A}-hook`, source: { name: `${A}-hook`, kind: "fake" } }) },
  "sources.delete": { kind: "missing", input: () => ({ name: `${A}-hook` }) },
  "sources.test": { kind: "missing", input: () => ({ name: `${A}-postfach` }) },
  "sources.backfill": { kind: "missing", input: () => ({ name: `${A}-postfach`, since: "2026-01-01T00:00:00Z" }) },
  "vaults.list": { kind: "list", input: () => ({}) },
  "vaults.create": { kind: "own", input: () => ({ name: `${A}-tresor` }) },
  "vaults.archive": { kind: "missing", input: () => ({ name: `${A}-tresor` }) },
  "credentials.list": { kind: "list", input: () => ({}) },
  "credentials.set": { kind: "own", input: () => ({ vault: `${A}-tresor`, name: `${A}-geheimnis`, value: "beta-wert" }) },
  "credentials.archive": { kind: "missing", input: () => ({ vault: `${A}-tresor`, name: `${A}-geheimnis` }) },
  "memory.stores": { kind: "list", input: () => ({}) },
  "memory.define": { kind: "own", input: () => ({ name: `${A}-speicher`, description: "beta" }) },
  "memory.list": { kind: "missing", input: () => ({ store: `${A}-speicher` }) },
  "memory.read": { kind: "missing", input: () => ({ store: `${A}-speicher`, path: "notizen/a.md" }) },
  "memory.write": { kind: "own", input: () => ({ store: `${A}-speicher`, path: "notizen/a.md", content: "beta" }) },
  "memory.delete": { kind: "missing", input: () => ({ store: `${A}-speicher`, path: "notizen/a.md", version: 1 }) },
  "memory.conflicts": { kind: "missing", input: () => ({ store: `${A}-speicher` }) },
  "memory.resolve": { kind: "missing", input: () => ({ store: `${A}-speicher`, id: randomUUID(), take: false }) },
  "memory.history": { kind: "missing", input: () => ({ store: `${A}-speicher`, path: "notizen/a.md" }) },
  "memory.revert": { kind: "missing", input: () => ({ store: `${A}-speicher`, path: "notizen/a.md", version: 1, expected_version: 1 }) },
  "memory.redact": { kind: "missing", input: () => ({ store: `${A}-speicher`, path: "notizen/a.md", version: 1, reason: "beta" }) },
  "memory.compact": { kind: "missing", input: () => ({ store: `${A}-speicher` }) },
  "skills.list": { kind: "list", input: () => ({}) },
  "skills.get": { kind: "missing", input: () => ({ name: `${A}-skill` }) },
  "skills.file": { kind: "missing", input: () => ({ name: `${A}-skill`, path: "SKILL.md" }) },
  "skills.download": { kind: "missing", input: () => ({ name: `${A}-skill` }) },
  "skills.upload": { kind: "own", input: () => ({ files: { "SKILL.md": `---\nname: ${A}-skill\ndescription: beta\n---\n# beta\n` } }) },
  "skills.validate": { kind: "own", input: () => ({ files: { "SKILL.md": `---\nname: ${A}-skill\ndescription: beta\n---\n# beta\n` } }) },
  "skills.versions": { kind: "missing", input: () => ({ name: `${A}-skill` }) },
  "skills.delete": { kind: "missing", input: () => ({ name: `${A}-skill` }) },
  "libraries.list": { kind: "list", input: () => ({}) },
  "libraries.get": { kind: "missing", input: () => ({ name: `${A}-bibliothek` }) },
  "libraries.create": { kind: "own", input: () => ({ library: { name: `${A}-bibliothek`, kind: "notion", params: { token: `\${vault:${A}-tresor/${A}-geheimnis}`, database: "0123456789abcdef0123456789abcdef" } } }) },
  "libraries.update": { kind: "own", input: () => ({ name: `${A}-bibliothek`, library: { kind: "notion", params: { token: `\${vault:${A}-tresor/${A}-geheimnis}`, database: "0123456789abcdef0123456789abcdef" } } }) },
  "libraries.delete": { kind: "missing", input: () => ({ name: `${A}-bibliothek` }) },
  "libraries.sync": { kind: "missing", input: () => ({ name: `${A}-bibliothek` }) },
  "providers.list": { kind: "list", input: () => ({}) },
  "providers.get": { kind: "missing", input: () => ({ name: `${A}-anbindung` }) },
  "providers.create": { kind: "own", input: () => ({ provider: { name: `${A}-anbindung`, kind: "openai", base_url: "http://localhost:11434/v1" } }) },
  "providers.update": { kind: "own", input: () => ({ name: `${A}-anbindung`, provider: { kind: "openai", base_url: "http://localhost:11434/v1" } }) },
  "providers.delete": { kind: "missing", input: () => ({ name: `${A}-anbindung` }) },
  // Both answer that beta has no such connection (200 with ok: false, 502 unavailable), as for any name it lacks
  "providers.test": { kind: "own", input: () => ({ name: `${A}-anbindung` }) },
  "models.list": { kind: "own", input: () => ({ provider: `${A}-anbindung` }) },
  "tools.list": { kind: "list", input: () => ({}) },
  "triggers.kinds": { kind: "list", input: () => ({}) },
  "runs.list": { kind: "list", input: () => ({}) },
  "runs.summary": { kind: "list", input: () => ({}) },
  "runs.retry": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.cancel": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.message": { kind: "missing", input: (s) => ({ id: s.runId, text: "beta" }) },
  "runs.waits": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.wake": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.extend": { kind: "missing", input: (s) => ({ id: s.runId, by: "1h" }) },
  // A signal waits for a run of the agent that has not begun yet: beta's own, for its own agent of that name
  "runs.signal": { kind: "own", input: () => ({ agent: AG, key: "k" }) },
  "runs.approve": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.deny": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.answer": { kind: "missing", input: (s) => ({ id: s.runId, answer: "beta" }) },
  "runs.get": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.events": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.export": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.artifacts": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "escalations.list": { kind: "list", input: () => ({ all: true }) },
  "escalations.resolve": { kind: "missing", input: () => ({ id: 1 }) },
  "system.metrics": { kind: "list", input: () => ({}) },
  "system.graph": { kind: "list", input: () => ({}) },
  "system.stats": { kind: "list", input: () => ({}) },
  "system.whoami": { kind: "list", input: () => ({}) },
  "tokens.list": { kind: "list", input: () => ({}) },
  "tokens.create": { kind: "own", input: () => ({ name: `${A}-token` }) },
  "tokens.revoke": { kind: "missing", input: (s) => ({ id: s.tokenId }) },
  "webhooks.list": { kind: "list", input: () => ({}) },
  "webhooks.create": { kind: "own", input: () => ({ url: "http://127.0.0.1:9/beta", events: ["run.failed"] }) },
  "webhooks.update": { kind: "missing", input: (s) => ({ id: s.webhookId, description: "beta" }) },
  "webhooks.delete": { kind: "missing", input: (s) => ({ id: s.webhookId }) },
  "webhooks.test": { kind: "missing", input: (s) => ({ id: s.webhookId }) },
  "webhooks.deliveries": { kind: "list", input: (s) => ({ webhook: s.webhookId }) },
  // No sandbox provider here: the sandboxes' own test covers the tenant's prefix (src/sandbox/tenant.test.ts)
  "sandboxes.list": { kind: "list", input: () => ({ agent: AG }) },
  "sandboxes.get": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  "sandboxes.stop": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  "sandboxes.delete": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  "sandboxes.files": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  "sandboxes.reset": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  // The installation's runners: another tenant reads those it may use and changes none (403 installation_scope)
  "runners.list": { kind: "list", input: () => ({}) },
  "runners.get": { kind: "own", input: () => ({ name: "default" }) },
  "runners.create": { kind: "own", input: () => ({ name: `${A}-runner`, url: "https://runner.example.org", token: "${vault:anbindungen/beta}" }) },
  "runners.update": { kind: "own", input: () => ({ name: "default", description: "beta" }) },
  "runners.delete": { kind: "own", input: () => ({ name: "default" }) },
  "runners.test": { kind: "own", input: () => ({ name: "default" }) },
  "handbook.list": { kind: "list", input: () => ({}) },
  "handbook.search": { kind: "list", input: () => ({ query: "agent" }) },
  "handbook.get": { kind: "list", input: () => ({ chapter: "start" }) },
  "schedules.list": { kind: "list", input: () => ({}) },
  "schedules.get": { kind: "missing", input: (s) => ({ id: s.scheduleId }) },
  "schedules.cancel": { kind: "missing", input: (s) => ({ id: s.scheduleId }) },
  "mcp_servers.list": { kind: "list", input: () => ({}) },
  "mcp_servers.get": { kind: "missing", input: () => ({ name: `${A}-mcp` }) },
  "mcp_servers.create": { kind: "own", input: () => ({ name: `${A}-mcp`, url: "http://127.0.0.1:9/beta" }) },
  "mcp_servers.update": { kind: "missing", input: () => ({ name: `${A}-mcp`, description: "beta" }) },
  "mcp_servers.delete": { kind: "missing", input: () => ({ name: `${A}-mcp` }) },
  "mcp_servers.test": { kind: "missing", input: () => ({ name: `${A}-mcp` }) },
  "mcp_servers.pin": { kind: "missing", input: () => ({ name: `${A}-mcp` }) },
  "mcp_servers.login": { kind: "missing", input: () => ({ name: `${A}-mcp` }) },
  "assistant.status": { kind: "list", input: () => ({}) },
  "assistant.ask": { kind: "own", input: () => ({ message: "Was hat alpha?" }) },
  "assistant.conversation": { kind: "missing", input: (s) => ({ id: s.conversationId }) },
  "assistant.filter": { kind: "own", input: () => ({ place: "runs", sentence: "alle" }) },
};

/** Alpha as its own token sees it: compared before and after beta's probes */
async function snapshot(w: TenantWorld, s: Seeded): Promise<string> {
  const sa = w.tenants["alpha"]!.start;
  const urls = [
    `/api/agents/${AG}`,
    "/api/agents",
    "/api/sources",
    "/api/vaults",
    "/api/credentials",
    "/api/memory/stores",
    `/api/memory/files/${A}-speicher`,
    `/api/memory/file/${A}-speicher?path=notizen/a.md`,
    "/api/skills",
    `/api/skills/${A}-skill`,
    "/api/libraries",
    "/api/providers",
    `/api/runs/${s.runId}`,
    `/api/runs/${s.runId}/artifacts`,
    "/api/escalations?all=true",
    "/api/tokens",
    "/api/webhooks",
    "/api/mcp-servers",
    `/api/schedules/${s.scheduleId}`,
    `/api/assistant/conversations/${s.conversationId}`,
    "/api/groups",
  ];
  const out: Json = {};
  for (const url of urls) {
    const res = await w.call(sa, "GET", url);
    assert.equal(res.status, 200, `alpha ${url}: ${JSON.stringify(res.json)}`);
    out[url] = res.json;
  }
  // What changes by itself between two looks: the time of the answer, a token's last use (alpha's own calls)
  return JSON.stringify(out, (key, value: unknown) => (["now", "last_used_at", "generated_at", "server_time", "scheduler"].includes(key) ? undefined : value));
}

test("Mandanten-Isolation: jede Operation des Katalogs, mit dem Token von B auf das, was A hat, liest, ändert und löscht nichts von A", () =>
  withTenants(
    ["alpha", "beta"],
    async (w) => {
      // Every operation a tenant's token may call has its probe: a new one fails here until it has one
      const missing = OPERATIONS.filter((o) => !o.admin && !(o.name in PROBES)).map((o) => o.name);
      assert.deepEqual(missing, [], "operations without a probe of the isolation test");
      const stale = Object.keys(PROBES).filter((name) => !OPERATIONS.some((o) => o.name === name));
      assert.deepEqual(stale, []);

      const seeded = await seedAlpha(w);
      const before = await snapshot(w, seeded);
      const sb = w.tenants["beta"]!.start;
      const leaks = (json: Json, secrets: readonly string[]): string[] => secrets.filter((s) => JSON.stringify(json).includes(s));

      // Over MCP the same tools, the same answers; the artifacts as resources neither
      const base = await listen(w.app);
      const client = await mcpClient(base, sb);
      try {
        const got = await client.callTool({ name: "agents_get", arguments: { name: AG } });
        assert.equal(got.isError, true);
        const resources = await client.listResources();
        assert.ok(!JSON.stringify(resources).includes(seeded.runId), "beta's resources name no run of alpha's");
        await assert.rejects(client.readResource({ uri: `ergando://runs/${seeded.runId}/artifacts/bericht.txt` }));
      } finally {
        await client.close();
      }
      const own = await mcpClient(base, w.tenants["alpha"]!.start);
      try {
        const read = await own.readResource({ uri: `ergando://runs/${seeded.runId}/artifacts/bericht.txt` });
        assert.match(JSON.stringify(read), new RegExp(MARK), "alpha reads its own artifact");
      } finally {
        await own.close();
      }

      // The routes beside the catalog: a run's stream and artifact file, the triggers
      assert.equal((await w.call(sb, "GET", `/api/runs/${seeded.runId}/stream`)).status, 404);
      assert.equal((await w.call(sb, "GET", `/api/runs/${seeded.runId}/artifacts/file?path=bericht.txt`)).status, 404);
      const triggers = await w.call(sb, "GET", "/api/triggers");
      assert.equal(triggers.status, 200);
      assert.deepEqual(leaks(triggers.json, seeded.secrets), []);

      // The live stream: beta's never carries alpha's runs, while alpha's own does
      const stream = async (token: string): Promise<{ text: () => string; close: () => void }> => {
        const ac = new AbortController();
        const res = await fetch(`${base}/api/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
        assert.equal(res.status, 200);
        let text = "";
        const reader = res.body!.getReader();
        void (async () => {
          const decoder = new TextDecoder();
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              text += decoder.decode(value, { stream: true });
            }
          } catch {
            // aborted
          }
        })();
        return { text: () => text, close: () => ac.abort() };
      };
      const alphaStream = await stream(w.tenants["alpha"]!.start);
      const betaStream = await stream(sb);
      try {
        const cancelled = await w.call(w.tenants["alpha"]!.start, "POST", `/api/runs/${seeded.runId}/cancel`, { reason: "Ende" });
        assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
        const until = Date.now() + 10_000;
        while (!alphaStream.text().includes(seeded.runId) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
        assert.ok(alphaStream.text().includes(seeded.runId), "alpha's stream tells of its run");
        await new Promise((r) => setTimeout(r, 300));
        assert.ok(betaStream.text().includes("event: hello"), "beta's stream is open");
        assert.deepEqual(leaks({ text: betaStream.text() }, seeded.secrets), [], "beta's stream tells nothing of alpha's");
      } finally {
        alphaStream.close();
        betaStream.close();
      }

      // Reads first, then what changes alpha's things, last what makes beta's own: a write of beta's may make a thing of
      // its own under alpha's name, which later probes would find
      const rank = (o: Operation): number => (PROBES[o.name]!.kind === "own" ? 2 : o.effect === "read" ? 0 : 1);
      const ordered = [...OPERATIONS.filter((o) => !o.admin)].sort((a, b) => rank(a) - rank(b));
      const wrong: string[] = [];
      for (const o of ordered) {
        const probe = PROBES[o.name]!;
        const res = await callOp(w, sb, o, probe.input(seeded));
        // Neither its content nor (in beta's own lists) its names or ids
        const found = leaks(res.json, probe.kind === "list" && o.effect === "read" ? seeded.secrets : [MARK]);
        if (found.length > 0) wrong.push(`${o.name}: shows ${found.join(", ")} (${res.status})`);
        if (probe.kind === "missing" && res.status !== 404) wrong.push(`${o.name}: ${res.status} instead of 404 ${JSON.stringify(res.json).slice(0, 200)}`);
      }
      assert.deepEqual(wrong, []);

      // Alpha as before (the run it cancelled itself aside)
      const after = await snapshot(w, seeded);
      const normalize = (s: string) => s.replace(/"status":"(running|cancelled)"/g, '"status":"*"');
      assert.equal(normalize(after).length > 0, true);
      assert.deepEqual(JSON.parse(after)[`/api/agents/${AG}`], JSON.parse(before)[`/api/agents/${AG}`]);
      for (const url of Object.keys(JSON.parse(before) as Json).filter((u) => !u.startsWith("/api/runs/"))) {
        assert.deepEqual((JSON.parse(after) as Json)[url], (JSON.parse(before) as Json)[url], `alpha's ${url} as before`);
      }
    },
    ENV,
  ));
