// The operations of the network allowlist and environment_variable entries
// over REST, MCP and the remote CLI: credentials.set takes the kind
// with secret_name, allowed_hosts and injection_location (start token only),
// credentials.list shows the fields and the placeholder and never the value,
// the placeholder stays when the value changes, the rules for names and hosts
// answer in the caller's language; such an entry never resolves as
// ${vault:…}; only the start token gives an agent or trigger allowlist or
// public or binds vaults; agents.validate says what will not work as meant.

import { strict as assert } from "node:assert";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { PLACEHOLDER_RE } from "./names.js";
import { dispatch } from "../remote/dispatch.js";
import type { Prompts } from "../remote/io.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { Runtime } from "../engine/runtime.js";

const KEY = randomBytes(32).toString("base64");
const VALUE = `ntn_${randomBytes(18).toString("hex")}`;
const VALUE_2 = `ntn_${randomBytes(18).toString("hex")}`;

type Method = "GET" | "POST" | "PUT" | "DELETE";
const inject = (app: FastifyInstance, method: Method, url: string, payload?: unknown, token = TOKEN, lang = "de") =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": lang }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });

interface Row {
  name: string;
  type: string;
  set: boolean;
  secret_name?: string;
  placeholder?: string;
  allowed_hosts?: string[];
  injection_location?: { header: boolean; body: boolean };
  used_in?: string[];
}

async function databaseText(rt: Runtime): Promise<string> {
  const { db } = (rt.store as MongoStateStore).connection();
  const parts: string[] = [];
  for (const c of await db.listCollections().toArray()) {
    if (c.type === "view") continue;
    for (const doc of await db.collection(c.name).find({}).toArray()) parts.push(JSON.stringify(doc));
  }
  return parts.join("\n");
}

