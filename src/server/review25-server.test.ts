// Keys in public addresses and following one thread: the key of a question
// link (and of every other public address that holds one) goes neither into
// the server log nor onto the live stream when the page fails, the paths that
// hold a key come from one list, and a public route with a parameter in
// neither list is not registered; following one thread of a run reads the
// store once, not again with every later event and heartbeat while the thread
// is quiet, runs.events and runs.export with a thread go on from the run's
// number, and an index serves one thread's events.

import { strict as assert } from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { Runtime } from "../engine/runtime.js";
import { EventBus } from "../engine/bus.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { ActivityRow, NewEvent } from "../core/run-log.js";
import type { RunRow, StateStore } from "../core/store.js";
import { makeMongoTestStore } from "../testing/store.js";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import { followRun, type RunStreamOut } from "./run-stream.js";
import { hideKeys, isPublicPath, KEYED_PATHS, unlistedKey } from "./public-paths.js";

const auth = { authorization: `Bearer ${TOKEN}` };

/** What the server says while `fn` runs: its log (stdout and stderr) and the lines on the bus, which every live stream gets */
async function heard(rt: Runtime, fn: () => Promise<void>): Promise<{ logged: string[]; lines: string[] }> {
  const lines: string[] = [];
  const off = rt.bus.subscribe((e) => {
    if (e.type === "log") lines.push(String((e.data as { line?: unknown }).line ?? ""));
  });
  const logged: string[] = [];
  const keep = { error: console.error, warn: console.warn, log: console.log };
  const note = (...args: unknown[]): void => void logged.push(args.map(String).join(" "));
  console.error = note;
  console.warn = note;
  console.log = note;
  try {
    await fn();
  } finally {
    Object.assign(console, keep);
    off();
  }
  return { logged, lines };
}

/** Runs `fn` while `method` of `target` fails as the database would, then puts the method back */
async function failing<T extends object>(target: T, method: keyof T & string, fn: () => Promise<number>, error: () => Error = failure): Promise<number> {
  const keep = target[method];
  (target as Record<string, unknown>)[method] = async () => {
    throw error();
  };
  try {
    return await fn();
  } finally {
    (target as Record<string, unknown>)[method] = keep;
  }
}

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");
const failure = (): Error => new Error("MongoServerError: operation exceeded time limit");

/** A link of a question's mail, as the store keeps it, for a run that does not exist: the page reads it, the test fails the rest */
async function questionLink(rt: Runtime): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const { db } = (rt.store as MongoStateStore).connection();
  await db.collection("question_links").insertOne({
    _id: hash(token) as never,
    run_id: "r-question",
    call_id: "tu_ask",
    context: { agent: "a", skill: "a/t", subject: "Rechnung", question: "Wohin?", deadline: new Date(Date.now() + 86_400_000).toISOString() },
    expires_at: new Date(Date.now() + 3_600_000),
    created_at: new Date().toISOString(),
  });
  return token;
}

/** A link of an approval mail, the same way */
async function approvalLink(rt: Runtime): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const { db } = (rt.store as MongoStateStore).connection();
  await db.collection("approval_links").insertOne({
    _id: hash(token) as never,
    run_id: "r-approval",
    call_id: "tu_forward",
    decision: "approved",
    context: { agent: "a", skill: "a/t", subject: "Rechnung", tool: "mail.forward", args: { to: "x@example.de" } },
    expires_at: new Date(Date.now() + 3_600_000),
    created_at: new Date().toISOString(),
  });
  return token;
}

const form = { "content-type": "application/x-www-form-urlencoded" };

/**
 * For every path that holds a key: requests that fail inside the server, each after the test made the store fail
 * where the page would read or write; returns the key it used
 */
