// Live status from change streams. The store tells of every
// committed event and every change of a run's status or current, from any
// process; a run's own stream hands out its rows under the number of their
// event and goes on after Last-Event-ID exactly once and in order; runs.events
// pages through the same rows for clients that ask instead of listening; the
// global stream filters by agent and starts anew when a change stream lost its place.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { makeMongoTestStore } from "../testing/store.js";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import { EventBus } from "../engine/bus.js";
import { followRun as followRunStream } from "./run-stream.js";
import { followRun } from "../remote/watch.js";
import { ApiError, ErgandoClient } from "../remote/client.js";
import { setLocale } from "../remote/i18n/index.js";
import type { ActivityRow, NewEvent } from "../core/run-log.js";
import type { EventHead, RunRow, StateStore } from "../core/store.js";

const result = (n: number): NewEvent => ({
  type: "tool.result",
  data: { call_id: `c-${n}`, name: "notify.log", args: { text: `Schritt ${n}` }, ok: true, summary: `Schritt ${n}` },
});
const request = (n: number): NewEvent => ({ type: "model.request", data: { turn: n, request: { messages: ["x".repeat(2_000)] } } });

async function until(what: string, cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`Zeit abgelaufen: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function runningRun(store: StateStore, runId: string, agent = "a"): Promise<number> {
  const { epoch } = await seedRun(store, { runId, skill: `${agent}/t`, agent, itemId: `item-${runId}`, mode: "agent", status: "running" });
  return epoch;
}

// ---------- The store's change streams ----------

test("Änderungen: Events und Statuswechsel kommen aus einem anderen Prozess, Daten nur bei Zeilen", async () => {
  const ts = await makeMongoTestStore();
  // The feed listens on one connection, another one writes: like the local CLI beside the daemon
  const writer = await ts.reopen();
  const heads: EventHead[] = [];
  const runs: RunRow[] = [];
  let resets = 0;
  const feed = ts.store.watch({ event: (h) => heads.push(h), run: (r) => runs.push(r), reset: () => resets++ });
  try {
    await feed.ready;
    const epoch = await runningRun(writer, "r-feed");
    await writer.appendEvent("r-feed", epoch, request(1));
    await writer.appendEvent("r-feed", epoch, result(1));
    // A change of current counts up rev; a plain event does not
    await writer.appendEvent("r-feed", epoch, { type: "tool.call", data: { call_id: "c-2", name: "notify.log", args: {} }, current: { step: "tool", tool: "notify.log", since: new Date().toISOString() } });
    await writer.appendEvent("r-feed", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    const final = (await writer.getRun("r-feed"))!;
    await until("alle Events", () => heads.length >= final.seq);
    await until("das Ende", () => runs.some((r) => r.status === "succeeded"));

    assert.deepEqual(
      heads.map((h) => h.seq),
      Array.from({ length: final.seq }, (_, i) => i + 1),
      "jedes Event genau einmal, in Reihenfolge",
    );
    const req = heads.find((h) => h.type === "model.request")!;
    assert.deepEqual(req.rows, [], "eine Modell-Anfrage hat keine Zeilen, und ihre Daten gehen nicht über den Bus");
    const res = heads.find((h) => h.type === "tool.result")!;
    assert.equal(res.rows?.[0]?.detail, "Schritt 1", "die Zeilen kommen mit, nicht die Daten");

    // Changes of the run: new, taken, a current, ended; never for an event without one
    assert.equal(runs.length, final.rev, "eine Meldung je rev: neu, genommen, current, Ende");
    for (let i = 1; i < runs.length; i++) assert.ok(runs[i]!.rev >= runs[i - 1]!.rev, "rev steigt");
    assert.equal(runs[runs.length - 1]!.rev, final.rev);
    assert.equal(runs[0]!.status, "queued");
    assert.ok(!("owner" in runs[0]!) && !("thread_keys" in runs[0]!), "nur die Zeile des Laufs, nichts Internes");
    assert.equal(resets, 0);
  } finally {
    await feed.close();
    await ts.cleanup();
  }
});

// ---------- Following one run, without HTTP ----------

interface Out {
  seqs: number[];
  rows: ActivityRow[];
  runs: RunRow[];
  ended: RunRow | null;
  failed: unknown;
  order: string[];
}

function collector(): { o: Out; out: Parameters<typeof followRunStream>[3] } {
  const o: Out = { seqs: [], rows: [], runs: [], ended: null, failed: null, order: [] };
  return {
    o,
    out: {
      activity: (seq, rows) => {
        o.seqs.push(seq);
        o.rows.push(...rows);
        o.order.push(`a${seq}`);
      },
      run: (row) => {
        o.runs.push(row);
        o.order.push(`r${row.rev}`);
      },
      end: (row) => {
        o.ended = row;
        o.order.push("end");
      },
      fail: (err) => {
        o.failed = err;
      },
    },
  };
}

test("Lauf verfolgen: erst der Lauf, dann was nach der Nummer kam; Lücken, Doppel und Dateien liest der Store", async () => {
  const ts = await makeMongoTestStore();
  const bus = new EventBus();
  try {
    const epoch = await runningRun(ts.store, "r-follow");
    const seqs: number[] = [];
    for (let i = 1; i <= 3; i++) seqs.push((await ts.store.appendEvent("r-follow", epoch, result(i))).seq);
    const { o: c, out } = collector();
    // After the first of the three: only the other two, then what comes
    const follower = followRunStream({ store: ts.store, bus }, "r-follow", seqs[0]!, out);
    await until("Aufholen", () => c.seqs.length === 2);
    assert.equal(c.order[0]?.startsWith("r"), true, "zuerst der Lauf, wie er ist");
    assert.deepEqual(c.seqs, [seqs[1], seqs[2]]);

    // A bus event out of order (a gap): the store has what is missing, in order
    const a = await ts.store.appendEvent("r-follow", epoch, result(4));
    const b = await ts.store.appendEvent("r-follow", epoch, result(5));
    const head = (seq: number, n: number) => ({ runId: "r-follow", seq, type: "tool.result" as const, thread: "main", at: new Date().toISOString(), rows: [{ tool: "notify.log", status: "ok" as const, detail: `Schritt ${n}` }] });
    bus.emit("run:event", head(b.seq, 5));
    bus.emit("run:event", head(a.seq, 4));
    bus.emit("run:event", head(b.seq, 5));
    await until("die Lücke", () => c.seqs.length === 4);
    // An event without its rows on the bus (written by an older version): the store reads them
    const big = await ts.store.appendEvent("r-follow", epoch, { type: "tool.result", data: { call_id: "c-big", name: "notify.log", args: {}, ok: true, summary: "y".repeat(300 * 1024) } });
    bus.emit("run:event", { ...head(big.seq, 6), rows: null });
    await until("die große", () => c.seqs.length === 5);
    const shownDetail = c.rows[c.rows.length - 1]!.detail;
    assert.ok(shownDetail.startsWith("yyy") && shownDetail.length <= 4_001, "die Zeile hält ihren Text kurz, der Export hat ihn ganz");
    assert.deepEqual(c.seqs, [seqs[1], seqs[2], a.seq, b.seq, big.seq], "jedes genau einmal, in Reihenfolge");

    // The end: after every event before it, then nothing more
    const last = await ts.store.appendEvent("r-follow", epoch, { type: "run.result", data: { text: "fertig" } });
    await ts.store.appendEvent("r-follow", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    const ended = (await ts.store.getRun("r-follow"))!;
    bus.emit("run:state", { run: ended });
    await until("das Ende", () => c.ended !== null);
    assert.deepEqual(c.seqs.slice(-1), [last.seq], "die letzte Zeile kam vor dem Ende");
    assert.equal(c.order[c.order.length - 1], "end");
    assert.equal(c.failed, null);
    follower.stop();
  } finally {
    await ts.cleanup();
  }
});

test("Lauf verfolgen: was während des Aufholens kommt, kommt genau einmal und danach", async () => {
  const ts = await makeMongoTestStore();
  const bus = new EventBus();
  try {
    const epoch = await runningRun(ts.store, "r-race");
    for (let i = 1; i <= 3; i++) await ts.store.appendEvent("r-race", epoch, result(i));
    // The store writes one more while the follower reads, and the change stream tells of it at once
    let first = true;
    const store: Pick<StateStore, "getRun" | "activityAfter"> = {
      getRun: (id) => ts.store.getRun(id),
      activityAfter: async (id, after, limit) => {
        if (first) {
          first = false;
          // One before the page is read (the page has it, and so does the bus), one after (only the bus)
          const tell = async (n: number) => {
            const ap = await ts.store.appendEvent("r-race", epoch, result(n));
            bus.emit("run:event", { runId: "r-race", seq: ap.seq, type: "tool.result", thread: "main", at: new Date().toISOString(), rows: [{ tool: "notify.log", status: "ok", detail: `Schritt ${n}` }] });
          };
          await tell(8);
          const page = await ts.store.activityAfter(id, after, limit);
          await tell(9);
          return page;
        }
        return ts.store.activityAfter(id, after, limit);
      },
    };
    const { o: c, out } = collector();
    const follower = followRunStream({ store, bus }, "r-race", 0, out);
    await until("beide aus dem Aufholen", () => c.rows.some((r) => r.detail === "Schritt 9"));
    const final = (await ts.store.getRun("r-race"))!;
    await until("alles", () => c.seqs[c.seqs.length - 1] === final.seq);
    const unique = new Set(c.seqs);
    assert.equal(unique.size, c.seqs.length, "nichts doppelt");
    assert.deepEqual(c.seqs, [...c.seqs].sort((x, y) => x - y), "in Reihenfolge");
    assert.equal(c.rows.filter((r) => r.detail === "Schritt 8").length, 1);
    assert.equal(c.rows.filter((r) => r.detail === "Schritt 9").length, 1);
    follower.stop();
  } finally {
    await ts.cleanup();
  }
});

// ---------- Over HTTP ----------

interface SseMessage {
  id?: number;
  event: string;
  data: Record<string, unknown>;
}

/** Reads SSE messages from a response as far as asked, and stays open for more */
function sse(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const messages: SseMessage[] = [];
  let buffer = "";
  let ended = false;
  const pump = async (): Promise<void> => {
    const { value, done } = await reader.read();
    if (done) {
      ended = true;
      return;
    }
    buffer += decoder.decode(value, { stream: true });
    let sep = buffer.indexOf("\n\n");
    while (sep !== -1) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      sep = buffer.indexOf("\n\n");
      let id: number | undefined;
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) id = Number(line.slice(4));
        else if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ")) data.push(line.slice(6));
      }
      if (data.length > 0) messages.push({ ...(id !== undefined ? { id } : {}), event, data: JSON.parse(data.join("\n")) as Record<string, unknown> });
    }
  };
  return {
    messages,
    get ended() {
      return ended;
    },
    async until(stop: (ms: SseMessage[]) => boolean): Promise<void> {
      while (!stop(messages) && !ended) await pump();
    },
    close: () => reader.cancel().catch(() => undefined),
  };
}

async function portOf(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  return typeof addr === "object" && addr !== null ? addr.port : 0;
}

const activityIds = (ms: SseMessage[]): number[] => ms.filter((m) => m.event === "activity").map((m) => m.id!);

test("Stream je Lauf: drei lesen, trennen, mehr anhängen, mit Last-Event-ID weiter: 4 bis N genau einmal, in Reihenfolge", () =>
  withServer(async (rt, app) => {
    const port = await portOf(app);
    const epoch = await runningRun(rt.store, "r-sse");
    const row = async (n: number) => (await rt.store.appendEvent("r-sse", epoch, result(n))).seq;
    const first = [await row(1), await row(2), await row(3)];
    const url = `http://127.0.0.1:${port}/api/runs/r-sse/stream`;
    const auth = { authorization: `Bearer ${TOKEN}` };

    const one = await fetch(url, { headers: auth, signal: AbortSignal.timeout(10_000) });
    assert.equal(one.status, 200);
    assert.match(one.headers.get("content-type") ?? "", /text\/event-stream/);
    const a = sse(one);
    await a.until((ms) => activityIds(ms).length >= 3);
    await a.close();
    assert.equal(a.messages[0]?.event, "run", "zuerst der Lauf");
    assert.equal((a.messages[0]?.data as unknown as RunRow).status, "running");
    assert.deepEqual(activityIds(a.messages), first);

    // Between the connections: four more, one of them a request without a row, and one with a file
    const later: number[] = [];
    later.push(await row(4));
    await rt.store.appendEvent("r-sse", epoch, request(5));
    later.push(await row(6));
    later.push((await rt.store.appendEvent("r-sse", epoch, { type: "tool.result", data: { call_id: "c-7", name: "notify.log", args: {}, ok: true, summary: "z".repeat(300 * 1024) } })).seq);

    const two = await fetch(url, { headers: { ...auth, "last-event-id": String(first[2]) }, signal: AbortSignal.timeout(10_000) });
    // While connected (the stream has told the run): more rows, then the end
    const b = sse(two);
    await b.until((ms) => ms.length >= 1);
    later.push(await row(8));
    later.push(await row(9));
    await rt.store.appendEvent("r-sse", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    await b.until((ms) => ms.some((m) => m.event === "end"));
    await b.close();
    assert.deepEqual(activityIds(b.messages), later, "4 bis N genau einmal, in Reihenfolge");
    const end = b.messages.find((m) => m.event === "end")!;
    assert.equal(end.data.status, "succeeded");
    assert.equal(b.messages[b.messages.length - 1]?.event, "end", "das Ende zuletzt");

    // An ended run: its rows after the number, then the end at once; ?after= works like the header
    const three = await fetch(`${url}?after=${later[2]}`, { headers: auth, signal: AbortSignal.timeout(10_000) });
    const c = sse(three);
    await c.until(() => false);
    assert.equal(c.ended, true, "der Server beendet den Stream eines beendeten Laufs");
    assert.deepEqual(activityIds(c.messages), later.slice(3));

    // Unknown run, bad number
    const missing = await fetch(`http://127.0.0.1:${port}/api/runs/gibts-nicht/stream`, { headers: auth });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code: string }).code, "not_found");
    const bad = await fetch(url, { headers: { ...auth, "last-event-id": "abc" } });
    assert.equal(bad.status, 400);
    const none = await fetch(url);
    assert.equal(none.status, 401);
  }));

