// Runners and tenants: the runners belong to the installation, one fleet per
// process holds them for every tenant, and a runner that names tenants serves
// those only ("*": every tenant; none: the default tenant, the implicit runner
// every tenant). Each tenant's pool places on the runners that serve it, keeps its
// placements in its view of the database and sees its own sandboxes only (on a
// runner their ids carry the tenant's prefix); a runner that no longer serves
// the tenant strands its agents' sandboxes; health and load are looked at once
// per process; the tenant's cap on sandboxes running at once holds before the
// pool; several core processes count over the whole installation.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { Db } from "mongodb";
import { runnerNode, type RunnerNode } from "../testing/runner-node.js";
import { makeTestStore } from "../testing/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { said } from "../i18n/said.js";
import { resolveSecretRefs } from "../triggers/specs.js";
import { scopedDb } from "../core/tenant-db.js";
import { installationCores } from "../core/cluster.js";
import { RemoteProvider } from "./remote.js";
import { RunnerStore } from "./runners.js";
import { RunnerFleet, RunnerPool, servesTenant, tenantsServed } from "./pool.js";
import { SandboxNoRunner, SandboxRefusal, SandboxStranded, type SandboxProvider, type SandboxSpec } from "./types.js";

const envName = (name: string): string => `RUNNER_TOKEN_${name.toUpperCase().replace(/-/g, "_")}`;

function spec(id: string, more: Partial<SandboxSpec> = {}): SandboxSpec {
  const scope = id.startsWith("run-") ? "run" : "agent";
  return { id, agent: "rechner", scope, ...(scope === "run" ? { run: id.slice(4) } : {}), cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "none", idle_stop_ms: 600_000, ...more };
}

interface World {
  db: Db;
  fleet: RunnerFleet;
  records: RunnerStore;
  pool: (tenant: string, maxRunning?: () => number | undefined) => Promise<RunnerPool>;
  /** How often each runner was asked for its health */
  looks: Map<string, number>;
  nodes: Record<string, RunnerNode>;
}

/** Runners r1 (only acme), r2 (every tenant) and r3 (only other), in one fleet; a pool per tenant on it */
async function withWorld(fn: (w: World) => Promise<void>): Promise<void> {
  const ts = await makeTestStore();
  const db = (ts.store as MongoStateStore).connection().db;
  const nodes: Record<string, RunnerNode> = {};
  for (const name of ["r1", "r2", "r3"]) nodes[name] = await runnerNode(name);
  const env: NodeJS.ProcessEnv = {};
  const records = new RunnerStore(db);
  const now = new Date().toISOString();
  const serves: Record<string, string[] | undefined> = { r1: ["acme"], r2: ["*"], r3: ["other"] };
  for (const [name, n] of Object.entries(nodes)) {
    env[envName(name)] = n.token;
    await records.create({
      name,
      url: n.url,
      token: `\${env:${envName(name)}}`,
      enabled: true,
      attributes: {},
      ...(serves[name] ? { tenants: serves[name] } : {}),
      created_at: now,
      created_by: "test",
      updated_at: now,
      updated_by: "test",
    });
  }
  const looks = new Map<string, number>();
  const clock = { now: Date.now() };
  const fleet = new RunnerFleet({
    store: records,
    implicit: { provider: null, reason: said("sandbox.no_docker") },
    resolve: async (ref) => {
      const { params, errors } = await resolveSecretRefs({ token: ref }, env, null);
      return { value: typeof params.token === "string" ? params.token : "", errors };
    },
    // Each runner's health counted: the fleet looks once for every tenant
    connect: (url, token) => {
      const remote: SandboxProvider = new RemoteProvider({ url, token });
      const name = Object.values(nodes).find((n) => n.url === url)?.name ?? url;
      const health = remote.health.bind(remote);
      remote.health = async () => {
        looks.set(name, (looks.get(name) ?? 0) + 1);
        return health();
      };
      return remote;
    },
    log: () => {},
    now: () => clock.now,
  });
  await fleet.refresh();
  const pools: RunnerPool[] = [];
  const pool = async (tenant: string, maxRunning?: () => number | undefined): Promise<RunnerPool> => {
    const store = new RunnerStore(scopedDb(db, tenant), { runners: db, everyPlacement: db });
    await store.init();
    const p = new RunnerPool({ fleet, store, tenant, strategy: "least_loaded", log: () => {}, ...(maxRunning ? { maxRunning } : {}) });
    pools.push(p);
    return p;
  };
  try {
    await fn({ db, fleet, records, pool, looks, nodes });
  } finally {
    for (const p of pools) await p.close();
    await fleet.close();
    for (const n of Object.values(nodes)) await n.app.close();
    await ts.cleanup();
  }
}

