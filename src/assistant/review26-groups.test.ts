// The assistant and groups, with a fake model: a change of where a
// live agent's trigger runs its sandbox (trigger.sandbox) needs the click as
// the agent's own sandbox does; its guard reads only what the person's token
// reaches, so a card tells a token limited to group sued nothing of group
// nord (an approval, a host, an entry of the vault, an agent's version and
// reasons), and a group out of reach named for a new thing is refused before
// its vault is read; and it runs or proposes only what it was offered: an
// operation closed to the token is refused, and moving a vault or an external
// MCP server into another group is not proposed at all.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { withTenants } from "../testing/tenants.js";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { ModelCaller, ModelCallOptions, ModelTurn } from "../model/types.js";
import { AssistantService } from "./service.js";
import { AssistantStore } from "./store.js";
import { agentChanges } from "./guard.js";
import { parseAgent } from "../registry/index.js";

type Json = Record<string, unknown>;

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: Json, token = TOKEN) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "en" }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

let seq = 0;
function turn(opts: { text?: string; calls?: Array<{ name: string; args: Json }> }): ModelTurn {
  const calls = (opts.calls ?? []).map((c) => ({ id: `toolu_r26_${++seq}`, name: c.name, args: c.args }));
  return {
    stopReason: calls.length > 0 ? "tool_use" : "end_turn",
    text: opts.text ?? "",
    toolCalls: calls,
    content: [...(opts.text ? [{ type: "text", text: opts.text }] : []), ...calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.args }))],
    usage: { in: 100, out: 10 },
    costUsd: 0.001,
  };
}

/** A model that answers by a script, one step per turn; it keeps the messages it was given and the tools it was offered */
function scripted(steps: Array<() => ModelTurn>): { call: ModelCaller; seen: Array<ModelCallOptions["messages"]>; offered: string[][] } {
  const seen: Array<ModelCallOptions["messages"]> = [];
  const offered: string[][] = [];
  const call: ModelCaller = async (opts) => {
    seen.push(structuredClone(opts.messages));
    offered.push(opts.tools.map((x) => x.name));
    const step = steps[seen.length - 1];
    if (!step) throw new Error(`the script has no turn ${seen.length}`);
    return step();
  };
  return { call, seen, offered };
}

function useModel(rt: Runtime, model: ModelCaller): void {
  const store = new AssistantStore((rt.store as MongoStateStore).connection().db);
  rt.assistant = new AssistantService({ store, resolve: () => ({ ok: true, provider: "", model: "fake-model", call: model }), maxTokens: 8000 });
}

/** One message of the token with the given model turns */
async function ask(rt: Runtime, app: FastifyInstance, token: string, steps: Array<() => ModelTurn>) {
  const model = scripted(steps);
  useModel(rt, model.call);
  const res = await call(app, "POST", "/api/assistant/ask", { message: "Bitte erledigen" }, token);
  assert.equal(res.status, 200, res.text);
  return { res, seen: model.seen, offered: model.offered };
}

type Entry = Json & { kind: string; op?: string; why?: Json[]; reach?: Json; secrets?: Json[]; status?: number; error?: string; refused?: boolean };
const entriesOf = (res: { json: Json }): Entry[] => (res.json["conversation"] as { entries: Entry[] }).entries;
const proposals = (res: { json: Json }): Entry[] => entriesOf(res).filter((e) => e.kind === "proposal");
const toolRows = (res: { json: Json }): string[] => entriesOf(res).flatMap((e) => (e.kind === "tool" ? [`${String(e.op)} ${String(e.status)}`] : []));

const HAND = { id: "hand", source: "hand", match: { unseen_only: false } };

