// The global live stream over several core processes: what one
// process tells on its bus arrives at every process's followers once, with the
// same number and in the order it was written; a run's state stays out of the
// feed (it comes from the runs themselves); /api/stream of one process shows
// what another one tells, and a client that comes back with Last-Event-ID gets
// what it missed before the snapshot, nothing twice.

import { strict as assert } from "node:assert";
import test from "node:test";
import { MongoClient } from "mongodb";
import type { FastifyInstance } from "fastify";
import { makeMongoTestStore } from "../testing/store.js";
import { mongoTestUri } from "../testing/mongo.js";
import { TOKEN, withServer } from "../testing/server.js";
import { EventBus } from "../engine/bus.js";
import { ErgandoClient } from "../remote/client.js";
import { LiveFeed, type FeedEvent } from "./live-feed.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { StateStore } from "../core/store.js";

// Generous: it returns as soon as the condition holds; a change stream on a loaded machine is slow
async function until(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`Zeit abgelaufen: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const dbOf = (s: StateStore) => (s as MongoStateStore).connection().db;

test("Live-Feed: was ein Prozess erzählt, kommt bei jedem genau einmal an, mit derselben Nummer und in der Reihenfolge", async () => {
  const t = await makeMongoTestStore();
  const other = await t.reopen();
  const busOne = new EventBus();
  const busTwo = new EventBus();
  const one = await LiveFeed.open(dbOf(t.store), busOne, "eins");
  const two = await LiveFeed.open(dbOf(other), busTwo, "zwei");
  try {
    await Promise.all([one.follow(), two.follow()]);
    const seenOne: FeedEvent[] = [];
    const seenTwo: FeedEvent[] = [];
    one.subscribe((e) => seenOne.push(e));
    two.subscribe((e) => seenTwo.push(e));
    busOne.emit("poll:start", { reason: "poll", jobId: "j-1" });
    busOne.emit("run:start", { runId: "r-1", agent: "a", skill: "a/t", source: "s", itemId: "i", subject: "Rechnung", mode: "agent" } as never);
    // A run's state comes from the runs in every process: not through the feed
    busOne.emit("run:state", { run: { run_id: "r-1" } } as never);
    busTwo.emit("escalation", { escalationId: 7, skill: "a/t", subject: "Rechnung", reason: "unklar" });
    busOne.emit("log", { line: "eins" });
    busOne.emit("poll:end", { jobId: "j-1", runs: 0, queued: 1, items: 1, byStatus: {} });
    await until("alle fünf in beiden", () => seenOne.length >= 5 && seenTwo.length >= 5);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seenOne.length, 5, seenOne.map((e) => e.type).join(", "));
    assert.deepEqual(
      seenTwo.map((e) => e.id),
      seenOne.map((e) => e.id),
      "the same events with the same numbers in the same order",
    );
    assert.equal(new Set(seenOne.map((e) => e.id)).size, 5, "every number once");
    const fromOne = seenOne.filter((e) => e.type !== "escalation").map((e) => e.type);
    assert.deepEqual(fromOne, ["poll:start", "run:start", "log", "poll:end"], "one process's events in the order it told them");
    assert.equal(seenTwo.find((e) => e.type === "escalation")?.data.escalationId, 7);
    // What came after the first, from the collection: the same four, in order; a number it no longer has: null
    const after = await two.after(seenOne[0]!.id);
    assert.deepEqual(
      after?.map((e) => e.id),
      seenOne.slice(1).map((e) => e.id),
    );
    assert.equal(await two.after(424242), null);
  } finally {
    await one.close();
    await two.close();
    await t.cleanup();
  }
});

async function portOf(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  return typeof addr === "object" && addr !== null ? addr.port : 0;
}

test("Globaler Stream über alle Prozesse: zeigt, was ein anderer Prozess erzählt, und holt mit Last-Event-ID nach, was fehlte, vor der Momentaufnahme", () =>
  withServer(async (rt, app) => {
    const db = dbOf(rt.store);
    rt.live = await LiveFeed.open(db, rt.bus, "eins");
    await rt.live.follow();
    // The other core process: its own connection and bus, the same database
    const client = new MongoClient(await mongoTestUri());
    await client.connect();
    const busTwo = new EventBus();
    const two = await LiveFeed.open(client.db(db.databaseName), busTwo, "zwei");
    try {
      const port = await portOf(app);
      const api = new ErgandoClient({ url: `http://127.0.0.1:${port}`, token: TOKEN });
      const read = async (lastEventId: number | undefined, stop: (got: Array<{ type: string; id?: number; data: Record<string, unknown> }>) => boolean, act?: () => void) => {
        const ac = new AbortController();
        const got: Array<{ type: string; id?: number; data: Record<string, unknown> }> = [];
        // Generous: the read ends as soon as `stop` holds
        const timer = setTimeout(() => ac.abort(), 30_000);
        try {
          for await (const ev of api.stream(ac.signal, lastEventId !== undefined ? { lastEventId } : {})) {
            got.push(ev);
            if (ev.type === "hello") act?.();
            if (stop(got)) break;
          }
        } finally {
          clearTimeout(timer);
          ac.abort();
        }
        return got;
      };
      // Connected to this process: a pass of the other one and a line of this one arrive
      const first = await read(
        undefined,
        (got) => got.filter((e) => e.type === "poll:start" || e.type === "log").length >= 2,
        () => {
          busTwo.emit("poll:start", { reason: "poll", jobId: "j-zwei" });
          rt.bus.emit("log", { line: "eins sagt" });
        },
      );
      const pass = first.find((e) => e.type === "poll:start");
      assert.equal(pass?.data.jobId, "j-zwei", "the other process's pass");
      assert.ok(typeof pass?.id === "number");
      const withIds = first.filter((e) => e.id !== undefined);
      const lastId = withIds[withIds.length - 1]!.id!;
      // Away: the other process tells two more things
      busTwo.emit("run:start", { runId: "r-9", agent: "a", skill: "a/t", source: "s", itemId: "i", subject: "Neun", mode: "agent" } as never);
      busTwo.emit("poll:end", { jobId: "j-zwei", runs: 0, queued: 1, items: 1, byStatus: {} });
      for (let i = 0; i < 1_200 && ((await rt.live.after(lastId)) ?? []).length < 2; i++) await new Promise((r) => setTimeout(r, 25));
      // Back with the last number it got: the two it missed, then the snapshot, nothing twice
      const again = await read(lastId, (got) => got.some((e) => e.type === "hello"));
      const types = again.map((e) => e.type);
      assert.deepEqual(types.slice(0, 3), ["run:start", "poll:end", "hello"], types.join(", "));
      assert.equal(new Set(again.filter((e) => e.id !== undefined).map((e) => e.id)).size, 2);
      // Without a number it knows: the snapshot only
      const fresh = await read(424242, (got) => got.some((e) => e.type === "hello"));
      assert.equal(fresh[0]?.type, "hello");
    } finally {
      await two.close();
      await client.close();
      await rt.live.close();
    }
  }));

test("Live-Feed: kann er nicht schreiben, sagt er es höchstens einmal je Minute, und seine Warnung schreibt sich nicht im Kreis", async () => {
  const client = new MongoClient(await mongoTestUri());
  await client.connect();
  const db = client.db(`livefeed_${Math.random().toString(16).slice(2, 10)}`);
  const bus = new EventBus();
  const lines: string[] = [];
  // As in the daemon: every log line also goes through the bus, and so to the feed
  const log = (line: string): void => {
    lines.push(line);
    bus.emit("log", { line });
  };
  const feed = await LiveFeed.open(db, bus, "eins", { log });
  try {
    await db.dropDatabase();
    // The database gone from under it: every write fails at once
    await client.close();
    bus.emit("poll:start", { reason: "poll", jobId: "j-1" });
    await new Promise((r) => setTimeout(r, 500));
    const warnings = lines.filter((l) => l.includes("Live-Stream"));
    assert.equal(warnings.length, 1, `${warnings.length} warnings`);
  } finally {
    await feed.close();
  }
});
