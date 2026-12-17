// A tenant's max_sandboxes (sandboxes running at once) holds for sandboxes its
// runs ask for at the same moment, in one core process and across several:
// each start is held in the tenant's view of the database before a runner is
// chosen, so counting and placing are not two steps without a lock that six
// starts at once could all pass.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { Db } from "mongodb";
import { runnerNode, type RunnerNode } from "../testing/runner-node.js";
import { makeTestStore } from "../testing/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { said } from "../i18n/said.js";
import { resolveSecretRefs } from "../triggers/specs.js";
import { scopedDb } from "../core/tenant-db.js";
import { RemoteProvider } from "./remote.js";
import { RunnerStore } from "./runners.js";
import { RunnerFleet, RunnerPool } from "./pool.js";
import { SandboxRefusal, type SandboxSpec } from "./types.js";

const spec = (id: string): SandboxSpec => ({ id, agent: id.replace(/^agent-/, ""), scope: "agent", cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "none", idle_stop_ms: 600_000 });

/** A core process: its own fleet and the tenant's pool on it, over the one database */
async function coreProcess(db: Db, node: RunnerNode, tenant: string, max: number): Promise<{ pool: RunnerPool; fleet: RunnerFleet }> {
  const env = { RUNNER_TOKEN_R2: node.token };
  const fleet = new RunnerFleet({
    store: new RunnerStore(db),
    implicit: { provider: null, reason: said("sandbox.no_docker") },
    resolve: async (ref) => {
      const { params, errors } = await resolveSecretRefs({ token: ref }, env, null);
      return { value: typeof params.token === "string" ? params.token : "", errors };
    },
    connect: (url, token) => new RemoteProvider({ url, token }),
    log: () => {},
  });
  await fleet.refresh();
  const store = new RunnerStore(scopedDb(db, tenant), { runners: db, everyPlacement: db });
  await store.init();
  const pool = new RunnerPool({ fleet, store, tenant, strategy: "least_loaded", log: () => {}, maxRunning: () => max });
  return { pool, fleet };
}

async function withRunner(fn: (db: Db, node: RunnerNode) => Promise<void>): Promise<void> {
  const ts = await makeTestStore();
  const db = (ts.store as MongoStateStore).connection().db;
  const node = await runnerNode("r2");
  const now = new Date().toISOString();
  await new RunnerStore(db).create({ name: "r2", url: node.url, token: "${env:RUNNER_TOKEN_R2}", enabled: true, attributes: {}, tenants: ["acme"], created_at: now, created_by: "t", updated_at: now, updated_by: "t" });
  try {
    await fn(db, node);
  } finally {
    await node.app.close();
    await ts.cleanup();
  }
}

test("Ein Mandant mit max_sandboxes 2 bekommt bei sechs gleichzeitigen Starts nur zwei laufende Sandboxen", () =>
  withRunner(async (db, node) => {
    const { pool, fleet } = await coreProcess(db, node, "acme", 2);
    try {
      const results = await Promise.allSettled(["a1", "a2", "a3", "a4", "a5", "a6"].map((n) => pool.ensure(spec(`agent-${n}`))));
      const running = (await pool.list()).filter((s) => s.state === "running").length;
      assert.ok(running <= 2, `der Mandant hat ${running} Sandboxen zugleich laufen, seine Grenze ist 2`);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
      for (const r of results) if (r.status === "rejected") assert.ok(r.reason instanceof SandboxRefusal, String(r.reason));
      // A sandbox that runs already is no new start, and a refused one holds no place
      await pool.ensure(spec((await pool.list())[0]!.id));
      await assert.rejects(pool.ensure(spec("agent-a7")), SandboxRefusal);
      // Stopped, a place is free again
      await pool.stop((await pool.list())[0]!.id);
      await pool.ensure(spec("agent-a7"));
      assert.equal((await pool.list()).filter((s) => s.state === "running").length, 2);
    } finally {
      await pool.close();
      await fleet.close();
    }
  }));

test("Die Grenze max_sandboxes hält auch über zwei Core-Prozesse, die zugleich starten", () =>
  withRunner(async (db, node) => {
    const a = await coreProcess(db, node, "acme", 2);
    const b = await coreProcess(db, node, "acme", 2);
    try {
      const results = await Promise.allSettled([
        ...["b1", "b2", "b3"].map((n) => a.pool.ensure(spec(`agent-${n}`))),
        ...["c1", "c2", "c3"].map((n) => b.pool.ensure(spec(`agent-${n}`))),
      ]);
      const running = (await a.pool.list()).filter((s) => s.state === "running").length;
      assert.ok(running <= 2, `zwei Prozesse starten zusammen ${running} Sandboxen, die Grenze ist 2`);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 2, JSON.stringify(results.map((r) => r.status)));
    } finally {
      await a.pool.close();
      await b.pool.close();
      await a.fleet.close();
      await b.fleet.close();
    }
  }));
