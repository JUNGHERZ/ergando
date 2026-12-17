// Operations of the web UI: the dry run of a draft checks it
// in the group the agent form chose, as agents.validate does; and a run's end
// says who cancelled it, and why the router, the dispatcher or a worker ended
// it, in the language of the request (detail_line beside the German detail,
// which the export keeps), as do the rows naming who decided.

import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import { cancelQueued } from "../engine/router.js";

type Json = Record<string, unknown>;

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: Json, token = TOKEN, lang = "en") {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": lang }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

async function ok(app: FastifyInstance, method: "POST" | "PUT", url: string, body: Json, token = TOKEN): Promise<Json> {
  const res = await call(app, method, url, body, token);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${res.text}`);
  return res.json;
}

/** The run's detail as runs.get says it in a language */
async function detailOf(app: FastifyInstance, runId: string, lang: string): Promise<string> {
  const got = await call(app, "GET", `/api/runs/${runId}`, undefined, TOKEN, lang);
  assert.equal(got.status, 200, got.text);
  return String((got.json["run"] as Json)["detail"]);
}

test("Probelauf: ein Entwurf wird in der Gruppe geprüft und getestet, die das Formular gewählt hat, wie agents.validate", () =>
  withServer(async (rt, app) => {
    await ok(app, "POST", "/api/groups", { id: "nord", name: "Nord" });
    await ok(app, "POST", "/api/groups", { id: "sued", name: "Süd" });
    await ok(app, "POST", "/api/sources", { source: { name: "nord-postfach", kind: "manual" }, group: "nord" });
    const draft = { name: "nord-neu", description: "Neu in Nord", tools: ["notify.log"], triggers: [{ id: "hand", source: "nord-postfach", match: {} }] };
    // The form checks the new agent in the group chosen in it: valid
    const validated = await call(app, "POST", "/api/agents/validate", { agent: draft, group: "nord" });
    assert.equal(validated.status, 200, validated.text);
    assert.equal(validated.json["valid"], true, validated.text);
    // Its dry run in the same group
    const dry = await call(app, "POST", "/api/agents/nord-neu/dryrun", { agent: draft, subject: "Test", text: "Hallo", group: "nord" });
    assert.equal(dry.status, 200, `the dry run refuses what validate and create accept: ${dry.status} ${dry.text}`);
    assert.equal(dry.json["draft"], true);
    // Without the group it is checked where a new agent would go (default): the source is in another group
    assert.equal((await call(app, "POST", "/api/agents/nord-neu/dryrun", { agent: draft, subject: "Test", text: "Hallo" })).status, 400);
    // A saved agent is tested where it is: a group goes only with a draft
    const saved = await call(app, "POST", "/api/agents/nord-neu/dryrun", { subject: "Test", group: "nord" });
    assert.equal(saved.status, 400, saved.text);
    assert.deepEqual((saved.json["issues"] as Json[]).map((i) => i["path"]), ["group"]);
    // A group out of the caller's reach is unknown, as to agents.validate
    const sued = (await rt.tokens!.create("sued-browser", { rights: "standard", groups: ["sued"] })).token;
    assert.equal((await call(app, "POST", "/api/agents/validate", { agent: draft, group: "nord" }, sued)).status, 404);
    assert.equal((await call(app, "POST", "/api/agents/nord-neu/dryrun", { agent: draft, subject: "Test", group: "nord" }, sued)).status, 404);
  }));

test("Läufe: ein abgebrochener Lauf sagt in der Sprache der Anfrage, wer ihn abbrach und warum; der Export behält die deutschen Worte", () =>
  withServer(async (rt, app) => {
    const runId = randomUUID();
    await seedRun(rt.store, { runId, skill: "demo/t", agent: "demo", trigger: "t", itemId: "item-1", subject: "Rechnung", mode: "agent", status: "queued" });
    const browser = (await rt.tokens!.create("browser", { rights: "full" })).token;
    const cancelled = await call(app, "POST", `/api/runs/${runId}/cancel`, { reason: "not needed" }, browser);
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal(await detailOf(app, runId, "en"), "Cancelled by token “browser” (full rights): not needed");
    assert.equal(await detailOf(app, runId, "de-DE"), "Abgebrochen von Token „browser“ (volle Rechte): not needed");
    // The list says it the same way
    const list = await call(app, "GET", "/api/runs?limit=5");
    assert.equal(((list.json["runs"] as Json[]).find((r) => r["run_id"] === runId) ?? {})["detail"], "Cancelled by token “browser” (full rights): not needed");
    // The export keeps the words the run was written with
    const exported = await call(app, "GET", `/api/runs/${runId}/export`);
    assert.equal((exported.json["run"] as Json)["detail"], "Abgebrochen von Token „browser“ (volle Rechte): not needed");

    // By the start token, without a reason
    const second = randomUUID();
    await seedRun(rt.store, { runId: second, skill: "demo/t", agent: "demo", trigger: "t", itemId: "item-2", subject: "Rechnung", mode: "agent", status: "queued" });
    assert.equal((await call(app, "POST", `/api/runs/${second}/cancel`, {})).status, 200);
    assert.equal(await detailOf(app, second, "en"), "Cancelled by start token");
    assert.equal(await detailOf(app, second, "de"), "Abgebrochen von Start-Token");
  }));

test("Läufe: die anderen Enden, die Ergando schreibt, in der Sprache der Anfrage: ein Agent, den es nicht mehr gibt, ein Item, das fehlt", () =>
  withServer(async (rt, app) => {
    // Cancelled from the queue by the router or the dispatcher
    const queued = randomUUID();
    await seedRun(rt.store, { runId: queued, skill: "weg/t", agent: "weg", trigger: "t", itemId: "item-3", subject: "Rechnung", mode: "agent", status: "queued" });
    const row = await rt.store.getRun(queued);
    assert.ok(row);
    await cancelQueued(rt.store, row, `Den Agenten "weg" gibt es nicht mehr`);
    assert.equal(await detailOf(app, queued, "en"), `The agent "weg" no longer exists`);
    assert.equal(await detailOf(app, queued, "de"), `Den Agenten "weg" gibt es nicht mehr`);
    // Given up by a worker that takes over a run it cannot go on with
    const running = randomUUID();
    await seedRun(rt.store, { runId: running, skill: "weg/t", agent: "weg", trigger: "t", itemId: "item-4", subject: "Rechnung", mode: "agent", status: "running" });
    await rt.runner.abandon(running, "Das Item fehlt in der Inbox; der Lauf lässt sich nicht fortsetzen");
    assert.equal(await detailOf(app, running, "en"), "The item is missing from the inbox; the run cannot go on");
    // Words the line does not fit stay as they are
    const other = randomUUID();
    await seedRun(rt.store, { runId: other, skill: "weg/t", agent: "weg", trigger: "t", itemId: "item-5", subject: "Rechnung", mode: "agent", status: "queued" });
    const otherRow = await rt.store.getRun(other);
    assert.ok(otherRow);
    await cancelQueued(rt.store, otherRow, "Aus einem anderen Grund");
    assert.equal(await detailOf(app, other, "en"), "Aus einem anderen Grund");
  }));

test("Läufe: wer eine Freigabe entschied, steht in der Sprache der Anfrage", () =>
  withServer(async (rt, app) => {
    const runId = randomUUID();
    await seedRun(rt.store, {
      runId,
      skill: "demo/t",
      agent: "demo",
      trigger: "t",
      itemId: "item-6",
      subject: "Rechnung",
      mode: "agent",
      status: "succeeded",
      events: [
        { type: "approval.requested", data: { call_id: "c1", tool: "mail.forward", args: {}, origin: "model" } },
        { type: "approval.decided", data: { call_id: "c1", tool: "mail.forward", decision: "approved", by: "Token „browser“ (volle Rechte)", channel: "rest" } },
      ],
    });
    const rows = async (lang: string) => ((await call(app, "GET", `/api/runs/${runId}`, undefined, TOKEN, lang)).json["events"] as Json[]).map((e) => e["detail"]);
    assert.ok((await rows("en")).includes("Approved by token “browser” (full rights)"), JSON.stringify(await rows("en")));
    assert.ok((await rows("de")).includes("Freigegeben von Token „browser“ (volle Rechte)"), JSON.stringify(await rows("de")));
  }));