test("Stream je Lauf: zwanzig Events, während der Client verbindet, kommen alle genau einmal", () =>
  withServer(async (rt, app) => {
    const port = await portOf(app);
    const epoch = await runningRun(rt.store, "r-burst");
    const res = await fetch(`http://127.0.0.1:${port}/api/runs/r-burst/stream`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(15_000) });
    // Written one after the other (a run's events are), while the stream reads and catches up
    const writing = (async () => {
      for (let i = 1; i <= 20; i++) await rt.store.appendEvent("r-burst", epoch, result(i));
      await rt.store.appendEvent("r-burst", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    })();
    const read = sse(res);
    await read.until((ms) => ms.some((m) => m.event === "end"));
    await read.close();
    await writing;
    const ids = activityIds(read.messages);
    assert.equal(ids.length, 20);
    assert.deepEqual(ids, [...ids].sort((x, y) => x - y));
    assert.equal(new Set(ids).size, 20);
  }));

test("runs.events blättert über die Nummer, runs.get zeigt die letzten Zeilen und wo es weitergeht", () =>
  withServer(async (rt, app) => {
    const epoch = await runningRun(rt.store, "r-page");
    const rowSeqs: number[] = [];
    for (let i = 1; i <= 5; i++) {
      await rt.store.appendEvent("r-page", epoch, request(i));
      rowSeqs.push((await rt.store.appendEvent("r-page", epoch, result(i))).seq);
    }
    const get = async (url: string) => {
      const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(res.statusCode, 200, res.body);
      return res.json() as Record<string, unknown>;
    };
    const seen: number[] = [];
    let after = 0;
    let pages = 0;
    for (;;) {
      const page = (await get(`/api/runs/r-page/events?after=${after}&limit=3`)) as { events: ActivityRow[]; last_seq: number; more: boolean; status: string };
      assert.equal(page.status, "running");
      seen.push(...page.events.map((e) => e.seq));
      after = page.last_seq;
      pages++;
      if (!page.more) break;
    }
    assert.deepEqual(seen, rowSeqs, "jede Zeile genau einmal");
    assert.ok(pages >= 4, "Anfragen zählen als Events, auch ohne Zeile");
    assert.equal(after, (await rt.store.getRun("r-page"))!.seq);

    const snap = (await get("/api/runs/r-page")) as { run: RunRow; events: ActivityRow[]; last_seq: number; more_before?: true };
    assert.deepEqual(snap.events.map((e) => e.seq), rowSeqs);
    assert.equal(snap.last_seq, snap.run.seq);
    assert.equal(snap.more_before, undefined);
    assert.equal((await app.inject({ method: "GET", url: "/api/runs/gibts-nicht/events", headers: { authorization: `Bearer ${TOKEN}` } })).statusCode, 404);

    // More than 200 rows: runs.get shows the newest 200 and says that more came before
    for (let i = 6; i <= 205; i++) await rt.store.appendEvent("r-page", epoch, result(i));
    const long = (await get("/api/runs/r-page")) as { events: ActivityRow[]; more_before?: true };
    assert.equal(long.events.length, 200);
    assert.equal(long.more_before, true);
    assert.equal(long.events[long.events.length - 1]!.detail, "Schritt 205");
  }));