const FAILING: Record<(typeof KEYED_PATHS)[number], Array<{ name: string; send: (rt: Runtime, app: FastifyInstance) => Promise<{ key: string; status: number }> }>> = {
  "/approve/": [
    {
      name: "GET /approve/<key>, the link cannot be read",
      send: async (rt, app) => {
        const key = await approvalLink(rt);
        return { key, status: await failing(rt.store, "peekApprovalLink", async () => (await app.inject({ method: "GET", url: `/approve/${key}` })).statusCode) };
      },
    },
    {
      name: "POST /approve/<key>, the decision cannot be written",
      send: async (rt, app) => {
        const key = await approvalLink(rt);
        const status = await failing(rt.store, "decideApproval", async () => (await app.inject({ method: "POST", url: `/approve/${key}`, headers: form, payload: "note=ok" })).statusCode);
        assert.equal((await rt.store.useApprovalLink(key))?.result, "ok", "nothing was decided: the link works again");
        return { key, status };
      },
    },
  ],
  "/answer/": [
    {
      name: "GET /answer/<key>, the link cannot be read",
      send: async (rt, app) => {
        const key = await questionLink(rt);
        return { key, status: await failing(rt.store, "peekQuestionLink", async () => (await app.inject({ method: "GET", url: `/answer/${key}?lang=de` })).statusCode) };
      },
    },
    {
      name: "GET /answer/<key>, the run cannot be read",
      send: async (rt, app) => {
        const key = await questionLink(rt);
        return { key, status: await failing(rt.store, "getRun", async () => (await app.inject({ method: "GET", url: `/answer/${key}` })).statusCode) };
      },
    },
    {
      name: "POST /answer/<key>, the answer cannot be written (the store's own error after its retries)",
      send: async (rt, app) => {
        const key = await questionLink(rt);
        const status = await failing(
          rt.store,
          "answerQuestion",
          async () => (await app.inject({ method: "POST", url: `/answer/${key}`, headers: form, payload: "answer=ja" })).statusCode,
          () => new Error("Lauf r-question ändert sich gerade zu oft; bitte noch einmal versuchen"),
        );
        assert.equal((await rt.store.peekQuestionLink(key))?.used_at, null, "nothing was answered: the link works again");
        return { key, status };
      },
    },
  ],
  "/upload/": [
    {
      name: "PUT /upload/<key>, the upload cannot be looked up",
      send: async (rt, app) => {
        const key = randomBytes(32).toString("base64url");
        const put = async (): Promise<number> => (await app.inject({ method: "PUT", url: `/upload/${key}`, headers: { "content-type": "text/plain" }, payload: "x" })).statusCode;
        return { key, status: await failing(rt.uploads!, "check", put) };
      },
    },
  ],
  "/oauth/mcp-login/": [
    {
      name: "GET /oauth/mcp-login/<key>, the login cannot be read",
      send: async (rt, app) => {
        const key = randomBytes(32).toString("base64url");
        return { key, status: await failing(rt.mcp!.logins, "open", async () => (await app.inject({ method: "GET", url: `/oauth/mcp-login/${key}` })).statusCode) };
      },
    },
  ],
};

// ---------- Keys in public addresses ----------

for (const [path, cases] of Object.entries(FAILING)) {
  for (const c of cases) {
    test(`${c.name}: 500, and the key goes neither into the server log nor onto the live stream`, () =>
      withServer(async (rt, app) => {
        let sent: { key: string; status: number } | undefined;
        const { logged, lines } = await heard(rt, async () => {
          sent = await c.send(rt, app);
        });
        assert.ok(sent);
        assert.equal(sent.status, 500);
        assert.ok(logged.some((l) => l.includes(`${path}…`)), `the log names the path without its key: ${logged.join("\n")}`);
        assert.ok(logged.every((l) => !l.includes(sent!.key)), `no key in the server log: ${logged.join("\n")}`);
        assert.ok(lines.every((l) => !l.includes(sent!.key)), `no key on the live stream: ${lines.join("\n")}`);
        // The pages of the global handler say on the bus that something failed, by the path without its key
        if (path !== "/oauth/mcp-login/") assert.ok(lines.some((l) => l.includes(`${path}…`)), lines.join("\n"));
      }));
  }
}

