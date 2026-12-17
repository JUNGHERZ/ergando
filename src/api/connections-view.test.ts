// A token names the door it was last used through
// (REST, MCP, the web UI), and webhooks.list gives each subscription the state
// of its newest delivery, for the dot in the list.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { TokenStore } from "../core/tokens.js";
import { newestDeliveries, type MongoStateStore } from "../core/store-mongo.js";

type Json = Record<string, unknown>;

async function call(app: FastifyInstance, method: "GET" | "POST", url: string, token = TOKEN, headers: Record<string, string> = {}, body?: Json) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...headers }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json() as Json };
}

test("Ein Token nennt die Tür, durch die es zuletzt kam: REST, MCP oder die Oberfläche, notiert mit dem Schreiben einmal die Minute", () =>
  withServer(async (rt, app) => {
    // The note's clock in the test's hand
    let clock = Date.now();
    rt.tokens = new TokenStore((rt.store as MongoStateStore).connection().db, () => clock);
    const made = await call(app, "POST", "/api/tokens", TOKEN, {}, { name: "claude-code" });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const token = String(made.json.token);
    const row = async (): Promise<{ last_used_via?: string | null; last_used_at?: string | null }> => {
      const list = (await call(app, "GET", "/api/tokens")).json as { tokens: Array<{ name: string; last_used_via?: string | null; last_used_at?: string | null }> };
      return list.tokens.find((x) => x.name === "claude-code") ?? {};
    };
    const via = async (): Promise<unknown> => (await row()).last_used_via;
    assert.equal(await via(), null);
    assert.equal((await call(app, "GET", "/api/stats", token)).status, 200);
    assert.equal(await via(), "rest");
    const noted = (await row()).last_used_at;
    // Another door within the minute writes nothing (else a token used through two doors in turn
    // would write on every call); the next note, a minute later, names the door of then
    assert.equal((await call(app, "GET", "/api/stats", token, { "x-ergando-client": "ui" })).status, 200);
    assert.deepEqual([await via(), (await row()).last_used_at], ["rest", noted]);
    clock += 61_000;
    assert.equal((await call(app, "GET", "/api/stats", token, { "x-ergando-client": "ui" })).status, 200);
    assert.equal(await via(), "ui");
    assert.equal((await row()).last_used_at, new Date(clock).toISOString());
    clock += 61_000;
    const mcp = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    });
    assert.ok(mcp.statusCode < 400, String(mcp.statusCode));
    assert.equal(await via(), "mcp");
  }));

test("webhooks.list nennt je Abo die neueste Zustellung samt Zustand", () =>
  withServer(async (rt, app) => {
    const sealed = { v: 1, iv: "", tag: "", data: "", key: "" } as never;
    await rt.store.createWebhook({ id: "w1", url: "https://hooks.example.org/a", events: ["run.finished"], agents: [], description: "", secret: sealed, secret_prefix: "whsec_ab" });
    await rt.store.createWebhook({ id: "w2", url: "https://hooks.example.org/b", events: ["run.failed"], agents: [], description: "", secret: sealed, secret_prefix: "whsec_cd" });
    await rt.store.addDelivery({ webhook_id: "w1", event: "run.finished", body: (id) => JSON.stringify({ id }) });
    const list = (await call(app, "GET", "/api/webhooks")).json as { webhooks: Array<{ id: string; last_delivery?: { state: string; status: number | null } }> };
    assert.deepEqual(list.webhooks.find((w) => w.id === "w1")?.last_delivery?.state, "pending");
    assert.equal(list.webhooks.find((w) => w.id === "w2")?.last_delivery, undefined);
  }));

/** The stages of a query plan, wherever they sit in it */
function stages(plan: unknown): string[] {
  const out: string[] = [];
  const walk = (p: unknown): void => {
    if (!p || typeof p !== "object") return;
    const stage = (p as { stage?: unknown }).stage;
    if (typeof stage === "string") out.push(stage);
    for (const v of Object.values(p)) walk(v);
  };
  walk(plan);
  return out;
}

test("webhooks.list: die neueste Zustellung je Abo nach der uuidv7-ID über den Index, ohne alle Zustellungen im Speicher zu sortieren", () =>
  withServer(async (rt, app) => {
    const sealed = { v: 1, iv: "", tag: "", data: "", key: "" } as never;
    for (const id of ["w0", "w1", "w2"]) {
      await rt.store.createWebhook({ id, url: `https://hooks.example.org/${id}`, events: ["run.finished"], agents: [], description: "", secret: sealed, secret_prefix: "whsec_ab" });
    }
    const deliveries = (rt.store as MongoStateStore).connection().db.collection<{ _id: string }>("webhook_deliveries");
    const base = Date.parse("2026-12-10T08:00:00.000Z");
    const doc = (webhook: string, id: string, at: number, state: string) => ({
      _id: id, webhook_id: webhook, event: "run.finished", run_id: null, agent: null, payload: "{}", state, created_at: new Date(at).toISOString(), next_at: "", attempts: [],
    });
    const docs = [];
    for (const w of ["w0", "w1", "w2"]) for (let i = 0; i < 100; i++) docs.push(doc(w, `0190a000-0000-7000-8000-${w}${String(i).padStart(10, "0")}`, base + i * 1000, "delivered"));
    // Two of w1 at the same instant: the later id is the newer, every time
    docs.push(doc("w1", "0190a000-0000-7000-8000-w1zz00000001", base + 500_000, "failed"));
    docs.push(doc("w1", "0190a000-0000-7000-8000-w1zz00000002", base + 500_000, "pending"));
    await deliveries.insertMany(docs as never[]);

    const plan = await deliveries.aggregate(newestDeliveries(["w0", "w1", "w2"])).explain("executionStats");
    assert.ok(!stages(plan).includes("SORT"), `kein Sortieren im Speicher: ${[...new Set(stages(plan))].join(", ")}`);
    const list = (await call(app, "GET", "/api/webhooks")).json as { webhooks: Array<{ id: string; last_delivery?: { state: string; at: string } }> };
    assert.deepEqual(
      list.webhooks.map((w) => [w.id, w.last_delivery?.state, w.last_delivery?.at]),
      [
        ["w0", "delivered", new Date(base + 99_000).toISOString()],
        ["w1", "pending", new Date(base + 500_000).toISOString()],
        ["w2", "delivered", new Date(base + 99_000).toISOString()],
      ],
    );
  }));
