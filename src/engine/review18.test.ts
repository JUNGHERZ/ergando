// Regression tests for blacking out, signal keys, approvals and webhooks.
// Blacking out runs in linear time on text cut first, and catches more
// forms; a signal key's document lives as long as a run sleeps on it, and one
// made anew numbers on after the open waits; a call waiting for an approval
// keeps its arguments whole; an event whose file is gone stops no upgrade; a
// test ping has one try; the webhook sender keeps a few posts under way, one per
// subscription, and lets each end; rows without a detail stay; the run in a
// webhook's body is blacked out like the export.

import { strict as assert } from "node:assert";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { WebhookSender, bodyOf, type WebhookPost } from "./webhooks.js";
import { makeTestRegistry } from "../testing/registry.js";
import { makeMongoTestStore } from "../testing/store.js";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import { MongoStateStore } from "../core/store-mongo.js";
import { BLACKED_OUT, redact } from "../api/export.js";
import { compactRows, rowsOf, ROW_ARGS_KEEP, type NewEvent } from "../core/run-log.js";
import type { StateStore, WebhookRow } from "../core/store.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`Zeit abgelaufen: ${what}`);
    await sleep(20);
  }
}

test("Schwärzen läuft linear auf schon gekürztem Text und trifft pass, Zuweisungen, Kopfzeilen, YAML, JWT und Token-Listen", () => {
  // Inputs that took seconds before
  for (const text of ["\n".repeat(64 * 1024), "a.".repeat(40 * 1024), `x-auth-token:${" ".repeat(60_000)}`, "ab-".repeat(30_000)]) {
    const t0 = Date.now();
    redact(text);
    assert.ok(Date.now() - t0 < 300, `${Date.now() - t0} ms für ${JSON.stringify(text.slice(0, 12))}…`);
  }
  // A long text is cut before the rules run: its tail never reaches them
  const long = redact(`${"z".repeat(70 * 1024)} password=geheim`) as string;
  assert.match(long, /gekürzt, \d+ Zeichen/);
  assert.ok(!long.includes("geheim"));
  // Names: pass alone and as a part, and lists of tokens
  assert.deepEqual(redact({ auth: { user: "u", pass: "p" }, smtp_pass: "x", smtpPass: "y", passport: "C01", refresh_tokens: ["a", "b"], max_tokens: 64 }), {
    auth: { user: "u", pass: BLACKED_OUT },
    smtp_pass: BLACKED_OUT,
    smtpPass: BLACKED_OUT,
    passport: "C01",
    refresh_tokens: [BLACKED_OUT, BLACKED_OUT],
    max_tokens: 64,
  });
  // Running text: assignments, YAML, headers of every kind, JSON web tokens; counts of tokens stay
  const text = redact(
    [
      "DATABASE_PASSWORD=hunter2 AWS_SECRET_ACCESS_KEY='wJalrXUtn'",
      "password: s3cr3t-yaml",
      "X-Auth-Token: tok-123",
      "Private-Token: glpat-abc",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "max_tokens: 64000 und max-tokens=64000",
    ].join("\n"),
  ) as string;
  for (const secret of ["hunter2", "wJalrXUtn", "s3cr3t-yaml", "tok-123", "glpat-abc", "dozjgNryP4J3jVmNHl0w5N"]) assert.ok(!text.includes(secret), `${secret}: ${text}`);
  assert.match(text, /max_tokens: 64000 und max-tokens=64000/, "Zahlen über Tokens bleiben");
});

/** A run of `agent` asleep on a wait as given (straight through the store) */
async function sleeper(store: StateStore, runId: string, agent: string, wait: NonNullable<NewEvent["wait"]>): Promise<void> {
  await store.createRun({ runId, skill: `${agent}/t`, agent, trigger: "t", itemId: `item-${runId}`, mode: "agent" });
  const { epoch } = await store.claimRun(runId, "test");
  await store.appendEvent(runId, epoch, { type: "wait.started", data: {}, status: "waiting", current: { step: "wait", tool: wait.tool, call: wait.callId, until: wait.deadline, since: new Date().toISOString() }, wait });
}

test("das Schlüssel-Dokument lebt bis zur Frist des Schläfers; ein neu angelegtes zählt nach den offenen Wartepunkten weiter", async () => {
  const reg = await makeTestRegistry();
  try {
    const store = reg.store;
    const db = (store as MongoStateStore).connection().db;
    // A run that sleeps 40 days, longer than the 30 days a key's document lives unused
    const deadline = new Date(Date.now() + 40 * 86_400_000).toISOString();
    const wait = { callId: "w", tool: "wait.event", kind: "event" as const, due_at: deadline, deadline, key: "lang", agent: "a" };
    await sleeper(store, "r-lang", "a", wait);
    const doc = await db.collection<{ _id: string; at: Date }>("signal_keys").findOne({ _id: "a:lang" });
    assert.ok(doc && doc.at.getTime() >= Date.parse(deadline) - 1_000, `bis zur Frist: ${doc?.at.toISOString()}`);
    // Gone all the same (a database from before): the next signal still wakes the run
    await db.collection("signal_keys").deleteOne({ _id: "a:lang" } as never);
    const res = await store.signal({ agents: ["a"], key: "lang", by: "Test" });
    assert.deepEqual(res.woke, ["r-lang"]);
    assert.equal((await store.getRun("r-lang"))?.status, "queued");
  } finally {
    await reg.cleanup();
  }
});