test("Assistent: wohin ein Trigger eines eingeschalteten Agenten seine Sandbox legt, braucht den Klick wie beim Agenten selbst", () => {
  const saved = parseAgent({ name: "laufend", description: "An", tools: ["sandbox.exec", "notify.log"], triggers: [HAND] });
  const atAgent = parseAgent({ name: "laufend", description: "An", tools: ["sandbox.exec", "notify.log"], sandbox: { runners: ["wolke"] }, triggers: [HAND] });
  const atTrigger = parseAgent({ name: "laufend", description: "An", tools: ["sandbox.exec", "notify.log"], triggers: [{ ...HAND, sandbox: { runners: ["wolke"] } }] });
  const off = parseAgent({ name: "laufend", description: "An", enabled: false, tools: ["sandbox.exec", "notify.log"], triggers: [HAND] });
  const offMoved = parseAgent({ name: "laufend", description: "An", enabled: false, tools: ["sandbox.exec", "notify.log"], triggers: [{ ...HAND, sandbox: { requires: { location: "home" } } }] });
  assert.ok(saved.ok && atAgent.ok && atTrigger.ok && off.ok && offMoved.ok);
  // The agent's sandbox placed elsewhere: a proposal
  assert.deepEqual(agentChanges(saved.value, atAgent.value), [{ code: "changes_live", field: "sandbox" }]);
  // A trigger's too: its runs would run elsewhere at once
  assert.deepEqual(agentChanges(saved.value, atTrigger.value), [{ code: "changes_live", trigger: "hand", field: "sandbox" }]);
  // An agent that is off starts nothing: the same change runs at once
  assert.deepEqual(agentChanges(off.value, offMoved.value), []);
});

test("Assistent: ein Token der Gruppe sued erfährt über die Vorschläge nichts von Agent, MCP-Server und Quelle der Gruppe nord", () =>
  withServer(
    async (rt, app) => {
      for (const g of [{ id: "nord", name: "Nord" }, { id: "sued", name: "Süd" }]) assert.equal((await call(app, "POST", "/api/groups", g)).status, 200);
      assert.equal((await call(app, "POST", "/api/sources", { source: { name: "nord-hand", kind: "manual" }, group: "nord" })).status, 200);
      // Nord's agent asks for approval before notify.log
      const lohn = { name: "nord-lohn", description: "Nord", tools: ["notify.log"], policy: { approval: ["notify.log"] }, triggers: [{ id: "gehaltsabrechnung", source: "nord-hand", match: {} }] };
      const created = await call(app, "POST", "/api/agents", { agent: lohn, group: "nord" });
      assert.equal(created.status, 200, created.text);
      // Nord's MCP server on an internal host, nord's mailbox with its password in nord's vault
      const mcp = await call(app, "POST", "/api/mcp-servers", { name: "nord-intern", url: "http://127.0.0.1:9/mcp", group: "nord" });
      assert.equal(mcp.status, 200, mcp.text);
      const saved = await rt.agentRegistry.saveSource({ name: "nord-imap", kind: "imap", params: { host: "imap.test", user: "lohn@nord.test", password: "${vault:quellen-nord/nord-imap-passwort}" } }, { group: "nord" });
      assert.ok(saved.ok);

      const sued = (await rt.tokens!.create("sued-browser", { rights: "standard", groups: ["sued"] })).token;
      // Over REST all three are unknown to it
      assert.equal((await call(app, "GET", "/api/agents/nord-lohn", undefined, sued)).status, 404);
      assert.equal((await call(app, "GET", "/api/mcp-servers/nord-intern", undefined, sued)).status, 404);
      assert.equal((await call(app, "GET", "/api/sources/nord-imap", undefined, sued)).status, 404);

      const { res, seen } = await ask(rt, app, sued, [
        () =>
          turn({
            calls: [
              { name: "agents_update", args: { name: "nord-lohn", agent: { ...lohn, policy: {} } } },
              { name: "mcp_servers_test", args: { name: "nord-intern" } },
              { name: "sources_update", args: { name: "nord-imap", source: { name: "nord-imap", kind: "manual" } } },
            ],
          }),
        () => turn({ text: "Fertig." }),
      ]);
      const shown = JSON.stringify({ model: seen[1], entries: entriesOf(res) });
      const leaks = [
        ["the approval of nord's agent", /lifts the approval/],
        ["the host of nord's MCP server", /127\.0\.0\.1:9/],
        ["the vault entry of nord's mailbox", /quellen-nord\/nord-imap-passwort/],
      ].filter(([, re]) => (re as RegExp).test(shown)).map(([what]) => what);
      assert.deepEqual(leaks, [], `shown to group sued: ${JSON.stringify(proposals(res).map((p) => ({ op: p.op, why: p.why, reach: p.reach })))}`);
      // Treated as unknown things: the update and the change of the source answer 404 at once, the test of a server
      // it does not know is a card without a host, as for a server that does not exist
      assert.deepEqual(toolRows(res), ["agents.update 404", "sources.update 404"]);
      assert.deepEqual(
        proposals(res).map((p) => ({ op: p.op, why: p.why, reach: p.reach })),
        [{ op: "mcp_servers.test", why: undefined, reach: undefined }],
      );
      // Nord's agent kept its approval
      const after = await call(app, "GET", "/api/agents/nord-lohn");
      assert.deepEqual(((after.json["spec"] as Json)["policy"] as Json)["approval"], ["notify.log"]);
    },
    { ERGANDO_MCP_ALLOW_LOCAL: "true" },
  ));