test("Every path that holds a key is public, hidden in logs, and tried above; the query of an OAuth address is hidden too", () => {
  assert.deepEqual(Object.keys(FAILING).sort(), [...KEYED_PATHS].sort(), "a failing request for every path that holds a key");
  const key = randomBytes(32).toString("base64url");
  for (const prefix of KEYED_PATHS) {
    assert.ok(isPublicPath(`${prefix}${key}`), prefix);
    const shown = hideKeys(`${prefix}${key}?lang=de`);
    assert.ok(!shown.includes(key), shown);
    assert.ok(shown.startsWith(`${prefix}…`), shown);
  }
  assert.equal(hideKeys(`/answer/${key}?lang=de`), "/answer/…?lang=de");
  assert.equal(hideKeys(`/approve/${key}/mehr`), "/approve/…", "everything after the key's place");
  assert.equal(hideKeys(`/oauth/mcp-login/${key}?x=1`), "/oauth/mcp-login/…?…");
  assert.equal(hideKeys(`/oauth/mcp-callback?code=${key}&state=s`), "/oauth/mcp-callback?…");
  assert.equal(hideKeys("/api/runs/r-1/events?after=3"), "/api/runs/r-1/events?after=3", "an address without a key stays as it is");
});

test("A public route with a parameter in its path that is in neither list is not registered; the server's own routes all are", () =>
  withServer(async (_rt, app) => {
    // Listed: the keyed paths and the routes whose parameter names something; not public: no question
    for (const route of ["/approve/:token", "/answer/:token", "/upload/:key", "/oauth/mcp-login/:key", "/trigger/webhook/:name", "/trigger/mailverse/:name", "/ui/*", "/api/runs/:id", "/health", "/oauth/authorize"]) {
      assert.equal(unlistedKey(route), null, route);
    }
    // A new kind of link under a public prefix, or a parameter where public files are
    for (const route of ["/oauth/consent/:key", "/cli/:file", "/trigger/webhook/:name/:key"]) assert.match(unlistedKey(route) ?? "", /KEYED_PATHS/, route);
    // The server refuses to register one; the routes it has registered all passed (else it would not have been built)
    assert.throws(() => app.get("/oauth/consent/:key", async () => "x"), /Die öffentliche Route \/oauth\/consent\/:key hat einen Parameter im Pfad/);
    assert.ok(app.hasRoute({ method: "GET", url: "/answer/:token" }) && app.hasRoute({ method: "POST", url: "/answer/:token" }));
    assert.equal(app.hasRoute({ method: "GET", url: "/oauth/consent/:key" }), false);
    const answered = await app.inject({ method: "GET", url: `/answer/${randomBytes(32).toString("base64url")}` });
    assert.equal(answered.statusCode, 404, "the server works as before");
  }));

// ---------- Following one thread ----------

const RUN = "r-thread-stream";

interface FakeEvent {
  seq: number;
  thread_id: string;
}

const rowOf = (e: FakeEvent): ActivityRow => ({ seq: e.seq, ts: "2026-12-16T12:00:00.000Z", thread_id: e.thread_id, type: "tool.result", tool: "notify.log", status: "ok", detail: `#${e.seq}` });

/** A store that counts its reads; the run's number is its last event's */
function countingStore(events: FakeEvent[]): Pick<StateStore, "getRun" | "activityAfter"> & { reads: Array<{ after: number; thread: string | undefined }> } {
  const reads: Array<{ after: number; thread: string | undefined }> = [];
  return {
    reads,
    getRun: async () => ({ run_id: RUN, status: "running", rev: 1, seq: events[events.length - 1]?.seq ?? 0, agent: "a" }) as unknown as RunRow,
    activityAfter: async (_run, after, limit, opts = {}) => {
      reads.push({ after, thread: opts.thread });
      return events
        .filter((e) => e.seq > after && (opts.thread === undefined || e.thread_id === opts.thread))
        .slice(0, limit)
        .map((e) => ({ seq: e.seq, rows: [rowOf(e)] }));
    },
  };
}

