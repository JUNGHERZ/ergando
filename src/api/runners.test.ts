// The runners as data through the command catalog: runners.* over
// REST and MCP with runner servers in this process, only the start token (or
// full rights) writes, the token only as a reference and never in an answer,
// the implicit runner default, a delete in two steps; sandboxes.list with
// every runner and the stranded sandboxes, sandboxes.reset in two steps;
// /health with the runners; agents.validate on placements no runner can
// serve; the egress tunnel open to every runner with its own key.

import { strict as assert } from "node:assert";
import test from "node:test";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOKEN, withServer } from "../testing/server.js";
import { runnerNode } from "../testing/runner-node.js";
import { TUNNEL_PATH, EgressTunnelClient, tunnelKey } from "../egress/tunnel.js";
import type { EgressService } from "../egress/service.js";
import type { SandboxSpec } from "../sandbox/types.js";
import { parseStrategy } from "../core/config.js";
import { readFile } from "node:fs/promises";
import { load as loadYaml } from "js-yaml";
import { SharedConfirm } from "./confirm.js";
import type { MongoStateStore } from "../core/store-mongo.js";

type Json = Record<string, unknown>;

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: Json, token = TOKEN, lang = "en") {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": lang }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

const spec = (id: string, agent = "rechner"): SandboxSpec => ({ id, agent, scope: id.startsWith("run-") ? "run" : "agent", cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "none", idle_stop_ms: 600_000 });

function agentDoc(name: string, sandbox: Json = {}, trigger: Json = {}): Json {
  return {
    name,
    description: "Rechnet",
    tools: ["sandbox.exec", "notify.log"],
    sandbox,
    triggers: [{ id: "t", source: "demo-postfach", match: {}, task: "Rechne.", ...trigger }],
  };
}

test("runners.* über REST: nur das Start-Token schreibt, das Token nur als Referenz und nie in einer Antwort; default bleibt der implizite Runner; Löschen in zwei Schritten, nicht solange ein Agent ihn nennt", async () => {
  const heim = await runnerNode("heim");
  heim.fake.machine = { arch: "arm64" };
  try {
    await withServer(async (rt, app) => {
      rt.sandboxes = rt.runners!;
      assert.equal((await call(app, "POST", "/api/sources", { source: { name: "demo-postfach", kind: "manual" } })).status, 200);
      // The token into the vault first, as the web UI does it
      assert.equal((await call(app, "POST", "/api/vaults", { name: "runner" })).status, 200);
      assert.equal((await call(app, "PUT", "/api/credentials/runner/heim", { type: "secret", value: heim.token })).status, 200);

      // Wrong inputs: a value for the token, plain http to the internet, an address with a login, a bad attribute
      const value = await call(app, "POST", "/api/runners", { name: "heim", url: heim.url, token: heim.token });
      assert.equal(value.status, 400);
      assert.match(JSON.stringify(value.json.issues), /token/);
      assert.ok(!value.text.includes(heim.token), "der Wert kommt nicht zurück");
      const http = await call(app, "POST", "/api/runners", { name: "heim", url: "http://runner.example.com", token: "${vault:runner/heim}" });
      assert.equal(http.status, 400);
      assert.match(JSON.stringify(http.json.issues), /https/);
      assert.equal((await call(app, "POST", "/api/runners", { name: "heim", url: "https://a:b@runner.example.com", token: "${vault:runner/heim}" })).status, 400);
      assert.equal((await call(app, "POST", "/api/runners", { name: "heim", url: heim.url, token: "${vault:runner/heim}", location: "Zu Hause" })).status, 400);
      assert.equal((await call(app, "POST", "/api/runners", { name: "default", url: heim.url, token: "${vault:runner/heim}" })).status, 409, "der Name des impliziten Runners ist vergeben");

      // A standard token may read, never write
      const standard = String((await call(app, "POST", "/api/tokens", { name: "n8n" })).json.token);
      const refused = await call(app, "POST", "/api/runners", { name: "heim", url: heim.url, token: "${vault:runner/heim}" }, standard);
      assert.equal(refused.status, 403);
      assert.equal(refused.json.code, "forbidden");
      assert.match(String(refused.json.error), /runner/i);
      assert.equal((await call(app, "GET", "/api/runners", undefined, standard)).status, 200);

      const created = await call(app, "POST", "/api/runners", { name: "heim", url: `${heim.url}/`, token: "${vault:runner/heim}", node: "node1", location: "home", labels: "gpu, ssd", max_sandboxes: 5 });
      assert.equal(created.status, 200, created.text);
      const row = created.json.runner as Json;
      assert.equal(row.url, heim.url, "ohne Schrägstrich am Ende");
      assert.equal(row.token, "${vault:runner/heim}");
      assert.deepEqual(row.attributes, { node: "node1", location: "home", labels: ["gpu", "ssd"] });
      assert.equal(row.max_sandboxes, 5);
      assert.equal(row.enabled, true);

      // The test looks with the token from the vault; the list shows what it found
      const tested = await call(app, "POST", "/api/runners/heim/test");
      assert.equal(tested.status, 200, tested.text);
      assert.equal(tested.json.ok, true);
      assert.equal((tested.json.runner as Json).state, "ready");
      assert.equal((tested.json.runner as Json).arch, "arm64");
      assert.match(String((tested.json.runner as Json).version), /^\d+\.\d+\.\d+/);
      const list = await call(app, "GET", "/api/runners", undefined, TOKEN, "de");
      assert.equal(list.json.strategy, "least_loaded");
      const runners = list.json.runners as Json[];
      assert.deepEqual(runners.map((r) => [r.name, r.implicit, r.state]), [["default", true, "unusable"], ["heim", false, "ready"]]);
      // Without RUNNER_URL it would be the Docker of this machine
      assert.deepEqual([runners[0]!.kind, runners[1]!.kind], ["local", "runner"]);
      // Without RUNNER_URL and Docker the implicit runner says why, in the caller's language
      assert.equal(runners[0]!.detail, "kein Docker gefunden (DOCKER_HOST setzen oder Docker starten)");
      for (const r of [created, tested, list]) assert.ok(!r.text.includes(heim.token), "kein Token in einer Antwort");
      // The vault says who names the entry: the runner, so that no other form takes it over
      const entries = (await call(app, "GET", "/api/credentials?vault=runner")).json.credentials as Json[];
      assert.deepEqual(entries.find((c) => c.name === "heim")?.used_in, ["runner:heim"]);

      // A sandbox on it; an agent names it: the delete waits, get names both
      assert.equal((await rt.runners!.ensure(spec("agent-rechner"))).runner, "heim");
      assert.equal((await call(app, "POST", "/api/agents", { agent: agentDoc("rechner", { runners: ["heim"] }) })).status, 200);
      const got = await call(app, "GET", "/api/runners/heim");
      assert.deepEqual((got.json.placements as Json[]).map((p) => [p.id, p.scope]), [["agent-rechner", "agent"]]);
      assert.deepEqual(got.json.used_by, [{ agent: "rechner", triggers: [] }]);
      const inUse = await call(app, "DELETE", "/api/runners/heim");
      assert.equal(inUse.status, 409);
      assert.equal(inUse.json.code, "in_use");

      // Changes: expected_rev guards, an empty text removes an attribute, 0 removes the limit, switched off it drains
      const rev = Number(row.rev);
      assert.equal((await call(app, "PUT", "/api/runners/heim", { expected_rev: rev + 7, enabled: false })).status, 409);
      const changed = await call(app, "PUT", "/api/runners/heim", { expected_rev: rev, enabled: false, location: "", max_sandboxes: 0, labels: [] });
      assert.equal(changed.status, 200, changed.text);
      assert.deepEqual((changed.json.runner as Json).attributes, { node: "node1" });
      assert.equal((changed.json.runner as Json).max_sandboxes, undefined);
      assert.equal((changed.json.runner as Json).enabled, false);
      assert.equal((await rt.runners!.ensure(spec("agent-rechner"))).runner, "heim", "ausgeschaltet dient er seinen Sandboxen weiter");
      await assert.rejects(rt.runners!.ensure(spec("run-0193e9d4-0000-7000-8000-000000000a01")), /ausgeschaltet/);

      // The implicit runner: description, attributes and limits, never an address or a token; never deleted
      const url = await call(app, "PUT", "/api/runners/default", { url: heim.url });
      assert.equal(url.status, 400);
      assert.match(JSON.stringify(url.json.issues), /RUNNER_URL/);
      const described = await call(app, "PUT", "/api/runners/default", { description: "Docker dieses Rechners", location: "cloud" });
      assert.equal(described.status, 200, described.text);
      assert.equal((described.json.runner as Json).description, "Docker dieses Rechners");
      assert.deepEqual((described.json.runner as Json).attributes, { location: "cloud" });
      assert.equal((await call(app, "DELETE", "/api/runners/default")).status, 400);

      // The agent no longer names it: preview, then the delete; the agent's sandbox there is stranded
      assert.equal((await call(app, "PUT", "/api/agents/rechner", { agent: agentDoc("rechner") })).status, 200);
      const preview = await call(app, "DELETE", "/api/runners/heim");
      assert.equal(preview.json.done, false);
      assert.deepEqual(((preview.json.preview as Json).sandboxes as Json[]).map((s) => s.id), ["agent-rechner"]);
      assert.match(String((preview.json.preview as Json).effect), /stranded/);
      const done = await call(app, "DELETE", `/api/runners/heim?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
      assert.equal(done.status, 200, done.text);
      assert.deepEqual(done.json.stranded, ["agent-rechner"]);
      assert.equal((await call(app, "GET", "/api/runners/heim")).status, 404);
      assert.ok(heim.fake.boxes.has("agent-rechner"), "Runner und Dateien bleiben auf seinem Knoten");
    }, { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") });
  } finally {
    await heim.app.close();
  }
});

test("runners.* über MCP: die Werkzeuge lesen und schreiben wie REST; mit einem Standard-Token schreibt keins", async () => {
  const heim = await runnerNode("heim");
  try {
    await withServer(
      async (_rt, app) => {
        await app.listen({ port: 0, host: "127.0.0.1" });
        const port = (app.server.address() as AddressInfo).port;
        const connect = async (token: string): Promise<Client> => {
          const client = new Client({ name: "ergando-test", version: "1.0.0" });
          await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
          return client;
        };
        const body = (result: unknown): Json => JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}") as Json;
        const owner = await connect(TOKEN);
        const standard = await connect(String((await call(app, "POST", "/api/tokens", { name: "n8n" })).json.token));
        try {
          const refused = await standard.callTool({ name: "runners_create", arguments: { name: "heim", url: heim.url, token: "${env:RUNNER_TOKEN_HEIM}" } });
          assert.equal(refused.isError, true);
          assert.equal(body(refused).code, "forbidden");
          const created = await owner.callTool({ name: "runners_create", arguments: { name: "heim", url: heim.url, token: "${env:RUNNER_TOKEN_HEIM}", labels: ["gpu"] } });
          assert.notEqual(created.isError, true, JSON.stringify(created));
          const tested = body(await owner.callTool({ name: "runners_test", arguments: { name: "heim" } }));
          assert.equal(tested.ok, true, JSON.stringify(tested));
          const listed = body(await standard.callTool({ name: "runners_list", arguments: {} }));
          assert.deepEqual((listed.runners as Json[]).map((r) => r.name), ["default", "heim"]);
          assert.ok(!JSON.stringify(listed).includes(heim.token));
          const preview = body(await owner.callTool({ name: "runners_delete", arguments: { name: "heim" } }));
          assert.equal(preview.done, false);
          const done = body(await owner.callTool({ name: "runners_delete", arguments: { name: "heim", confirm_token: preview.confirm_token } }));
          assert.equal(done.done, true);
        } finally {
          await owner.close();
          await standard.close();
        }
      },
      { RUNNER_TOKEN_HEIM: heim.token },
    );
  } finally {
    await heim.app.close();
  }
});

test("sandboxes.list zeigt jeden Runner und die gestrandeten Sandboxen; sandboxes.reset in zwei Schritten setzt eine zurück, die nächste entsteht anderswo", async () => {
  const [a, b] = await Promise.all([runnerNode("a"), runnerNode("b")]);
  b.fake.machine = { load1: 3, cpus: 4 };
  try {
    await withServer(
      async (rt, app) => {
        rt.sandboxes = rt.runners!;
        assert.equal((await call(app, "POST", "/api/sources", { source: { name: "demo-postfach", kind: "manual" } })).status, 200);
        for (const n of [a, b]) {
          const res = await call(app, "POST", "/api/runners", { name: n.name, url: n.url, token: `\${env:RUNNER_TOKEN_${n.name.toUpperCase()}}` });
          assert.equal(res.status, 200, res.text);
        }
        assert.equal((await rt.runners!.ensure(spec("agent-rechner"))).runner, "a");
        assert.equal((await rt.runners!.ensure(spec("agent-zweiter", "zweiter"))).runner, "a");
        assert.equal((await call(app, "POST", "/api/agents", { agent: agentDoc("rechner") })).status, 200);
        const list = await call(app, "GET", "/api/sandboxes");
        assert.equal(list.status, 200, list.text);
        assert.deepEqual((list.json.sandboxes as Json[]).map((s) => [s.id, s.runner]), [["agent-rechner", "a"], ["agent-zweiter", "a"]]);
        assert.deepEqual((list.json.runners as Json[]).map((r) => r.name), ["default", "a", "b"]);
        assert.deepEqual(list.json.stranded, []);
        // The agent now wants only b: its sandbox on a waits for a human, validate says so
        assert.equal((await call(app, "PUT", "/api/agents/rechner", { agent: agentDoc("rechner", { runners: ["b"] }) })).status, 200);
        const listed = await call(app, "GET", "/api/sandboxes?agent=rechner");
        assert.deepEqual((listed.json.stranded as Json[]).map((s) => [s.id, s.runner, s.why]), [["agent-rechner", "a", "not_allowed"]]);
        const validated = await call(app, "POST", "/api/agents/validate", { agent: agentDoc("rechner", { runners: ["b"] }) });
        assert.ok((validated.json.notes as Json[]).some((n) => n.code === "placement_stranded"), validated.text);
        // a goes away for good: its other sandbox is stranded too
        await a.app.close();
        const record = await rt.runners!.store.get("a");
        assert.ok(await rt.runners!.store.delete("a", record!.rev));
        await rt.runners!.refresh();
        const gone = await call(app, "GET", "/api/sandboxes");
        assert.deepEqual((gone.json.stranded as Json[]).map((s) => [s.id, s.why]).sort(), [["agent-rechner", "deleted"], ["agent-zweiter", "deleted"]]);
        // The reset: a preview names the runner, the confirm forgets the placement
        const preview = await call(app, "POST", "/api/sandboxes/agent-rechner/reset");
        assert.equal(preview.status, 200, preview.text);
        assert.equal(preview.json.done, false);
        assert.equal((preview.json.preview as Json).runner, "a");
        assert.equal((preview.json.preview as Json).runner_state, "deleted");
        assert.equal(await rt.runners!.store.placement("agent-rechner").then((p) => p?.runner), "a", "die Vorschau ändert nichts");
        const done = await call(app, "POST", `/api/sandboxes/agent-rechner/reset?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
        assert.equal(done.status, 200, done.text);
        assert.deepEqual([done.json.done, done.json.runner, done.json.removed, done.json.reachable], [true, "a", false, false]);
        assert.equal(await rt.runners!.store.placement("agent-rechner"), null);
        assert.equal((await call(app, "POST", "/api/sandboxes/agent-rechner/reset")).status, 404);
        // The next one is made on b
        assert.equal((await rt.runners!.ensure({ ...spec("agent-rechner"), placement: { runners: ["b"] } })).runner, "b");
        // A standard token resets as it deletes a sandbox (sandboxes.delete): in two steps
        const standard = String((await call(app, "POST", "/api/tokens", { name: "n8n" })).json.token);
        const asStandard = await call(app, "POST", "/api/sandboxes/agent-zweiter/reset", undefined, standard);
        assert.equal(asStandard.status, 200, "die Vorschau liest nur");
        const confirmed = await call(app, "POST", `/api/sandboxes/agent-zweiter/reset?confirm_token=${encodeURIComponent(String(asStandard.json.confirm_token))}`, undefined, standard);
        assert.equal(confirmed.status, 200, confirmed.text);
      },
      { RUNNER_TOKEN_A: a.token, RUNNER_TOKEN_B: b.token },
    );
  } finally {
    await Promise.all([a.app.close(), b.app.close()]);
  }
});

test("Zwei Schritte über mehrere Core-Prozesse: runners.delete und sandboxes.reset nehmen das Token, das ein anderer Prozess an derselben Datenbank ausgab", async () => {
  const a = await runnerNode("a");
  try {
    await withServer(
      async (rt, app) => {
        rt.sandboxes = rt.runners!;
        const res = await call(app, "POST", "/api/runners", { name: "a", url: a.url, token: "${env:RUNNER_TOKEN_A}" });
        assert.equal(res.status, 200, res.text);
        assert.equal((await rt.runners!.ensure(spec("agent-rechner"))).runner, "a");
        // The confirmations as the daemon's runtime has them, and another core process on the same database: it reads
        // the same key, so a preview it gave holds here
        const db = (rt.store as MongoStateStore).connection().db;
        rt.confirm = await SharedConfirm.open(db);
        const other = await SharedConfirm.open(db);
        const placement = await rt.runners!.store.placement("agent-rechner");
        const reset = await call(app, "POST", `/api/sandboxes/agent-rechner/reset?confirm_token=${encodeURIComponent(other.token("sandboxes.reset", "agent-rechner", placement!.at))}`);
        assert.equal(reset.status, 200, reset.text);
        assert.deepEqual([reset.json.done, reset.json.runner, reset.json.removed], [true, "a", true]);
        assert.equal(await rt.runners!.store.placement("agent-rechner"), null, "the reset happened");
        const record = await rt.runners!.store.get("a");
        const token = other.token("runners.delete", "a", String(record!.rev));
        const deleted = await call(app, "DELETE", `/api/runners/a?confirm_token=${encodeURIComponent(token)}`);
        assert.equal(deleted.status, 200, deleted.text);
        assert.equal(deleted.json.done, true);
        assert.equal(await rt.runners!.store.get("a"), null);
        // Once over every process: the token is used up
        assert.equal(await other.consume("runners.delete", "a", token, String(record!.rev)), false);
      },
      { RUNNER_TOKEN_A: a.token },
    );
  } finally {
    await a.app.close();
  }
});

test("/health nennt die Runner: wie viele und wie viele bereit für jeden, jeden einzelnen nur mit dem Start-Token", async () => {
  const heim = await runnerNode("heim");
  heim.fake.egressProxy = "10.9.0.1:3128";
  try {
    await withServer(
      async (rt, app) => {
        rt.sandboxes = rt.runners!;
        assert.equal((await call(app, "POST", "/api/runners", { name: "heim", url: heim.url, token: "${env:RUNNER_TOKEN_HEIM}" })).status, 200);
        assert.equal((await call(app, "POST", "/api/runners/heim/test")).json.ok, true);
        const open = await app.inject({ method: "GET", url: "/health" });
        const sandbox = open.json().sandbox as Json;
        assert.deepEqual(sandbox.runners, { total: 1, ready: 1 });
        assert.ok(!open.body.includes("heim"), "kein Name ohne Token");
        const owner = await app.inject({ method: "GET", url: "/health", headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" } });
        const list = ((owner.json().sandbox as Json).runners as Json).list as Json[];
        assert.deepEqual(list.map((r) => [r.name, r.state, r.enabled]), [["default", "unusable", true], ["heim", "ready", true]]);
        assert.match(String(list[1]!.version), /^\d+\.\d+\.\d+/);
        assert.equal((list[1]!.egress as Json).state, "off", "ohne Egress-Proxy des Cores ist die Allowlist aus");
        // A wrong token learns nothing more
        const wrong = await app.inject({ method: "GET", url: "/health", headers: { authorization: "Bearer falsch" } });
        assert.equal(wrong.statusCode, 200);
        assert.equal(((wrong.json().sandbox as Json).runners as Json).list, undefined);
      },
      { RUNNER_TOKEN_HEIM: heim.token },
    );
  } finally {
    await heim.app.close();
  }
});

test("agents.validate nennt Platzierungen, die kein Runner bedienen kann; ein Trigger darf Runner und Attribute nur enger machen", async () => {
  const [heim, wolke] = await Promise.all([runnerNode("heim"), runnerNode("wolke")]);
  wolke.fake.egressHealth = { state: "off", reason: { key: "egress.no_upstream" } };
  try {
    await withServer(
      async (rt, app) => {
        rt.sandboxes = rt.runners!;
        assert.equal((await call(app, "POST", "/api/sources", { source: { name: "demo-postfach", kind: "manual" } })).status, 200);
        assert.equal((await call(app, "POST", "/api/runners", { name: "heim", url: heim.url, token: "${env:RUNNER_TOKEN_HEIM}", location: "home", enabled: false })).status, 200);
        assert.equal((await call(app, "POST", "/api/runners", { name: "wolke", url: wolke.url, token: "${env:RUNNER_TOKEN_WOLKE}", location: "cloud" })).status, 200);
        for (const n of ["heim", "wolke"]) await call(app, "POST", `/api/runners/${n}/test`);
        const notes = async (doc: Json): Promise<Array<[string, string]>> => {
          const res = await call(app, "POST", "/api/agents/validate", { agent: doc });
          assert.equal(res.json.valid, true, res.text);
          return ((res.json.notes as Json[] | undefined) ?? []).map((n) => [String(n.code), String(n.path)]);
        };
        // Nothing named: no note of runners
        assert.deepEqual((await notes(agentDoc("a"))).filter(([c]) => c.startsWith("placement") || c.startsWith("runner")), []);
        assert.deepEqual(await notes(agentDoc("a", { runners: ["gibt-es-nicht"] })), [["runner_unknown", "sandbox.runners"], ["placement_impossible", "sandbox"]]);
        assert.deepEqual(await notes(agentDoc("a", { requires: { location: "mars" } })), [["placement_impossible", "sandbox"]]);
        assert.deepEqual(await notes(agentDoc("a", { requires: { location: "home" } })), [["placement_disabled", "sandbox"]]);
        // The network allowlist on wolke only, which does not reach the egress proxy
        const allow = { ...agentDoc("a", { runners: ["wolke"] }), policy: { network: "allowlist", allow_hosts: ["api.example.com"] } };
        assert.ok((await notes(allow)).some(([c]) => c === "placement_no_egress"));
        // A trigger that narrows: fine with a sandbox per run; with the agent's one sandbox a note says what it means
        assert.deepEqual(await notes(agentDoc("a", { runners: ["heim", "wolke"], scope: "run" }, { sandbox: { runners: ["wolke"] } })), []);
        assert.deepEqual(await notes(agentDoc("a", { runners: ["heim", "wolke"] }, { sandbox: { runners: ["wolke"] } })), [["placement_shared", "triggers[0].sandbox"]]);
        // One that widens: an issue, not saved
        const wide = await call(app, "POST", "/api/agents/validate", { agent: agentDoc("a", { runners: ["wolke"] }, { sandbox: { runners: ["wolke", "heim"] } }) });
        assert.equal(wide.json.valid, false);
        assert.deepEqual((wide.json.issues as Json[]).map((i) => [i.path, i.code]), [["triggers[0].sandbox.runners", "widens"]]);
        assert.match(String((wide.json.issues as Json[])[0]!.message), /"heim"/);
        const conflict = await call(app, "POST", "/api/agents/validate", { agent: agentDoc("a", { requires: { location: "cloud" } }, { sandbox: { requires: { location: "home" } } }) });
        assert.deepEqual((conflict.json.issues as Json[]).map((i) => [i.path, i.code]), [["triggers[0].sandbox.requires.location", "widens"]]);
        // A trigger may require more than its agent: labels add up, a location where the agent says none
        const more = await call(app, "POST", "/api/agents/validate", { agent: agentDoc("a", { requires: { labels: ["gpu"] } }, { sandbox: { requires: { location: "cloud", labels: ["ssd"] } } }) });
        assert.equal(more.json.valid, true, more.text);
        // The same runner twice is a mistake
        const twice = await call(app, "POST", "/api/agents/validate", { agent: agentDoc("a", { runners: ["wolke", "wolke"] }) });
        assert.deepEqual((twice.json.issues as Json[]).map((i) => [i.path, i.code]), [["sandbox.runners", "duplicate"]]);
      },
      { RUNNER_TOKEN_HEIM: heim.token, RUNNER_TOKEN_WOLKE: wolke.token },
    );
  } finally {
    await Promise.all([heim.app.close(), wolke.app.close()]);
  }
});

/** A raw WebSocket handshake at the core's tunnel: the status it answers */
function handshake(port: number, key: string): Promise<{ status: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: TUNNEL_PATH,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), Authorization: `Bearer ${key}` },
      agent: false,
    });
    req.on("upgrade", (res, socket: Socket) => resolve({ status: res.statusCode ?? 0, socket }));
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, socket: res.socket });
    });
    req.on("error", reject);
    req.end();
  });
}

