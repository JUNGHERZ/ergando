// The crash matrix: a worker process works a run — forward the
// mail, move it, done — and dies by SIGKILL at a point: right after taking the
// run, after the forward went out, after its result was written, in the model
// call, inside the transaction of the forward's result, right after the run
// woke from a sleep, right after a human's answer to its question
// became the call's result. A second process resumes the run. Then there is exactly one forward, or at most one with the
// escalation "unclear"; the run's events are numbered without a gap, and every
// tool call has a result. The same holds for 30 kills at random times, and for
// a run whose forward a thread does: killed in the thread's
// model call, after its send, after its result, after its final answer and
// after its end. And for a run without hurry, whose turns go
// through batches: killed after a batch was created and before its runs knew of
// it, after they did, and after a batch's answer was read and before the turn
// was written; each turn is written once, and no request goes out twice.

import { strict as assert } from "node:assert";
import test, { after } from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { MongoStateStore } from "../core/store-mongo.js";
import { InboxStore } from "../core/inbox.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { mailToItem } from "../triggers/types.js";
import type { MongoMemoryReplSet } from "mongodb-memory-server";
import { uniqueDbName } from "../testing/mongo.js";
import { startTestReplSet } from "../testing/mongo-server.js";
import { seeded } from "../testing/fake-imap.js";
import type { ModelBatchedData, ModelBatchResultData, ModelResponseData, ThreadEndedData, ThreadStartedData, ToolCallData, ToolResultData } from "../core/run-log.js";
import { FakeAnthropic, answersIn, textAnswer, toolUse } from "../testing/fake-anthropic.js";

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "../testing/crash-child.js");

const AGENT = {
  name: "buchhaltung",
  description: "Absturz-Matrix",
  tools: ["mail.forward", "mail.move", "notify.log"],
  policy: { forward_recipients: ["buchhaltung@example.de"] },
  triggers: [{ id: "rechnungen", source: "eingang", match: { unseen_only: false }, task: "Weiterleiten und ablegen." }],
};

interface Case {
  uri: string;
  db: string;
  dir: string;
  runId: string;
}

async function prepare(uri: string): Promise<Case> {
  const db = uniqueDbName();
  const dir = mkdtempSync(join(tmpdir(), "ergando-crash-"));
  const store = new MongoStateStore({ uri, dbName: db });
  await store.init();
  try {
    const inbox = new InboxStore(store.connection().db);
    await inbox.init();
    const mail = new FakeMailAdapter(join(dir, "mailbox"));
    const msg = { id: "m-crash", folder: "INBOX", from: "lieferant@example.de", to: ["eingang@example.de"], subject: "Rechnung RE-1", date: "2026-12-08T08:00:00.000Z", bodyText: "Rechnung", seen: false, attachments: [] };
    await mail.seed(msg);
    const item = mailToItem("eingang", "INBOX", msg);
    await inbox.ingest([item]);
    const runId = `crash-${Math.random().toString(16).slice(2, 10)}`;
    await store.createRun({ runId, skill: "buchhaltung/rechnungen", agent: "buchhaltung", trigger: "rechnungen", source: "eingang", itemId: item.id, subject: msg.subject, mode: "agent", attempt: 1 });
    return { uri, db, dir, runId };
  } finally {
    await store.close();
  }
}

function worker(c: Case, at = "", delay = 0, opts: { sleeps?: boolean; threads?: boolean; asks?: boolean; batch?: string } = {}): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const agent = opts.sleeps
    ? { ...AGENT, tools: [...AGENT.tools, "wait.timer"] }
    : opts.threads
      ? { ...AGENT, tools: ["agent.delegate", ...AGENT.tools] }
      : opts.asks
        ? { ...AGENT, tools: [...AGENT.tools, "human.ask"] }
        : opts.batch
          ? { ...AGENT, model: { provider: "stapel", name: "claude-sonnet-5" }, triggers: AGENT.triggers.map((t) => ({ ...t, batch: true })) }
          : AGENT;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], {
      env: {
        ...process.env,
        CRASH_MONGO_URI: c.uri,
        CRASH_DB: c.db,
        CRASH_DIR: c.dir,
        CRASH_RUN: c.runId,
        CRASH_AGENT: JSON.stringify(agent),
        CRASH_AT: at,
        CRASH_DELAY: String(delay),
        CRASH_WAIT: opts.sleeps ? "1" : "",
        CRASH_THREADS: opts.threads ? "1" : "",
        CRASH_ASK: opts.asks ? "1" : "",
        CRASH_BATCH: opts.batch ?? "",
      },
      stdio: ["ignore", "ignore", "inherit"],
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
}

