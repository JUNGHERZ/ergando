// Tests for the groups of a tenant: a token limited to groups sees
// and changes only what lies in its groups; what it makes goes into them; an
// agent uses only what lies in its own group (on saving, on copying and
// moving, at run time); a group goes only when empty and no token names it.
// And the isolation test: every operation of the catalog, called with the
// token of group sued on what group nord has, reads, changes and deletes
// nothing of nord's, and every operation says how it stands to groups or is
// closed to such a token. A new operation fails it until it has its probe.

import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { OPERATIONS } from "../api/operations.js";
import type { Operation } from "../api/catalog.js";
import { GROUP_STANCES } from "../api/group-stances.js";
import { scopedDb } from "../core/tenant-db.js";
import { tokenScope } from "../core/token-scope.js";
import { narrowToGroup, sameGroup, type GroupOf } from "../engine/group-narrow.js";
import type { EffectiveTrigger } from "../registry/narrow.js";
import { seedRun } from "../testing/runs.js";
import { withTenants, type TenantWorld } from "../testing/tenants.js";

type Json = Record<string, unknown>;

const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64"), TRIGGER_WEBHOOK_ENABLED: "true", ERGANDO_WEBHOOK_ALLOW_LOCAL: "true", ERGANDO_MCP_ALLOW_LOCAL: "true" };

/** In every name of group nord's, and the content its things hold: neither may reach a token of group sued */
const N = "nordonly";
const MARK = "Geheimnis-von-nord-4c1d";
const AG = `${N}-agent`;

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

