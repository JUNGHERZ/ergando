// runs.summary counts the runs per day or hour of their start
// in a time zone, as done, escalated, failed and open (the overview reads its
// figures from it); system.metrics names the input each agent's cache rate
// goes over, so rates add up over agents.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { StateStore } from "../core/store.js";

type Json = Record<string, unknown>;

async function get(app: FastifyInstance, url: string) {
  const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
  return { status: res.statusCode, body: res.json() as Json };
}

const BASE = { skill: "a/t", agent: "a", trigger: "t", mode: "agent" as const, source: "eingang" };

/** A run started at `at` (ISO) with the end it is given */
async function runAt(store: StateStore, id: string, at: string, status: "succeeded" | "escalated" | "failed" | "cancelled" | "running", summary = {}): Promise<void> {
  await seedRun(store, { ...BASE, runId: id, itemId: id, subject: id, status, summary: { detail: id, ...summary } });
  await (store as MongoStateStore).connection().db.collection("runs").updateOne({ run_id: id }, { $set: { ts_start: at } });
}

test("runs.summary zählt je Tag in der Zeitzone des Aufrufers: 23:30 UTC ist in Berlin schon der nächste Tag", () =>
  withServer(async (rt, app) => {
    await runAt(rt.store, "r1", "2026-12-08T10:00:00.000Z", "succeeded");
    await runAt(rt.store, "r2", "2026-12-08T23:30:00.000Z", "escalated");
    await runAt(rt.store, "r3", "2026-12-09T08:00:00.000Z", "failed");
    await runAt(rt.store, "r4", "2026-12-09T09:00:00.000Z", "cancelled");
    await runAt(rt.store, "r5", "2026-12-09T09:30:00.000Z", "running");
    const q = "since=2026-12-01T00:00:00Z&until=2026-12-31T00:00:00Z&buckets=day";
    const utc = (await get(app, `/api/runs/summary?${q}`)).body.summary as { buckets: Array<Json>; total: number };
    assert.equal(utc.total, 5);
    assert.deepEqual(utc.buckets, [
      { at: "2026-12-08", runs: 2, ok: 1, escalated: 1, skipped: 0, failed: 0, cancelled: 0, open: 0 },
      { at: "2026-12-09", runs: 3, ok: 0, escalated: 0, skipped: 0, failed: 1, cancelled: 1, open: 1 },
    ]);
    const berlin = (await get(app, `/api/runs/summary?${q}&tz=Europe/Berlin`)).body.summary as { buckets: Array<Json> };
    assert.deepEqual(berlin.buckets, [
      { at: "2026-12-08", runs: 1, ok: 1, escalated: 0, skipped: 0, failed: 0, cancelled: 0, open: 0 },
      { at: "2026-12-09", runs: 4, ok: 0, escalated: 1, skipped: 0, failed: 1, cancelled: 1, open: 1 },
    ]);
    // Per hour, in the zone
    const hours = (await get(app, "/api/runs/summary?since=2026-12-09T00:00:00Z&buckets=hour&tz=Europe/Berlin")).body.summary as { buckets: Array<Json> };
    assert.deepEqual(
      hours.buckets.map((b) => [b.at, b.runs]),
      [
        ["2026-12-09T09", 1],
        ["2026-12-09T10", 2],
      ],
    );
    // Without buckets nothing changes; an unknown zone is refused
    assert.equal((await get(app, `/api/runs/summary?since=2026-12-01T00:00:00Z`)).body.summary && "buckets" in ((await get(app, `/api/runs/summary?since=2026-12-01T00:00:00Z`)).body.summary as Json), false);
    const bad = await get(app, `/api/runs/summary?${q}&tz=Mars/Olympus`);
    assert.equal(bad.status, 400);
    assert.equal((await get(app, `/api/runs/summary?${q}&tz=..%2Fetc`)).status, 400);
  }));

test("system.metrics nennt die Grundlage der Cache-Trefferquote je Agent, so rechnet sie sich über Agenten zusammen", () =>
  withServer(async (rt, app) => {
    const now = new Date().toISOString();
    await runAt(rt.store, "m1", now, "succeeded", { tokens_in: 1000, cache_read: 3000 });
    await runAt(rt.store, "m2", now, "succeeded", { tokens_in: 1000 });
    const res = await get(app, "/api/metrics?days=7");
    assert.equal(res.status, 200);
    const [a] = res.body.agents as Array<{ cache_input: number; cache_read: number; cache_hit_rate: number | null }>;
    // Only the run that reports the cache counts: 1000 in plus 3000 read
    assert.equal(a?.cache_input, 4000);
    assert.equal(a?.cache_read, 3000);
    assert.equal(a?.cache_hit_rate, 0.75);
  }));