test("Runner und Mandanten: ein Runner ohne Mandanten bedient den Standard-Mandanten, der implizite jeden; einer mit Mandanten nur diese, mit „*“ jeden", () => {
  // Added as data, without tenants (absent or emptied): the default tenant only
  for (const record of [null, {}, { tenants: [] }]) {
    assert.equal(servesTenant(record, "acme"), false);
    assert.equal(servesTenant(record, "default"), true);
  }
  assert.deepEqual(tenantsServed({}, false), ["default"]);
  // The implicit runner: every tenant while nothing is set; a list emptied since (its last tenant deleted) leaves the default tenant
  assert.equal(servesTenant(null, "acme", true), true);
  assert.equal(servesTenant({}, "acme", true), true);
  assert.deepEqual(tenantsServed({}, true), ["*"]);
  assert.equal(servesTenant({ tenants: [] }, "acme", true), false);
  assert.equal(servesTenant({ tenants: [] }, "default", true), true);
  // Named tenants: those only, for either
  assert.equal(servesTenant({ tenants: ["acme"] }, "acme"), true);
  assert.equal(servesTenant({ tenants: ["acme"] }, "default"), false);
  assert.equal(servesTenant({ tenants: ["acme"] }, "default", true), false);
  // "*": every tenant, also among names
  assert.equal(servesTenant({ tenants: ["*"] }, "acme"), true);
  assert.equal(servesTenant({ tenants: ["*"] }, "default"), true);
  assert.deepEqual(tenantsServed({ tenants: ["acme", "*"] }, false), ["*"]);
});

test("Runner und Mandanten: ein Mandant platziert nur auf Runnern, die ihn bedienen, und sieht nur seine Sandboxen und Platzierungen", () =>
  withWorld(async (w) => {
    const acme = await w.pool("acme");
    const main = await w.pool("default");
    // Each tenant sees the runners that serve it (the implicit runner too, by name, while it names no tenants); with
    // `all` every runner of the installation
    assert.deepEqual((await acme.states()).map((s) => s.name), ["default", "r1", "r2"]);
    assert.deepEqual((await main.states()).map((s) => s.name), ["default", "r2"]);
    assert.deepEqual((await main.states(false, true)).map((s) => s.name), ["default", "r1", "r2", "r3"]);
    assert.equal(acme.usable(), true);
    // A runner that does not serve the tenant takes none of its sandboxes, even where the agent names it
    await assert.rejects(acme.ensure(spec("agent-rechner", { placement: { runners: ["r3"] } })), SandboxNoRunner);
    await assert.rejects(main.ensure(spec("agent-rechner", { placement: { runners: ["r1"] } })), SandboxNoRunner);
    // The same id in two tenants: two sandboxes, acme's with its prefix on the runner
    const a = await acme.ensure(spec("agent-rechner", { placement: { runners: ["r1"] } }));
    assert.equal(a.id, "agent-rechner");
    assert.equal(a.runner, "r1");
    const d = await main.ensure(spec("agent-rechner"));
    assert.equal(d.runner, "r2");
    assert.deepEqual((await w.nodes["r1"]!.fake.list()).map((s) => s.id), ["acme.agent-rechner"]);
    assert.deepEqual((await w.nodes["r2"]!.fake.list()).map((s) => s.id), ["agent-rechner"]);
    // Acme's next sandbox on r2 lies beside the default tenant's there, and neither sees the other's
    await acme.ensure(spec("run-1", { placement: { runners: ["r2"] } }));
    assert.deepEqual((await acme.list()).map((s) => `${s.runner}:${s.id}`).sort(), ["r1:agent-rechner", "r2:run-1"]);
    assert.deepEqual((await main.list()).map((s) => `${s.runner}:${s.id}`), ["r2:agent-rechner"]);
    assert.equal((await main.status("run-1")) ?? null, null, "the default tenant does not find acme's sandbox");
    await assert.rejects(main.exec("run-1", { command: "true", timeout_ms: 1_000 }), /gibt es nicht/);
    // The placements lie in each tenant's view; what a runner holds counts every tenant
    assert.equal((await acme.store.placement("agent-rechner"))?.runner, "r1");
    assert.equal((await main.store.placement("agent-rechner"))?.runner, "r2");
    assert.equal(await w.db.collection("sandbox_placements").countDocuments({ tenant: "acme" }), 2);
    assert.equal(await main.store.countOn("r2"), 2);
    assert.equal(await main.store.countOwnOn("r2"), 1);
  }));