test("Der Egress-Tunnel nimmt jeden Runner mit dem Schlüssel aus seinem eigenen Token an, einen gelöschten nicht mehr", async () => {
  const heim = await runnerNode("heim");
  const listener = createNetServer((s) => s.destroy());
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  try {
    await withServer(
      async (rt, app) => {
        await app.listen({ port: 0, host: "127.0.0.1" });
        const port = (app.server.address() as AddressInfo).port;
        rt.egress = { listening: { host: "127.0.0.1", port: (listener.address() as AddressInfo).port } } as unknown as EgressService;
        try {
          assert.equal((await handshake(port, tunnelKey(heim.token))).status, 401, "noch kein Runner mit diesem Token");
          assert.equal((await call(app, "POST", "/api/runners", { name: "heim", url: heim.url, token: "${env:RUNNER_TOKEN_HEIM}" })).status, 200);
          // Its relay's probe gets through with its own token's key, never with the token itself
          const relay = new EgressTunnelClient({ url: `ws://127.0.0.1:${port}${TUNNEL_PATH}`, token: heim.token });
          assert.deepEqual(await relay.probe(), { state: "enforced" });
          assert.equal((await handshake(port, heim.token)).status, 401, "das Token selbst öffnet nichts");
          // Deleted, it is gone from the tunnel at once
          const preview = await call(app, "DELETE", "/api/runners/heim");
          assert.equal((await call(app, "DELETE", `/api/runners/heim?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`)).json.done, true);
          assert.equal((await handshake(port, tunnelKey(heim.token))).status, 401);
        } finally {
          rt.egress = undefined;
        }
      },
      { RUNNER_TOKEN_HEIM: heim.token },
    );
  } finally {
    await heim.app.close();
    await new Promise<void>((r) => listener.close(() => r()));
  }
});