test("Assistent: ein Token der Gruppe sued bekommt zur Änderung eines Agenten der Gruppe nord keine Karte mit dessen Version und Gründen, sondern das 404 der Operation", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const start = w.tenants["alpha"]!.start;
      const ok = async (token: string, method: "POST" | "PUT", url: string, body: Json): Promise<Json> => {
        const res = await w.call(token, method, url, body);
        assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.json)}`);
        return res.json;
      };
      await ok(start, "POST", "/api/groups", { id: "nord", name: "Nord" });
      await ok(start, "POST", "/api/groups", { id: "sued", name: "Süd" });
      await ok(start, "POST", "/api/skills", { files: { "SKILL.md": "---\nname: nordonly-skill\ndescription: Rechnungen prüfen\nallowed-tools: notify.log\n---\n# Rechnungen\n" } });
      await ok(start, "POST", "/api/agents", {
        agent: { name: "nordonly-agent", description: "nord", tools: ["notify.log", "notify.escalate", "memory.read"], skills: ["nordonly-skill"], sandbox: { runners: ["default"] }, triggers: [] },
        group: "nord",
      });
      const suedStd = String((await ok(start, "POST", "/api/tokens", { name: "sued-std", groups: ["sued"] }))["token"]);
      const rt = await w.host.runtime("alpha");
      assert.ok(!("refused" in rt));
      const model = scripted([
        () => turn({ calls: [{ name: "agents_update", args: { name: "nordonly-agent", agent: { name: "nordonly-agent", description: "x", tools: ["notify.log", "notify.escalate", "memory.read", "mail.forward"], triggers: [] } } }] }),
        () => turn({ text: "fertig" }),
      ]);
      useModel(rt, model.call);
      const res = await w.call(suedStd, "POST", "/api/assistant/ask", { message: "Ändere nordonly-agent" }, { "accept-language": "en" });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const entries = (res.json["conversation"] as { entries: Entry[] }).entries;
      assert.equal(entries.some((e) => e.kind === "proposal"), false, `a card about nord's agent: ${JSON.stringify(entries)}`);
      assert.deepEqual(entries.flatMap((e) => (e.kind === "tool" ? [`${String(e.op)} ${String(e.status)}`] : [])), ["agents.update 404"]);
      // What the model read of the call: the operation's 404, neither the saved version nor the reasons
      const told = JSON.stringify(model.seen[1]);
      assert.doesNotMatch(told, /expected_version|widens tools|changes skills|changes sandbox/, told.slice(-600));
      // The agent stays as it was
      const agent = await w.call(start, "GET", "/api/agents/nordonly-agent");
      assert.deepEqual((agent.json["spec"] as Json)["tools"], ["notify.log", "notify.escalate", "memory.read"]);
    },
    { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") },
  ));