test("Globaler Stream: mit ?agent= nur dessen Läufe mit rev, keine Lauf-Logs, nach einem Reset eine neue Momentaufnahme", () =>
  withServer(async (rt, app) => {
    const port = await portOf(app);
    await runningRun(rt.store, "r-a1", "anna");
    await runningRun(rt.store, "r-b1", "bert");
    const res = await fetch(`http://127.0.0.1:${port}/api/stream?agent=anna`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(10_000) });
    const read = sse(res);
    await read.until((ms) => ms.length >= 1);
    // After the snapshot: one run of each agent changes; once Anna's end is on the bus, a change stream loses its place
    const sawEnd = new Promise<void>((resolve) => {
      const off = rt.bus.subscribe((e) => {
        if (e.type === "run:state" && e.data.run.run_id === "r-a2" && e.data.run.status === "succeeded") {
          off();
          resolve();
        }
      });
    });
    const ea = await runningRun(rt.store, "r-a2", "anna");
    await runningRun(rt.store, "r-b2", "bert");
    await rt.store.appendEvent("r-a2", ea, result(1));
    await rt.store.appendEvent("r-a2", ea, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    await sawEnd;
    rt.bus.emit("stream:reset", {});
    await read.until((ms) => ms.filter((m) => m.event === "hello").length >= 2);
    await read.close();
    const hello = read.messages[0]!;
    assert.equal(hello.event, "hello");
    assert.deepEqual((hello.data.running as RunRow[]).map((r) => r.run_id), ["r-a1"], "nur Annas laufende Läufe");
    assert.ok((hello.data.running as RunRow[])[0]!.rev > 0);
    const states = read.messages.filter((m) => m.event === "run:state").map((m) => m.data.run as RunRow);
    assert.ok(states.length > 0);
    assert.ok(states.every((r) => r.agent === "anna"), "keine Läufe eines anderen Agenten");
    assert.ok(states.some((r) => r.run_id === "r-a2" && r.status === "succeeded"));
    assert.ok(!read.messages.some((m) => m.event === "run:event"), "das Log eines Laufs geht nicht an alle");
    const again = read.messages.filter((m) => m.event === "hello")[1]!;
    assert.deepEqual((again.data.running as RunRow[]).map((r) => r.run_id), ["r-a1"]);
  }));

