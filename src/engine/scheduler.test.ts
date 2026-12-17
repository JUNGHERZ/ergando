// Tests for the scheduler's guarantees — these are the promises that are the
// whole reason it exists: one job at a time, deduplication, clean stop. Plus
// what a pass does with the registry: it reloads the sources and hands the
// registry's agents to the loop, limited to one agent on request.

import { strict as assert } from "node:assert";
import type { StateStore } from "../core/store.js";
import { testInbox } from "../testing/inbox.js";
import test from "node:test";
import { EventBus, type PollEndEvent } from "./bus.js";
import { Scheduler } from "./scheduler.js";
import type { Runner } from "./runner.js";
import type { SaveResult } from "../registry/store.js";
import { makeTestRegistry } from "../testing/registry.js";
import type { TriggerRegistry } from "../triggers/index.js";
import type { IncomingItem } from "../triggers/types.js";

interface Stubs {
  /** Runs inside every collectAll(), so a test can make a pass take time */
  collect?: () => Promise<void>;
  /** What collectAll() delivers */
  items?: IncomingItem[];
  /** Stands in for the runner; a pass without items never calls it */
  runner?: Pick<Runner, "runQueued">;
}

/** Store and registry are real; sources and runner are stubs that count overlaps without touching real sources. */
async function makeDeps(stubs: Stubs = {}) {
  const t = await makeTestRegistry();
  let active = 0;
  let maxActive = 0;
  let refreshes = 0;
  const collectAll = async (): Promise<IncomingItem[]> => {
    active++;
    maxActive = Math.max(maxActive, active);
    await stubs.collect?.();
    active--;
    return stubs.items ?? [];
  };
  const triggers = {
    async refresh() {
      refreshes++;
      return { added: [], removed: [], errors: [] };
    },
    collectAll,
    async pollAll(ingest: (items: IncomingItem[]) => Promise<void>) {
      const items = await collectAll();
      if (items.length > 0) await ingest(items);
      return { sources: [], items: items.length, errors: [] };
    },
    describe: () => [],
    resolveMail: () => ({}) as never,
    async disposeAll() {},
  } as unknown as TriggerRegistry;
  const bus = new EventBus();
  const scheduler = new Scheduler({
    triggers,
    store: t.store,
    // The outbox is empty here: a stand-in that sends nothing
    runner: { flushOutbox: async () => 0, ...(stubs.runner ?? {}) } as unknown as Runner,
    bus,
    agentRegistry: t.registry,
    inbox: await testInbox(t.store),
    pollIntervalMs: 60_000,
    log: () => {},
  });
  return {
    registry: t.registry,
    store: t.store,
    bus,
    scheduler,
    maxActive: () => maxActive,
    refreshes: () => refreshes,
    cleanup: () => t.cleanup(),
  };
}

/** Collects the finished passes; `until(n)` resolves once n of them have ended (no fixed sleeps). */
function watchPasses(bus: EventBus): { ends: PollEndEvent[]; until(n: number): Promise<void> } {
  const ends: PollEndEvent[] = [];
  const waiting: Array<{ n: number; resolve: () => void }> = [];
  bus.subscribe((e) => {
    if (e.type !== "poll:end") return;
    ends.push(e.data);
    for (const w of waiting) if (ends.length >= w.n) w.resolve();
  });
  return {
    ends,
    until: (n) => (ends.length >= n ? Promise.resolve() : new Promise((resolve) => waiting.push({ n, resolve }))),
  };
}

/** Saving must work here; a rejected save would only show up later as a confusing failure. */
function saved(result: SaveResult<unknown>): void {
  if (!result.ok) assert.fail(`Speichern abgelehnt: ${JSON.stringify(result)}`);
}

test("Scheduler: zwei gleichzeitige Anfragen laufen nie parallel", async () => {
  const d = await makeDeps({ collect: () => new Promise((r) => setTimeout(r, 20)) });
  try {
    const passes = watchPasses(d.bus);

    // Two different jobs (different onlyAgent → no deduplication)
    const a = d.scheduler.enqueue({ reason: "test", onlyAgent: "a" });
    const b = d.scheduler.enqueue({ reason: "test", onlyAgent: "b" });
    assert.notEqual(a.jobId, b.jobId);

    await passes.until(2);
    assert.equal(passes.ends.length, 2, "beide Jobs sind gelaufen");
    assert.equal(d.maxActive(), 1, "aber nie gleichzeitig");
  } finally {
    await d.scheduler.stop();
    await d.cleanup();
  }
});