/** What the two processes left behind */
async function outcome(c: Case) {
  const store = new MongoStateStore({ uri: c.uri, dbName: c.db });
  await store.init();
  try {
    const run = await store.getRun(c.runId);
    const events = await store.eventsByRun(c.runId);
    const escalations = await store.listEscalations(false);
    let sends = 0;
    try {
      sends = readdirSync(join(c.dir, "mailbox", "_sent_buchhaltung")).filter((f) => f.endsWith(".json")).length;
    } catch {
      sends = 0;
    }
    const archived = (await new FakeMailAdapter(join(c.dir, "mailbox")).list("Archiv", false, 10)).length;
    return { run, events, escalations, sends, archived };
  } finally {
    await store.close();
  }
}

/** Numbered without a gap, every tool call with a result */
function assertLogWhole(events: Awaited<ReturnType<typeof outcome>>["events"], label: string): void {
  assert.deepEqual(
    events.map((e) => e.seq),
    events.map((_, i) => i + 1),
    `${label}: seq lückenlos`,
  );
  const calls = events.filter((e) => e.type === "tool.call").map((e) => (e.data as ToolCallData).id);
  const results = new Set(events.filter((e) => e.type === "tool.result").map((e) => (e.data as ToolResultData).id));
  for (const id of calls) assert.ok(results.has(id), `${label}: Aufruf ${id} hat ein Ergebnis`);
}

async function cleanup(c: Case): Promise<void> {
  const admin = new MongoClient(c.uri);
  try {
    await admin.db(c.db).dropDatabase();
  } finally {
    await admin.close();
  }
  rmSync(c.dir, { recursive: true, force: true });
}

/**
 * A transaction of a killed process holds its locks until it runs out. The
 * crash matrix therefore has a replica set of its own whose transactions run
 * out after 2 s, so the next process waits little — the shared one of the other
 * test files keeps its 10 s.
 */
let own: MongoMemoryReplSet | undefined;
async function crashUri(): Promise<string> {
  own ??= await startTestReplSet(2);
  return own.getUri();
}
after(async () => {
  await own?.stop();
});

const MATRIX: Array<{ at: string; status: string; outcome: string | null }> = [
  { at: "after_claim", status: "succeeded", outcome: null },
  { at: "after_send", status: "succeeded", outcome: "escalated" },
  { at: "after_result", status: "succeeded", outcome: null },
  { at: "in_llm", status: "succeeded", outcome: null },
  { at: "in_txn", status: "succeeded", outcome: "escalated" },
];

test("Absturz-Matrix: an jeder Stelle genau eine Weiterleitung, oder höchstens eine mit der Eskalation „unklar“", async () => {
  const uri = await crashUri();
  {
    for (const m of MATRIX) {
      const c = await prepare(uri);
      try {
        const first = await worker(c, m.at, 5);
        assert.equal(first.signal, "SIGKILL", `${m.at}: der erste Prozess stirbt an seiner Stelle`);
        const second = await worker(c);
        assert.equal(second.code, 0, `${m.at}: der zweite Prozess beendet den Lauf`);
        const o = await outcome(c);
        assert.deepEqual([o.run?.status, o.run?.outcome], [m.status, m.outcome], m.at);
        assert.equal(o.sends, 1, `${m.at}: genau eine Weiterleitung`);
        if (m.outcome === "escalated") {
          assert.match(o.escalations.at(-1)?.reason ?? "", /unklar/, `${m.at}: die Eskalation sagt, dass es unklar ist`);
          assert.equal(o.archived, 0, `${m.at}: nach der Eskalation geschieht nichts mehr`);
        } else {
          assert.equal(o.archived, 1, `${m.at}: auch das Verschieben ist geschehen`);
        }
        assertLogWhole(o.events, m.at);
      } finally {
        await cleanup(c);
      }
    }
  }
});