test("ERGANDO_RUNNER_STRATEGY: leer heißt least_loaded, eine unbekannte Strategie hält den Start an", () => {
  assert.equal(parseStrategy(undefined), "least_loaded");
  assert.equal(parseStrategy(" "), "least_loaded");
  assert.equal(parseStrategy("first_fit"), "first_fit");
  assert.equal(parseStrategy("round_robin"), "round_robin");
  assert.throws(() => parseStrategy("zufall"), /ERGANDO_RUNNER_STRATEGY: „zufall“ ist keine Strategie/);
});

test("deploy/compose.runner.yaml: ein Runner auf einem anderen Host bekommt sein Token und nichts vom Core", async () => {
  const doc = loadYaml(await readFile(new URL("../../deploy/compose.runner.yaml", import.meta.url), "utf8")) as { services: Record<string, { environment: Record<string, string>; runtime?: string; build: { target: string } }> };
  assert.deepEqual(Object.keys(doc.services), ["runner"]);
  const runner = doc.services.runner!;
  assert.equal(runner.build.target, "runner");
  assert.equal(runner.runtime, "sysbox-runc");
  assert.deepEqual(Object.keys(runner.environment).sort(), ["RUNNER_TOKEN", "RUNNER_TRUST_PROXY", "SANDBOX_BLOCK_CIDRS", "SANDBOX_DISK_FLOOR", "SANDBOX_EGRESS_UPSTREAM", "STOP_GRACE_SECONDS"]);
  assert.match(runner.environment.RUNNER_TOKEN!, /:\?/, "ohne Token startet er nicht");
  assert.equal(runner.environment.RUNNER_TRUST_PROXY, "${RUNNER_TRUST_PROXY:-1}", "hinter dem Reverse-Proxy des Hosts");
  assert.equal("ports" in runner, false, "a reverse proxy in front, no port of its own");
  // The published image the docs offer in place of the build is the release's image of the same target
  const release = loadYaml(await readFile(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8")) as {
    jobs: { image: { strategy: { matrix: { image: Array<{ name: string; target: string }> } } } };
  };
  assert.ok(release.jobs.image.strategy.matrix.image.some((i) => i.name === "ergando-runner" && i.target === runner.build.target));
  for (const doc of ["docs/OPERATIONS.md", "docs/OPERATIONS.de.md"]) {
    assert.match(await readFile(new URL(`../../${doc}`, import.meta.url), "utf8"), /ghcr\.io\/jungherz\/ergando-runner/, doc);
  }
});