function collect(): { out: RunStreamOut; shown: number[]; failed: unknown[] } {
  const shown: number[] = [];
  const failed: unknown[] = [];
  return {
    shown,
    failed,
    out: {
      activity: (seq) => void shown.push(seq),
      run: () => undefined,
      end: () => undefined,
      fail: (err) => void failed.push(err),
    },
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

async function until(what: string, cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`Zeit abgelaufen: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function emit(bus: EventBus, e: FakeEvent): void {
  bus.emit("run:event", { runId: RUN, seq: e.seq, type: "tool.result", thread: e.thread_id, at: new Date().toISOString(), rows: [{ tool: "notify.log", status: "ok", detail: `#${e.seq}` }] });
}

test("Following a thread that went quiet reads the store once, not again with every later event of the run and every heartbeat", async () => {
  for (const thread of ["t1", "t999"]) {
    const events: FakeEvent[] = [];
    for (let s = 1; s <= 10; s++) events.push({ seq: s, thread_id: "main" });
    // t1 ran and ended at 20; the coordinator went on before the person picked it; t999 never existed
    for (let s = 11; s <= 20; s++) events.push({ seq: s, thread_id: "t1" });
    for (let s = 21; s <= 50; s++) events.push({ seq: s, thread_id: "main" });
    const store = countingStore(events);
    const bus = new EventBus();
    const c = collect();
    const follower = followRun({ store, bus }, RUN, 0, c.out, { thread });
    await settle();
    assert.equal(store.reads.length, 1, `${thread}: one read at the start`);
    assert.deepEqual(c.shown, thread === "t1" ? events.filter((e) => e.thread_id === "t1").map((e) => e.seq) : []);
    // The coordinator goes on: a hundred more events, one by one on the bus; then two heartbeats
    for (let s = 51; s <= 150; s++) {
      events.push({ seq: s, thread_id: "main" });
      emit(bus, events[events.length - 1]!);
    }
    await settle();
    follower.check();
    follower.check();
    await settle();
    follower.stop();
    assert.deepEqual(store.reads.slice(1), [], `${thread}: no read after the start`);
    assert.deepEqual(c.failed, []);
  }
});

test("Following one thread, its later rows still come exactly once: after a quiet stretch, across a gap, and from the store when the bus missed them", async () => {
  const events: FakeEvent[] = [];
  for (let s = 1; s <= 10; s++) events.push({ seq: s, thread_id: "main" });
  for (let s = 11; s <= 60; s++) events.push({ seq: s, thread_id: "t1" });
  const store = countingStore(events);
  const bus = new EventBus();
  const c = collect();
  // The coordinator's own conversation, while a thread works
  const follower = followRun({ store, bus }, RUN, 0, c.out, { thread: "main" });
  await settle();
  assert.deepEqual(c.shown, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const add = (thread_id: string, tell = true): void => {
    const e = { seq: events.length + 1, thread_id };
    events.push(e);
    if (tell) emit(bus, e);
  };
  for (let i = 0; i < 20; i++) add("t1");
  add("main");
  await settle();
  assert.deepEqual(c.shown.slice(10), [81], "the coordinator's next row, from the bus");
  assert.equal(store.reads.length, 1, "nothing read for that");
  // A gap: the bus loses two events, the third makes the stream read the store from where it stood
  add("main", false);
  add("t1", false);
  add("t1");
  await settle();
  assert.deepEqual(c.shown.slice(11), [82]);
  assert.equal(store.reads.length, 2);
  // The change stream lost its place: the heartbeat finds what the bus never told
  add("main", false);
  add("t1", false);
  follower.check();
  await settle();
  assert.deepEqual(c.shown.slice(12), [85]);
  assert.equal(store.reads.length, 3);
  follower.check();
  await settle();
  assert.equal(store.reads.length, 3, "a heartbeat without news reads nothing");
  follower.stop();
  assert.equal(new Set(c.shown).size, c.shown.length, "nothing twice");
  assert.deepEqual(c.failed, []);
});

const note = (n: number, thread?: string): NewEvent => ({
  type: "tool.result",
  ...(thread ? { thread_id: thread } : {}),
  data: { call_id: `c-${n}`, name: "notify.log", args: { text: `Schritt ${n}` }, ok: true, summary: `Schritt ${n}` },
});

test("An event of the followed thread written while the stream reads the store still comes, also when the bus tells of it late", async () => {
  const ts = await makeMongoTestStore();
  const bus = new EventBus();
  try {
    const { epoch } = await seedRun(ts.store, { runId: RUN, skill: "a/t", agent: "a", itemId: "i-stream", mode: "agent", status: "running" });
    for (let i = 1; i <= 3; i++) await ts.store.appendEvent(RUN, epoch, note(i, "t1"));
    for (let i = 4; i <= 9; i++) await ts.store.appendEvent(RUN, epoch, note(i));
    let late: { seq: number } | undefined;
    const store: Pick<StateStore, "getRun" | "activityAfter"> = {
      getRun: (id) => ts.store.getRun(id),
      activityAfter: async (id, after, limit, opts) => {
        const page = await ts.store.activityAfter(id, after, limit, opts);
        // The thread writes once more right after the page was read; the change stream tells of it a moment later
        if (!late) late = await ts.store.appendEvent(RUN, epoch, note(10, "t1"));
        return page;
      },
    };
    const shown: string[] = [];
    const failed: unknown[] = [];
    const out: RunStreamOut = {
      activity: (_seq, rows) => void shown.push(...rows.map((r) => r.detail)),
      run: () => undefined,
      end: () => undefined,
      fail: (err) => void failed.push(err),
    };
    const follower = followRun({ store, bus }, RUN, 0, out, { thread: "t1" });
    await until("the thread's rows from the store", () => shown.length >= 3 || failed.length > 0);
    assert.deepEqual(shown, ["Schritt 1", "Schritt 2", "Schritt 3"]);
    assert.ok(late);
    bus.emit("run:event", { runId: RUN, seq: late.seq, type: "tool.result", thread: "t1", at: new Date().toISOString(), rows: [{ tool: "notify.log", status: "ok", detail: "Schritt 10" }] });
    await until("the late row", () => shown.length >= 4 || failed.length > 0);
    assert.deepEqual(shown, ["Schritt 1", "Schritt 2", "Schritt 3", "Schritt 10"]);
    assert.deepEqual(failed, []);
    follower.stop();
  } finally {
    await ts.cleanup();
  }
});

test("runs.events and runs.export with a thread go on from the run's number once nothing of the thread follows; a page with more stays at its last event", () =>
  withServer(async (rt, app) => {
    const { epoch } = await seedRun(rt.store, { runId: RUN, skill: "a/t", agent: "a", itemId: "i-events", mode: "agent", status: "running" });
    for (let i = 1; i <= 3; i++) await rt.store.appendEvent(RUN, epoch, note(i, "t1"));
    for (let i = 4; i <= 9; i++) await rt.store.appendEvent(RUN, epoch, note(i));
    const get = async <T>(url: string): Promise<T> => {
      const res = await app.inject({ method: "GET", url, headers: auth });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<T>();
    };
    type Page = { events: Array<{ seq: number; detail: string; thread_id: string }>; last_seq: number; more: boolean };
    let run = (await rt.store.getRun(RUN))!;
    const t1 = await get<Page>(`/api/runs/${RUN}/events?thread=t1`);
    assert.deepEqual(t1.events.map((e) => e.detail), ["Schritt 1", "Schritt 2", "Schritt 3"]);
    assert.equal(t1.more, false);
    assert.equal(t1.last_seq, run.seq, "past the coordinator's events after the thread's last");
    // The coordinator goes on; the thread is quiet: the next call finds nothing and goes on from the run's new number
    for (let i = 10; i <= 12; i++) await rt.store.appendEvent(RUN, epoch, note(i));
    run = (await rt.store.getRun(RUN))!;
    const quiet = await get<Page>(`/api/runs/${RUN}/events?thread=t1&after=${t1.last_seq}`);
    assert.deepEqual([quiet.events, quiet.more, quiet.last_seq], [[], false, run.seq]);
    // The thread writes again: its row comes
    const again = await rt.store.appendEvent(RUN, epoch, note(13, "t1"));
    const next = await get<Page>(`/api/runs/${RUN}/events?thread=t1&after=${quiet.last_seq}`);
    assert.deepEqual([next.events.map((e) => e.detail), next.last_seq], [["Schritt 13"], again.seq]);
    // A page with more after it stays at its last event
    const paged = await get<Page>(`/api/runs/${RUN}/events?thread=t1&limit=2`);
    assert.deepEqual([paged.events.map((e) => e.detail), paged.more], [["Schritt 1", "Schritt 2"], true]);
    assert.equal(paged.last_seq, paged.events[1]!.seq);
    // The whole run as before: the last event's number
    const whole = await get<Page>(`/api/runs/${RUN}/events`);
    assert.equal(whole.last_seq, again.seq);
    assert.equal(whole.events[whole.events.length - 1]?.seq, again.seq);
    // The export the same way
    for (let i = 14; i <= 15; i++) await rt.store.appendEvent(RUN, epoch, note(i));
    run = (await rt.store.getRun(RUN))!;
    const exported = await get<{ events: Array<{ seq: number }>; last_seq: number; more: boolean }>(`/api/runs/${RUN}/export?thread=t1`);
    assert.deepEqual([exported.events.length, exported.more, exported.last_seq], [4, false, run.seq]);
    const exportedPaged = await get<{ events: Array<{ seq: number }>; last_seq: number; more: boolean }>(`/api/runs/${RUN}/export?thread=t1&limit=2`);
    assert.deepEqual([exportedPaged.more, exportedPaged.last_seq], [true, exportedPaged.events[1]!.seq]);
  }));

test("One thread's events are read on an index of their own, not by passing the other threads' events", async () => {
  const ts = await makeMongoTestStore();
  try {
    const { db } = (ts.store as MongoStateStore).connection();
    const events = db.collection("events");
    const docs = [];
    for (let s = 1; s <= 1000; s++) {
      docs.push({ run_id: RUN, seq: s, thread_id: s > 10 && s <= 20 ? "t1" : "main", epoch: 1, type: "tool.result", ts: new Date().toISOString(), data: JSON.stringify({ pad: "x".repeat(200) }) });
    }
    await events.insertMany(docs);
    assert.ok((await events.indexes()).some((i) => JSON.stringify(i.key) === JSON.stringify({ run_id: 1, thread_id: 1, seq: 1 })));
    // The read of a stream that follows t1 from its last event, as activityAfter makes it
    const explain = (await events
      .aggregate([{ $match: { run_id: RUN, seq: { $gt: 20 }, thread_id: "t1" } }, { $sort: { seq: 1 } }, { $limit: 200 }, { $project: { _id: 0, seq: 1 } }])
      .explain("executionStats")) as { executionStats?: { nReturned: number; totalDocsExamined: number; totalKeysExamined: number }; stages?: Array<{ $cursor?: { executionStats?: { nReturned: number; totalDocsExamined: number; totalKeysExamined: number } } }> };
    const stats = explain.executionStats ?? explain.stages?.[0]?.$cursor?.executionStats;
    assert.ok(stats, JSON.stringify(explain).slice(0, 500));
    assert.equal(stats.nReturned, 0);
    assert.ok(stats.totalDocsExamined === 0 && stats.totalKeysExamined <= 1, JSON.stringify(stats));
    // And the store finds the thread's events by it as before
    assert.deepEqual((await ts.store.activityAfter(RUN, 0, 200, { thread: "t1" })).map((e) => e.seq), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  } finally {
    await ts.cleanup();
  }
});