test("Scheduler: gleichartige Jobs werden entdoppelt", async () => {
  const d = await makeDeps({ collect: () => new Promise((r) => setTimeout(r, 30)) });
  try {
    const first = d.scheduler.enqueue({ reason: "start" }); // starts running immediately
    // While the first one is running, request the same thing three times
    const x = d.scheduler.enqueue({ reason: "api" });
    const y = d.scheduler.enqueue({ reason: "api" });
    const z = d.scheduler.enqueue({ reason: "api" });
    assert.notEqual(x.jobId, first.jobId);
    assert.equal(y.jobId, x.jobId, "wartender Job wird wiederverwendet");
    assert.equal(z.jobId, x.jobId);
    assert.ok(y.deduped && z.deduped);

    // The agent is part of "the same kind": a job for another agent is not folded
    // into the waiting one, but waiting jobs for that agent are folded together
    const other = d.scheduler.enqueue({ reason: "api", onlyAgent: "buchhaltung" });
    assert.notEqual(other.jobId, x.jobId);
    assert.equal(other.deduped, false);
    const again = d.scheduler.enqueue({ reason: "api", onlyAgent: "buchhaltung" });
    assert.equal(again.jobId, other.jobId);
    assert.ok(again.deduped);
  } finally {
    await d.scheduler.stop();
    await d.cleanup();
  }
});

test("Scheduler: status meldet Warteschlange und nächsten Poll", async () => {
  const d = await makeDeps({ collect: () => new Promise((r) => setTimeout(r, 10)) });
  try {
    assert.equal(d.scheduler.status().nextPollAt, null);
    d.scheduler.start();
    const st = d.scheduler.status();
    assert.ok(st.nextPollAt, "nach start() ist ein Poll geplant");
    await d.scheduler.stop();
    assert.equal(d.scheduler.status().nextPollAt, null, "stop() räumt den Timer weg");
  } finally {
    await d.scheduler.stop();
    await d.cleanup();
  }
});

test("Scheduler: jeder Durchlauf lädt die Quellen neu und führt die Agenten des Registry aus, onlyAgent begrenzt ihn auf einen", async () => {
  const item: IncomingItem = {
    source: "eingang",
    kind: "email",
    id: "email:eingang:1",
    mailId: "m-1",
    folder: "INBOX",
    payload: {
      from: "absender@example.de",
      to: [],
      subject: "Rechnung",
      date: "2026-12-08T08:00:00.000Z",
      bodyText: "",
      seen: false,
      attachments: [],
      meta: {},
    },
  };
  /** An agent with one trigger that takes every unread item of the source `eingang` */
  const agent = (name: string): Record<string, unknown> => ({
    name,
    description: "Test",
    tools: ["notify.log"],
    triggers: [{ id: "eingang", source: "eingang" }],
  });
  const ran: string[] = [];
  let store: StateStore | undefined;
  // Stands in for the runner: it takes the queued run and ends it, as the real one does
  const runner: Pick<Runner, "runQueued"> = {
    async runQueued(run, job) {
      ran.push(job.label);
      if (!store) throw new Error("kein Store");
      const { epoch } = await store.claimRun(run.run_id, "stub");
      await store.appendEvent(run.run_id, epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
      return { status: "ok", events: [], runId: run.run_id };
    },
  };
  const other: IncomingItem = { ...item, source: "anderes", id: "email:anderes:1", mailId: "m-2" };
  const d = await makeDeps({ items: [item, other], runner });
  store = d.store;
  try {
    saved(await d.registry.saveSource({ name: "eingang", kind: "fake" }));
    saved(await d.registry.saveSource({ name: "anderes", kind: "fake" }));
    saved(await d.registry.saveAgent(agent("agent-a")));
    saved(await d.registry.saveAgent(agent("agent-b")));
    saved(await d.registry.saveAgent({ ...agent("agent-c"), triggers: [{ id: "eingang", source: "anderes" }] }));
    const passes = watchPasses(d.bus);

    // Every item lands in the inbox and every queued run is worked:
    // a pass started for one agent takes nothing away from the others
    d.scheduler.enqueue({ reason: "test", onlyAgent: "agent-a" });
    await passes.until(1);
    assert.deepEqual(ran.sort(), ["agent-a/eingang", "agent-b/eingang", "agent-c/eingang"], "jeder Agent mit passendem Trigger");
    assert.equal(passes.ends[0]?.runs, 3);
    assert.equal(passes.ends[0]?.error, undefined);

    // The same items again: the inbox has them, nothing runs twice
    ran.length = 0;
    d.scheduler.enqueue({ reason: "test" });
    await passes.until(2);
    assert.deepEqual(ran, [], "kein Item zweimal");
    assert.equal(passes.ends[1]?.runs, 0);

    assert.equal(d.refreshes(), 2, "jeder Durchlauf lädt die Quellen neu");
  } finally {
    await d.scheduler.stop();
    await d.cleanup();
  }
});