test("Runner und Mandanten: einer, der den Mandanten nicht mehr bedient, lässt die Sandbox eines Agenten stranden; die eines Laufs beginnt anderswo neu", () =>
  withWorld(async (w) => {
    const acme = await w.pool("acme");
    await acme.ensure(spec("agent-rechner", { placement: { runners: ["r1"] } }));
    await acme.ensure(spec("run-7", { placement: { runners: ["r1"] } }));
    const r1 = (await w.records.get("r1"))!;
    assert.ok(await w.records.update("r1", r1.rev, { tenants: ["other"] }));
    await acme.refresh();
    assert.deepEqual((await acme.states()).map((s) => s.name), ["default", "r2"]);
    // The agent's home is on r1: stranded until a human resets it
    await assert.rejects(acme.ensure(spec("agent-rechner")), (err: unknown) => err instanceof SandboxStranded && err.why === "not_allowed");
    const stranded = await acme.stranded();
    assert.deepEqual(stranded.map((p) => `${p.id}:${p.why}`), ["agent-rechner:not_allowed"]);
    // A run's sandbox begins anew on a runner that serves the tenant
    const moved = await acme.ensure(spec("run-7"));
    assert.equal(moved.runner, "r2");
    // The reset removes the sandbox where it lived (r1 still answers) and the next one goes where the strategy says
    const reset = await acme.reset("agent-rechner");
    assert.deepEqual(reset, { runner: "r1", removed: true, reachable: true });
    assert.deepEqual((await w.nodes["r1"]!.fake.list()).map((s) => s.id), []);
    assert.equal((await acme.ensure(spec("agent-rechner"))).runner, "r2");
    // No runner left for the default tenant once every one names others: no sandboxes there, and it says why
    const main = await w.pool("default");
    const r2 = (await w.records.get("r2"))!;
    assert.ok(await w.records.update("r2", r2.rev, { tenants: ["acme"] }));
    await main.refresh();
    assert.equal(main.usable(), false);
    assert.equal(main.reason()?.key, "runner.none_for_tenant");
  }));

test("Runner und Mandanten: Gesundheit und Last fragt der Prozess einmal ab, nicht je Mandant", () =>
  withWorld(async (w) => {
    const pools = await Promise.all(["default", "acme", "beta", "gamma"].map((t) => w.pool(t)));
    await Promise.all(pools.map((p) => p.states(true)));
    for (const p of pools) await p.states(true);
    // Choosing a runner for a new sandbox looks where the last look is old: not again within the interval
    await pools[0]!.ensure(spec("agent-a"));
    await pools[1]!.ensure(spec("agent-a"));
    // r2 serves all four tenants, r1 only acme: each looked at once within the interval
    assert.equal(w.looks.get("r2"), 1);
    assert.equal(w.looks.get("r1"), 1);
    // Every pool's states come from the one look
    const seen = await Promise.all(pools.map(async (p) => (await p.state("r2"))?.checked_at));
    assert.equal(new Set(seen).size, 1);
  }));

test("Runner und Mandanten: die Grenze des Mandanten für laufende Sandboxen greift vor dem Pool", () =>
  withWorld(async (w) => {
    const acme = await w.pool("acme", () => 1);
    const main = await w.pool("default", () => 1);
    await acme.ensure(spec("agent-a"));
    // The same sandbox again is no new one
    await acme.ensure(spec("agent-a"));
    await assert.rejects(acme.ensure(spec("agent-b")), (err: unknown) => err instanceof SandboxRefusal && /1 laufende Sandbox/.test(err.message));
    assert.equal(await acme.store.placement("agent-b"), null, "refused before a runner was chosen");
    // Another tenant's cap counts its own
    await main.ensure(spec("agent-a"));
  }));

test("Runner und Mandanten: mehrere Core-Prozesse zählen über die ganze Installation, nicht je Mandant", async () => {
  const ts = await makeTestStore();
  const db = (ts.store as MongoStateStore).connection().db;
  try {
    const beat = async (tenant: string, owner: string, ago = 0): Promise<void> => {
      await scopedDb(db, tenant)
        .collection<{ _id: string }>("cores")
        .updateOne({ _id: owner }, { $set: { beat_at: new Date(Date.now() - ago) }, $setOnInsert: { host: "h", pid: 1, version: "", started_at: new Date() } }, { upsert: true });
    };
    // p1 serves both tenants, p2 only acme: two processes, whichever tenant's registry one looks into
    await beat("default", "p1");
    await beat("acme", "p1");
    await beat("acme", "p2");
    // One gone long ago does not count
    await beat("default", "p3", 3_600_000);
    assert.deepEqual((await installationCores(db, "p1")).sort(), ["p1", "p2"]);
    assert.deepEqual((await installationCores(db, "p9")).sort(), ["p1", "p2", "p9"]);
    // The fleet offers no network allowlist then
    const fleet = new RunnerFleet({
      store: new RunnerStore(db),
      implicit: { provider: null, reason: null },
      resolve: async () => ({ value: "", errors: [] }),
      cores: async () => (await installationCores(db, "p1")).length,
      log: () => {},
    });
    await fleet.refresh();
    const egress = fleet.egressOf({ ready: true, docker: "ok", image: "ready", egress: { state: "enforced" } });
    assert.equal(egress?.state, "off");
    assert.deepEqual(egress?.reason, said("egress.several_cores"));
    await fleet.close();
  } finally {
    await ts.cleanup();
  }
});