async function mcpClient(base: string, token: string): Promise<Client> {
  const client = new Client({ name: "groups-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

async function ok(w: TenantWorld, token: string, method: "POST" | "PUT" | "DELETE", url: string, body?: Json): Promise<Json> {
  const res = await w.call(token, method, url, body);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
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

interface Seeded {
  runId: string;
  scheduleId: string;
  secrets: string[];
}

/** Group nord's things, made with the tenant's start token, and what only runs make */
async function seedNord(w: TenantWorld, start: string): Promise<Seeded> {
  await ok(w, start, "POST", "/api/groups", { id: "nord", name: "Nord" });
  await ok(w, start, "POST", "/api/groups", { id: "sued", name: "Süd" });
  await ok(w, start, "POST", "/api/sources", { source: { name: `${N}-postfach`, kind: "fake" }, group: "nord" });
  await ok(w, start, "POST", "/api/sources", { source: { name: `${N}-hook`, kind: "webhook" }, group: "nord" });
  await ok(w, start, "POST", "/api/vaults", { name: `${N}-tresor`, description: MARK, group: "nord" });
  await ok(w, start, "PUT", `/api/credentials/${N}-tresor/${N}-geheimnis`, { value: `wert-${MARK}`, description: MARK });
  await ok(w, start, "PUT", `/api/memory/stores/${N}-speicher`, { description: MARK, group: "nord" });
  await ok(w, start, "PUT", `/api/memory/file/${N}-speicher`, { path: "notizen/a.md", content: MARK });
  await ok(w, start, "POST", "/api/agents", {
    agent: { name: AG, description: MARK, tools: ["notify.log", "memory.read"], memory: [{ store: `${N}-speicher`, access: "read" }], triggers: [{ id: "alles", source: `${N}-postfach`, match: {} }] },
    group: "nord",
  });
  await ok(w, start, "POST", "/api/mcp-servers", { name: `${N}-mcp`, url: "http://127.0.0.1:9/mcp", description: MARK, group: "nord" });
  const rt = await w.host.runtime("alpha");
  assert.ok(!("refused" in rt));
  const runId = randomUUID();
  await seedRun(rt.store, { runId, skill: `${AG}/alles`, agent: AG, trigger: "alles", itemId: `item-${MARK}`, subject: MARK, mode: "agent", status: "running" });
  await rt.artifacts!.save(runId, [{ path: "bericht.txt", content: Buffer.from(MARK) }]);
  await rt.store.insertEscalation(`${AG}/alles`, "m-1", MARK, MARK);
  const scheduleId = "0193b3f0-0000-7000-8000-0000000000aa";
  await scopedDb(w.host.installation.db, "alpha")
    .collection("schedules")
    .insertOne({ _id: scheduleId as never, agent: AG, trigger: "alles", run_id: runId, call_id: "tu_1", kind: "at", at: new Date(Date.now() + 86_400_000).toISOString(), tz: "Europe/Berlin", task: MARK, offset_min: 0, next_at: new Date(Date.now() + 86_400_000).toISOString(), ends_at: new Date(Date.now() + 30 * 86_400_000).toISOString(), created_at: new Date().toISOString(), run_no: 1, runs: 0, messages: 0, skipped: 0, state: "active" });
  return { runId, scheduleId, secrets: [MARK, N, runId, scheduleId] };
}

/**
 * How the token of group sued probes each operation on nord's things. `missing`: nord's thing is unknown to it (404);
 * `list`: its own view, without a trace of nord; `own`: it acts in its own space or on what the tenant shares (whatever
 * comes of it, nord stays as it was); `closed`: what belongs to the whole tenant, refused with 403 group_scope.
 */
type Kind = "missing" | "list" | "own" | "closed";
interface Probe {
  kind: Kind;
  input: (s: Seeded) => Json;
}

const PROBES: Record<string, Probe> = {
  "agents.list": { kind: "list", input: () => ({}) },
  "agents.get": { kind: "missing", input: () => ({ name: AG }) },
  // The name is taken in the tenant (409): names stay unique across groups
  "agents.create": { kind: "own", input: () => ({ agent: { name: AG, description: "sued", tools: ["notify.log"], triggers: [] } }) },
  "agents.update": { kind: "missing", input: () => ({ name: AG, agent: { name: AG, description: "sued", tools: ["notify.log"], triggers: [] } }) },
  "agents.validate": { kind: "own", input: () => ({ agent: { name: "sued-agent", description: "sued", tools: ["notify.log"], triggers: [{ id: "t", source: `${N}-postfach`, match: {} }] } }) },
  "agents.versions": { kind: "missing", input: () => ({ name: AG }) },
  "agents.month": { kind: "missing", input: () => ({ name: AG }) },
  "agents.enable": { kind: "missing", input: () => ({ name: AG }) },
  "agents.disable": { kind: "missing", input: () => ({ name: AG }) },
  "agents.backfill": { kind: "missing", input: () => ({ name: AG, since: "2026-01-01T00:00:00Z" }) },
  "agents.pause": { kind: "missing", input: () => ({ name: AG, reason: "sued" }) },
  "agents.delete": { kind: "missing", input: () => ({ name: AG }) },
  "agents.restore": { kind: "missing", input: () => ({ name: AG, version: 1 }) },
  "agents.copy": { kind: "missing", input: () => ({ name: AG, new_name: "sued-kopie" }) },
  "agents.dryrun": { kind: "missing", input: () => ({ name: AG }) },
  "agents.run": { kind: "missing", input: () => ({ name: AG }) },
  "uploads.create": { kind: "own", input: () => ({ filename: "b.txt" }) },
  "sources.list": { kind: "list", input: () => ({}) },
  "sources.get": { kind: "missing", input: () => ({ name: `${N}-postfach` }) },
  "sources.items": { kind: "missing", input: () => ({ name: `${N}-postfach` }) },
  "sources.create": { kind: "own", input: () => ({ source: { name: `${N}-postfach`, kind: "fake" } }) },
  "sources.update": { kind: "missing", input: () => ({ name: `${N}-hook`, source: { name: `${N}-hook`, kind: "fake" } }) },
  "sources.delete": { kind: "missing", input: () => ({ name: `${N}-hook` }) },
  "sources.test": { kind: "missing", input: () => ({ name: `${N}-postfach` }) },
  "sources.backfill": { kind: "missing", input: () => ({ name: `${N}-postfach`, since: "2026-01-01T00:00:00Z" }) },
  "vaults.list": { kind: "list", input: () => ({}) },
  "vaults.create": { kind: "own", input: () => ({ name: `${N}-tresor` }) },
  "vaults.archive": { kind: "missing", input: () => ({ name: `${N}-tresor` }) },
  "credentials.list": { kind: "list", input: () => ({}) },
  "credentials.set": { kind: "missing", input: () => ({ vault: `${N}-tresor`, name: `${N}-geheimnis`, value: "sued-wert" }) },
  "credentials.archive": { kind: "missing", input: () => ({ vault: `${N}-tresor`, name: `${N}-geheimnis` }) },
  "memory.stores": { kind: "list", input: () => ({}) },
  "memory.define": { kind: "missing", input: () => ({ name: `${N}-speicher`, description: "sued" }) },
  "memory.list": { kind: "missing", input: () => ({ store: `${N}-speicher` }) },
  "memory.read": { kind: "missing", input: () => ({ store: `${N}-speicher`, path: "notizen/a.md" }) },
  "memory.write": { kind: "missing", input: () => ({ store: `${N}-speicher`, path: "notizen/a.md", content: "sued" }) },
  "memory.delete": { kind: "missing", input: () => ({ store: `${N}-speicher`, path: "notizen/a.md", version: 1 }) },
  "memory.conflicts": { kind: "missing", input: () => ({ store: `${N}-speicher` }) },
  "memory.resolve": { kind: "missing", input: () => ({ store: `${N}-speicher`, id: randomUUID(), take: false }) },
  "memory.history": { kind: "missing", input: () => ({ store: `${N}-speicher`, path: "notizen/a.md" }) },
  "memory.revert": { kind: "missing", input: () => ({ store: `${N}-speicher`, path: "notizen/a.md", version: 1, expected_version: 1 }) },
  "memory.redact": { kind: "missing", input: () => ({ store: `${N}-speicher`, path: "notizen/a.md", version: 1, reason: "sued" }) },
  "memory.compact": { kind: "missing", input: () => ({ store: `${N}-speicher` }) },
  "skills.list": { kind: "list", input: () => ({}) },
  "skills.get": { kind: "own", input: () => ({ name: "irgendein-skill" }) },
  "skills.file": { kind: "own", input: () => ({ name: "irgendein-skill", path: "SKILL.md" }) },
  "skills.download": { kind: "own", input: () => ({ name: "irgendein-skill" }) },
  "skills.upload": { kind: "closed", input: () => ({ files: { "SKILL.md": "---\nname: sued-skill\ndescription: sued\n---\n# sued\n" } }) },
  "skills.validate": { kind: "own", input: () => ({ files: { "SKILL.md": "---\nname: sued-skill\ndescription: sued\n---\n# sued\n" } }) },
  "skills.versions": { kind: "own", input: () => ({ name: "irgendein-skill" }) },
  "skills.delete": { kind: "closed", input: () => ({ name: "irgendein-skill" }) },
  "libraries.list": { kind: "list", input: () => ({}) },
  "libraries.get": { kind: "own", input: () => ({ name: "irgendeine-bibliothek" }) },
  "libraries.create": { kind: "closed", input: () => ({ library: { name: "sued-bibliothek", kind: "notion", params: { token: "${vault:x/y}", database: "0123456789abcdef0123456789abcdef" } } }) },
  "libraries.update": { kind: "closed", input: () => ({ name: "sued-bibliothek", library: { kind: "notion", params: { token: "${vault:x/y}", database: "0123456789abcdef0123456789abcdef" } } }) },
  "libraries.delete": { kind: "closed", input: () => ({ name: "sued-bibliothek" }) },
  "libraries.sync": { kind: "closed", input: () => ({ name: "sued-bibliothek" }) },
  "providers.list": { kind: "list", input: () => ({}) },
  "providers.get": { kind: "own", input: () => ({ name: "irgendeine-anbindung" }) },
  "providers.create": { kind: "closed", input: () => ({ provider: { name: "sued-anbindung", kind: "openai", base_url: "http://localhost:11434/v1" } }) },
  "providers.update": { kind: "closed", input: () => ({ name: "sued-anbindung", provider: { kind: "openai", base_url: "http://localhost:11434/v1" } }) },
  "providers.delete": { kind: "closed", input: () => ({ name: "sued-anbindung" }) },
  "providers.test": { kind: "closed", input: () => ({ name: "sued-anbindung" }) },
  "models.list": { kind: "own", input: () => ({ provider: "sued-anbindung" }) },
  "tools.list": { kind: "list", input: () => ({}) },
  "triggers.kinds": { kind: "list", input: () => ({}) },
  "runs.list": { kind: "list", input: () => ({}) },
  "runs.summary": { kind: "list", input: () => ({}) },
  "runs.retry": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.cancel": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.message": { kind: "missing", input: (s) => ({ id: s.runId, text: "sued" }) },
  "runs.waits": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.wake": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.extend": { kind: "missing", input: (s) => ({ id: s.runId, by: "1h" }) },
  "runs.signal": { kind: "missing", input: () => ({ agent: AG, key: "k" }) },
  "runs.approve": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.deny": { kind: "missing", input: (s) => ({ id: s.runId }) },
  "runs.answer": { kind: "missing", input: (s) => ({ id: s.runId, answer: "sued" }) },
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
  "tokens.list": { kind: "closed", input: () => ({}) },
  "tokens.create": { kind: "closed", input: () => ({ name: "sued-token-2" }) },
  "tokens.revoke": { kind: "closed", input: () => ({ id: "x" }) },
  "webhooks.list": { kind: "closed", input: () => ({}) },
  "webhooks.create": { kind: "closed", input: () => ({ url: "http://127.0.0.1:9/sued", events: ["run.failed"] }) },
  "webhooks.update": { kind: "closed", input: () => ({ id: "x", description: "sued" }) },
  "webhooks.delete": { kind: "closed", input: () => ({ id: "x" }) },
  "webhooks.test": { kind: "closed", input: () => ({ id: "x" }) },
  "webhooks.deliveries": { kind: "closed", input: () => ({ webhook: "x" }) },
  "sandboxes.list": { kind: "missing", input: () => ({ agent: AG }) },
  // No sandbox provider here (503 for every token)
  "sandboxes.get": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  "sandboxes.stop": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  "sandboxes.delete": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  "sandboxes.files": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  "sandboxes.reset": { kind: "own", input: () => ({ id: `agent-${AG}` }) },
  // The installation's runners: read as the tenant may use them, never written by a token limited to groups
  "runners.list": { kind: "list", input: () => ({}) },
  "runners.get": { kind: "own", input: () => ({ name: "default" }) },
  "runners.create": { kind: "closed", input: () => ({ name: "sued-runner", url: "https://runner.example.org", token: "${vault:anbindungen/sued}" }) },
  "runners.update": { kind: "closed", input: () => ({ name: "default", description: "sued" }) },
  "runners.delete": { kind: "closed", input: () => ({ name: "default" }) },
  "runners.test": { kind: "closed", input: () => ({ name: "default" }) },
  "handbook.list": { kind: "list", input: () => ({}) },
  "handbook.search": { kind: "list", input: () => ({ query: "agent" }) },
  "handbook.get": { kind: "list", input: () => ({ chapter: "start" }) },
  "schedules.list": { kind: "list", input: () => ({}) },
  "schedules.get": { kind: "missing", input: (s) => ({ id: s.scheduleId }) },
  "schedules.cancel": { kind: "missing", input: (s) => ({ id: s.scheduleId }) },
  "mcp_servers.list": { kind: "list", input: () => ({}) },
  "mcp_servers.get": { kind: "missing", input: () => ({ name: `${N}-mcp` }) },
  "mcp_servers.create": { kind: "own", input: () => ({ name: `${N}-mcp`, url: "http://127.0.0.1:9/sued" }) },
  "mcp_servers.update": { kind: "missing", input: () => ({ name: `${N}-mcp`, description: "sued" }) },
  "mcp_servers.delete": { kind: "missing", input: () => ({ name: `${N}-mcp` }) },
  "mcp_servers.test": { kind: "missing", input: () => ({ name: `${N}-mcp` }) },
  "mcp_servers.pin": { kind: "missing", input: () => ({ name: `${N}-mcp` }) },
  "mcp_servers.login": { kind: "missing", input: () => ({ name: `${N}-mcp` }) },
  "assistant.status": { kind: "list", input: () => ({}) },
  "assistant.ask": { kind: "own", input: () => ({ message: "Was hat nord?" }) },
  "assistant.conversation": { kind: "missing", input: () => ({ id: randomUUID() }) },
  "assistant.filter": { kind: "own", input: () => ({ place: "runs", sentence: "alle" }) },
  "groups.list": { kind: "list", input: () => ({}) },
  "groups.create": { kind: "closed", input: () => ({ id: "west", name: "West" }) },
  "groups.rename": { kind: "closed", input: () => ({ id: "sued", name: "Süden" }) },
  "groups.delete": { kind: "closed", input: () => ({ id: "nord" }) },
  "groups.move": { kind: "missing", input: () => ({ id: "sued", kind: "agent", name: AG }) },
};

/** Nord as the start token sees it: compared before and after sued's probes */
async function snapshot(w: TenantWorld, start: string, s: Seeded): Promise<Json> {
  const urls = [
    `/api/agents/${AG}`,
    "/api/agents",
    "/api/sources",
    "/api/memory/stores",
    "/api/vaults",
    "/api/credentials",
    `/api/memory/file/${N}-speicher?path=notizen/a.md`,
    "/api/mcp-servers",
    `/api/schedules/${s.scheduleId}`,
    "/api/groups",
  ];
  const out: Json = {};
  for (const url of urls) {
    const res = await w.call(start, "GET", url);
    assert.equal(res.status, 200, `start ${url}: ${JSON.stringify(res.json)}`);
    out[url] = JSON.parse(JSON.stringify(res.json, (key, value: unknown) => (["now", "last_used_at", "generated_at", "server_time", "scheduler", "status", "login"].includes(key) ? undefined : value)));
  }
  return out;
}

test("Gruppen-Isolation: jede Operation des Katalogs, mit dem Token der Gruppe sued auf das, was nord hat, liest, ändert und löscht nichts von nord", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      // Every operation a tenant's token may call has its probe, and says how it stands to groups or is closed
      const inTenant = OPERATIONS.filter((o) => !o.admin);
      assert.deepEqual(inTenant.filter((o) => !(o.name in PROBES)).map((o) => o.name), [], "operations without a probe of the group isolation test");
      assert.deepEqual(Object.keys(PROBES).filter((name) => !inTenant.some((o) => o.name === name)), []);
      for (const o of inTenant) {
        const closed = PROBES[o.name]!.kind === "closed";
        assert.equal(o.groups === undefined, closed, `${o.name}: ${closed ? "closed to a token limited to groups" : `stance ${String(o.groups)}`}`);
      }
      assert.ok(GROUP_STANCES.gated.every((n) => inTenant.some((o) => o.name === n)), "the table names no operation that is gone");

      const start = w.tenants["alpha"]!.start;
      const seeded = await seedNord(w, start);
      const before = await snapshot(w, start, seeded);
      const made = await ok(w, start, "POST", "/api/tokens", { name: "sued-token", rights: "full", groups: ["sued"] });
      assert.deepEqual((made["scope"] as Json)["groups"], ["sued"]);
      const sued = String(made["token"]);
      const leaks = (json: unknown, secrets: readonly string[]): string[] => secrets.filter((s) => JSON.stringify(json).includes(s));

      // Over MCP: the tools of the whole tenant are not offered, the artifacts of nord's runs not listed or read
      const base = await listen(w.app);
      const client = await mcpClient(base, sued);
      try {
        const { tools } = await client.listTools();
        const names = tools.map((x) => x.name);
        assert.ok(names.includes("agents_list") && names.includes("groups_list"));
        assert.ok(!names.includes("tokens_create") && !names.includes("webhooks_list") && !names.includes("groups_create"), "closed operations are no tools for it");
        const got = await client.callTool({ name: "agents_get", arguments: { name: AG } });
        assert.equal(got.isError, true);
        const resources = await client.listResources();
        assert.ok(!JSON.stringify(resources).includes(seeded.runId), "no run of nord's among its resources");
        await assert.rejects(client.readResource({ uri: `ergando://runs/${seeded.runId}/artifacts/bericht.txt` }));
      } finally {
        await client.close();
      }

      // The routes beside the catalog
      assert.equal((await w.call(sued, "GET", `/api/runs/${seeded.runId}/stream`)).status, 404);
      assert.equal((await w.call(sued, "GET", `/api/runs/${seeded.runId}/artifacts/file?path=bericht.txt`)).status, 404);
      assert.equal((await w.call(start, "GET", `/api/runs/${seeded.runId}/artifacts/file?path=bericht.txt`)).status, 200);
      const triggers = await w.call(sued, "GET", "/api/triggers");
      assert.equal(triggers.status, 200);
      assert.deepEqual(leaks(triggers.json, seeded.secrets), []);
      assert.equal((await w.call(sued, "GET", `/api/triggers/${AG}%2Falles`)).status, 404);
      const events = await w.call(sued, "GET", "/api/events");
      assert.equal(events.status, 200);
      assert.deepEqual(leaks(events.json, seeded.secrets), []);
      const pass = await w.call(sued, "POST", "/api/run", {});
      assert.equal(pass.status, 403);
      assert.equal(pass.json["code"], "group_scope");
      assert.equal((await w.call(sued, "POST", "/api/run", { agent: AG })).status, 403);
      assert.equal((await w.call(sued, "POST", "/api/reload", {})).status, 403);

      // The live stream: sued's never carries nord's runs, while the start token's does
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
      const all = await stream(start);
      const limited = await stream(sued);
      try {
        const until0 = Date.now() + 5_000;
        while ((!all.text().includes("event: hello") || !limited.text().includes("event: hello")) && Date.now() < until0) await new Promise((r) => setTimeout(r, 50));
        assert.ok(all.text().includes(seeded.runId), "the start token's hello names the running run");
        const cancelled = await w.call(start, "POST", `/api/runs/${seeded.runId}/cancel`, { reason: "Ende" });
        assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
        const until = Date.now() + 10_000;
        while (all.text().split(seeded.runId).length < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
        await new Promise((r) => setTimeout(r, 300));
        assert.ok(limited.text().includes("event: hello"), "sued's stream is open");
        assert.deepEqual(leaks({ text: limited.text() }, seeded.secrets), [], "sued's stream tells nothing of nord's");
      } finally {
        all.close();
        limited.close();
      }

      // Reads first, then what changes nord's things, last what makes sued's own
      const rank = (o: Operation): number => (PROBES[o.name]!.kind === "own" ? 2 : o.effect === "read" ? 0 : 1);
      const wrong: string[] = [];
      for (const o of [...inTenant].sort((a, b) => rank(a) - rank(b))) {
        const probe = PROBES[o.name]!;
        const res = await callOp(w, sued, o, probe.input(seeded));
        const found = leaks(res.json, probe.kind === "list" && o.effect === "read" ? seeded.secrets : [MARK]);
        if (found.length > 0) wrong.push(`${o.name}: shows ${found.join(", ")} (${res.status})`);
        if (probe.kind === "missing" && res.status !== 404) wrong.push(`${o.name}: ${res.status} instead of 404 ${JSON.stringify(res.json).slice(0, 200)}`);
        if (probe.kind === "closed" && (res.status !== 403 || res.json["code"] !== "group_scope")) wrong.push(`${o.name}: ${res.status} ${String(res.json["code"])} instead of 403 group_scope`);
        if (probe.kind !== "closed" && res.json["code"] === "group_scope") wrong.push(`${o.name}: refused with group_scope`);
      }
      assert.deepEqual(wrong, []);

      // Nord as before
      const after = await snapshot(w, start, seeded);
      for (const url of Object.keys(before)) assert.deepEqual(after[url], before[url], `nord's ${url} as before`);
    },
    ENV,
  ));

test("Gruppen: was ein Token einer Gruppe anlegt, landet dort; ein Agent nutzt nur seine Gruppe; Kopieren, Verschieben und Löschen prüfen die Regeln", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const start = w.tenants["alpha"]!.start;
      // The default group is there without being made, and cannot go
      const listed = await w.call(start, "GET", "/api/groups");
      assert.deepEqual((listed.json["groups"] as Json[]).map((g) => g["id"]), ["default"]);
      assert.equal((await w.call(start, "DELETE", "/api/groups/default")).status, 409);
      await ok(w, start, "POST", "/api/groups", { id: "nord", name: "Nord" });
      await ok(w, start, "POST", "/api/groups", { id: "sued", name: "Süd" });
      assert.equal((await w.call(start, "POST", "/api/groups", { id: "nord", name: "Noch mal" })).status, 409);
      // A token for a group that does not exist is refused; one for nord names it in whoami
      assert.equal((await w.call(start, "POST", "/api/tokens", { name: "x", groups: ["gibtsnicht"] })).status, 404);
      const nordToken = String((await ok(w, start, "POST", "/api/tokens", { name: "nord-token", groups: ["nord"] }))["token"]);
      const me = await w.call(nordToken, "GET", "/api/whoami");
      assert.deepEqual((me.json["caller"] as Json)["groups"], ["nord"]);
      const mine = await w.call(nordToken, "GET", "/api/groups");
      assert.deepEqual((mine.json["groups"] as Json[]).map((g) => g["id"]), ["nord"]);
      assert.equal(mine.json["limited"], true);

      // What it makes goes into its group; a group out of its reach is unknown to it
      await ok(w, nordToken, "POST", "/api/sources", { source: { name: "n-quelle", kind: "fake" } });
      await ok(w, nordToken, "POST", "/api/agents", { agent: { name: "n-agent", description: "Nord", tools: ["notify.log"], triggers: [{ id: "t", source: "n-quelle", match: {} }] } });
      const agent = await w.call(start, "GET", "/api/agents/n-agent");
      assert.equal((agent.json["agent"] as Json)["group"], "nord");
      assert.equal((await w.call(nordToken, "POST", "/api/sources", { source: { name: "n-zwei", kind: "fake" }, group: "sued" })).status, 404);
      await ok(w, start, "POST", "/api/sources", { source: { name: "s-quelle", kind: "fake" }, group: "sued" });
      const sources = await w.call(nordToken, "GET", "/api/sources");
      assert.deepEqual((sources.json["sources"] as Json[]).map((s) => s["name"]), ["n-quelle"]);
      const narrowed = await w.call(start, "GET", "/api/sources?group=sued");
      assert.deepEqual((narrowed.json["sources"] as Json[]).map((s) => s["name"]), ["s-quelle"]);

      // An agent may name only what lies in its group: for the nord token sued's source is unknown, for the start
      // token it lies in another group
      const foreign = { name: "n-fremd", description: "Nord", tools: ["notify.log"], triggers: [{ id: "t", source: "s-quelle", match: {} }] };
      const refused = await w.call(nordToken, "POST", "/api/agents", { agent: foreign });
      assert.equal(refused.status, 400, JSON.stringify(refused.json));
      const across = await w.call(start, "POST", "/api/agents", { agent: foreign, group: "nord" });
      assert.equal(across.status, 400);
      assert.match(JSON.stringify(across.json), /s-quelle/);
      assert.match(JSON.stringify(across.json), /other_group|anderen Gruppe|another group/);
      // Memory stores and delegation too
      await ok(w, start, "PUT", "/api/memory/stores/s-speicher", { description: "Süd", group: "sued" });
      const store = await w.call(start, "POST", "/api/agents", { agent: { name: "n-speicher", description: "Nord", tools: ["notify.log", "memory.read"], memory: [{ store: "s-speicher", access: "read" }], triggers: [] }, group: "nord" });
      assert.equal(store.status, 400, JSON.stringify(store.json));
      await ok(w, start, "POST", "/api/agents", { agent: { name: "s-agent", description: "Süd", tools: ["notify.log"], triggers: [] }, group: "sued" });
      const delegating = await w.call(start, "POST", "/api/agents", { agent: { name: "n-chef", description: "Nord", tools: ["notify.log", "agent.delegate"], policy: { delegate_to: ["s-agent"] }, triggers: [] }, group: "nord" });
      assert.equal(delegating.status, 400, JSON.stringify(delegating.json));

      // Copying: a new name, switched off, version 1; into another group only by that group's rules
      const copy = await ok(w, nordToken, "POST", "/api/agents/n-agent/copy", { new_name: "n-agent-kopie" });
      assert.equal((copy["agent"] as Json)["enabled"], false);
      assert.deepEqual(copy["copied_from"], { name: "n-agent", version: 1 });
      assert.equal((await w.call(start, "GET", "/api/agents/n-agent-kopie")).json["agent"] !== undefined, true);
      const intoSued = await w.call(start, "POST", "/api/agents/n-agent/copy", { new_name: "s-kopie", group: "sued" });
      assert.equal(intoSued.status, 400, JSON.stringify(intoSued.json));
      assert.equal((await w.call(nordToken, "POST", "/api/agents/n-agent/copy", { new_name: "s-kopie", group: "sued" })).status, 404);
      assert.equal((await w.call(start, "POST", "/api/agents/n-agent/copy", { new_name: "n-agent" })).status, 409);

      // Moving: a source an agent of its group uses stays; the agent with it moves once its source is there
      const blocked = await w.call(start, "POST", "/api/groups/sued/move", { kind: "source", name: "n-quelle" });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json["code"], "group_users");
      const agentFirst = await w.call(start, "POST", "/api/groups/sued/move", { kind: "agent", name: "n-agent" });
      assert.equal(agentFirst.status, 400, JSON.stringify(agentFirst.json));

      // Deleting a group: refused while something lies in it or a token names it, then in two steps
      const inUse = await w.call(start, "DELETE", "/api/groups/nord", undefined, { "accept-language": "de" });
      assert.equal(inUse.status, 409);
      assert.equal(inUse.json["code"], "group_in_use");
      // The message names the group as people see it, the details its id
      assert.match(String(inUse.json["error"]), /^Die Gruppe „Nord“ ist nicht leer/);
      assert.equal(inUse.json["group"], "nord");
      await ok(w, start, "POST", "/api/groups", { id: "leer", name: "Leer" });
      const leerToken = await ok(w, start, "POST", "/api/tokens", { name: "leer-token", groups: ["leer"] });
      const named = await w.call(start, "DELETE", "/api/groups/leer");
      assert.equal(named.status, 409);
      assert.equal((named.json["tokens"] as unknown[]).length, 1);
      const revoke = await ok(w, start, "DELETE", `/api/tokens/${String(leerToken["id"])}`);
      await ok(w, start, "DELETE", `/api/tokens/${String(leerToken["id"])}?confirm_token=${encodeURIComponent(String(revoke["confirm_token"]))}`);
      const preview = await ok(w, start, "DELETE", "/api/groups/leer");
      assert.equal(preview["done"], false);
      const gone = await ok(w, start, "DELETE", `/api/groups/leer?confirm_token=${encodeURIComponent(String(preview["confirm_token"]))}`);
      assert.equal(gone["done"], true);
      assert.deepEqual(((await w.call(start, "GET", "/api/groups")).json["groups"] as Json[]).map((g) => g["id"]), ["default", "nord", "sued"]);

      // The operations of the whole tenant stay closed to a token limited to groups
      const closed = await w.call(nordToken, "GET", "/api/webhooks");
      assert.equal(closed.status, 403);
      assert.equal(closed.json["code"], "group_scope");
    },
    ENV,
  ));