test("Absturz-Matrix: after_wake – ein Lauf schläft, wird geweckt, und der Prozess stirbt gleich danach; der nächste macht genau einmal weiter", async () => {
  const uri = await crashUri();
  const c = await prepare(uri);
  try {
    // The first process forwards and goes to sleep: it ends normally, the run waits
    const first = await worker(c, "", 0, { sleeps: true });
    assert.equal(first.code, 0);
    const store = new MongoStateStore({ uri: c.uri, dbName: c.db });
    await store.init();
    try {
      assert.equal((await store.getRun(c.runId))?.status, "waiting");
      const [wait] = await store.waitsOf(c.runId);
      assert.ok(wait && wait.state === "open");
      // The hour is up: it wakes, once (the moment the scheduler would have found it due)
      assert.equal(await store.fireWait(wait.id, { reason: "timer", at: wait.due_at }), c.runId);
      assert.equal(await store.fireWait(wait.id, { reason: "timer", at: wait.due_at }), null, "ein zweites Wecken tut nichts");
    } finally {
      await store.close();
    }
    const second = await worker(c, "after_wake", 0, { sleeps: true });
    assert.equal(second.signal, "SIGKILL", "der zweite Prozess stirbt gleich nach dem Aufwachen");
    const third = await worker(c, "", 0, { sleeps: true });
    assert.equal(third.code, 0);
    const o = await outcome(c);
    assert.deepEqual([o.run?.status, o.run?.outcome], ["succeeded", null]);
    assert.deepEqual([o.sends, o.archived], [1, 1], "genau eine Weiterleitung, die Mail abgelegt");
    assert.equal(o.events.filter((e) => e.type === "wait.fired").length, 1, "geweckt genau einmal");
    assert.equal(o.events.filter((e) => e.type === "tool.result" && (e.data as ToolResultData).id === "tu_wait").length, 1);
    assertLogWhole(o.events, "after_wake");
  } finally {
    await cleanup(c);
  }
});

test("Absturz-Matrix: after_answer – ein Lauf fragt, ein Mensch antwortet, und der Prozess stirbt gleich danach; der nächste macht genau einmal mit der Antwort weiter", async () => {
  const uri = await crashUri();
  const c = await prepare(uri);
  try {
    // The first process forwards and asks: it ends normally, the run waits for the answer
    const first = await worker(c, "", 0, { asks: true });
    assert.equal(first.code, 0);
    const store = new MongoStateStore({ uri: c.uri, dbName: c.db });
    await store.init();
    try {
      const run = await store.getRun(c.runId);
      assert.deepEqual([run?.status, run?.current?.step], ["waiting_approval", "question"]);
      assert.deepEqual(await store.answerQuestion(c.runId, { reason: "answered", choice: "Archiv", by: "Test", channel: "rest" }), { callId: "tu_ask" });
      await assert.rejects(store.answerQuestion(c.runId, { reason: "answered", choice: "Ablage", by: "Test", channel: "rest" }), /wartet auf keine Antwort/, "eine zweite Antwort zählt nicht");
    } finally {
      await store.close();
    }
    const second = await worker(c, "after_answer", 0, { asks: true });
    assert.equal(second.signal, "SIGKILL", "der zweite Prozess stirbt gleich nach der Antwort");
    const third = await worker(c, "", 0, { asks: true });
    assert.equal(third.code, 0);
    const o = await outcome(c);
    // The stub model moves the mail only when it read the answer exactly once
    assert.deepEqual([o.run?.status, o.run?.outcome, o.run?.detail], ["succeeded", null, "Ergebnis: weitergeleitet und abgelegt."]);
    assert.deepEqual([o.sends, o.archived], [1, 1], "genau eine Weiterleitung, die Mail abgelegt");
    assert.equal(o.events.filter((e) => e.type === "question.answered").length, 1, "beantwortet genau einmal");
    assert.equal(o.events.filter((e) => e.type === "tool.result" && (e.data as ToolResultData).id === "tu_ask").length, 1);
    assertLogWhole(o.events, "after_answer");
  } finally {
    await cleanup(c);
  }
});

