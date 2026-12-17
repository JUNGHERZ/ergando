// Runs without hurry: every model turn of a run from a trigger
// with batch: true goes as a request into a batch at half the price; the run
// waits for it with its lease and its place in the pool free, and the collector
// and the poller (BatchService) bring the answer back. Tool calls run at once.
// Against a fake Anthropic API behind the official SDK: two turns through two
// batches with a tool call between them, two runs in one batch, a batch that
// expires and a request that errs (each turn falls back once, at once), a cancel
// before and after the batch went out, a human who wakes the run, the deadline,
// a provider that refuses or asks to wait, a create whose answer got lost (found
// again, never submitted twice), dry runs, messages, the figures, and the rule
// on which providers a trigger may go without hurry. Also: two
// processes that look for the same lost create (one claims it, the other leaves
// it alone; a claim of a process that ended runs out), a collector whose answer
// comes late, a batch found again that is another installation's (never
// cancelled, its results left alone), and the daily token budget, which counts
// what turns waiting in batches reserved.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner, type RunnerDeps } from "./runner.js";
import { heldReason, jobFromAgent, usageToday, type Job } from "./jobs.js";
import { BatchService } from "./batches.js";
import { dryRunStore } from "./dryrun.js";
import { fireDueTimers } from "./waits.js";
import { ModelRouter } from "../model/router.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerNotifyTools } from "../tools/notify.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { makeTestRegistry } from "../testing/registry.js";
import { FakeAnthropic, answersIn, textAnswer, toolUse, type FakeAnthropicOptions, type FakeMessage } from "../testing/fake-anthropic.js";
import { TOKEN, withServer } from "../testing/server.js";
import { mailToItem, type IncomingItem } from "../triggers/types.js";
import type { MailMessage } from "../core/types.js";
import type { StateStore } from "../core/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { BatchClient, BatchRequestLine } from "../model/batches.js";
import type { AgentRecord } from "../registry/store.js";
import { BATCH_WAIT_MS, rowsOf, type ModelBatchedData, type ModelBatchResultData, type ModelResponseData, type StoredEvent, type WaitFiredData } from "../core/run-log.js";
import { Agent, type Provider } from "../registry/schema.js";

/** 1M tokens in at 2 USD, 100k out at 10 USD per million: 3 USD a turn at the full price, 1.50 in a batch */
const PRICES = { "claude-sonnet-5": { input: 2, output: 10 } };
const USAGE = { input_tokens: 1_000_000, output_tokens: 100_000 };
const FULL = 3;

const PROVIDER: Provider = { name: "anthropic", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:ANTHROPIC_KEY}", prices: PRICES };

const AGENT = {
  name: "buchhaltung",
  description: "Ohne Eile",
  tools: ["mail.forward", "notify.log"],
  policy: { forward_recipients: ["buchhaltung@example.de"] },
  model: { provider: "anthropic", name: "claude-sonnet-5" },
  triggers: [{ id: "rechnungen", source: "eingang", match: { unseen_only: false }, task: "Weiterleiten.", batch: true }],
};

/** The stub model: forward first, then done; by how far the conversation got */
function twoTurns(params: Record<string, unknown>): FakeMessage {
  return answersIn(params) === 0 ? { ...toolUse("tu_fwd", "mail.forward", { to: "buchhaltung@example.de" }), usage: USAGE } : { ...textAnswer("Ergebnis: weitergeleitet."), usage: USAGE };
}

function mail(id: string): MailMessage {
  return { id, folder: "INBOX", from: "lieferant@example.de", to: ["eingang@example.de"], subject: `Rechnung ${id}`, date: "2026-12-16T08:00:00.000Z", bodyText: "Rechnung", seen: false, attachments: [] };
}