test("environment_variable über REST: Felder, Platzhalter, Liste ohne Wert; der Platzhalter bleibt beim neuen Wert", () =>
  withServer(
    async (rt, app) => {
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 200);
      const res = await inject(app, "PUT", "/api/credentials/kunde/notion", { type: "environment_variable", value: VALUE, secret_name: "NOTION_API_KEY", allowed_hosts: ["API.Notion.com"] });
      assert.equal(res.statusCode, 200, res.body);
      assert.ok(!res.body.includes(VALUE));
      const row = (JSON.parse(res.body) as { credential: Row }).credential;
      assert.equal(row.type, "environment_variable");
      assert.equal(row.secret_name, "NOTION_API_KEY");
      assert.deepEqual(row.allowed_hosts, ["api.notion.com"]);
      assert.deepEqual(row.injection_location, { header: true, body: false }, "Standard: nur Header");
      assert.match(row.placeholder ?? "", PLACEHOLDER_RE);
      // A new value: the same placeholder; fields left out stay, fields given replace
      const again = await inject(app, "PUT", "/api/credentials/kunde/notion", { value: VALUE_2, injection_location: { body: true } });
      assert.equal(again.statusCode, 200, again.body);
      const row2 = (JSON.parse(again.body) as { credential: Row }).credential;
      assert.equal(row2.placeholder, row.placeholder);
      assert.equal(row2.secret_name, "NOTION_API_KEY");
      assert.deepEqual(row2.injection_location, { header: true, body: true });
      const list = JSON.parse((await inject(app, "GET", "/api/credentials?vault=kunde")).body) as { credentials: Row[] };
      const listed = list.credentials.find((c) => c.name === "notion")!;
      assert.equal(listed.placeholder, row.placeholder);
      assert.deepEqual(listed.allowed_hosts, ["api.notion.com"]);
      assert.equal(listed.set, true);
      // Bound by an agent: credentials.list says where it is used
      await rt.agentRegistry.saveSource({ name: "postfach", kind: "fake" });
      const agent = { name: "abrufer", description: "Test", tools: ["sandbox.exec"], vaults: ["kunde"], policy: { network: "allowlist", allow_hosts: ["api.notion.com"] }, triggers: [{ id: "t", source: "postfach", match: {} }] };
      assert.equal((await inject(app, "POST", "/api/agents", { agent })).statusCode, 200);
      const used = JSON.parse((await inject(app, "GET", "/api/credentials?vault=kunde")).body) as { credentials: Row[] };
      assert.deepEqual(used.credentials.find((c) => c.name === "notion")?.used_in, ["agent:abrufer"]);
      // Neither value in the database in plain text (the entry's value is sealed)
      const text = await databaseText(rt);
      assert.ok(!text.includes(VALUE) && !text.includes(VALUE_2));
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("environment_variable: Namen, Hosts, Orte und Wert werden geprüft, in der Sprache des Aufrufers; nie als ${vault:…}", () =>
  withServer(
    async (rt, app) => {
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 200);
      const put = (name: string, body: Record<string, unknown>, lang = "de") => inject(app, "PUT", `/api/credentials/kunde/${name}`, { type: "environment_variable", value: VALUE, ...body }, TOKEN, lang);
      const cases: Array<[Record<string, unknown>, RegExp, string?]> = [
        [{ secret_name: "notion_key", allowed_hosts: ["api.notion.com"] }, /secret_name/],
        [{ secret_name: "PATH", allowed_hosts: ["api.notion.com"] }, /PATH/],
        [{ secret_name: "HTTPS_PROXY", allowed_hosts: ["api.notion.com"] }, /HTTPS_PROXY/],
        [{ secret_name: "NODE_OPTIONS", allowed_hosts: ["api.notion.com"] }, /NODE_OPTIONS/],
        [{ allowed_hosts: ["api.notion.com"] }, /secret_name/],
        [{ secret_name: "K" }, /allowed_hosts/],
        [{ secret_name: "K", allowed_hosts: [] }, /allowed_hosts/],
        [{ secret_name: "K", allowed_hosts: ["10.0.0.1"] }, /allowed_hosts\[0\]/],
        [{ secret_name: "K", allowed_hosts: ["api.example.com", "api.notion.com:443"] }, /allowed_hosts\[1\]/],
        [{ secret_name: "K", allowed_hosts: Array.from({ length: 21 }, (_, i) => `h${i}.example.com`) }, /allowed_hosts|20/],
        [{ secret_name: "K", allowed_hosts: ["api.notion.com"], injection_location: { header: false, body: false } }, /injection_location/],
        [{ secret_name: "K", allowed_hosts: ["api.notion.com"], value: "two words" }, /sichtbar|visible/i],
        [{ secret_name: "K", allowed_hosts: ["api.notion.com"], value: "sk-1234" }, /mindestens 8 Zeichen/],
      ];
      for (const [body, message] of cases) {
        const res = await put("x", body);
        assert.equal(res.statusCode, 400, `${JSON.stringify(body)}: ${res.body}`);
        assert.match(res.body, message, JSON.stringify(body));
        assert.ok(!res.body.includes(VALUE));
      }
      // English for an English caller
      const en = await put("x", { secret_name: "PATH", allowed_hosts: ["api.notion.com"] }, "en");
      assert.equal(en.statusCode, 400);
      assert.doesNotMatch(en.body, /[äöüß]| ist | nicht /);
      // One variable once per vault
      assert.equal((await put("a", { secret_name: "SHARED_KEY", allowed_hosts: ["api.example.com"] })).statusCode, 200);
      const twin = await put("b", { secret_name: "SHARED_KEY", allowed_hosts: ["api.example.com"] });
      assert.equal(twin.statusCode, 400);
      assert.match(twin.body, /SHARED_KEY/);
      // The fields belong to this kind only
      const plain = await inject(app, "PUT", "/api/credentials/kunde/pw", { type: "secret", value: VALUE, secret_name: "PW" });
      assert.equal(plain.statusCode, 400);
      assert.match(plain.body, /environment_variable/);
      // Only the start token sets one
      const client = await rt.tokens!.create("n8n");
      assert.equal((await inject(app, "PUT", "/api/credentials/kunde/c", { type: "environment_variable", value: VALUE, secret_name: "C", allowed_hosts: ["api.example.com"] }, client.token)).statusCode, 403);
      // Never resolved as ${vault:…}: a source that names one says so and gets no value
      const source = { name: "mail", kind: "imap", params: { host: "imap.example.com", user: "x@example.com", password: "${vault:kunde/a}" } };
      const saved = await inject(app, "POST", "/api/sources", { source });
      assert.equal(saved.statusCode, 200, saved.body);
      await rt.triggers.refresh();
      const status = JSON.parse((await inject(app, "GET", "/api/sources/mail")).body) as Record<string, unknown>;
      assert.match(JSON.stringify(status), /Egress-Proxy|egress proxy|nur.*Sandbox|only/i);
      assert.ok(!JSON.stringify(status).includes(VALUE));
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("Nur das Start-Token gibt allowlist oder public und bindet Tresore; der Trigger kann keine Tresore binden", () =>
  withServer(
    async (rt, app) => {
      await rt.agentRegistry.saveSource({ name: "postfach", kind: "fake" });
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 200);
      const client = await rt.tokens!.create("n8n");
      const base = { description: "Test", tools: ["sandbox.exec"], triggers: [{ id: "t", source: "postfach", match: {} }] };
      const docs: Array<[string, Record<string, unknown>]> = [
        ["allowlist", { ...base, name: "a1", policy: { network: "allowlist", allow_hosts: ["api.example.com"] } }],
        ["public", { ...base, name: "a2", policy: { network: "public" } }],
        ["vaults", { ...base, name: "a3", vaults: ["kunde"] }],
        ["trigger", { ...base, name: "a4", policy: { network: "public" }, triggers: [{ id: "t", source: "postfach", match: {}, policy: { network: "allowlist", allow_hosts: ["api.example.com"] } }] }],
      ];
      for (const [what, agent] of docs) {
        const refused = await inject(app, "POST", "/api/agents", { agent }, client.token);
        assert.equal(refused.statusCode, 403, what);
        assert.match(refused.body, /Start-Token/);
        assert.equal((await inject(app, "POST", "/api/agents", { agent })).statusCode, 200, what);
      }
      // nor change one into it, or keep it when editing
      assert.equal((await inject(app, "POST", "/api/agents", { agent: { ...base, name: "plain" } }, client.token)).statusCode, 200);
      assert.equal((await inject(app, "PUT", "/api/agents/plain", { agent: { ...base, vaults: ["kunde"] } }, client.token)).statusCode, 403);
      assert.equal((await inject(app, "PUT", "/api/agents/a1", { agent: { ...base, policy: { network: "allowlist", allow_hosts: ["api.example.com"] } } }, client.token)).statusCode, 403);
      // An unknown vault is an issue of the document
      const unknown = await inject(app, "POST", "/api/agents", { agent: { ...base, name: "a5", vaults: ["fehlt"] } });
      assert.equal(unknown.statusCode, 400);
      assert.match(unknown.body, /fehlt/);
      // A trigger cannot bind vaults
      const trig = await inject(app, "POST", "/api/agents", { agent: { ...base, name: "a6", triggers: [{ id: "t", source: "postfach", match: {}, vaults: ["kunde"] }] } });
      assert.equal(trig.statusCode, 400);
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("agents.validate sagt, was nicht wie gemeint wirkt: Tresore ohne allowlist, Hosts außerhalb, leere Liste, doppelte Variable", () =>
  withServer(
    async (rt, app) => {
      await rt.agentRegistry.saveSource({ name: "postfach", kind: "fake" });
      for (const v of ["kunde", "zweit"]) assert.equal((await inject(app, "POST", "/api/vaults", { name: v })).statusCode, 200);
      const env = (vault: string, name: string, secret_name: string, hosts: string[]) =>
        inject(app, "PUT", `/api/credentials/${vault}/${name}`, { type: "environment_variable", value: VALUE, secret_name, allowed_hosts: hosts });
      assert.equal((await env("kunde", "notion", "NOTION_API_KEY", ["api.notion.com"])).statusCode, 200);
      assert.equal((await env("kunde", "github", "GITHUB_TOKEN", ["api.github.com", "*.githubusercontent.com"])).statusCode, 200);
      assert.equal((await env("zweit", "notion", "NOTION_API_KEY", ["api.notion.com"])).statusCode, 200);
      const base = { name: "pruefling", description: "Test", tools: ["sandbox.exec"], triggers: [{ id: "t", source: "postfach", match: {} }] };
      const validate = async (agent: Record<string, unknown>, lang = "de") => {
        const res = await inject(app, "POST", "/api/agents/validate", { agent }, TOKEN, lang);
        assert.equal(res.statusCode, 200, res.body);
        return JSON.parse(res.body) as { valid: boolean; notes?: Array<{ code: string; path: string; message: string }> };
      };
      const none = await validate({ ...base, vaults: ["kunde"] });
      assert.equal(none.valid, true);
      assert.deepEqual(none.notes?.map((n) => n.code), ["vaults_without_allowlist"]);
      assert.match(none.notes![0]!.message, /NOTION_API_KEY/);
      const outside = await validate({ ...base, vaults: ["kunde", "zweit"], policy: { network: "allowlist", allow_hosts: ["api.notion.com", "api.github.com"] } });
      const codes = outside.notes?.map((n) => n.code) ?? [];
      assert.ok(codes.includes("entry_hosts_outside"), JSON.stringify(outside.notes));
      assert.match(outside.notes!.find((n) => n.code === "entry_hosts_outside")!.message, /\*\.githubusercontent\.com/);
      assert.ok(codes.includes("secret_name_shadowed"));
      assert.match(outside.notes!.find((n) => n.code === "secret_name_shadowed")!.message, /zweit/);
      const empty = await validate({ ...base, policy: { network: "allowlist" } }, "en");
      assert.ok(empty.notes?.some((n) => n.code === "allowlist_without_hosts"));
      assert.doesNotMatch(JSON.stringify(empty.notes), /[äöü]/, "in English for an English caller");
      // Covered: no note about hosts
      const fine = await validate({ ...base, vaults: ["kunde"], policy: { network: "allowlist", allow_hosts: ["api.notion.com", "api.github.com", "*.githubusercontent.com"] } });
      assert.ok(!(fine.notes ?? []).some((n) => n.code === "entry_hosts_outside" || n.code === "vaults_without_allowlist"));
      assert.ok(!JSON.stringify(fine).includes(VALUE));
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("agents.validate sagt, wie die Hosts eines Triggers wirken: unter öffentlichem Netz die Liste mit genau ihnen, eine Liste ohne Hosts erreicht nichts, unter „none“ gelten sie nicht", () =>
  withServer(async (rt, app) => {
    await rt.agentRegistry.saveSource({ name: "postfach", kind: "fake" });
    const agent = (policy: Record<string, unknown>, trigger: Record<string, unknown>) => ({
      name: "pruefling",
      description: "Test",
      tools: ["sandbox.exec"],
      policy,
      triggers: [{ id: "hand", source: "postfach", match: {}, policy: trigger }],
    });
    const notes = async (doc: Record<string, unknown>, lang = "de") => {
      const res = await inject(app, "POST", "/api/agents/validate", { agent: doc }, TOKEN, lang);
      assert.equal(res.statusCode, 200, res.body);
      const body = JSON.parse(res.body) as { valid: boolean; notes?: Array<{ code: string; path: string; message: string }> };
      assert.equal(body.valid, true, res.body);
      return body.notes ?? [];
    };
    const codes = (list: Array<{ code: string }>) => list.map((n) => n.code).filter((c) => c.startsWith("trigger_"));
    // Hosts under a public agent: the trigger's runs get the allowlist with just these
    const narrowed = await notes(agent({ network: "public" }, { allow_hosts: ["api.example.com"] }));
    assert.deepEqual(codes(narrowed), ["trigger_hosts_allowlist"]);
    assert.equal(narrowed.find((n) => n.code === "trigger_hosts_allowlist")!.path, "triggers[0].policy.allow_hosts");
    assert.match(narrowed.find((n) => n.code === "trigger_hosts_allowlist")!.message, /„hand“/);
    // Also when the trigger says public, and in English for an English caller
    const said = await notes(agent({ network: "public" }, { network: "public", allow_hosts: ["api.example.com"] }), "en");
    assert.deepEqual(codes(said), ["trigger_hosts_allowlist"]);
    assert.doesNotMatch(JSON.stringify(said), /[äöü„“]/);
    // A trigger that chooses the allowlist itself says what it means: no note
    assert.deepEqual(codes(await notes(agent({ network: "public" }, { network: "allowlist", allow_hosts: ["api.example.com"] }))), []);
    // The allowlist without any host reaches nothing
    assert.deepEqual(codes(await notes(agent({ network: "public" }, { network: "allowlist" }))), ["trigger_allowlist_without_hosts"]);
    // Under the network none the hosts do not apply
    assert.deepEqual(codes(await notes(agent({ network: "public" }, { network: "none", allow_hosts: ["api.example.com"] }))), ["trigger_hosts_unused"]);
    assert.deepEqual(codes(await notes(agent({ network: "allowlist", allow_hosts: ["*.example.com"] }, { network: "none", allow_hosts: ["api.example.com"] }))), ["trigger_hosts_unused"]);
    // Fewer hosts under the agent's allowlist and a public trigger without hosts need no note
    assert.deepEqual(codes(await notes(agent({ network: "allowlist", allow_hosts: ["*.example.com"] }, { allow_hosts: ["api.example.com"] }))), []);
    assert.deepEqual(codes(await notes(agent({ network: "public" }, {}))), []);
  }));

test("credentials.set und credentials.list über MCP und die Remote-CLI", () =>
  withServer(
    async (_rt, app) => {
      await app.listen({ port: 0, host: "127.0.0.1" });
      const address = app.server.address();
      const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      assert.equal((await inject(app, "POST", "/api/vaults", { name: "kunde" })).statusCode, 200);
      // MCP
      const client = new Client({ name: "ergando-test", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
      try {
        const { tools } = await client.listTools();
        const schema = tools.find((t) => t.name === "credentials_set")!.inputSchema as { properties: Record<string, { type?: string }> };
        assert.equal(schema.properties.allowed_hosts?.type, "array");
        assert.equal(schema.properties.injection_location?.type, "object");
        assert.equal(schema.properties.secret_name?.type, "string");
        const set = await client.callTool({
          name: "credentials_set",
          arguments: { vault: "kunde", name: "notion", type: "environment_variable", value: VALUE, secret_name: "NOTION_API_KEY", allowed_hosts: ["api.notion.com"], injection_location: { header: true, body: true } },
        });
        const text = (set.content as Array<{ text: string }>)[0]!.text;
        assert.ok(!set.isError, text);
        assert.ok(!text.includes(VALUE));
        const row = (JSON.parse(text) as { credential: Row }).credential;
        assert.deepEqual(row.injection_location, { header: true, body: true });
        const listed = await client.callTool({ name: "credentials_list", arguments: { vault: "kunde" } });
        const rows = (JSON.parse((listed.content as Array<{ text: string }>)[0]!.text) as { credentials: Row[] }).credentials;
        assert.equal(rows[0]?.placeholder, row.placeholder);
      } finally {
        await client.close();
      }
      // The remote CLI: hosts comma-separated, the places as a JSON document, the value from stdin
      const home = mkdtempSync(join(tmpdir(), "ergando-egress-cli-"));
      try {
        let out = "";
        let err = "";
        const prompts: Prompts = {
          confirm: async () => true,
          secret: async () => VALUE_2,
          text: async () => "",
        };
        const code = await dispatch({
          argv: ["credentials", "set", "kunde", "github", "--type", "environment_variable", "--secret-name", "GITHUB_TOKEN", "--allowed-hosts", "api.github.com,*.githubusercontent.com", "--injection-location", '{"header":true,"body":false}', "--value", "@-", "--json"],
          env: { ERGANDO_URL: url, ERGANDO_TOKEN: TOKEN },
          stdout: { write: (s: string) => ((out += s), true), isTTY: false, columns: 120 },
          stderr: { write: (s: string) => ((err += s), true) },
          stdin: Object.assign(Readable.from([Buffer.from(`${VALUE_2}\n`)]), { isTTY: false }),
          cwd: home,
          home,
          prompts,
          signal: new AbortController().signal,
        });
        assert.equal(code, 0, err);
        const row = (JSON.parse(out) as { credential: Row }).credential;
        assert.equal(row.secret_name, "GITHUB_TOKEN");
        assert.deepEqual(row.allowed_hosts, ["api.github.com", "*.githubusercontent.com"]);
        assert.deepEqual(row.injection_location, { header: true, body: false });
        assert.ok(!out.includes(VALUE_2) && !err.includes(VALUE_2));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));
