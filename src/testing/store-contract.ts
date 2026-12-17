// Contract test for StateStore: every implementation must pass it (today
// MongoDB only). It describes the behavior that runner, loop, API and CLI
// rely on — orderings, default values, truncations, the event log with its
// epochs and status model, and the guarantee that opening alone changes
// nothing.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { StateStore, WebhookItemRow } from "../core/store.js";
import { IllegalTransition, LeaseLost, MAX_EVENT_DATA, RunExists, RunNotRetryable, RunTaken } from "../core/run-log.js";
import type { TestStore } from "./store.js";
import { seedRun } from "./runs.js";

/** Wait a few milliseconds so that timestamps reliably differ. */
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 3));

function hookItem(id: string, ts: string, text = "t"): WebhookItemRow {
  return { id, name: "hook", event: "e", text, headers: "{}", ts };
}

export function storeContract(label: string, make: () => Promise<TestStore>): void {
  const withStore = (name: string, fn: (s: StateStore, t: TestStore) => Promise<void>): void => {
    test(`${label}: ${name}`, async () => {
      const t = await make();
      try {
        await fn(t.store, t);
      } finally {
        await t.cleanup();
      }
    });
  };

  withStore("init ist wiederholbar und ändert keine Daten", async (s) => {
    await s.markProcessed("i-1", "sk", "ok");
    await s.init();
    assert.equal(await s.isProcessed("i-1", "sk"), true);
  });

  withStore("Idempotenz: je Item und Skill, Status wird überschrieben", async (s) => {
    assert.equal(await s.isProcessed("i-1", "a"), false);
    await s.markProcessed("i-1", "a", "error");
    await s.markProcessed("i-2", "a", "ok");
    await s.markProcessed("i-1", "b", "error");
    assert.equal(await s.isProcessed("i-1", "a"), true);
    assert.equal(await s.isProcessed("i-1", "c"), false, "je Skill getrennt");
    await s.markProcessed("i-1", "b", "ok");
    assert.equal(await s.isProcessed("i-1", "b"), true, "der überschriebene Eintrag bleibt");
    assert.equal((await s.stats()).processed, 3);
  });

  withStore("Marke und Eskalation mit dem Event: nur wer den Lauf hält, schreibt sie", async (s) => {
    await s.createRun({ runId: "r-1", skill: "sk", agent: "ag", itemId: "i-1", mode: "agent" });
    const first = await s.claimRun("r-1", "worker-a");
    const esc = await s.appendEvent("r-1", first.epoch, {
      type: "run.escalation",
      data: { tool: "notify.escalate", reason: "unklar" },
      escalation: { skill: "ag/t", message_id: "i-1", subject: "Betreff", reason: "unklar" },
    });
    assert.ok(esc.escalation_id !== undefined && esc.escalation_id > 0, "die Eskalation bekommt ihre Nummer im selben Zug");
    const stored = (await s.eventsByRun("r-1")).at(-1);
    assert.deepEqual(stored?.data, { tool: "notify.escalate", reason: "unklar", escalation_id: esc.escalation_id });
    assert.deepEqual((await s.listEscalations()).map((e) => [e.id, e.skill, e.message_id, e.subject, e.reason]), [[esc.escalation_id, "ag/t", "i-1", "Betreff", "unklar"]]);
    // Taken over: the old worker writes neither a mark nor an escalation
    const second = await s.claimRun("r-1", "worker-b", { takeover: true });
    await assert.rejects(
      s.appendEvent("r-1", first.epoch, {
        type: "run.status",
        data: {},
        status: "succeeded",
        outcome: null,
        processed: { item_id: "i-1", agent: "ag", status: "ok" },
        escalation: { skill: "ag/t", message_id: "i-1", subject: "Betreff", reason: "zu spät" },
      }),
      LeaseLost,
    );
    assert.equal(await s.isProcessed("i-1", "ag"), false, "keine Marke vom alten Worker");
    assert.equal((await s.listEscalations()).length, 1, "keine Eskalation vom alten Worker");
    await s.appendEvent("r-1", second.epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null, processed: { item_id: "i-1", agent: "ag", status: "ok" } });
    assert.equal(await s.isProcessed("i-1", "ag"), true, "die Marke kommt mit dem Ende des Laufs");
  });

  withStore("Lauf: anlegen wartet, übernehmen läuft, Events mit lückenlosen Nummern, Abschluss mit Zahlen", async (s) => {
    await s.createRun({ runId: "r-1", skill: "sk", itemId: "i-1", mode: "fast_path" });
    const queued = await s.getRun("r-1");
    assert.ok(queued);
    assert.deepEqual([queued.status, queued.outcome, queued.current, queued.seq, queued.rev], ["queued", null, null, 1, 1]);
    assert.equal(queued.ts_end, null);
    assert.match(queued.ts_start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    assert.deepEqual([queued.agent, queued.source, queued.subject, queued.detail], ["", "", "", ""], "fehlende Angaben sind leere Texte");
    assert.deepEqual([queued.tool_calls, queued.tokens_in, queued.tokens_out], [0, 0, 0]);
    assert.deepEqual([queued.trigger, queued.agent_version], ["", null], "ohne Trigger und Version");
    assert.ok(!("epoch" in queued) && !("owner" in queued), "Epoche und Besitzer bleiben intern");

    const { epoch } = await s.claimRun("r-1", "worker-a");
    assert.equal(epoch, 1);
    assert.deepEqual((await s.runningRuns()).map((r) => r.run_id), ["r-1"]);
    const since = new Date().toISOString();
    const req = await s.appendEvent("r-1", epoch, { type: "model.request", data: { turn: 1 }, current: { step: "model", since } });
    assert.deepEqual(req, { seq: 3, rev: 3 }, "eine Änderung von current zählt rev hoch");
    assert.deepEqual((await s.getRun("r-1"))?.current, { step: "model", since });
    const res = await s.appendEvent("r-1", epoch, { type: "tool.result", data: { id: "c-1", name: "x", args: { a: "$where" }, ok: true, origin: "model" } });
    assert.deepEqual(res, { seq: 4, rev: 3 }, "ohne Status und current bleibt rev");
    const end = await s.appendEvent("r-1", epoch, {
      type: "run.status",
      data: { reason: "fertig" },
      status: "succeeded",
      outcome: "escalated",
      summary: { mode: "agent", tool_calls: 3, detail: "x".repeat(800), tokens_in: 120, tokens_out: 30, provider: "p", model: "m", cost_usd: 0.25 },
    });
    assert.deepEqual(end, { seq: 5, rev: 4 });
    const done = await s.getRun("r-1");
    assert.ok(done);
    assert.deepEqual([done.status, done.outcome, done.current, done.seq], ["succeeded", "escalated", null, 5]);
    assert.deepEqual([done.mode, done.tool_calls, done.tokens_in, done.tokens_out, done.provider, done.model, done.cost_usd], ["agent", 3, 120, 30, "p", "m", 0.25]);
    assert.equal(done.detail.length, 500, "Detail auf 500 Zeichen gekürzt");
    assert.ok(done.ts_end && done.ts_end >= done.ts_start);
    assert.deepEqual(await s.runningRuns(), []);

    const events = await s.eventsByRun("r-1");
    assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5], "lückenlos");
    assert.deepEqual(events.map((e) => e.type), ["run.status", "run.status", "model.request", "tool.result", "run.status"]);
    assert.deepEqual(events.map((e) => e.epoch), [0, 1, 1, 1, 1]);
    assert.deepEqual(events[0]?.data, { from: null, to: "queued" });
    assert.deepEqual(events[1]?.data, { from: "queued", to: "running", owner: "worker-a" });
    assert.deepEqual(events[4]?.data, { reason: "fertig", from: "running", to: "succeeded", outcome: "escalated" }, "der Store schreibt woher und wohin");
    assert.deepEqual((events[3]?.data as { args: unknown }).args, { a: "$where" }, "Schlüssel und Werte aus dem Modell kommen unverändert zurück");
    assert.ok(events.every((e) => e.thread_id === "main" && e.run_id === "r-1"));
    assert.equal(await s.getRun("gibt-es-nicht"), undefined);
  });

  withStore("Epoche: wer den Lauf verloren hat, schreibt nichts mehr (LeaseLost)", async (s) => {
    await s.createRun({ runId: "r-1", skill: "sk", itemId: "i-1", mode: "agent" });
    const first = await s.claimRun("r-1", "worker-a");
    await s.appendEvent("r-1", first.epoch, { type: "model.request", data: { turn: 1 } });
    // Taking a running run needs a takeover on purpose: a second dispatcher only gets RunTaken
    await assert.rejects(s.claimRun("r-1", "worker-b"), RunTaken);
    const second = await s.claimRun("r-1", "worker-b", { takeover: true });
    assert.equal(second.epoch, first.epoch + 1);
    await assert.rejects(s.appendEvent("r-1", first.epoch, { type: "model.response", data: { turn: 1 } }), LeaseLost);
    await assert.rejects(s.appendEvent("r-1", first.epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null }), LeaseLost);
    await s.appendEvent("r-1", second.epoch, { type: "run.status", data: {}, status: "failed", outcome: null });
    const events = await s.eventsByRun("r-1");
    assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5], "der abgewiesene Schreiber hinterlässt keine Lücke und kein Event");
    assert.deepEqual(events[3]?.data, { from: "running", to: "running", owner: "worker-b", takeover: true, resumes: 1 }, "eine Übernahme zählt als Fortsetzung");
    assert.equal(second.resumes, 1);
    assert.equal((await s.getRun("r-1"))?.status, "failed");
  });

  withStore("Statusmodell: unerlaubte Übergänge scheitern, ein beendeter Lauf nimmt nur noch Notizen", async (s) => {
    await s.createRun({ runId: "r-1", skill: "sk", itemId: "i-1", mode: "agent" });
    await assert.rejects(s.appendEvent("r-1", 0, { type: "run.status", data: {}, status: "succeeded", outcome: null }), IllegalTransition, "queued → succeeded");
    const { epoch } = await s.claimRun("r-1", "w");
    await assert.rejects(s.appendEvent("r-1", epoch, { type: "run.status", data: {}, status: "queued" }), IllegalTransition, "running → queued");
    await s.appendEvent("r-1", epoch, { type: "run.status", data: {}, status: "waiting_approval", current: { step: "approval", since: new Date().toISOString() } });
    await s.appendEvent("r-1", epoch, { type: "run.status", data: {}, status: "running" });
    await s.appendEvent("r-1", epoch, { type: "run.status", data: {}, status: "cancelled", outcome: null });
    await assert.rejects(s.appendEvent("r-1", epoch, { type: "run.status", data: {}, status: "running" }), IllegalTransition, "cancelled → running");
    await assert.rejects(s.claimRun("r-1", "w2"), RunTaken, "ein beendeter Lauf lässt sich nicht übernehmen");
    await assert.rejects(s.claimRun("r-1", "w2", { takeover: true }), RunTaken, "auch nicht ausdrücklich");
    // A note after the end (e.g. the escalation mail went out) is no status change
    await s.appendEvent("r-1", epoch, { type: "notify.result", data: { kind: "escalation_mail", ok: true, detail: "versendet" } });
    const run = await s.getRun("r-1");
    assert.equal(run?.status, "cancelled");
    assert.equal(run?.seq, 6, "angelegt, übernommen, wartet, läuft, abgebrochen, Notiz");
    await s.createRun({ runId: "r-2", skill: "sk", itemId: "i-2", mode: "agent" });
    await s.appendEvent("r-2", 0, { type: "run.status", data: {}, status: "cancelled", outcome: null });
    assert.equal((await s.getRun("r-2"))?.status, "cancelled", "aus der Warteschlange abbrechen");
  });

  withStore("Große Event-Daten gehen in eine Datei und kommen unverändert zurück", async (s) => {
    const { epoch } = await seedRun(s, { runId: "r-1", skill: "sk", itemId: "i-1", mode: "agent", status: "running" });
    const big = { turn: 1, content: [{ type: "text", text: "ä".repeat(MAX_EVENT_DATA) }], stop_reason: "end_turn" };
    await s.appendEvent("r-1", epoch, { type: "model.response", data: big });
    const events = await s.eventsByRun("r-1");
    assert.deepEqual(events.at(-1)?.data, big);
    assert.deepEqual((await s.recentEvents(1))[0]?.data, big);
  });

  withStore("Läufe: neueste zuerst, Limit und Filter nach Status und Ergebnis; laufende älteste zuerst", async (s) => {
    for (const [i, skill] of ["a", "b", "a"].entries()) {
      await seedRun(s, { runId: `r-${i}`, skill, agent: "ag", source: "src", itemId: `i-${i}`, subject: `S${i}`, mode: "agent", status: "running" });
      await tick();
    }
    const done = await s.getRun("r-0");
    assert.ok(done);
    await seedRun(s, { runId: "r-3", skill: "a", agent: "ag", itemId: "i-3", mode: "agent", status: "escalated" });
    assert.deepEqual((await s.listRuns()).map((r) => r.run_id), ["r-3", "r-2", "r-1", "r-0"]);
    assert.deepEqual((await s.listRuns(2)).map((r) => r.run_id), ["r-3", "r-2"]);
    assert.deepEqual((await s.listRuns(50, { skill: "a" })).map((r) => r.run_id), ["r-3", "r-2", "r-0"]);
    assert.deepEqual((await s.listRuns(50, { status: ["running"] })).map((r) => r.run_id), ["r-2", "r-1", "r-0"]);
    assert.deepEqual((await s.listRuns(50, { status: ["succeeded"], outcome: "escalated" })).map((r) => r.run_id), ["r-3"]);
    assert.deepEqual((await s.listRuns(50, { status: ["succeeded", "running"] })).map((r) => r.run_id), ["r-3", "r-2", "r-1", "r-0"], "mehrere Status");
    assert.deepEqual((await s.runningRuns()).map((r) => r.run_id), ["r-0", "r-1", "r-2"]);
    const r1 = await s.getRun("r-1");
    assert.deepEqual([r1?.agent, r1?.source, r1?.item_id, r1?.subject, r1?.skill], ["ag", "src", "i-1", "S1", "b"]);
  });

  withStore("Tagesverbrauch je Agent: Läufe und Tokens", async (s) => {
    await seedRun(s, { runId: "r-1", skill: "sk", agent: "a", itemId: "i-1", mode: "agent", summary: { tokens_in: 100, tokens_out: 20 } });
    await seedRun(s, { runId: "r-2", skill: "sk", agent: "a", itemId: "i-2", mode: "agent", status: "running" });
    await seedRun(s, { runId: "r-3", skill: "sk", agent: "b", itemId: "i-3", mode: "agent", summary: { tokens_in: 7, tokens_out: 3 } });
    // Found nothing to do (already handled): costs nothing, counts nothing
    await seedRun(s, { runId: "r-4", skill: "sk", agent: "a", itemId: "i-4", mode: "agent", status: "succeeded", outcome: "skipped" });
    await seedRun(s, { runId: "r-5", skill: "sk", agent: "a", itemId: "i-5", mode: "agent", status: "queued" });
    assert.deepEqual(await s.agentUsageToday("a"), { runs: 2, tokens: 120 });
    assert.deepEqual(await s.agentUsageToday("b"), { runs: 1, tokens: 10 });
    assert.deepEqual(await s.agentUsageToday("c"), { runs: 0, tokens: 0 });
  });

  withStore("Verwaiste Läufe: Öffnen allein fasst nichts an; verwaist sind nur laufende Läufe anderer Besitzer", async (s, t) => {
    const { epoch } = await seedRun(s, { runId: "r-1", skill: "sk", itemId: "i-1", mode: "agent", status: "running" });
    await seedRun(s, { runId: "r-2", skill: "sk", itemId: "i-2", mode: "agent" });
    await seedRun(s, { runId: "r-3", skill: "sk", itemId: "i-3", mode: "agent", status: "queued" });
    const waits = await seedRun(s, { runId: "r-4", skill: "sk", itemId: "i-4", mode: "agent", status: "running" });
    await s.appendEvent("r-4", waits.epoch, { type: "run.status", data: {}, status: "waiting_approval" });
    // A second connection (such as the local CLI) leaves running runs alone
    const second = await t.reopen();
    assert.equal((await second.runningRuns()).length, 2, "Öffnen allein bereinigt nichts");
    // A new process sees what a worker of another one had: not the queue, not a run waiting for an approval
    assert.deepEqual((await second.orphanedRuns("neu")).map((r) => r.run_id), ["r-1"]);
    assert.deepEqual(await second.orphanedRuns("test"), [], "die eigenen Läufe sind keine Waisen");
    // Taken over: one more resumption, and the old worker is cut off for good
    const taken = await second.claimRun("r-1", "neu", { takeover: true });
    assert.equal(taken.resumes, 1);
    await assert.rejects(s.appendEvent("r-1", epoch, { type: "model.request", data: { turn: 2 } }), LeaseLost);
    assert.deepEqual([(await s.getRun("r-3"))?.status, (await s.getRun("r-3"))?.outcome], ["queued", null], "ein wartender Lauf bleibt in der Warteschlange");
    assert.equal((await s.getRun("r-2"))?.status, "succeeded", "abgeschlossene Läufe bleiben unberührt");
  });

  withStore("Warteschlange: älteste zuerst, ohne genannte Agenten, Trigger und Läufe; Zähler je Trigger", async (s) => {
    for (const [i, agent, trigger] of [
      [0, "a", "t1"],
      [1, "b", "t1"],
      [2, "a", "t2"],
      [3, "c", "t1"],
    ] as const) {
      await s.createRun({ runId: `q-${i}`, skill: `${agent}/${trigger}`, agent, trigger, itemId: `i-${i}`, mode: "agent", attempt: 1 });
      await tick();
    }
    await seedRun(s, { runId: "r-run", skill: "a/t1", agent: "a", trigger: "t1", itemId: "i-9", mode: "agent", status: "running" });
    assert.deepEqual((await s.queuedRuns(10)).map((r) => r.run_id), ["q-0", "q-1", "q-2", "q-3"]);
    assert.deepEqual((await s.queuedRuns(2)).map((r) => r.run_id), ["q-0", "q-1"]);
    assert.deepEqual((await s.queuedRuns(10, { agents: ["a"] })).map((r) => r.run_id), ["q-1", "q-3"]);
    assert.deepEqual((await s.queuedRuns(10, { triggers: [{ agent: "a", trigger: "t1" }] })).map((r) => r.run_id), ["q-1", "q-2", "q-3"]);
    assert.deepEqual((await s.queuedRuns(10, { runs: ["q-1", "q-3"] })).map((r) => r.run_id), ["q-0", "q-2"]);
    const counts = (await s.queuedByTrigger()).map((q) => `${q.agent}/${q.trigger}:${q.count}`).sort();
    assert.deepEqual(counts, ["a/t1:1", "a/t2:1", "b/t1:1", "c/t1:1"]);
    const soon = new Date(Date.now() + 60_000).toISOString();
    assert.deepEqual([...(await s.itemsInUse(["i-0", "i-9", "i-x"], soon))].sort(), ["i-0"], "belegt sind Items mit einem Lauf des Routers, der nicht geendet hat");
    await s.createRun({ runId: "q-done", skill: "a/t1", agent: "a", trigger: "t1", itemId: "i-done", mode: "agent", attempt: 1 });
    const { epoch } = await s.claimRun("q-done", "w");
    await s.appendEvent("q-done", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    const past = "2000-01-01T00:00:00.000Z";
    assert.deepEqual([...(await s.itemsInUse(["i-done"], past))], ["i-done"], "auch eines, dessen Lauf nach dem Zeitpunkt endete");
    assert.deepEqual([...(await s.itemsInUse(["i-done"], soon))], [], "eines, dessen Lauf davor endete, nicht");
  });

  withStore("Neuer Versuch: nächster attempt, alte Marke weg, nur der letzte Versuch, nur was nicht gut endete", async (s) => {
    await s.createRun({ runId: "r-1", skill: "ag/t", agent: "ag", trigger: "t", agentVersion: 3, source: "src", itemId: "i-1", subject: "S", mode: "agent", attempt: 1 });
    const { epoch } = await s.claimRun("r-1", "w");
    await s.appendEvent("r-1", epoch, { type: "run.status", data: {}, status: "failed", outcome: null, processed: { item_id: "i-1", agent: "ag", status: "error" } });
    assert.equal(await s.isProcessed("i-1", "ag"), true);
    const retry = await s.retryRun("r-1", "r-2");
    assert.deepEqual(
      [retry.run_id, retry.status, retry.attempt, retry.item_id, retry.agent, retry.trigger, retry.agent_version, retry.source, retry.subject],
      ["r-2", "queued", 2, "i-1", "ag", "t", 3, "src", "S"],
    );
    assert.equal(await s.isProcessed("i-1", "ag"), false, "die Marke des gescheiterten Versuchs ist weg");
    assert.equal((await s.getRun("r-1"))?.status, "failed", "der erste Versuch bleibt, wie er ist");
    assert.deepEqual((await s.eventsByRun("r-2"))[0]?.data, { from: null, to: "queued", retry_of: "r-1" });
    await assert.rejects(s.retryRun("r-1", "r-3"), RunExists, "nur der letzte Versuch");
    await assert.rejects(s.retryRun("r-2", "r-3"), RunNotRetryable, "ein wartender Lauf nicht");
    await seedRun(s, { runId: "r-ok", skill: "ag/t", agent: "ag", itemId: "i-2", mode: "agent", attempt: 1 });
    await assert.rejects(s.retryRun("r-ok", "r-3"), RunNotRetryable, "ein gut geendeter Lauf nicht");
    await seedRun(s, { runId: "r-esc", skill: "ag/t", agent: "ag", itemId: "i-3", mode: "agent", attempt: 1, status: "succeeded", outcome: "escalated" });
    assert.equal((await s.retryRun("r-esc", "r-4")).attempt, 2, "ein eskalierter schon");
    await assert.rejects(s.retryRun("gibt-es-nicht", "r-5"));
  });

  withStore("Protokoll: Reihenfolge je Lauf, neueste zuerst über alle Läufe", async (s) => {
    const a = await seedRun(s, { runId: "r-1", skill: "sk", itemId: "i-1", mode: "agent", status: "running" });
    const b = await seedRun(s, { runId: "r-2", skill: "sk", itemId: "i-2", mode: "agent", status: "running" });
    await tick();
    await s.appendEvent("r-1", a.epoch, { type: "tool.call", data: { id: "c-1", name: "a", args: {}, origin: "model" } });
    await tick();
    await s.appendEvent("r-2", b.epoch, { type: "tool.call", data: { id: "c-1", name: "b", args: {}, origin: "model" } });
    await tick();
    await s.appendEvent("r-1", a.epoch, { type: "tool.call", data: { id: "c-2", name: "c", args: {}, origin: "model" } });
    const byRun = await s.eventsByRun("r-1");
    assert.deepEqual(byRun.filter((e) => e.type === "tool.call").map((e) => (e.data as { name: string }).name), ["a", "c"]);
    const recent = await s.recentEvents(2);
    assert.deepEqual(recent.map((e) => `${e.run_id}:${(e.data as { name: string }).name}`), ["r-1:c", "r-2:b"]);
    assert.deepEqual(await s.eventsByRun("leer"), []);
  });

  withStore("Eskalationen: fortlaufende Nummern, neueste zuerst, offen und erledigt", async (s) => {
    const a = await s.insertEscalation("sk", "i-1", "Betreff A", "Grund A");
    const b = await s.insertEscalation("sk", "i-2", "Betreff B", "Grund B");
    assert.ok(Number.isInteger(a) && a > 0);
    assert.ok(b > a);
    const open = await s.listEscalations();
    assert.deepEqual(open.map((e) => e.id), [b, a]);
    const older = open[1];
    assert.ok(older);
    assert.deepEqual(
      [older.skill, older.message_id, older.subject, older.reason, older.resolved],
      ["sk", "i-1", "Betreff A", "Grund A", 0],
    );
    assert.match(older.ts, /^\d{4}-\d{2}-\d{2}T/);
    await s.resolveEscalation(a);
    assert.deepEqual((await s.listEscalations(true)).map((e) => e.id), [b]);
    assert.deepEqual(
      (await s.listEscalations(false)).map((e) => [e.id, e.resolved]),
      [
        [b, 0],
        [a, 1],
      ],
    );
    assert.equal((await s.stats()).escalationsOpen, 1);
  });

  withStore("Webhook-Warteschlange: doppelte ID ignoriert, älteste zuerst, ansehen nimmt nichts, entfernen schon", async (s) => {
    await s.pushWebhookItem(hookItem("w-2", "2026-12-07T10:00:02.000Z"));
    await s.pushWebhookItem(hookItem("w-1", "2026-12-07T10:00:01.000Z"));
    await s.pushWebhookItem(hookItem("w-1", "2026-12-07T10:00:09.000Z", "anders"));
    assert.equal(await s.countWebhookItems(), 2);
    assert.equal((await s.stats()).webhookQueue, 2);
    const seen = await s.peekWebhookItems(undefined, 10);
    assert.deepEqual(seen.map((i) => i.id), ["w-1", "w-2"]);
    assert.deepEqual(seen[0], hookItem("w-1", "2026-12-07T10:00:01.000Z"), "die erste Einreichung zählt");
    assert.equal(await s.countWebhookItems(), 2, "ansehen nimmt nichts weg");
    assert.deepEqual((await s.peekWebhookItems(undefined, 1)).map((i) => i.id), ["w-1"]);
    await s.removeWebhookItems(["w-1", "w-2"]);
    assert.equal(await s.countWebhookItems(), 0);
    assert.deepEqual(await s.peekWebhookItems(undefined, 10), []);
  });

  withStore("Webhook-Warteschlange: gezielt nur die genannten Hooks, die anderen warten weiter", async (s) => {
    await s.pushWebhookItem({ ...hookItem("w-1", "2026-12-07T10:00:01.000Z"), name: "crm" });
    await s.pushWebhookItem({ ...hookItem("w-2", "2026-12-07T10:00:02.000Z"), name: "shop" });
    await s.pushWebhookItem({ ...hookItem("w-3", "2026-12-07T10:00:03.000Z"), name: "crm" });
    assert.deepEqual((await s.peekWebhookItems(["crm"], 10)).map((i) => i.id), ["w-1", "w-3"]);
    assert.deepEqual(await s.peekWebhookItems([], 10), [], "keine Namen, nichts");
    await s.removeWebhookItems(["w-1", "w-3"]);
    assert.deepEqual((await s.peekWebhookItems(undefined, 10)).map((i) => i.id), ["w-2"], "shop wartet");
  });

  withStore("Übersicht: Zähler", async (s) => {
    assert.deepEqual(await s.stats(), {
      processed: 0,
      events: 0,
      escalationsOpen: 0,
      webhookQueue: 0,
      runsTotal: 0,
      runsRunning: 0,
      runsToday: 0,
    });
    await seedRun(s, { runId: "r-1", skill: "sk", itemId: "i-1", mode: "agent", status: "running" });
    await seedRun(s, { runId: "r-2", skill: "sk", itemId: "i-2", mode: "agent" });
    await s.markProcessed("i-1", "sk", "ok");
    await s.insertEscalation("sk", "i-1", "B", "G");
    await s.pushWebhookItem(hookItem("w-1", new Date().toISOString()));
    assert.deepEqual(await s.stats(), {
      processed: 1,
      // r-1: queued and taken; r-2: queued, taken and ended
      events: 5,
      escalationsOpen: 1,
      webhookQueue: 1,
      runsTotal: 2,
      runsRunning: 1,
      runsToday: 2,
    });
  });

  withStore("close ist wiederholbar", async (_s, t) => {
    const extra = await t.reopen();
    await extra.close();
    await extra.close();
  });
}
