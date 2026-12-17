// The list of runs. Every run has its number, its model turns
// and, once ended, its duration; runs.list sorts by start, cost or duration
// (runs without a value last when descending) and pages without a gap or a
// double, its cursor bound to its order; runs.summary gives the figures of the
// summary row; outcome=none finds the runs that ended plainly; schema 5 brings
// older runs up once.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { makeMongoTestStore } from "../testing/store.js";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import { MongoStateStore } from "../core/store-mongo.js";
import type { NewEvent } from "../core/run-log.js";
import type { RunRow, RunsSummary } from "../core/store.js";

const get = async <T>(app: FastifyInstance, url: string, status = 200): Promise<T> => {
  const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.statusCode, status, `${url}: ${res.body.slice(0, 300)}`);
  return res.json<T>();
};

const turn: NewEvent = { type: "model.response", data: { turn: 1, content: [], stop_reason: "end_turn", usage: { in: 10, out: 5 } } };

/** Every run of a sort, page by page, as runs.list hands them out */
async function pages(app: FastifyInstance, query: string, limit = 2): Promise<string[]> {
  const ids: string[] = [];
  let cursor = "";
  for (let i = 0; i < 50; i++) {
    const page = await get<{ runs: RunRow[]; next_cursor?: string }>(app, `/api/runs?${query}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
    ids.push(...page.runs.map((r) => r.run_id));
    if (!page.next_cursor) return ids;
    cursor = page.next_cursor;
  }
  throw new Error("kein Ende");
}

test("Laufnummern: fortlaufend je Lauf, auch für einen neuen Versuch, ohne Lücke bei einem abgewiesenen Lauf", async () => {
  const ts = await makeMongoTestStore();
  try {
    for (const id of ["r-1", "r-2"]) await seedRun(ts.store, { runId: id, skill: "a/t", agent: "a", trigger: "t", itemId: `i-${id}`, mode: "agent", attempt: 1, status: "failed" });
    // The same item for the same agent again: refused, and it takes no number
    await assert.rejects(ts.store.createRun({ runId: "r-dup", skill: "a/t", agent: "a", trigger: "t", itemId: "i-r-1", mode: "agent", attempt: 1 }));
    const retry = await ts.store.retryRun("r-2", "r-3");
    assert.deepEqual([(await ts.store.getRun("r-1"))?.no, (await ts.store.getRun("r-2"))?.no, retry.no], [1, 2, 3]);
  } finally {
    await ts.cleanup();
  }
});

test("Durchgänge und Dauer: eine Modell-Antwort ist ein Durchgang, die Dauer steht am Ende", async () => {
  const ts = await makeMongoTestStore();
  try {
    await seedRun(ts.store, { runId: "r-d", skill: "a/t", agent: "a", trigger: "t", itemId: "i-d", mode: "agent", events: [turn, turn, turn] });
    const { epoch } = await seedRun(ts.store, { runId: "r-open", skill: "a/t", agent: "a", trigger: "t", itemId: "i-open", mode: "agent", status: "running", events: [turn] });
    const ended = (await ts.store.getRun("r-d"))!;
    assert.equal(ended.turns, 3);
    assert.equal(typeof ended.duration_ms, "number");
    assert.equal(ended.duration_ms, Date.parse(ended.ts_end!) - Date.parse(ended.ts_start));
    const open = (await ts.store.getRun("r-open"))!;
    assert.deepEqual([open.turns, open.duration_ms], [1, null], "ein laufender Lauf hat noch keine Dauer");
    await ts.store.appendEvent("r-open", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    assert.equal(typeof (await ts.store.getRun("r-open"))?.duration_ms, "number");
  } finally {
    await ts.cleanup();
  }
});

test("runs.list sortiert nach Kosten und Dauer, Läufe ohne Wert zuletzt (absteigend) oder zuerst (aufsteigend), und blättert lückenlos", () =>
  withServer(async (rt, app) => {
    const costs = [0.03, null, 0.01, 0.03, null, 0.02, 0.05];
    for (const [i, c] of costs.entries()) {
      await seedRun(rt.store, { runId: `r-${i}`, skill: "a/t", agent: "a", trigger: "t", itemId: `i-${i}`, mode: "agent", ...(c !== null ? { summary: { cost_usd: c } } : {}) });
    }
    const runs = (await rt.store.listRuns(50)).map((r) => ({ id: r.run_id, cost: r.cost_usd }));
    const byCost = (dir: 1 | -1) =>
      [...runs]
        .sort((a, b) => {
          // The database's order: a missing value lowest, then the run id
          const va = a.cost ?? -Infinity;
          const vb = b.cost ?? -Infinity;
          return va !== vb ? (va < vb ? -dir : dir) : a.id < b.id ? -dir : dir;
        })
        .map((r) => r.id);
    assert.deepEqual(await pages(app, "sort=cost&direction=desc"), byCost(-1));
    assert.deepEqual(await pages(app, "sort=cost&direction=asc"), byCost(1));
    assert.deepEqual((await pages(app, "sort=cost&direction=desc")).slice(-2).sort(), ["r-1", "r-4"], "ohne Kosten zuletzt");
    // Duration: set by hand, three runs without one
    const db = (rt.store as MongoStateStore).connection().db;
    const durations = [5_000, null, 1_000, 5_000, null, null, 9_000];
    for (const [i, d] of durations.entries()) await db.collection("runs").updateOne({ run_id: `r-${i}` }, d === null ? { $unset: { duration_ms: "" } } : { $set: { duration_ms: d } });
    const desc = await pages(app, "sort=duration&direction=desc", 3);
    assert.deepEqual(desc.slice(0, 4), ["r-6", "r-3", "r-0", "r-2"]);
    assert.deepEqual(desc.slice(4).sort(), ["r-1", "r-4", "r-5"]);
    assert.equal(new Set(desc).size, 7, "jeder Lauf genau einmal");
    const asc = await pages(app, "sort=duration&direction=asc", 3);
    assert.deepEqual(asc.slice(3), ["r-2", "r-0", "r-3", "r-6"]);
    // Start, oldest first, and newest first as before
    const all = (await rt.store.listRuns(50)).map((r) => r.run_id);
    assert.deepEqual(await pages(app, "sort=start&direction=desc"), all);
    assert.deepEqual(await pages(app, "sort=start&direction=asc"), [...all].reverse());
  }));

test("runs.list: ein Cursor gilt nur für seine Sortierung; einer von vor 3.7 (Start, neueste zuerst) gilt weiter", () =>
  withServer(async (rt, app) => {
    for (let i = 0; i < 3; i++) await seedRun(rt.store, { runId: `r-${i}`, skill: "a/t", agent: "a", trigger: "t", itemId: `i-${i}`, mode: "agent", summary: { cost_usd: i / 100 } });
    const page = await get<{ next_cursor?: string }>(app, "/api/runs?sort=cost&limit=1");
    assert.ok(page.next_cursor);
    await get(app, `/api/runs?sort=start&limit=1&cursor=${page.next_cursor}`, 400);
    await get(app, `/api/runs?sort=cost&direction=asc&limit=1&cursor=${page.next_cursor}`, 400);
    const newest = (await rt.store.listRuns(1))[0]!;
    const old = Buffer.from(JSON.stringify({ t: newest.ts_start, i: newest.run_id }), "utf8").toString("base64url");
    const next = await get<{ runs: RunRow[] }>(app, `/api/runs?limit=5&cursor=${old}`);
    assert.equal(next.runs.length, 2);
  }));

test("runs.summary: Agenten, Quellen, Tokens, Durchgänge und Werkzeugaufrufe; outcome=none findet ein schlichtes Ende", () =>
  withServer(async (rt, app) => {
    const base = { skill: "a/t", trigger: "t", mode: "agent" as const };
    await seedRun(rt.store, { ...base, runId: "r-1", agent: "a", source: "s1", itemId: "i-1", events: [turn, turn], summary: { tokens_in: 100, tokens_out: 20, tool_calls: 3 } });
    await seedRun(rt.store, { ...base, runId: "r-2", agent: "a", source: "s1", itemId: "i-2", status: "escalated", events: [turn], summary: { tokens_in: 50, tokens_out: 10, tool_calls: 1 } });
    await seedRun(rt.store, { ...base, runId: "r-3", agent: "b", source: "s2", itemId: "i-3", status: "skipped" });
    const { summary } = await get<{ summary: RunsSummary }>(app, "/api/runs/summary");
    assert.deepEqual(summary.agents, [
      { agent: "a", runs: 2 },
      { agent: "b", runs: 1 },
    ]);
    assert.equal(summary.sources, 2);
    assert.deepEqual(summary.tokens, { sum: 180, mean: 90, runs: 2 });
    assert.deepEqual(summary.turns, { mean: 1.5, runs: 2 });
    assert.deepEqual(summary.tool_calls, { mean: 2, runs: 2 });
    // Ended plainly: succeeded without an outcome, not the escalated or skipped one
    const plain = await get<{ runs: RunRow[] }>(app, "/api/runs?status=succeeded&outcome=none");
    assert.deepEqual(plain.runs.map((r) => r.run_id), ["r-1"]);
    assert.equal((await get<{ summary: RunsSummary }>(app, "/api/runs/summary?outcome=none")).summary.total, 1);
  }));

test("Schema 5: ältere Läufe bekommen Nummer (nach ihrem Start), Durchgänge und Dauer einmal; neue zählen danach weiter", async () => {
  const ts = await makeMongoTestStore();
  try {
    for (let i = 0; i < 3; i++) await seedRun(ts.store, { runId: `r-${i}`, skill: "a/t", agent: "a", trigger: "t", itemId: `i-${i}`, mode: "agent", events: i === 1 ? [turn, turn] : [] });
    // As 0.3.28 left them: no number, turns or duration on the runs, no counter, schema 4
    const db = (ts.store as MongoStateStore).connection().db;
    await db.collection("runs").updateMany({}, { $unset: { no: "", turns: "", duration_ms: "" } });
    await db.collection("counters").deleteOne({ _id: "runs" as never });
    await db.collection("meta").updateOne({ _id: "schema" as never }, { $set: { version: 4 } });
    const reopened = await ts.reopen();
    assert.equal((await db.collection("meta").findOne({ _id: "schema" as never }))?.version, 6);
    const rows = await reopened.listRuns(10, { sort: { by: "start", dir: "asc" } });
    assert.deepEqual(rows.map((r) => r.no), [1, 2, 3], "nach ihrem Start");
    assert.deepEqual(rows.map((r) => r.turns), [0, 2, 0]);
    assert.ok(rows.every((r) => typeof r.duration_ms === "number"), JSON.stringify(rows.map((r) => r.duration_ms)));
    await seedRun(reopened, { runId: "r-new", skill: "a/t", agent: "a", trigger: "t", itemId: "i-new", mode: "agent" });
    assert.equal((await reopened.getRun("r-new"))?.no, 4, "der Zähler geht nach den alten weiter");
  } finally {
    await ts.cleanup();
  }
});