test("ein Aufruf, der auf Freigabe wartet, behält seine Argumente ganz; eine Zeile ohne Detail bleibt", () => {
  const base = { seq: 4, ts: "2026-12-09T08:00:00.000Z", thread_id: "main" };
  const comment = "k".repeat(ROW_ARGS_KEEP + 1_000);
  const [approval] = compactRows(rowsOf({ ...base, type: "approval.requested", data: { call_id: "c", tool: "mail.forward", args: { to: "buchhaltung@example.de", comment } } }));
  assert.equal((approval?.args as { comment?: string } | undefined)?.comment, comment, "der Mensch sieht, was er freigibt");
  const [call] = compactRows(rowsOf({ ...base, type: "tool.result", data: { id: "c", name: "notify.log", args: { comment }, ok: true, summary: "ok" } }));
  assert.ok(!("comment" in (call?.args ?? {})), "andere Zeilen bleiben gekürzt");
  // An old row without a detail: tool and status stay
  const [old] = compactRows(rowsOf({ ...base, type: "legacy", data: { tool: "mail.move", status: "ok", args: null } }));
  assert.deepEqual([old?.tool, old?.status, old?.detail], ["mail.move", "ok", ""]);
});

test("ein Event, dessen Datei fehlt, hält die Umstellung nicht auf", async () => {
  const ts = await makeMongoTestStore();
  try {
    const big = "q".repeat(300 * 1024);
    await seedRun(ts.store, { runId: "r-f", skill: "a/t", agent: "a", trigger: "t", itemId: "i-f", mode: "agent", events: [{ type: "tool.result", data: { id: "c", name: "notify.log", args: {}, ok: true, summary: big } }] });
    const db = (ts.store as MongoStateStore).connection().db;
    await db.collection("events").updateMany({}, { $unset: { rows: "" } });
    await db.collection("event_data.files").deleteMany({});
    await db.collection("event_data.chunks").deleteMany({});
    await db.collection("meta").updateOne({ _id: "schema" as never }, { $set: { version: 3 } });
    const reopened = await ts.reopen();
    assert.equal((await db.collection("meta").findOne({ _id: "schema" as never }))?.version, 6);
    const rows = (await reopened.activityAfter("r-f", 0, 20)).flatMap((e) => e.rows);
    assert.ok(!rows.some((r) => r.tool === "notify.log"), "das Event ohne Daten zeigt keine Zeile, die anderen schon");
  } finally {
    await ts.cleanup();
  }
});

const KEY = randomBytes(32).toString("base64");
const ENV = { ERGANDO_MASTER_KEY: KEY, ERGANDO_WEBHOOK_ALLOW_LOCAL: "true" };