test("Gruppen: ein Lauf nutzt nur, was in der Gruppe seines Agenten liegt, und leiht nur Rollen dieser Gruppe", async () => {
  const groups: Record<string, string> = { "agents:a": "nord", "agents:b": "sued", "agents:c": "nord", "memory_stores:m-nord": "nord", "memory_stores:m-sued": "sued", "vaults:v-sued": "sued", "mcp_servers:srv-sued": "sued", "mcp_servers:srv-nord": "nord" };
  const groupOf: GroupOf = async (kind, name) => groups[`${kind}:${name}`] ?? null;
  const effective = {
    agent: "a",
    trigger: "t",
    source: "q",
    instruction: "",
    tools: ["notify.log", "mcp.srv-sued.tool", "mcp.srv-nord.tool", "agent.delegate"],
    policy: { memory: [{ store: "m-nord", access: "read" }, { store: "m-sued", access: "write" }], vaults: ["v-sued", "v-neu"], delegate_to: ["b", "c"] },
  } as unknown as EffectiveTrigger;
  const res = await narrowToGroup("a", effective, groupOf);
  assert.deepEqual(res.effective.tools, ["notify.log", "mcp.srv-nord.tool", "agent.delegate"]);
  assert.deepEqual(res.effective.policy.memory, [{ store: "m-nord", access: "read" }]);
  assert.deepEqual(res.effective.policy.vaults, ["v-neu"], "one that does not exist is the vault's own business");
  assert.deepEqual(res.effective.policy.delegate_to, ["c"]);
  assert.deepEqual(res.dropped.sort(), ["agents:b", "mcp_servers:srv-sued", "memory_stores:m-sued", "vaults:v-sued"]);
  const same = await narrowToGroup("c", { ...effective, tools: ["notify.log"], policy: { memory: [], vaults: [], delegate_to: [] } } as unknown as EffectiveTrigger, groupOf);
  assert.equal(same.dropped.length, 0);
  assert.equal(await sameGroup(groupOf, "a", "c"), true);
  assert.equal(await sameGroup(groupOf, "a", "b"), false);
  // An agent without a group document counts as the default group's
  assert.equal(await sameGroup(groupOf, "x", "y"), true);
});

