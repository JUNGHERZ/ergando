// End to end: an agent uses an external MCP server that
// signs in with OAuth, and an access token that ends in the middle of a run is
// renewed without the run failing. The external server is a second Ergando
// (its own database, its MCP server behind its own OAuth): the first one adds
// it, a human signs in through the one-time link (the consent form posted as a
// browser does), the tools are tested and pinned, an agent names one, and a
// run calls it twice; between the calls the second Ergando ends every access
// token. No token stands anywhere in clear, and the login link never reaches
// the run.

import { strict as assert } from "node:assert";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server/app.js";
import { makeRuntime, TOKEN } from "../testing/server.js";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { Runner } from "../engine/runner.js";
import { jobFromAgent } from "../engine/jobs.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import { McpService } from "./service.js";
import { entryRefOf } from "./oauth-entry.js";

type Json = Record<string, unknown>;
const auth = { authorization: `Bearer ${TOKEN}` };

async function listen(rt: Runtime, app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  (rt.config as { publicUrl: string }).publicUrl = base;
  return base;
}

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: Json): Promise<{ status: number; json: Json; text: string }> {
  const res = await app.inject({ method, url, headers: auth, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

const toolTurn = (calls: Array<[string, string, Record<string, unknown>]>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: calls.map(([id, name, args]) => ({ id, name, args })),
  content: calls.map(([id, name, args]) => ({ type: "tool_use", id, name: name.replace(/\./g, "__"), input: args })),
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

test("Ein Agent nutzt ein zweites Ergando als externen MCP-Server mit OAuth; ein mitten im Lauf abgelaufenes Token wird erneuert, der Lauf endet gut", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "ergando-mcp-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "ergando-mcp-b-"));
  const rtB = await makeRuntime(dirB);
  const appB = await buildServer(rtB);
  const rtA = await makeRuntime(dirA, { ERGANDO_MCP_ALLOW_LOCAL: "true", ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") });
  const appA = await buildServer(rtA);
  // What the MCP client and the operations log, for the check that no token is in it
  const lines: string[] = [];
  const unsubscribe = rtA.bus.subscribe((e) => {
    if (e.type === "log") lines.push(String((e.data as { line?: unknown }).line));
  });
  try {
    const baseB = await listen(rtB, appB);
    const baseA = await listen(rtA, appA);
    const { db: dbA } = (rtA.store as MongoStateStore).connection();
    const { db: dbB } = (rtB.store as MongoStateStore).connection();
    // The MCP client with a log the test reads (the runtime's says nothing in tests)
    await rtA.mcp?.close();
    const svc = new McpService({ db: dbA, box: rtA.secretBox ?? null, registry: rtA.registry, vault: rtA.vault ?? null, allowLocal: true, publicUrl: () => baseA, owner: "erstes", log: (l) => lines.push(l) });
    await svc.init();
    (rtA as { mcp?: McpService }).mcp = svc;

    // The server, with the default entry for its login
    const created = await call(appA, "POST", "/api/mcp-servers", { name: "zweites", description: "Ein zweites Ergando", url: `${baseB}/mcp`, auth: "oauth" });
    assert.equal(created.status, 200, created.text);
    assert.equal(((created.json.server as Json).auth as Json).credential, "${vault:anbindungen/mcp-zweites}");
    assert.equal(((created.json.server as Json).login as Json).state, "needs_login");
    // Not tested yet: without a login the server says so
    const before = await call(appA, "POST", "/api/mcp-servers/zweites/test");
    assert.equal(before.json.ok, false);
    assert.match(String(before.json.error), /needs a sign-in/);

    // ---------- The login, as a human does it in the browser ----------
    const login = await call(appA, "POST", "/api/mcp-servers/zweites/login");
    assert.equal(login.status, 200, login.text);
    const link = String(login.json.link);
    assert.ok(link.startsWith(`${baseA}/oauth/mcp-login/`), link);
    assert.equal(login.json.registration, "dcr", "ein lokales Ergando hat kein Client-Metadaten-Dokument: dynamische Registrierung");
    assert.ok(!login.text.includes(`${baseB}/oauth/authorize`), "die Antwort nennt nie die Autorisierungsadresse selbst");
    const opened = await fetch(link, { redirect: "manual" });
    assert.equal(opened.status, 302);
    assert.equal(opened.headers.get("referrer-policy"), "no-referrer");
    const authorize = new URL(opened.headers.get("location") ?? "");
    assert.equal(authorize.origin, baseB);
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorize.searchParams.get("resource"), `${baseB}/mcp`);
    // The link works once
    assert.equal((await fetch(link, { redirect: "manual" })).status, 410);
    // The consent page of the second Ergando, and the form posted with its start token
    const consent = await fetch(authorize, { redirect: "manual" });
    const html = await consent.text();
    assert.equal(consent.status, 200, html.slice(0, 300));
    const request = /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "";
    assert.ok(request, "das Formular trägt seine Anfrage");
    const decided = await fetch(`${baseB}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request, decision: "allow", start_token: TOKEN }).toString(),
    });
    assert.equal(decided.status, 303, "nach dem Formular weiter mit GET");
    const back = new URL(decided.headers.get("location") ?? "");
    assert.equal(`${back.origin}${back.pathname}`, `${baseA}/oauth/mcp-callback`);
    assert.equal(back.searchParams.get("iss"), baseB);
    const done = await fetch(back, { redirect: "manual", headers: { "accept-language": "de-DE,de;q=0.9" } });
    const page = await done.text();
    assert.equal(done.status, 200, page.slice(0, 500));
    assert.match(page, /angemeldet/);
    assert.ok(!/<script/i.test(page), "die Seite kommt ohne Skript aus");
    const signedIn = await call(appA, "GET", "/api/mcp-servers/zweites");
    const state = (signedIn.json.server as Json).login as Json;
    assert.equal(state.state, "ok");
    assert.equal(state.issuer, baseB);
    assert.equal(state.registration, "dcr");
    assert.ok(state.expires_at, "das Token läuft ab, und Ergando weiß wann");

    // ---------- Test and pin ----------
    const tested = await call(appA, "POST", "/api/mcp-servers/zweites/test");
    assert.equal(tested.json.ok, true, tested.text.slice(0, 500));
    assert.equal((tested.json.server_info as Json).name, "ergando");
    assert.ok(((tested.json.diff as Json).added as string[]).includes("agents_list"));
    const listed = (tested.json.tools as Json[]).find((t) => t.original === "agents_list");
    assert.equal(listed?.class, "none", "lesend: läuft auch im Trockenlauf");
    const pinned = await call(appA, "POST", "/api/mcp-servers/zweites/pin", { hash: tested.json.live_hash });
    assert.equal(pinned.status, 200, pinned.text.slice(0, 500));
    assert.ok(Number(pinned.json.pinned) > 0);
    assert.ok(rtA.registry.has("mcp.zweites.agents_list"));

    // ---------- An agent names one of its tools ----------
    assert.equal((await call(appA, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).status, 200);
    const agent = await call(appA, "POST", "/api/agents", {
      agent: {
        name: "recherche",
        description: "Fragt das zweite Ergando",
        tools: ["mcp.zweites.agents_list"],
        triggers: [{ id: "frage", source: "hand", match: { unseen_only: false }, task: "Frage das zweite Ergando nach seinen Agenten." }],
      },
    });
    assert.equal(agent.status, 200, agent.text.slice(0, 500));
    const tools = await call(appA, "GET", "/api/tools");
    const row = (tools.json.tools as Json[]).find((t) => t.name === "mcp.zweites.agents_list")?.mcp as Json | undefined;
    assert.deepEqual([row?.server, row?.original, row?.class], ["zweites", "agents_list", "none"]);

    // ---------- The run: a call, every access token ends, a second call ----------
    const ref = entryRefOf("${vault:anbindungen/mcp-zweites}")!;
    const first = (await svc.entries.read(ref)).value.tokens!;
    const seen: ModelCallOptions[] = [];
    const turns = [toolTurn([["tu_1", "mcp.zweites.agents_list", {}]]), toolTurn([["tu_2", "mcp.zweites.agents_list", {}]]), endTurn("Das zweite Ergando hat geantwortet.")];
    let turn = 0;
    const runner = new Runner(
      {
        mail: rtA.mail,
        store: rtA.store,
        ablageRoot: rtA.ablageRoot,
        model: "test",
        owner: "erstes",
        log: (l) => lines.push(l),
        callModel: async (o) => {
          seen.push(o);
          // Before the second call: the second Ergando ends every access token (as if it ran out early)
          if (turn === 1) await dbB.collection("oauth_tokens").updateMany({ kind: "access" }, { $set: { expires_at: new Date(Date.now() - 1_000) } });
          return turns[turn++]!;
        },
        mcp: { refresh: () => svc.refresh(), release: (runId) => svc.release(runId) },
      },
      rtA.registry,
    );
    const record = await rtA.agentRegistry.getAgent("recherche");
    const job = jobFromAgent(record!.spec);
    const msg = structuredClone(DEMO.find((d) => d.id === "m-001")!);
    await (rtA.mail as FakeMailAdapter).seed(msg);
    const res = await runner.processMail(job, msg);
    assert.equal(res.status, "ok", JSON.stringify(res).slice(0, 500));
    const run = await rtA.store.getRun(res.runId!);
    assert.equal(run?.status, "succeeded");
    // The model saw the pinned tool, on the wire as mcp__zweites__agents_list, its answers marked as data
    const defs = seen[0]!.tools.filter((t) => t.name.startsWith("mcp."));
    assert.deepEqual(
      defs.map((d) => d.name),
      ["mcp.zweites.agents_list"],
    );
    assert.match(defs[0]!.description, /externen MCP-Servers „zweites“/);
    const events = await rtA.store.eventsByRun(res.runId!);
    const results = events.filter((e) => e.type === "tool.result").map((e) => e.data as { name: string; ok: boolean; delivery?: string; summary?: string });
    assert.deepEqual(
      results.map((r) => [r.name, r.ok, r.delivery]),
      [
        ["mcp.zweites.agents_list", true, "none"],
        ["mcp.zweites.agents_list", true, "none"],
      ],
    );
    assert.match(results[1]!.summary ?? "", /DATENBLOCK/);
    // Renewed once, with rotation at the second Ergando; the new tokens are kept
    const second = (await svc.entries.read(ref)).value.tokens!;
    assert.notEqual(second.access_token, first.access_token);
    assert.notEqual(second.refresh_token, first.refresh_token);
    assert.equal(await dbB.collection("oauth_tokens").countDocuments({ kind: "refresh", rotated_at: { $exists: true } }), 1, "eine Erneuerung");
    const after = (await call(appA, "GET", "/api/mcp-servers/zweites")).json;
    assert.ok(((after.server as Json).login as Json).refreshed_at);
    assert.ok(lines.some((l) => /zweites: Token erneuert/.test(l)));
    assert.equal(svc.connections.open(), 0, "die Verbindung des Laufs ist zu");

    // ---------- No token anywhere in clear, no login link in the run ----------
    const secrets = [first.access_token, first.refresh_token!, second.access_token, second.refresh_token!];
    const answers = [
      after,
      (await call(appA, "GET", "/api/mcp-servers")).json,
      (await call(appA, "GET", "/api/credentials")).json,
      (await call(appA, "POST", "/api/mcp-servers/zweites/test")).json,
    ];
    const everything: string[] = [];
    for (const c of await dbA.listCollections().toArray()) everything.push(JSON.stringify(await dbA.collection(c.name).find({}).toArray()));
    const texts = [...everything, JSON.stringify(events), lines.join("\n"), JSON.stringify(answers), JSON.stringify(seen)];
    for (const text of texts) for (const s of secrets) assert.ok(!text.includes(s), `ein Token steht im Klartext: …${s.slice(-6)}`);
    assert.ok(!JSON.stringify(events).includes("/oauth/mcp-login/"), "der Anmelde-Link kommt nie in den Lauf");
  } finally {
    unsubscribe();
    await appA.close();
    await appB.close();
    await rtA.close();
    await rtB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});