test("Assistent: eine Gruppe außer Reichweite für eine neue Quelle oder einen neuen MCP-Server wird abgewiesen, bevor ihr Tresor gelesen wird", () =>
  withServer(
    async (rt, app) => {
      for (const g of [{ id: "nord", name: "Nord" }, { id: "sued", name: "Süd" }]) assert.equal((await call(app, "POST", "/api/groups", g)).status, 200);
      const sued = (await rt.tokens!.create("sued-browser", { rights: "standard", groups: ["sued"] })).token;
      const { res, seen } = await ask(rt, app, sued, [
        () =>
          turn({
            calls: [
              { name: "sources_create", args: { source: { name: "nord-neu", kind: "imap", params: { host: "imap.test", user: "a@nord.test" } }, group: "nord" } },
              { name: "mcp_servers_create", args: { name: "nord-neu", url: "https://mcp.nord.test/mcp", auth: "bearer", group: "nord" } },
              { name: "mcp_servers_create", args: { name: "nord-plain", url: "https://mcp.nord.test/mcp", group: "nord" } },
            ],
          }),
        () => turn({ text: "Fertig." }),
      ]);
      // Neither proposed nor read: each refused as the operation refuses a group out of reach
      assert.deepEqual(proposals(res), []);
      assert.deepEqual(toolRows(res), ["sources.create 404", "mcp_servers.create 404", "mcp_servers.create 404"]);
      assert.doesNotMatch(JSON.stringify({ model: seen[1], entries: entriesOf(res) }), /quellen-nord|anbindungen-nord/);
      // Its own group works as before: the card names the entry in sued's vault
      const own = await ask(rt, app, sued, [
        () => turn({ calls: [{ name: "sources_create", args: { source: { name: "sued-neu", kind: "imap", params: { host: "imap.test", user: "a@sued.test" } } } }] }),
        () => turn({ text: "Fertig." }),
      ]);
      assert.deepEqual(
        proposals(own.res).map((p) => (p.secrets ?? []).map((s) => `${String(s["vault"])}/${String(s["entry"])}`)),
        [["quellen-sued/sued-neu-passwort"]],
      );
    },
    { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") },
  ));

test("Assistent: er schlägt nur vor, was ihm angeboten wurde und das Token des Menschen ausführen darf", () =>
  withServer(async (rt, app) => {
    assert.equal((await call(app, "POST", "/api/groups", { id: "sued", name: "Süd" })).status, 200);
    const sued = (await rt.tokens!.create("sued-browser", { rights: "full", groups: ["sued"] })).token;
    // Closed to the token: 403 group_scope over REST
    assert.equal((await call(app, "POST", "/api/groups", { id: "west", name: "West" }, sued)).status, 403);
    const { res, offered } = await ask(rt, app, sued, [
      () =>
        turn({
          calls: [
            { name: "groups_create", args: { id: "west", name: "West" } },
            { name: "skills_upload", args: { files: { "SKILL.md": "---\nname: west\ndescription: West\n---\n# West\n" } } },
          ],
        }),
      () => turn({ text: "Fertig." }),
    ]);
    assert.equal(offered[0]!.includes("groups_create"), false, "not among its tools");
    assert.equal(offered[0]!.includes("skills_upload"), false, "not among its tools");
    // Neither run nor proposed: each refused with the reason REST gives
    assert.deepEqual(proposals(res), []);
    assert.deepEqual(toolRows(res), ["groups.create 403", "skills.upload 403"]);
    const rows = entriesOf(res).filter((e) => e.kind === "tool");
    assert.ok(rows.every((e) => /limited to some groups/.test(String(e.error))), JSON.stringify(rows));
    assert.equal(((await call(app, "GET", "/api/groups")).json["groups"] as Json[]).some((g) => g["id"] === "west"), false);
  }));

test("Assistent: einen Tresor oder einen externen MCP-Server verschiebt er nicht in eine andere Gruppe, einen Agenten schlägt er dafür vor", () =>
  withServer(async (rt, app) => {
    for (const g of [{ id: "nord", name: "Nord" }]) assert.equal((await call(app, "POST", "/api/groups", g)).status, 200);
    assert.equal((await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).status, 200);
    assert.equal((await call(app, "POST", "/api/agents", { agent: { name: "rechnungseingang", description: "Rechnungen", tools: ["notify.log"], triggers: [HAND] } })).status, 200);
    const browser = (await rt.tokens!.create("browser", { rights: "full" })).token;
    const { res } = await ask(rt, app, browser, [
      () =>
        turn({
          calls: [
            { name: "groups_move", args: { id: "nord", kind: "vault", name: "anbindungen" } },
            { name: "groups_move", args: { id: "nord", kind: "mcp_server", name: "irgendwo" } },
            { name: "groups_move", args: { id: "nord", kind: "agent", name: "rechnungseingang" } },
          ],
        }),
      () => turn({ text: "Fertig." }),
    ]);
    assert.deepEqual(toolRows(res), ["groups.move 403", "groups.move 403"]);
    const rows = entriesOf(res).filter((e) => e.kind === "tool");
    assert.match(String(rows[0]?.error), /Moving a vault into another group stays with you/);
    assert.match(String(rows[1]?.error), /Moving an external MCP server into another group stays with you/);
    assert.deepEqual(
      proposals(res).map((p) => [p.op, (JSON.parse(String(p["args"])) as Json)["kind"]]),
      [["groups.move", "agent"]],
    );
  }));