async function env(opts: Partial<FakeAnthropicOptions> = {}, service: { strandedMs?: number } = {}, agent: Parameters<typeof jobFromAgent>[0] = AGENT) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-batches-"));
  const reg = await makeTestRegistry();
  const fake = new FakeAnthropic({ answer: twoTurns, ...opts });
  const models = new ModelRouter({
    registry: { listProviders: async () => [{ name: PROVIDER.name, spec: PROVIDER }] } as never,
    env: { apiKey: "", baseUrl: "https://api.anthropic.com" },
    fetch: fake.fetch,
    environment: { ANTHROPIC_KEY: "sk-ant-test" },
  });
  await models.refresh();
  const mailbox = new FakeMailAdapter(join(dir, "mailbox"));
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerNotifyTools(tools);
  const lines: string[] = [];
  const deps: RunnerDeps = {
    mail: mailbox,
    store: reg.store,
    ablageRoot: join(dir, "ablage"),
    model: "claude-sonnet-5",
    log: (l) => lines.push(l),
    resolveModel: (m) => models.resolve(m, "claude-sonnet-5"),
  };
  const woke: string[] = [];
  const batches = new BatchService({
    store: reg.store,
    client: (p) => models.batchClient(p),
    owner: "test",
    log: (l) => lines.push(l),
    woke: (ids) => woke.push(...ids),
    collectMs: 0,
    firstPollMs: 0,
    strandedMs: service.strandedMs ?? 3_600_000,
  });
  const job = jobFromAgent(agent);
  const items = new Map<string, IncomingItem>();
  const store = reg.store as StateStore;
  return {
    store,
    fake,
    lines,
    woke,
    batches,
    job,
    runner: () => new Runner(deps, tools),
    deps,
    tools,
    /** The service of another process on the same database: its own owner, its own client if given */
    service(owner: string, over: Partial<ConstructorParameters<typeof BatchService>[0]> = {}) {
      return new BatchService({
        store: reg.store,
        client: (p) => models.batchClient(p),
        owner,
        log: (l) => lines.push(`${owner}: ${l}`),
        woke: (ids) => woke.push(...ids),
        collectMs: 0,
        firstPollMs: 0,
        strandedMs: 0,
        ...over,
      });
    },
    /** The provider's batch client, as a service gets it */
    client: () => models.batchClient("anthropic")!,
    /** A run of the trigger on a new mail: it goes as far as its first batch */
    async start(id: string, j: Job = job) {
      const msg = mail(id);
      await mailbox.seed(msg);
      const item = mailToItem("eingang", "INBOX", msg);
      const res = await new Runner(deps, tools).processWithItem(j, item, msg);
      items.set(res.runId!, item);
      return res;
    },
    /** Rounds of the service (or another process's) and the runs it woke, until every run ended (or nothing moves) */
    async drive(runIds: string[], rounds = 10, service: BatchService = batches) {
      for (let i = 0; i < rounds; i++) {
        await service.tick();
        let open = 0;
        for (const id of runIds) {
          const run = await store.getRun(id);
          if (run?.status === "queued") await new Runner(deps, tools).runQueued(run, job, items.get(id)!);
          const after = await store.getRun(id);
          if (after && !["succeeded", "failed", "cancelled"].includes(after.status)) open++;
        }
        if (open === 0) return;
      }
    },
    sends: () => {
      try {
        return readdirSync(join(dir, "mailbox", "_sent_buchhaltung")).filter((f) => f.endsWith(".json")).length;
      } catch {
        return 0;
      }
    },
    cleanup: async () => {
      await reg.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const ofType = <T>(events: StoredEvent[], type: string): T[] => events.filter((e) => e.type === type).map((e) => e.data as T);

test("Ohne Eile: zwei Durchgänge über zwei Stapel, dazwischen ein Werkzeug sofort; der Lauf endet ok zum halben Preis", async () => {
  const e = await env();
  try {
    const first = await e.start("m-1");
    assert.equal(first.status, "sleeping", "der Lauf wartet auf den Stapel");
    const runId = first.runId!;
    const waiting = await e.store.getRun(runId);
    assert.deepEqual([waiting?.status, waiting?.current?.step, waiting?.current?.call], ["waiting", "batch", `${runId}_main_1`]);
    const [wait] = await e.store.waitsOf(runId);
    assert.deepEqual([wait?.kind, wait?.state, wait?.batch?.state, wait?.batch?.turn], ["batch", "open", "pending", 1]);
    assert.ok(Math.abs(Date.parse(wait!.deadline) - (Date.now() + BATCH_WAIT_MS)) < 60_000, "spätestens nach 25 Stunden sofort");
    assert.equal(e.fake.calls.length, 0, "noch kein Aufruf beim Anbieter");

    await e.drive([runId]);
    const run = await e.store.getRun(runId);
    assert.deepEqual([run?.status, run?.outcome, run?.detail], ["succeeded", null, "Ergebnis: weitergeleitet."]);
    assert.equal(e.sends(), 1, "das Werkzeug lief genau einmal");
    // Two batches, one request each, and nothing interactive
    assert.equal(e.fake.batches.size, 2);
    assert.deepEqual(e.fake.submitted, [`${runId}_main_1`, `${runId}_main_2`]);
    assert.equal(e.fake.interactive.length, 0);
    // The batch takes the request without streaming and without the server-side fallback, with the cache breakpoints
    const params = e.fake.list()[1]!.requests[0]!.params;
    assert.ok(!("stream" in params) && !("fallbacks" in params));
    assert.match(JSON.stringify(params.system), /cache_control/);
    assert.match(JSON.stringify(params.messages), /tu_fwd/, "der zweite Durchgang liest das Ergebnis des Werkzeugs");

    const events = await e.store.eventsByRun(runId);
    const answers = ofType<ModelResponseData>(events, "model.response");
    assert.deepEqual(answers.map((a) => [a.turn, a.batch?.custom_id, a.batch?.fallback, a.cost_usd, a.batch?.saved_usd]), [
      [1, `${runId}_main_1`, undefined, FULL / 2, FULL / 2],
      [2, `${runId}_main_2`, undefined, FULL / 2, FULL / 2],
    ]);
    assert.deepEqual(ofType<ModelBatchedData>(events, "model.batched").map((d) => [d.turn, d.batch_id]), [
      [1, e.fake.list()[0]!.id],
      [2, e.fake.list()[1]!.id],
    ]);
    assert.deepEqual(ofType<ModelBatchResultData>(events, "model.batch_result").map((d) => [d.turn, d.type]), [
      [1, "succeeded"],
      [2, "succeeded"],
    ]);
    assert.deepEqual(ofType<WaitFiredData>(events, "wait.fired").map((d) => d.reason), ["result", "result"]);
    // The figures: half the table, what that saved, the turns through a batch
    assert.equal(run?.cost_usd, FULL);
    assert.equal(run?.batch_turns, 2);
    assert.equal(run?.batch_saved_usd, FULL);
    const [metrics] = await e.store.agentMetrics(new Date(Date.now() - 3_600_000).toISOString());
    assert.deepEqual([metrics?.agent, metrics?.cost_usd, metrics?.batch_turns, metrics?.batch_saved_usd], ["buchhaltung", FULL, 2, FULL]);
    // The tokens count on the daily budget as they would at once
    assert.equal((await e.store.budgetDay("buchhaltung")).tokens, 2 * 1_100_000);
    // The run says so in its rows and its log
    const rows = events.flatMap((ev) => rowsOf(ev)).map((row) => `${row.tool} ${row.status} ${row.detail}`);
    assert.ok(rows.some((l) => /^agent\.batch waiting Durchgang 1 wartet auf einen Stapel/.test(l)), rows.join("\n"));
    assert.ok(rows.some((l) => l.startsWith(`agent.batch waiting Durchgang 1 im Stapel ${e.fake.list()[0]!.id}, eingereicht`)));
    assert.ok(rows.some((l) => /^agent\.batch ok Stapel \S+ fertig: Antwort für Durchgang 2/.test(l)));
    assert.ok(rows.some((l) => /^agent\.turn ok Durchgang 1 \(im Stapel\): .* · 1\.500000 USD · 1\.500000 USD gespart$/.test(l)));
    assert.ok(e.lines.some((l) => /wartet auf den Stapel \(Durchgang 1/.test(l)));
    // The batches are noted as ended
    assert.equal(e.fake.calls.filter((c) => c.method === "POST" && c.path.endsWith("/cancel")).length, 0);
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile: zwei Läufe teilen sich einen Stapel, Durchgang für Durchgang", async () => {
  const e = await env();
  try {
    const a = (await e.start("m-1")).runId!;
    const b = (await e.start("m-2")).runId!;
    await e.drive([a, b]);
    for (const id of [a, b]) assert.equal((await e.store.getRun(id))?.status, "succeeded");
    assert.deepEqual(
      e.fake.list().map((x) => x.requests.map((r) => r.custom_id).sort()),
      [
        [`${a}_main_1`, `${b}_main_1`].sort(),
        [`${a}_main_2`, `${b}_main_2`].sort(),
      ],
    );
    assert.equal(new Set(e.fake.submitted).size, e.fake.submitted.length, "keine Anfrage zweimal");
    assert.equal(e.sends(), 2);
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile: ein abgelaufener Stapel lässt den Durchgang einmal sofort laufen, zum vollen Preis; der nächste geht wieder in einen Stapel", async () => {
  const e = await env({ manual: true });
  try {
    const runId = (await e.start("m-1")).runId!;
    await e.batches.tick();
    const [batch] = e.fake.list();
    assert.ok(batch);
    assert.equal((await e.store.getRun(runId))?.current?.batch_id, batch.id, "der Lauf nennt seinen Stapel");
    assert.equal((await e.store.getRun(runId))?.status, "waiting", "noch keine Antwort");
    e.fake.end(batch.id, true);
    await e.batches.tick();
    const queued = await e.store.getRun(runId);
    assert.equal(queued?.status, "queued");
    await e.runner().runQueued(queued!, e.job, mailToItem("eingang", "INBOX", mail("m-1")));
    assert.equal(e.fake.interactive.length, 1, "genau ein Aufruf sofort");
    // The second turn goes into a batch again
    assert.equal((await e.store.getRun(runId))?.current?.step, "batch");
    await e.batches.tick();
    e.fake.end(e.fake.list()[1]!.id);
    await e.drive([runId]);
    const run = await e.store.getRun(runId);
    assert.equal(run?.status, "succeeded");
    const answers = ofType<ModelResponseData>(await e.store.eventsByRun(runId), "model.response");
    assert.deepEqual(answers.map((a) => [a.turn, a.batch?.fallback, a.cost_usd]), [
      [1, "expired", FULL],
      [2, undefined, FULL / 2],
    ]);
    assert.deepEqual([run?.cost_usd, run?.batch_turns, run?.batch_saved_usd], [FULL * 1.5, 1, FULL / 2]);
    assert.equal(e.fake.interactive.length, 1);
    assert.equal(e.sends(), 1);
    const rows = (await e.store.eventsByRun(runId)).filter((ev) => ev.type === "model.batch_result");
    assert.equal(rows.length, 2);
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile: eine gescheiterte Stapelanfrage lässt genau diesen Durchgang einmal sofort laufen", async () => {
  const e = await env({ outcome: (id) => (id.endsWith("_main_1") ? "errored" : "succeeded") });
  try {
    const runId = (await e.start("m-1")).runId!;
    await e.drive([runId]);
    assert.equal((await e.store.getRun(runId))?.status, "succeeded");
    const events = await e.store.eventsByRun(runId);
    assert.deepEqual(
      ofType<ModelResponseData>(events, "model.response").map((a) => [a.turn, a.batch?.fallback]),
      [
        [1, "errored"],
        [2, undefined],
      ],
    );
    const errored = ofType<ModelBatchResultData>(events, "model.batch_result")[0];
    assert.deepEqual([errored?.type, errored?.error?.type], ["errored", "invalid_request_error"]);
    assert.equal(e.fake.interactive.length, 1);
    assert.equal(new Set(e.fake.submitted).size, e.fake.submitted.length);
    assert.ok(e.lines.some((l) => /Durchgang 1 ohne Antwort des Stapels \(errored\)/.test(l)));
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile: abgebrochen vor dem Einreichen geht nichts hinaus; danach wird der Stapel abgebrochen, wenn niemand mehr wartet", async () => {
  const e = await env({ manual: true });
  try {
    // Before the batch went out: the request is withdrawn
    const early = (await e.start("m-1")).runId!;
    assert.deepEqual(await e.store.requestCancel(early, { by: "Test" }), { status: "cancelled", outcome: null, now: true });
    await e.batches.tick();
    assert.equal(e.fake.batches.size, 0, "kein Stapel für einen abgebrochenen Lauf");

    // After: two runs in one batch, one cancelled, the batch stays for the other
    const a = (await e.start("m-2")).runId!;
    const b = (await e.start("m-3")).runId!;
    await e.batches.tick();
    assert.equal(e.fake.batches.size, 1);
    await e.store.requestCancel(a, { by: "Test" });
    await e.batches.tick();
    assert.equal(e.fake.calls.filter((c) => c.path.endsWith("/cancel")).length, 0, "der andere Lauf wartet noch");
    // Both cancelled: nobody waits, the batch is cancelled at the provider, once
    await e.store.requestCancel(b, { by: "Test" });
    await e.batches.tick();
    await e.batches.tick();
    assert.equal(e.fake.calls.filter((c) => c.path.endsWith("/cancel")).length, 1);
    for (const id of [early, a, b]) {
      const run = await e.store.getRun(id);
      assert.equal(run?.status, "cancelled");
      assert.equal(ofType<ModelResponseData>(await e.store.eventsByRun(id), "model.response").length, 0, "kein Durchgang geschrieben");
    }
    assert.ok(e.lines.some((l) => /abgebrochen: kein Lauf wartet mehr/.test(l)));
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile: ein Mensch weckt den Lauf, oder die Frist kommt: der Durchgang läuft einmal sofort; die spätere Antwort des Stapels zählt nicht", async () => {
  const e = await env({ manual: true });
  try {
    const woken = (await e.start("m-1")).runId!;
    const late = (await e.start("m-2")).runId!;
    await e.batches.tick();
    const [batch] = e.fake.list();
    assert.equal(batch?.requests.length, 2);
    // A message does not wake it: no hurry, the run reads it with its next request
    const msg = await e.store.addRunMessage(woken, { from: "Test", text: "Bitte auch die Ablage prüfen." });
    assert.ok(msg && msg.accepted && !("woke" in msg && msg.woke));
    assert.equal((await e.store.getRun(woken))?.status, "waiting");
    // A human wakes one
    assert.ok(await e.store.wakeRun(woken, "Test"));
    // The other's deadline comes
    assert.equal(await fireDueTimers(e.store, { now: new Date(Date.now() + BATCH_WAIT_MS + 60_000) }), 1);
    for (const id of [woken, late]) {
      const run = await e.store.getRun(id);
      assert.equal(run?.status, "queued");
      await e.runner().runQueued(run!, e.job, mailToItem("eingang", "INBOX", mail(id === woken ? "m-1" : "m-2")));
    }
    assert.equal(e.fake.interactive.length, 2, "jeder Durchgang einmal sofort");
    assert.match(JSON.stringify(e.fake.interactive[0]!.messages), /Bitte auch die Ablage prüfen/, "die Nachricht geht mit dem Aufruf sofort");
    // Now the batch ends: its answers find nobody waiting
    e.fake.end(batch!.id);
    await e.batches.tick();
    for (const id of [woken, late]) {
      const events = await e.store.eventsByRun(id);
      const answers = ofType<ModelResponseData>(events, "model.response").filter((a) => a.turn === 1);
      assert.equal(answers.length, 1, "Durchgang 1 genau einmal");
      assert.equal(answers[0]?.batch?.fallback, "missing");
      assert.equal(ofType<ModelBatchResultData>(events, "model.batch_result").length, 0, "die spätere Antwort kommt nicht in den Lauf");
    }
    const fired = ofType<WaitFiredData>(await e.store.eventsByRun(late), "wait.fired");
    assert.equal(fired[0]?.reason, "deadline");
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile: lehnt der Anbieter den Stapel ab, läuft der Durchgang sofort; bittet er zu warten, geht die Anfrage mit dem nächsten", async () => {
  let creates = 0;
  const e = await env({ create: () => (++creates === 1 ? { status: 429, type: "rate_limit_error" } : creates === 2 ? { status: 400, type: "invalid_request_error" } : "ok") });
  try {
    const runId = (await e.start("m-1")).runId!;
    await e.batches.tick();
    assert.equal((await e.store.getRun(runId))?.status, "waiting", "429: die Anfrage wartet weiter");
    assert.equal((await e.store.waitsOf(runId))[0]?.batch?.state, "pending");
    await e.batches.tick();
    assert.equal((await e.store.getRun(runId))?.status, "queued", "400: der Lauf ruft sofort");
    await e.drive([runId]);
    const answers = ofType<ModelResponseData>(await e.store.eventsByRun(runId), "model.response");
    assert.deepEqual(answers.map((a) => a.batch?.fallback), ["errored", undefined]);
    const result = ofType<ModelBatchResultData>(await e.store.eventsByRun(runId), "model.batch_result")[0];
    assert.deepEqual([result?.batch_id, result?.error?.type], ["", "invalid_request_error"]);
    assert.equal(e.fake.interactive.length, 1);
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile: ging die Antwort auf das Anlegen verloren, wird der Stapel wiedergefunden statt neu eingereicht; ohne Stapel geht die Anfrage neu; bei mehreren möglichen bleibt sie unklar", async () => {
  // Made, answer lost: found again
  {
    let creates = 0;
    const e = await env({ create: () => (++creates === 1 ? "lost" : "ok") }, { strandedMs: 0 });
    try {
      const runId = (await e.start("m-1")).runId!;
      await e.batches.tick();
      assert.equal(e.fake.batches.size, 1);
      assert.equal((await e.store.waitsOf(runId))[0]?.batch?.state, "submitting", "unklar: die Anfrage bleibt genommen");
      await e.drive([runId]);
      assert.equal((await e.store.getRun(runId))?.status, "succeeded");
      assert.equal(new Set(e.fake.submitted).size, e.fake.submitted.length, "keine Anfrage zweimal");
      const batched = ofType<ModelBatchedData>(await e.store.eventsByRun(runId), "model.batched");
      assert.deepEqual(batched.map((d) => [d.turn, d.recovered]), [
        [1, true],
        [2, undefined],
      ]);
      assert.ok(e.lines.some((l) => /wiedergefunden/.test(l)));
    } finally {
      await e.cleanup();
    }
  }
  // Not made (500): the request goes out with the next batch
  {
    let creates = 0;
    const e = await env({ create: () => (++creates === 1 ? { status: 500, type: "api_error" } : "ok") }, { strandedMs: 0 });
    try {
      const runId = (await e.start("m-1")).runId!;
      await e.drive([runId]);
      assert.equal((await e.store.getRun(runId))?.status, "succeeded");
      assert.deepEqual(e.fake.submitted, [`${runId}_main_1`, `${runId}_main_2`]);
    } finally {
      await e.cleanup();
    }
  }
  // Two lost creates of the same size: neither is sure to be its own, nothing goes out twice; the deadline runs them at once
  {
    const e = await env({ create: () => "lost" }, { strandedMs: 0 });
    try {
      const a = (await e.start("m-1")).runId!;
      // Its own submission each (the recovery looks only at stranded ones, so it waits for the second)
      const stranded = e.batches as unknown as { recover: () => Promise<void> };
      const saved = stranded.recover.bind(e.batches);
      stranded.recover = async () => {};
      await e.batches.tick();
      const b = (await e.start("m-2")).runId!;
      await e.batches.tick();
      stranded.recover = saved;
      await e.batches.tick();
      assert.equal(e.fake.batches.size, 2);
      assert.deepEqual(e.fake.submitted.length, 2, "jede Anfrage genau einmal");
      for (const id of [a, b]) assert.equal((await e.store.getRun(id))?.status, "waiting");
      assert.ok(e.lines.some((l) => /2 mögliche Stapel/.test(l)));
      await fireDueTimers(e.store, { now: new Date(Date.now() + BATCH_WAIT_MS + 60_000) });
      for (const id of [a, b]) {
        const run = await e.store.getRun(id);
        await e.runner().runQueued(run!, e.job, mailToItem("eingang", "INBOX", mail(id === a ? "m-1" : "m-2")));
      }
      assert.equal(e.fake.submitted.length, 2, "nichts ging ein zweites Mal hinaus");
      assert.equal(e.fake.interactive.length, 2);
    } finally {
      await e.cleanup();
    }
  }
});

test("Ohne Eile: ein Trockenlauf geht nie in einen Stapel", async () => {
  const e = await env();
  try {
    const msg = mail("m-1");
    const item = mailToItem("eingang", "INBOX", msg);
    const dry = e.runner().forDryRun(dryRunStore(e.store));
    const res = await dry.processWithItem(e.job, item, msg);
    assert.equal(res.status, "ok");
    assert.equal(e.fake.interactive.length, 2, "beide Durchgänge sofort");
    assert.equal(e.fake.batches.size, 0);
    assert.deepEqual(await e.store.pendingBatchProviders(), []);
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile: ohne den Schalter geht jeder Durchgang sofort", async () => {
  const e = await env();
  try {
    const plain = jobFromAgent({ ...AGENT, triggers: [{ ...AGENT.triggers[0]!, batch: false }] });
    const res = await e.start("m-1", plain);
    assert.equal(res.status, "ok");
    assert.equal(e.fake.interactive.length, 2);
    assert.equal(e.fake.batches.size, 0);
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile: nur auf einer Anbindung mit Stapeln, nie mit einem Schnellweg; eine Anbindung der Art openai bietet keine", async () => {
  const { registry, cleanup } = await makeTestRegistry();
  try {
    registry.useDefaults({ model: "claude-sonnet-5", batch: false });
    assert.ok((await registry.saveSource({ name: "eingang", kind: "fake" })).ok);
    for (const p of [
      { name: "requesty", kind: "anthropic", base_url: "https://router.requesty.ai/v1", api_key: "${env:REQUESTY_KEY}" },
      { name: "oai", kind: "openai", base_url: "https://api.openai.example/v1", api_key: "${env:OAI_KEY}" },
      { name: "direkt", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:ANTHROPIC_KEY}" },
      { name: "proxy", kind: "anthropic", base_url: "https://proxy.example.com", api_key: "${env:ANTHROPIC_KEY}", batch: true },
    ]) {
      const saved = await registry.saveProvider(p);
      assert.ok(saved.ok, p.name);
    }
    const agent = (model: Record<string, unknown> | undefined, trigger: Record<string, unknown> = {}) => ({
      name: "stapel",
      description: "Stapel",
      tools: ["mail.forward"],
      policy: { forward_recipients: ["a@example.de"] },
      ...(model ? { model } : {}),
      triggers: [{ id: "t", source: "eingang", task: "x", batch: true, ...trigger }],
    });
    const issues = async (doc: unknown) => {
      const res = await registry.checkAgent(doc);
      return res.ok ? [] : res.issues.map((i) => [i.path, i.code, i.message]);
    };
    // Through Requesty and OpenAI-compatible: an issue on the switch
    const requesty = await issues(agent({ provider: "requesty", name: "claude-sonnet-5" }));
    assert.equal(requesty.length, 1);
    assert.deepEqual(requesty[0]!.slice(0, 2), ["triggers[0].batch", "not_allowed"]);
    assert.match(String(requesty[0]![2]), /requesty/);
    const oai = await issues(agent({ provider: "oai", name: "gpt-5" }));
    assert.ok(oai.some(([path, code]) => path === "triggers[0].batch" && code === "not_allowed"));
    // The trigger's own model decides
    assert.ok((await issues(agent({ provider: "direkt", name: "claude-sonnet-5" }, { model: { provider: "requesty" } }))).some(([path]) => path === "triggers[0].batch"));
    assert.deepEqual(await issues(agent({ provider: "requesty", name: "claude-sonnet-5" }, { model: { provider: "direkt" } })), []);
    // Anthropic directly and a provider with batch: true
    assert.deepEqual(await issues(agent({ provider: "direkt", name: "claude-sonnet-5" })), []);
    assert.deepEqual(await issues(agent({ provider: "proxy", name: "claude-sonnet-5" })), []);
    // The default connection: only where it is Anthropic directly
    const viaDefault = await issues(agent(undefined));
    assert.deepEqual(viaDefault.map(([path, code]) => [path, code]), [["triggers[0].batch", "not_allowed"]]);
    assert.match(String(viaDefault[0]![2]), /LLM_BASE_URL/);
    registry.useDefaults({ model: "claude-sonnet-5", batch: true });
    assert.deepEqual(await issues(agent(undefined)), []);
    // Never with a fast path
    const fast = await issues(agent({ provider: "direkt", name: "claude-sonnet-5" }, { fast_path: { action: "forward", params: { to: "a@example.de" } }, task: undefined }));
    assert.deepEqual(fast.map(([path, code]) => [path, code]), [["triggers[0].batch", "not_allowed"]]);
    assert.match(String(fast[0]![2]), /fast path/);
    // Saving refuses it as the check does
    const save = await registry.saveAgent(agent({ provider: "requesty", name: "claude-sonnet-5" }));
    assert.equal(save.ok, false);
    // A provider of kind openai cannot say it offers batches
    const bad = await registry.saveProvider({ name: "oai2", kind: "openai", base_url: "https://api.openai.example/v1", api_key: "${env:OAI_KEY}", batch: true });
    assert.equal(bad.ok, false);
    assert.ok(!bad.ok && "issues" in bad && bad.issues.some((i) => i.path === "batch"));
  } finally {
    await cleanup();
  }
});

test("Ohne Eile über die API: agents.validate nennt den Schalter auf Requesty, system.metrics zählt die Durchgänge im Stapel und ihre Ersparnis", async () => {
  await withServer(async (rt, app) => {
    const headers = { authorization: `Bearer ${TOKEN}` };
    await rt.agentRegistry.saveProvider({ name: "requesty", kind: "anthropic", base_url: "https://router.requesty.ai/v1", api_key: "${env:REQUESTY_KEY}" });
    const res = await app.inject({
      method: "POST",
      url: "/api/agents/validate",
      headers,
      payload: { agent: { name: "stapel", description: "x", tools: [], model: { provider: "requesty", name: "claude-sonnet-5" }, triggers: [{ id: "t", source: "demo-postfach", task: "x", batch: true }] } },
    });
    const body = res.json() as { valid: boolean; issues: Array<{ path: string; code: string }> };
    assert.equal(body.valid, false);
    assert.ok(body.issues.some((i) => i.path === "triggers[0].batch" && i.code === "not_allowed"), JSON.stringify(body.issues));
    // A run that went through batches, as the runner ends it
    await rt.store.createRun({ runId: "run-stapel", skill: "stapel/t", agent: "stapel", trigger: "t", source: "x", itemId: "i-1", subject: "s", mode: "agent" });
    const { epoch } = await rt.store.claimRun("run-stapel", "test");
    await rt.store.appendEvent("run-stapel", epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null, summary: { tool_calls: 0, cost_usd: 1.5, batch_turns: 2, batch_saved_usd: 1.5 } });
    const metrics = (await app.inject({ method: "GET", url: "/api/metrics", headers })).json() as { batch: { turns: number; saved_usd: number }; agents: Array<{ agent: string; batch_turns: number; batch_saved_usd: number }> };
    assert.deepEqual(metrics.batch, { turns: 2, saved_usd: 1.5 });
    assert.deepEqual(metrics.agents.filter((a) => a.agent === "stapel").map((a) => [a.batch_turns, a.batch_saved_usd]), [[2, 1.5]]);
    // providers.list says which provider offers batches
    const providers = (await app.inject({ method: "GET", url: "/api/providers", headers })).json() as { providers: Array<{ name: string; batch: boolean }> };
    assert.deepEqual(providers.providers.map((p) => [p.name, p.batch]), [
      ["", true],
      ["requesty", false],
    ]);
  });
});

// ---------- Two processes, a late answer, another installation's batch, the daily budget ----------

/** A step of a batch client held until the test lets it go on: a process caught in the middle of it */
function held<K extends "createdSince" | "create">(client: BatchClient, step: K): { client: BatchClient; entered: Promise<void>; go: () => void } {
  let enter!: () => void;
  let go!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  const gate = new Promise<void>((r) => (go = r));
  const hold = async <T>(on: () => Promise<T>): Promise<T> => {
    enter();
    await gate;
    return on();
  };
  const client2: BatchClient =
    step === "createdSince"
      ? { ...client, createdSince: (since: string, limit?: number) => hold(() => client.createdSince(since, limit)) }
      : { ...client, create: (lines: readonly BatchRequestLine[]) => hold(() => client.create(lines)) };
  return { client: client2, entered, go };
}

/** The store's submissions, oldest first */
async function submissions(store: StateStore) {
  const { db } = (store as MongoStateStore).connection();
  return db
    .collection<{ _id: string; state: string; batch_id?: string; recovered?: boolean; claim?: { owner: string; until: string } }>("batches")
    .find({})
    .sort({ started_at: 1 })
    .toArray();
}

test("Ohne Eile: zwei Prozesse suchen dieselbe verlorene Einreichung; einer sucht, der andere lässt sie; der gefundene Stapel bleibt, nichts geht zweimal hinaus", async () => {
  // B looks while A lists the provider's batches: A holds the submission, B leaves it alone
  {
    let creates = 0;
    const e = await env({ create: () => (++creates === 1 ? "lost" : "ok") });
    try {
      const runId = (await e.start("m-1")).runId!;
      await e.batches.tick();
      const [made] = e.fake.list();
      const a = held(e.client(), "createdSince");
      const looking = e.service("A", { client: () => a.client }).recover();
      await a.entered;
      assert.equal((await submissions(e.store))[0]?.claim?.owner, "A", "A hält die Einreichung");
      await e.service("B").recover();
      assert.equal((await submissions(e.store))[0]?.state, "recovering", "B ließ sie, wie sie war");
      a.go();
      await looking;
      const [sub] = await submissions(e.store);
      assert.deepEqual([sub?.state, sub?.batch_id, sub?.recovered, sub?.claim], ["open", made!.id, true, undefined]);
      await e.drive([runId]);
      assert.equal((await e.store.getRun(runId))?.status, "succeeded", "der Stapel wurde abgefragt, der Lauf ging weiter");
      assert.equal(new Set(e.fake.submitted).size, e.fake.submitted.length, "keine Anfrage zweimal");
      assert.equal(e.fake.batches.size, 2);
    } finally {
      await e.cleanup();
    }
  }
  // A stalls past its claim: B takes the submission over and finds the batch; what A decides late changes nothing
  {
    let creates = 0;
    const e = await env({ create: () => (++creates === 1 ? "lost" : "ok") });
    try {
      const runId = (await e.start("m-1")).runId!;
      await e.batches.tick();
      const [made] = e.fake.list();
      const a = held(e.client(), "createdSince");
      const looking = e.service("A", { client: () => a.client }).recover();
      await a.entered;
      // Before the claim ran out B does not touch it; after it, B takes it over
      await e.service("B", { now: () => Date.now() + 60_000 }).recover();
      assert.equal((await submissions(e.store))[0]?.claim?.owner, "A");
      const b = e.service("B", { now: () => Date.now() + 6 * 60_000 });
      await b.recover();
      assert.deepEqual(
        (await submissions(e.store)).map((s) => [s.state, s.batch_id, s.recovered]),
        [["open", made!.id, true]],
      );
      // A goes on: the batch is known now, it would have dropped the submission and sent its requests again
      a.go();
      await looking;
      assert.ok(e.lines.some((l) => /^A: .*inzwischen anders entschieden/.test(l)), e.lines.join("\n"));
      const [sub] = await submissions(e.store);
      assert.deepEqual([sub?.state, sub?.batch_id], ["open", made!.id], "A ließ den gefundenen Stapel stehen");
      assert.equal((await e.store.waitsOf(runId))[0]?.batch?.state, "submitted");
      // A's claim is gone: it can neither drop the submission nor mark it unclear
      assert.equal(await e.store.dropSubmission(sub!._id, { retry: true, note: "zu spät" }, "A"), null);
      assert.equal(await e.store.markSubmissionUnclear(sub!._id, "zu spät", "A"), false);
      await e.drive([runId], 10, b);
      assert.equal((await e.store.getRun(runId))?.status, "succeeded");
      assert.equal(new Set(e.fake.submitted).size, e.fake.submitted.length, "keine Anfrage zweimal");
    } finally {
      await e.cleanup();
    }
  }
});

test("Ohne Eile: kommt die Antwort auf das Anlegen erst, nachdem eine Suche ohne den Stapel entschieden hat, wird dieser Stapel abgebrochen", async () => {
  const e = await env({ manual: true });
  try {
    const runId = (await e.start("m-1")).runId!;
    // A takes the request and stalls in its create
    const a = held(e.client(), "create");
    const collecting = e.service("A", { client: () => a.client, strandedMs: 3_600_000 }).collect();
    await a.entered;
    // B finds the submission stranded, no batch at the provider: the request goes out again, with B's batch
    const b = e.service("B");
    await b.recover();
    await b.collect();
    const [first] = e.fake.list();
    assert.ok(first);
    // A's batch comes now: nobody would poll it, so it is cancelled at once
    a.go();
    await collecting;
    const late = e.fake.list()[1];
    assert.ok(late && late.id !== first.id);
    assert.deepEqual(
      e.fake.calls.filter((c) => c.path.endsWith("/cancel")).map((c) => c.path),
      [`/v1/messages/batches/${late.id}/cancel`],
    );
    assert.equal(late.status, "ended");
    assert.ok(e.lines.some((l) => /^A: .*kam zu spät/.test(l)), e.lines.join("\n"));
    // The run goes on with B's batch, each turn answered once
    for (let i = 0; i < 6 && (await e.store.getRun(runId))?.status !== "succeeded"; i++) {
      for (const x of e.fake.list()) e.fake.end(x.id);
      await e.drive([runId], 2, b);
    }
    const events = await e.store.eventsByRun(runId);
    assert.equal((await e.store.getRun(runId))?.status, "succeeded");
    assert.deepEqual(ofType<ModelResponseData>(events, "model.response").map((r) => [r.turn, r.batch?.fallback]), [
      [1, undefined],
      [2, undefined],
    ]);
    assert.equal(ofType<ModelBatchedData>(events, "model.batched")[0]?.batch_id, first.id);
  } finally {
    await e.cleanup();
  }
});

/** A batch another installation with the same API key makes: one request, as large as ours */
function foreignBatch(fake: FakeAnthropic, customId: string): string {
  const reply = fake.handle(
    "POST",
    new URL("https://api.anthropic.com/v1/messages/batches"),
    JSON.stringify({ requests: [{ custom_id: customId, params: { model: "claude-sonnet-5", max_tokens: 100, messages: [{ role: "user", content: "fremd" }] } }] }),
  );
  return (JSON.parse(reply.body) as { id: string }).id;
}

test("Ohne Eile: ein wiedergefundener Stapel, der einer anderen Installation gehört, wird nie abgebrochen, und seine Ergebnisse bleiben liegen", async () => {
  // Our create made nothing (a 500), another installation's batch of the same size came meanwhile: the recovery takes it
  for (const cancel of [true, false]) {
    let creates = 0;
    const e = await env({ manual: true, create: () => (++creates === 1 ? { status: 500, type: "api_error" } : "ok") }, { strandedMs: 0 });
    try {
      const runId = (await e.start("m-1")).runId!;
      await e.batches.tick();
      assert.equal(e.fake.batches.size, 0);
      const foreign = foreignBatch(e.fake, "lauf-fremd_main_1");
      await e.batches.tick();
      assert.deepEqual(
        ofType<ModelBatchedData>(await e.store.eventsByRun(runId), "model.batched").map((d) => [d.batch_id, d.recovered]),
        [[foreign, true]],
      );
      if (cancel) {
        // Nobody of ours waits for it any more; it may be another's: it stays
        assert.equal((await e.store.requestCancel(runId, { by: "Test" }))?.status, "cancelled");
        await e.batches.tick();
        await e.batches.tick();
        assert.equal(e.fake.calls.filter((c) => c.path.endsWith("/cancel")).length, 0, "kein Abbruch eines fremden Stapels");
        assert.equal(e.fake.batches.get(foreign)?.status, "in_progress");
        continue;
      }
      // It ends: its result is for no request of ours and stays where it is; our turn has none and runs at once
      e.fake.end(foreign);
      await e.batches.tick();
      assert.ok(e.lines.some((l) => /1 Ergebnis\(se\) für Anfragen, die nicht diese Einreichung stellte/.test(l)), e.lines.join("\n"));
      for (let i = 0; i < 6 && (await e.store.getRun(runId))?.status !== "succeeded"; i++) {
        for (const x of e.fake.list()) e.fake.end(x.id);
        await e.drive([runId], 2);
      }
      assert.equal((await e.store.getRun(runId))?.status, "succeeded");
      const events = await e.store.eventsByRun(runId);
      assert.deepEqual(ofType<ModelResponseData>(events, "model.response").map((a) => a.batch?.fallback), ["errored", undefined]);
      const result = ofType<ModelBatchResultData>(events, "model.batch_result")[0];
      assert.deepEqual([result?.batch_id, result?.error?.type], [foreign, "missing_result"], "der fremde Stapel nannte nichts für unsere Anfrage");
      assert.equal(await e.store.eventsByRun("lauf-fremd").then((ev) => ev.length), 0, "für den fremden Lauf nichts geschrieben");
    } finally {
      await e.cleanup();
    }
  }
});

/** An agent without hurry with a daily budget of tokens, and answers whose usage is as large as their request */
const SPARSAM = {
  ...AGENT,
  name: "sparsam",
  model: { provider: "anthropic", name: "claude-sonnet-5", max_tokens: 1000 },
  budget: { max_tokens_per_day: 5000 },
};

/** Four characters of the request per input token, 50 out: below what a turn reserves (a third of the characters and max_tokens) */
function sized(params: Record<string, unknown>): FakeMessage {
  const usage = { input_tokens: Math.ceil(JSON.stringify(params).length / 4), output_tokens: 50 };
  return answersIn(params) === 0 ? { ...toolUse("tu_fwd", "mail.forward", { to: "buchhaltung@example.de" }), usage } : { ...textAnswer("Ergebnis: weitergeleitet."), usage };
}

test("Ohne Eile: das Tagesbudget an Tokens hält auch für Durchgänge im Stapel: jeder merkt seine Schätzung vor, bis seine Antwort gebucht ist", async () => {
  const e = await env({ answer: sized }, {}, SPARSAM);
  try {
    const record: AgentRecord = { name: "sparsam", version: 1, spec: Agent.parse(SPARSAM), created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    // The first run's turn goes in and reserves its estimate: at least max_tokens, more than it will use
    const first = (await e.start("m-0")).runId!;
    const reserve = (await e.store.waitsOf(first))[0]?.batch?.reserved ?? 0;
    assert.ok(reserve > 1000 && reserve < 5000, String(reserve));
    assert.deepEqual([(await e.store.budgetDay("sparsam")).tokens, (await e.store.budgetDay("sparsam")).reserved], [0, reserve]);
    // Nine more: as many go in as the reservations leave room for, the others stop before any model call
    const ids = [first];
    for (let i = 1; i < 10; i++) ids.push((await e.start(`m-${i}`)).runId!);
    const waiting: string[] = [];
    for (const id of ids) if ((await e.store.getRun(id))?.status === "waiting") waiting.push(id);
    assert.ok(waiting.length >= 1 && waiting.length < 10, `${waiting.length} Läufe im Stapel`);
    const day = await e.store.budgetDay("sparsam");
    assert.ok(day.reserved >= 5000 - reserve && day.reserved < 5000 + reserve, JSON.stringify(day));
    assert.equal((await usageToday(e.store, "sparsam")).reserved, day.reserved);
    // The pool holds the agent's queued runs: booked and reserved together reach the limit
    assert.match((await heldReason(record, e.store, new Map())) ?? "", /Token-Budget erreicht \(0 \+ \d+ vorgemerkt\/5000\)/);
    const stopped = ids.filter((id) => !waiting.includes(id));
    for (const id of stopped) {
      const events = await e.store.eventsByRun(id);
      assert.equal(ofType<ModelResponseData>(events, "model.response").length, 0);
      assert.ok(JSON.stringify(events).includes("Tagesbudget an Tokens erschöpft"), id);
    }
    // To the end: each answer settles its reservation, what is left of the day is what was used
    await e.drive(ids, 20);
    for (const id of ids) assert.ok(["succeeded", "failed"].includes((await e.store.getRun(id))?.status ?? ""), id);
    const end = await e.store.budgetDay("sparsam");
    assert.equal(end.reserved, 0, "nichts bleibt vorgemerkt");
    assert.ok(end.tokens > 0 && end.tokens <= 5000 + reserve * 2, `gebucht ${end.tokens} bei 5000 am Tag`);
    for (const id of ids) for (const w of await e.store.waitsOf(id)) assert.equal(w.batch?.reserved, undefined, id);
  } finally {
    await e.cleanup();
  }
});

test("Ohne Eile über die API: system.metrics nennt die vorgemerkten Tokens; die Antwort gibt die Vormerkung genau einmal frei, ein Abbruch ebenso", async () => {
  await withServer(async (rt, app) => {
    const headers = { authorization: `Bearer ${TOKEN}` };
    const saved = await rt.agentRegistry.saveAgent({ name: "sparsam", description: "mit Budget", tools: ["notify.log"], triggers: [], budget: { max_tokens_per_day: 10_000 } });
    assert.ok(saved.ok, JSON.stringify(saved));
    const deadline = new Date(Date.now() + BATCH_WAIT_MS).toISOString();
    // Two runs whose first turn waits in a batch, as the runner writes it
    for (const [runId, reserve] of [
      ["lauf-a", 4000],
      ["lauf-b", 3000],
    ] as const) {
      await rt.store.createRun({ runId, skill: "sparsam/t", agent: "sparsam", trigger: "t", source: "x", itemId: runId, subject: "s", mode: "agent" });
      const { epoch } = await rt.store.claimRun(runId, "test");
      const cid = `${runId}_main_1`;
      await rt.store.appendEvent(runId, epoch, {
        type: "wait.started",
        data: { call_id: cid, tool: "model", kind: "batch", due_at: deadline, deadline, turn: 1, provider: "" },
        status: "waiting",
        wait: { callId: cid, tool: "model", kind: "batch", due_at: deadline, deadline, batch: { provider: "", turn: 1, params: "{}", reserve } },
      });
    }
    const budget = async () => ((await app.inject({ method: "GET", url: "/api/metrics", headers })).json() as { budgets: Array<Record<string, unknown>> }).budgets.find((b) => b.agent === "sparsam");
    assert.deepEqual([(await budget())?.tokens_today, (await budget())?.tokens_reserved], [0, 7000]);
    // B's answer is booked: its reservation goes, once, also when the booking comes again (a crash before the turn was written)
    await rt.store.bookTokens("sparsam", 1200, { runId: "lauf-b", callId: "lauf-b_main_1" });
    await rt.store.bookTokens("sparsam", 0, { runId: "lauf-b", callId: "lauf-b_main_1" });
    assert.deepEqual(await rt.store.budgetDay("sparsam"), { runs: (await rt.store.budgetDay("sparsam")).runs, tokens: 1200, reserved: 4000 });
    // A is cancelled while it waits: its reservation goes with it
    assert.equal((await rt.store.requestCancel("lauf-a", { by: "Test" }))?.status, "cancelled");
    assert.equal((await rt.store.budgetDay("sparsam")).reserved, 0);
    const after = await budget();
    assert.deepEqual([after?.tokens_today, "tokens_reserved" in (after ?? {})], [1200, false]);
  });
});