test("Absturz-Matrix: 30 Abbrüche zu zufälligen Zeiten, nie zwei Weiterleitungen, der Lauf endet immer", async () => {
  const uri = await crashUri();
  const rand = seeded(34);
  let resumed = 0;
  const one = async (at: number): Promise<void> => {
    const c = await prepare(uri);
    try {
      await worker(c, `random:${at}`, 15);
      const second = await worker(c);
      assert.equal(second.code, 0, `Abbruch nach ${at} ms: der zweite Prozess beendet den Lauf`);
      const o = await outcome(c);
      const label = `Abbruch nach ${at} ms (${o.run?.status}/${o.run?.outcome})`;
      assert.equal(o.run?.status, "succeeded", label);
      assert.ok(o.sends <= 1, `${label}: höchstens eine Weiterleitung`);
      if (o.run?.outcome === "escalated") assert.match(o.escalations.at(-1)?.reason ?? "", /unklar/, label);
      else assert.deepEqual([o.sends, o.archived], [1, 1], `${label}: genau eine Weiterleitung, die Mail abgelegt`);
      assertLogWhole(o.events, label);
      if (o.events.some((e) => (e.data as { takeover?: boolean } | null)?.takeover)) resumed++;
    } finally {
      await cleanup(c);
    }
  };
  const times = Array.from({ length: 30 }, () => 40 + Math.floor(rand() * 500));
  // Six cases side by side: each has its own database, mailbox and run
  for (let i = 0; i < times.length; i += 6) await Promise.all(times.slice(i, i + 6).map(one));
  // The kills fell in the middle of runs, not only before or after them
  assert.ok(resumed >= 5, `fortgesetzt wurden ${resumed} von 30 Läufen`);
});

const THREAD_MATRIX: Array<{ at: string; outcome: string | null }> = [
  { at: "thread_in_llm", outcome: null },
  { at: "thread_after_send", outcome: "escalated" },
  { at: "in_txn", outcome: "escalated" },
  { at: "thread_after_result", outcome: null },
  { at: "thread_answered", outcome: null },
  { at: "thread_ended", outcome: null },
];

test("Absturz-Matrix mit Thread: ein Teilauftrag leitet weiter, der Prozess stirbt in ihm; der nächste macht genau eine Weiterleitung und vollständige Ergebnisse", async () => {
  const uri = await crashUri();
  for (const m of THREAD_MATRIX) {
    const c = await prepare(uri);
    try {
      const first = await worker(c, m.at, 5, { threads: true });
      assert.equal(first.signal, "SIGKILL", `${m.at}: der erste Prozess stirbt an seiner Stelle`);
      const second = await worker(c, "", 0, { threads: true });
      assert.equal(second.code, 0, `${m.at}: der zweite Prozess beendet den Lauf`);
      const o = await outcome(c);
      assert.deepEqual([o.run?.status, o.run?.outcome], ["succeeded", m.outcome], m.at);
      assert.equal(o.sends, 1, `${m.at}: genau eine Weiterleitung`);
      assertLogWhole(o.events, m.at);
      // One thread, begun once and ended once, its call with exactly one result
      const started = o.events.filter((e) => e.type === "thread.started").map((e) => e.data as ThreadStartedData);
      const ended = o.events.filter((e) => e.type === "thread.ended").map((e) => e.data as ThreadEndedData);
      assert.deepEqual(started.map((d) => [d.thread, d.call_id]), [["t1", "tu_del"]], `${m.at}: ein Thread`);
      assert.equal(ended.length, 1, `${m.at}: sein Ende genau einmal`);
      const delegateResults = o.events.filter((e) => e.type === "tool.result" && (e.data as ToolResultData).id === "tu_del");
      assert.equal(delegateResults.length, 1, `${m.at}: der Aufruf hat genau ein Ergebnis`);
      assert.ok(o.events.filter((e) => e.type === "tool.result" && (e.data as ToolResultData).id === "th_fwd").every((e) => e.thread_id === "t1"), `${m.at}: das Ergebnis im Teil des Threads`);
      assert.ok(o.events.some((e) => (e.data as { takeover?: boolean } | null)?.takeover), `${m.at}: fortgesetzt`);
      if (m.outcome === "escalated") {
        assert.equal(ended[0]?.status, "escalated", m.at);
        assert.match(o.escalations.at(-1)?.reason ?? "", /unklar/, `${m.at}: die Eskalation sagt, dass es unklar ist`);
        assert.equal(o.archived, 0, `${m.at}: nach der Eskalation geschieht nichts mehr`);
      } else {
        assert.equal(ended[0]?.status, "succeeded", m.at);
        assert.match(ended[0]?.text ?? "", /Weitergeleitet an die Buchhaltung/, `${m.at}: das Ergebnis aus der letzten Antwort`);
        const back = delegateResults[0]?.data as ToolResultData | undefined;
        assert.equal(back?.ok, true, m.at);
        assert.match(back?.content ?? "", /ERGEBNIS VON TEILAUFTRAG t1/, `${m.at}: der Koordinator liest das Ergebnis`);
        assert.equal(o.archived, 1, `${m.at}: auch das Verschieben ist geschehen`);
      }
      // The thread's figures on the run agree with its end
      const store = new MongoStateStore({ uri: c.uri, dbName: c.db });
      await store.init();
      try {
        const [row] = await store.threadsOf(c.runId);
        assert.deepEqual([row?.id, row?.status, row?.turns], ["t1", ended[0]?.status, o.events.filter((e) => e.type === "model.response" && e.thread_id === "t1").length], m.at);
      } finally {
        await store.close();
      }
    } finally {
      await cleanup(c);
    }
  }
});

