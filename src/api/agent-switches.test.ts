// agents.update with a partial document: leaving
// `enabled` out keeps the saved switch, for the agent and for each trigger it keeps, instead of switching
// a stopped agent on; lifting a lock (`restricted`), also by leaving it out, takes the start token or a
// token with full rights.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";

type Json = Record<string, unknown>;

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT", url: string, body?: Json, token = TOKEN) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "en" }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

async function spec(app: FastifyInstance, name: string): Promise<Json> {
  const got = await call(app, "GET", `/api/agents/${name}`);
  assert.equal(got.status, 200, got.text);
  return got.json.spec as Json;
}

const trigger = (extra: Json = {}): Json => ({ id: "t", source: "hand", match: { unseen_only: false }, ...extra });

test("agents.update: ein weggelassenes enabled bleibt wie gespeichert, eine Sperre hebt nur ein Token mit vollen Rechten auf", () =>
  withServer(async (_rt, app) => {
    assert.equal((await call(app, "POST", "/api/sources", { source: { name: "hand", kind: "manual" } })).status, 200);
    const made = await call(app, "POST", "/api/agents", {
      agent: { name: "eins", description: "Test", tools: [], enabled: false, triggers: [trigger({ enabled: false })] },
    });
    assert.equal(made.status, 200, made.text);
    const client = await call(app, "POST", "/api/tokens", { name: "client" });
    const full = await call(app, "POST", "/api/tokens", { name: "admin", rights: "full" });
    const clientToken = String(client.json.token);
    const fullToken = String(full.json.token);

    // A partial document from a client: the agent and its trigger stay off
    const partial = await call(app, "PUT", "/api/agents/eins", { agent: { name: "eins", description: "Neu", tools: [], triggers: [trigger()] } }, clientToken);
    assert.equal(partial.status, 200, partial.text);
    let saved = await spec(app, "eins");
    assert.equal(saved.description, "Neu");
    assert.equal(saved.enabled, false, "a left-out enabled keeps the agent off");
    assert.equal((saved.triggers as Json[])[0]?.enabled, false, "and its trigger too");

    // Naming the switch still changes it
    const on = await call(app, "PUT", "/api/agents/eins", { agent: { name: "eins", description: "Neu", tools: [], enabled: true, triggers: [trigger({ enabled: true })] } }, clientToken);
    assert.equal(on.status, 200, on.text);
    saved = await spec(app, "eins");
    assert.equal(saved.enabled, true);
    assert.equal((saved.triggers as Json[])[0]?.enabled, true);

    // A new agent through agents.update takes the schema's default, as with agents.create
    const fresh = await call(app, "PUT", "/api/agents/zwei", { agent: { name: "zwei", description: "Test", tools: [], triggers: [trigger()] } }, clientToken);
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal((await spec(app, "zwei")).enabled, true);

    // A lock on the agent: a client token can neither leave it out nor drop it
    const lock = { reason: "KI-Verbot im Vertrag" };
    assert.equal((await call(app, "PUT", "/api/agents/eins", { agent: { ...(await spec(app, "eins")), restricted: lock } })).status, 200);
    const { restricted: _lock, ...unlocked } = await spec(app, "eins");
    const refused = await call(app, "PUT", "/api/agents/eins", { agent: unlocked }, clientToken);
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.json.code, "forbidden");
    assert.match(String(refused.json.hint ?? refused.json.message ?? refused.text), /lock/);
    assert.deepEqual((await spec(app, "eins")).restricted, lock, "the lock stays");
    // Keeping the lock while changing something else is fine
    const kept = await call(app, "PUT", "/api/agents/eins", { agent: { ...(await spec(app, "eins")), description: "Mit Sperre" } }, clientToken);
    assert.equal(kept.status, 200, kept.text);
    // A token with full rights lifts it
    const lifted = await call(app, "PUT", "/api/agents/eins", { agent: unlocked }, fullToken);
    assert.equal(lifted.status, 200, lifted.text);
    assert.equal((await spec(app, "eins")).restricted, undefined);

    // A lock on a trigger the document keeps: the same rule
    const withTriggerLock = await spec(app, "eins");
    const lockedTrigger = { ...((withTriggerLock.triggers as Json[])[0] as Json), restricted: lock };
    assert.equal((await call(app, "PUT", "/api/agents/eins", { agent: { ...withTriggerLock, triggers: [lockedTrigger] } })).status, 200);
    const { restricted: _t, ...openTrigger } = lockedTrigger;
    const refusedTrigger = await call(app, "PUT", "/api/agents/eins", { agent: { ...(await spec(app, "eins")), triggers: [openTrigger] } }, clientToken);
    assert.equal(refusedTrigger.status, 403, refusedTrigger.text);
    assert.deepEqual(((await spec(app, "eins")).triggers as Json[])[0]?.restricted, lock);
    // The start token lifts it
    assert.equal((await call(app, "PUT", "/api/agents/eins", { agent: { ...(await spec(app, "eins")), triggers: [openTrigger] } })).status, 200);
    assert.equal(((await spec(app, "eins")).triggers as Json[])[0]?.restricted, undefined);
  }));