async function subscribe(app: import("fastify").FastifyInstance, url: string): Promise<WebhookRow> {
  const res = await app.inject({ method: "POST", url: "/api/webhooks", headers: { authorization: `Bearer ${TOKEN}` }, payload: { url, events: ["run.finished"] } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ webhook: WebhookRow }>().webhook;
}

test("ein Testping hat einen Versuch; Anhalten wartet auf einen Test, der noch läuft", () =>
  withServer(async (rt, app) => {
    const hook = await subscribe(app, "http://localhost:9/ping");
    let slow = false;
    const post: WebhookPost = async () => {
      if (slow) await sleep(300);
      return { status: 500 };
    };
    const sender = new WebhookSender({ store: rt.store, box: rt.secretBox ?? null, owner: "t", log: () => {}, allowLocal: true, firstRetryMs: 0, post });
    const { delivery } = await sender.test(hook);
    assert.equal(delivery.state, "failed");
    assert.equal(delivery.attempts.length, 1);
    // A second test is under way when the sender stops: stopping waits for it
    slow = true;
    let finished = false;
    const testing = sender.test(hook).then(() => {
      finished = true;
    });
    await sleep(50);
    await sender.stop();
    assert.equal(finished, true);
    await testing;
  }, ENV));

test("der Absender hält einige Zustellungen gleichzeitig unterwegs, je Abo eine; ein Fehler bei einer beendet die anderen nicht", () =>
  withServer(async (rt, app) => {
    const slowHook = await subscribe(app, "http://localhost:9/langsam");
    const fastHook = await subscribe(app, "http://localhost:9/schnell");
    const body = (id: string) => JSON.stringify({ id, event: "run.finished", created_at: new Date().toISOString(), run: { run_id: "r" } });
    // Two for a receiver that hangs, three for a quick one, in turns
    for (let i = 0; i < 3; i++) {
      if (i < 2) await rt.store.addDelivery({ webhook_id: slowHook.id, event: "run.finished", body });
      await rt.store.addDelivery({ webhook_id: fastHook.id, event: "run.finished", body });
    }
    const open = new Map<string, number>();
    let most = 0;
    const done: Array<{ url: string; at: number }> = [];
    // The slow receiver answers only when the test lets it: no clock decides the outcome, however busy the machine
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const post: WebhookPost = async (url) => {
      open.set(url, (open.get(url) ?? 0) + 1);
      most = Math.max(most, open.get(url) ?? 0);
      if (url.endsWith("langsam")) await gate;
      else await sleep(10);
      open.set(url, (open.get(url) ?? 1) - 1);
      done.push({ url, at: Date.now() });
      return { status: 200 };
    };
    // What the sender takes and says, for a failure's message
    const trace: string[] = [];
    const t0 = Date.now();
    const watched = new Proxy(rt.store, {
      get(target, prop, receiver) {
        if (prop === "claimDeliveries") {
          return async (...a: Parameters<StateStore["claimDeliveries"]>) => {
            // A slow claim: a quick delivery ends while it runs, as on a loaded database (where this was found)
            await sleep(150);
            const got = await target.claimDeliveries(...a);
            trace.push(`${Date.now() - t0}ms claim skip=${JSON.stringify((a[3]?.webhooks ?? []).map((w) => (w === slowHook.id ? "slow" : "fast")))} → ${got.map((d) => (d.webhook_id === slowHook.id ? "slow" : "fast")).join(",") || "-"}`);
            return got;
          };
        }
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
      },
    });
    const sender = new WebhookSender({ store: watched, box: rt.secretBox ?? null, owner: "t", log: (l) => trace.push(`${Date.now() - t0}ms log ${l}`), allowLocal: true, post });
    sender.start(5_000);
    // All three quick ones arrive while the slow receiver has not answered: rounds of ten waited for it before the third.
    // The old rounds never got there; under a loaded database it may take a while
    try {
      await until("die drei schnellen, während der langsame hängt", () => done.filter((d) => d.url.endsWith("schnell")).length === 3, 60_000);
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\n${trace.slice(-40).join("\n")}\ndone=${JSON.stringify(done)}`);
    }
    assert.equal(done.filter((d) => d.url.endsWith("langsam")).length, 0);
    release();
    await until("alle fünf zugestellt", () => done.length === 5, 60_000);
    await sender.stop();
    assert.equal(most, 1, "je Abo eine zur Zeit");
    // A round in which one delivery fails to be noted: the others end, the round does not throw
    for (let i = 0; i < 2; i++) await rt.store.addDelivery({ webhook_id: i === 0 ? slowHook.id : fastHook.id, event: "run.finished", body });
    const lines: string[] = [];
    const broken = new Proxy(rt.store, {
      get(target, prop, receiver) {
        if (prop === "getWebhook") {
          return async (id: string) => {
            if (id === slowHook.id) throw new Error("Datenbank kurz weg");
            return target.getWebhook(id);
          };
        }
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const second = new WebhookSender({ store: broken, box: rt.secretBox ?? null, owner: "t2", log: (l) => lines.push(l), allowLocal: true, post });
    assert.equal(await second.round(), 2);
    assert.ok(lines.some((l) => l.includes("Datenbank kurz weg")), lines.join("\n"));
    const fastDeliveries = await rt.store.listDeliveries({ webhook: fastHook.id, limit: 10 });
    assert.ok(fastDeliveries.every((d) => d.state === "delivered"), JSON.stringify(fastDeliveries.map((d) => d.state)));
  }, ENV));

test("der Lauf im Körper eines Webhooks ist geschwärzt wie im Export", () => {
  const raw = JSON.stringify({ id: "d1", event: "run.escalated", run: { run_id: "r", subject: "Zugang password=hunter2", detail: "Eskaliert: Authorization: Bearer abc.def-123456" } });
  const sent = JSON.parse(bodyOf(raw)) as { id: string; run: { subject: string; detail: string } };
  assert.equal(sent.id, "d1");
  assert.ok(!sent.run.subject.includes("hunter2") && !sent.run.detail.includes("abc.def-123456"), JSON.stringify(sent));
  assert.equal(bodyOf("kein json"), "kein json");
});

test("die Umstellung liest Werkzeuge auch aus Aufrufen, deren Daten in einer Datei liegen", async () => {
  const ts = await makeMongoTestStore();
  try {
    const huge = "a".repeat(300 * 1024);
    await seedRun(ts.store, { runId: "r-gross", skill: "a/t", agent: "a", trigger: "t", itemId: "i-g", mode: "agent", events: [{ type: "tool.call", data: { id: "c", name: "storage.save_text_file", args: { text: huge }, origin: "model" } }] });
    const db = (ts.store as MongoStateStore).connection().db;
    assert.equal(await db.collection("event_data.files").countDocuments(), 1);
    await db.collection("runs").updateMany({}, { $unset: { tools: "" } });
    await db.collection("meta").updateOne({ _id: "schema" as never }, { $set: { version: 2 } });
    const reopened = await ts.reopen();
    assert.deepEqual((await reopened.getRun("r-gross"))?.tools, ["storage.save_text_file"]);
  } finally {
    await ts.cleanup();
  }
});