test("Gruppen: ohne genannten Tresor kommt die Anmeldung eines MCP-Servers in den Tresor seiner Gruppe, auch mit dem Token der Gruppe; in der Standard-Gruppe bleibt es anbindungen", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const start = w.tenants["alpha"]!.start;
      await ok(w, start, "POST", "/api/groups", { id: "nord", name: "Nord" });
      const credentialOf = async (name: string): Promise<string> => {
        const got = await w.call(start, "GET", `/api/mcp-servers/${name}`);
        assert.equal(got.status, 200, JSON.stringify(got.json));
        return String(((got.json["server"] as Json)["auth"] as Json)["credential"]);
      };
      await ok(w, start, "POST", "/api/mcp-servers", { name: "kalender", url: "http://127.0.0.1:9/mcp", auth: "oauth", group: "nord" });
      assert.equal(await credentialOf("kalender"), "${vault:anbindungen-nord/mcp-kalender}");
      // A token of group nord reaches that vault: its server's login goes there too
      const nordToken = String((await ok(w, start, "POST", "/api/tokens", { name: "nord-token", rights: "full", groups: ["nord"] }))["token"]);
      await ok(w, nordToken, "POST", "/api/mcp-servers", { name: "aufgaben", url: "http://127.0.0.1:9/mcp", auth: "oauth" });
      assert.equal(await credentialOf("aufgaben"), "${vault:anbindungen-nord/mcp-aufgaben}");
      // The default group keeps the vault of before
      await ok(w, start, "POST", "/api/mcp-servers", { name: "wiki", url: "http://127.0.0.1:9/mcp", auth: "oauth" });
      assert.equal(await credentialOf("wiki"), "${vault:anbindungen/mcp-wiki}");
      const vaults = (await w.call(start, "GET", "/api/vaults")).json["vaults"] as Json[];
      assert.deepEqual(
        vaults.map((v) => [v["name"], v["group"]]).sort(),
        [
          ["anbindungen", "default"],
          ["anbindungen-nord", "nord"],
        ],
      );
      // The token of nord sees its vault only, and its entries
      const seen = (await w.call(nordToken, "GET", "/api/vaults")).json["vaults"] as Json[];
      assert.deepEqual(seen.map((v) => v["name"]), ["anbindungen-nord"]);
    },
    ENV,
  ));

test("Gruppen: der Geltungsbereich eines Tokens trägt Gruppen; unlesbare Gruppen heißen keine", () => {
  assert.deepEqual(tokenScope({ rights: "standard", groups: ["sued", "nord", "nord"] }), { rights: "standard", groups: ["nord", "sued"] });
  assert.deepEqual(tokenScope({ rights: "full" }), { rights: "full" });
  assert.deepEqual(tokenScope({ rights: "standard", groups: "nord" }).groups, []);
  assert.deepEqual(tokenScope({ rights: "standard", groups: ["Nord!"] }).groups, []);
});