// ---------- The remote CLI ----------

test("Remote-CLI: watch <lauf> setzt nach einer Trennung mit Last-Event-ID wieder auf, nichts doppelt", async () => {
  const calls: Array<number | undefined> = [];
  const row = (seq: number) => ({ seq, ts: "2026-12-08T20:00:00.000Z", tool: "notify.log", status: "ok", detail: `Schritt ${seq}` });
  const client = {
    async *stream(_signal: AbortSignal, opts: { path?: string; lastEventId?: number } = {}) {
      calls.push(opts.lastEventId);
      yield { type: "run", data: { status: "running" } };
      if (calls.length === 1) {
        yield { type: "activity", data: { seq: 3, rows: [row(3)] }, id: 3 };
        yield { type: "activity", data: { seq: 4, rows: [row(4)] }, id: 4 };
        // The connection drops here
        return;
      }
      yield { type: "activity", data: { seq: 6, rows: [row(6)] }, id: 6 };
      yield { type: "end", data: { status: "succeeded", outcome: null } };
    },
  } as unknown as ErgandoClient;
  const lines: string[] = [];
  // The remote CLI speaks German and English: here in German
  setLocale("de");
  const end = await followRun(client, "r-cli", (l) => lines.push(l), new AbortController().signal);
  setLocale("en");
  assert.deepEqual(end, { status: "succeeded", outcome: null });
  assert.deepEqual(calls, [undefined, 4], "das zweite Mal ab der letzten Nummer");
  assert.equal(lines.filter((l) => l.includes("Schritt")).length, 3);
  assert.ok(lines.some((l) => l.includes("Verbindung unterbrochen")));
  assert.equal(lines.filter((l) => l.includes("running")).length, 1, "der Status nur, wenn er sich ändert");
});

test("Remote-CLI: watch <lauf> gegen den Server zeigt die Zeilen und endet mit dem Lauf", () =>
  withServer(async (rt, app) => {
    const port = await portOf(app);
    const epoch = await runningRun(rt.store, "r-cli2");
    await rt.store.appendEvent("r-cli2", epoch, result(1));
    const client = new ErgandoClient({ url: `http://127.0.0.1:${port}`, token: TOKEN });
    const lines: string[] = [];
    const ac = new AbortController();
    const following = followRun(client, "r-cli2", (l) => lines.push(l), ac.signal);
    await until("die erste Zeile", () => lines.some((l) => l.includes("Schritt 1")));
    await rt.store.appendEvent("r-cli2", epoch, result(2));
    await rt.store.appendEvent("r-cli2", epoch, { type: "run.status", data: {}, status: "failed", outcome: null, summary: { detail: "kaputt" } });
    const end = await following;
    assert.deepEqual(end, { status: "failed", outcome: null });
    assert.equal(lines.filter((l) => l.includes("Schritt")).length, 2);
    // An unknown run: an error at once, no retrying
    await assert.rejects(followRun(client, "gibts-nicht", () => undefined, ac.signal), (err: unknown) => err instanceof ApiError && err.status === 404);
  }));