/** The stub model behind the fake API: forward, move, done; by how far the conversation got */
function batchAnswer(params: Record<string, unknown>) {
  const turns = answersIn(params);
  if (turns === 0) return toolUse("tu_fwd", "mail.forward", { to: "buchhaltung@example.de" });
  if (turns === 1) return toolUse("tu_mv", "mail.move", { folder: "Archiv" });
  return textAnswer("Ergebnis: weitergeleitet und abgelegt.");
}

const BATCH_MATRIX = ["batch_submitted", "batch_recorded", "batch_result"] as const;

test("Absturz-Matrix ohne Eile: nach dem Einreichen, nach dem Vermerk, nach der Antwort; jeder Durchgang genau einmal, keine Anfrage zweimal", async () => {
  const uri = await crashUri();
  for (const at of BATCH_MATRIX) {
    const fake = new FakeAnthropic({ answer: batchAnswer });
    const url = await fake.listen();
    const c = await prepare(uri);
    try {
      const first = await worker(c, at, 0, { batch: url });
      assert.equal(first.signal, "SIGKILL", `${at}: der erste Prozess stirbt an seiner Stelle`);
      const second = await worker(c, "", 0, { batch: url });
      assert.equal(second.code, 0, `${at}: der zweite Prozess beendet den Lauf`);
      const o = await outcome(c);
      assert.deepEqual([o.run?.status, o.run?.outcome, o.run?.detail], ["succeeded", null, "Ergebnis: weitergeleitet und abgelegt."], at);
      assert.deepEqual([o.sends, o.archived], [1, 1], `${at}: genau eine Weiterleitung, die Mail abgelegt`);
      assertLogWhole(o.events, at);
      // Every turn went into a batch exactly once, and nothing ran at once
      const ids = [1, 2, 3].map((n) => `${c.runId}_main_${n}`);
      assert.deepEqual(fake.submitted, ids, `${at}: jede Anfrage genau einmal eingereicht`);
      assert.equal(fake.interactive.length, 0, `${at}: kein Aufruf sofort`);
      assert.equal(fake.batches.size, 3, at);
      // Each turn written once, from its batch
      const answers = o.events.filter((e) => e.type === "model.response").map((e) => e.data as ModelResponseData);
      assert.deepEqual(answers.map((a) => [a.turn, a.batch?.custom_id, a.batch?.fallback]), ids.map((id, i) => [i + 1, id, undefined]), `${at}: jeder Durchgang genau einmal`);
      const batched = o.events.filter((e) => e.type === "model.batched").map((e) => e.data as ModelBatchedData);
      assert.deepEqual(batched.map((d) => d.custom_id), ids, `${at}: jeder Stapel genau einmal vermerkt`);
      assert.deepEqual(batched.map((d) => d.batch_id), fake.list().map((b) => b.id), at);
      // After a create whose batch nobody noted, the next process found it among the provider's batches
      assert.equal(batched[0]?.recovered, at === "batch_submitted" ? true : undefined, `${at}: wiedergefunden`);
      const results = o.events.filter((e) => e.type === "model.batch_result").map((e) => e.data as ModelBatchResultData);
      assert.deepEqual(results.map((d) => [d.custom_id, d.type]), ids.map((id) => [id, "succeeded"]), `${at}: jede Antwort genau einmal im Lauf`);
      if (at === "batch_result") assert.ok(o.events.some((e) => (e.data as { takeover?: boolean } | null)?.takeover), `${at}: fortgesetzt`);
    } finally {
      await cleanup(c);
      await fake.close();
    }
  }
});
