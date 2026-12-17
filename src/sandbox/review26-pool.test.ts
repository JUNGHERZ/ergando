// The placements of sandboxes on several runners when processes meet. A run's
// sandbox that moves off a failed runner while another process forgets its
// placement (a reset) is placed anew, not made without one where nobody finds
// it. A reset forgets only the placement it acted on: one another process made
// meanwhile stays with its sandbox.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { Db } from "mongodb";
import { runnerNode, type RunnerNode } from "../testing/runner-node.js";
import { makeTestStore } from "../testing/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { said } from "../i18n/said.js";
import { resolveSecretRefs } from "../triggers/specs.js";
import { RemoteProvider } from "./remote.js";
import { RunnerStore } from "./runners.js";
import { RunnerFleet, RunnerPool } from "./pool.js";
import type { SandboxSpec } from "./types.js";

const base = { cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "none" as const, idle_stop_ms: 600_000 };

/** Two runners, eins before zwei, and one core process with its fleet, store and pool over them */
async function withTwo(fn: (x: { db: Db; pool: RunnerPool; store: RunnerStore; eins: RunnerNode; zwei: RunnerNode }) => Promise<void>): Promise<void> {
  const ts = await makeTestStore();
  const db = (ts.store as MongoStateStore).connection().db;
  const eins = await runnerNode("eins");
  const zwei = await runnerNode("zwei");
  const now = new Date().toISOString();
  const records = new RunnerStore(db);
  for (const [node, priority] of [
    [eins, 1],
    [zwei, 2],
  ] as const) {
    await records.create({ name: node.name, url: node.url, token: `\${env:RUNNER_TOKEN_${node.name.toUpperCase()}}`, enabled: true, attributes: {}, priority, created_at: now, created_by: "t", updated_at: now, updated_by: "t" });
  }
  const env = { RUNNER_TOKEN_EINS: eins.token, RUNNER_TOKEN_ZWEI: zwei.token };
  const fleet = new RunnerFleet({
    store: records,
    implicit: { provider: null, reason: said("sandbox.no_docker") },
    resolve: async (ref) => {
      const { params, errors } = await resolveSecretRefs({ token: ref }, env, null);
      return { value: typeof params.token === "string" ? params.token : "", errors };
    },
    connect: (url, token) => new RemoteProvider({ url, token }),
    log: () => {},
  });
  await fleet.refresh();
  const store = new RunnerStore(db);
  await store.init();
  const pool = new RunnerPool({ fleet, store, strategy: "first_fit", log: () => {} });
  try {
    await fn({ db, pool, store, eins, zwei });
  } finally {
    await pool.close();
    await fleet.close();
    await eins.app.close().catch(() => undefined);
    await zwei.app.close().catch(() => undefined);
    await ts.cleanup();
  }
}

test("Platzierung: vergisst ein anderer Prozess die Platzierung, während die Sandbox eines Laufs auf einen anderen Runner umzieht, wird sie dort neu platziert", () =>
  withTwo(async ({ pool, store, eins, zwei }) => {
    const spec: SandboxSpec = { id: "run-r1", agent: "rechner", scope: "run", run: "r1", ...base, placement: { runners: ["eins", "zwei"] } };
    assert.equal((await pool.ensure(spec)).runner, "eins");
    // eins fails; while the sandbox moves, another process resets it and forgets where it lived
    await eins.app.close();
    const move = store.move.bind(store);
    store.move = async (id, from, to, at) => {
      await store.forget(id);
      return move(id, from, to, at);
    };
    const info = await pool.ensure(spec);
    assert.equal(info.runner, "zwei");
    assert.equal(zwei.fake.boxes.size, 1, "die Sandbox liegt auf zwei");
    const placed = await store.placement("run-r1");
    assert.equal(placed?.runner, "zwei", "die Sandbox auf zwei hat keine Platzierung: niemand fände sie, der nächste Aufruf machte eine weitere");
  }));

test("Zurücksetzen: vergessen wird nur die Platzierung, auf die das Zurücksetzen wirkte; eine, die ein anderer Prozess inzwischen anlegte, bleibt bei ihrer Sandbox", () =>
  withTwo(async ({ pool, store, eins, zwei }) => {
    const spec: SandboxSpec = { id: "agent-rechner", agent: "rechner", scope: "agent", ...base, placement: { runners: ["eins", "zwei"] } };
    assert.equal((await pool.ensure(spec)).runner, "eins");
    // While eins removes it, another process starts it anew on zwei (its own reset, then the agent's next run)
    const remove = eins.fake.remove.bind(eins.fake);
    eins.fake.remove = async (id) => {
      const removed = await remove(id);
      await store.forget(id);
      await store.place({ id, runner: "zwei", agent: "rechner", scope: "agent", at: new Date().toISOString() });
      await zwei.fake.ensure({ ...spec, placement: undefined });
      return removed;
    };
    const reset = await pool.reset("agent-rechner");
    assert.equal(reset.runner, "eins");
    assert.equal(reset.removed, true);
    assert.equal(zwei.fake.boxes.size, 1);
    const placed = await store.placement("agent-rechner");
    assert.equal(placed?.runner, "zwei", "das Zurücksetzen vergaß die neue Platzierung auf zwei; deren Sandbox fände niemand mehr");
  }));

test("Zurücksetzen: maßgeblich ist die gespeicherte Platzierung, nicht die Erinnerung dieses Prozesses", () =>
  withTwo(async ({ pool, store, zwei }) => {
    const spec: SandboxSpec = { id: "agent-rechner", agent: "rechner", scope: "agent", ...base, placement: { runners: ["eins", "zwei"] } };
    assert.equal((await pool.ensure(spec)).runner, "eins");
    // Another process reset it and placed it anew on zwei; this process still remembers eins
    await store.forget("agent-rechner");
    await store.place({ id: "agent-rechner", runner: "zwei", agent: "rechner", scope: "agent", at: new Date().toISOString() });
    await zwei.fake.ensure({ ...spec, placement: undefined });
    const reset = await pool.reset("agent-rechner");
    assert.equal(reset.runner, "zwei");
    assert.equal(reset.removed, true);
    assert.equal(zwei.fake.boxes.size, 0);
    assert.equal(await store.placement("agent-rechner"), null);
  }));
