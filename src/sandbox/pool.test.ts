// The pool of runners with three runner servers in this process,
// each with sandboxes in memory behind its API and a token of its own: where a
// new sandbox goes by each strategy, that an agent's sandbox stays where its
// home is, what happens when a runner fails or is deleted, attributes and the
// network, a sandbox from before the runners, and a command whose runner goes
// away while it runs.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runnerNode, type RunnerNode } from "../testing/runner-node.js";
import { makeTestStore } from "../testing/store.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { said, say } from "../i18n/said.js";
import { resolveSecretRefs } from "../triggers/specs.js";
import { RemoteProvider } from "./remote.js";
import { RunnerStore, runnerUrlProblem, type RunnerAttributes } from "./runners.js";
import { FULL_PRESSURE, RUNNER_GONE_MS, RunnerPool, orderCandidates, placementMisfit, pressure, type Candidate } from "./pool.js";
import { SandboxLost, SandboxNoRunner, SandboxRefusal, SandboxStranded, SandboxUnavailable, type RunnerStrategy, type SandboxSpec } from "./types.js";
import { Runner, type RunnerDeps } from "../engine/runner.js";
import { jobFromAgent } from "../engine/jobs.js";
import type { ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerSandboxTools } from "../tools/sandbox.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { ArtifactStore } from "../core/artifacts.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";

type Node = RunnerNode;
const node = runnerNode;

const envName = (name: string): string => `RUNNER_TOKEN_${name.toUpperCase().replace(/-/g, "_")}`;

interface Setup {
  pool: RunnerPool;
  store: RunnerStore;
  /** Where the pool's ${env:…} references are opened */
  env: NodeJS.ProcessEnv;
  lines: string[];
  clock: { now: number };
  cleanup: () => Promise<void>;
}

/** A pool with these runners as records (their tokens from the environment), and the implicit runner when given */
async function poolOf(
  nodes: Array<{ n: Node; attributes?: RunnerAttributes; enabled?: boolean; max?: number; priority?: number }>,
  opts: { strategy?: RunnerStrategy; implicit?: Node; cores?: () => Promise<number> } = {},
): Promise<Setup> {
  const ts = await makeTestStore();
  const db = (ts.store as MongoStateStore).connection().db;
  const store = new RunnerStore(db);
  await store.init();
  const now = new Date().toISOString();
  const env: NodeJS.ProcessEnv = {};
  for (const { n, attributes, enabled, max, priority } of nodes) {
    env[envName(n.name)] = n.token;
    await store.create({
      name: n.name,
      url: n.url,
      token: `\${env:${envName(n.name)}}`,
      enabled: enabled ?? true,
      attributes: attributes ?? {},
      ...(max !== undefined ? { max_sandboxes: max } : {}),
      ...(priority !== undefined ? { priority } : {}),
      created_at: now,
      created_by: "test",
      updated_at: now,
      updated_by: "test",
    });
  }
  const lines: string[] = [];
  const clock = { now: Date.now() };
  const implicit = opts.implicit ? new RemoteProvider({ url: opts.implicit.url, token: opts.implicit.token }) : null;
  const pool = new RunnerPool({
    store,
    implicit: implicit ? { provider: implicit, reason: null, url: opts.implicit!.url, token: opts.implicit!.token } : { provider: null, reason: said("sandbox.no_docker") },
    strategy: opts.strategy ?? "least_loaded",
    resolve: async (ref) => {
      const { params, errors } = await resolveSecretRefs({ token: ref }, env, null);
      return { value: typeof params.token === "string" ? params.token : "", errors };
    },
    log: (line) => lines.push(line),
    now: () => clock.now,
    ...(opts.cores ? { cores: opts.cores } : {}),
  });
  await pool.refresh();
  return { pool, store, env, lines, clock, cleanup: () => ts.cleanup() };
}

function spec(id: string, more: Partial<SandboxSpec> = {}): SandboxSpec {
  const scope = id.startsWith("run-") ? "run" : "agent";
  return { id, agent: "rechner", scope, ...(scope === "run" ? { run: id.slice(4) } : {}), cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "none", idle_stop_ms: 600_000, ...more };
}

/** The runners look again: the pool's clock past the interval */
function later(s: Setup, ms = 21_000): void {
  s.clock.now += ms;
}

test("Die Strategien ordnen Runner: am wenigsten ausgelastet, der erste, der passt (der nächste, wenn er voll ist), reihum", () => {
  const c = (name: string, p: number, more: Partial<Candidate> = {}): Candidate => ({ name, ready: true, priority: 100, sandboxes: 0, pressure: p, ...more });
  const names = (list: Candidate[]): string[] => list.map((x) => x.name);
  // least_loaded: the lowest pressure, then fewer sandboxes, priority, name
  assert.deepEqual(names(orderCandidates([c("a", 0.7), c("b", 0.2), c("c", 0.2, { sandboxes: 3 })], "least_loaded")), ["b", "c", "a"]);
  assert.deepEqual(names(orderCandidates([c("b", 0.3, { priority: 50 }), c("a", 0.3)], "least_loaded")), ["b", "a"]);
  // first_fit: the agent's order, else priority and name; a full one goes behind those with room
  assert.deepEqual(names(orderCandidates([c("a", 0.1), c("b", 0.5), c("c", 0.2)], "first_fit", ["b", "c"])), ["b", "c", "a"]);
  assert.deepEqual(names(orderCandidates([c("a", 0.1), c("b", FULL_PRESSURE), c("c", 0.2)], "first_fit", ["b", "c"])), ["c", "a", "b"]);
  assert.deepEqual(names(orderCandidates([c("z", 0.1, { priority: 10 }), c("a", 0.1)], "first_fit")), ["z", "a"]);
  // round_robin: by name, from the turn on
  assert.deepEqual(names(orderCandidates([c("c", 0), c("a", 0), c("b", 0)], "round_robin", [], 0)), ["a", "b", "c"]);
  assert.deepEqual(names(orderCandidates([c("c", 0), c("a", 0), c("b", 0)], "round_robin", [], 4)), ["b", "c", "a"]);
  // Ready ones first with every strategy
  assert.deepEqual(names(orderCandidates([c("a", 0, { ready: false }), c("b", 0.8)], "least_loaded")), ["b", "a"]);
  // Pressure: the highest of processors, memory, disk and sandboxes against the most; without numbers the middle
  const load = { sandboxes: 2, running: 1, commands: 0, cpus: 4, load1: 1, memory_total_bytes: 100, memory_free_bytes: 70, disk_total_bytes: 100, disk_free_bytes: 40, arch: "amd64" };
  assert.equal(pressure(load, 2), 0.6);
  assert.equal(pressure(load, 9, 10), 0.9);
  assert.equal(pressure(null, 0), 0.5);
  // A placement's names and attributes
  const home = { name: "heim", attributes: { node: "node1", location: "home", labels: ["gpu"] }, arch: "arm64" };
  assert.equal(placementMisfit(home, undefined), null);
  assert.equal(placementMisfit(home, { runners: ["heim"], requires: { location: "home", arch: "arm64", labels: ["gpu"] } }), null);
  assert.match(placementMisfit(home, { runners: ["wolke"] }) ?? "", /nicht unter den Runnern/);
  assert.match(placementMisfit(home, { requires: { location: "cloud" } }) ?? "", /Ort home statt cloud/);
  assert.match(placementMisfit(home, { requires: { arch: "amd64" } }) ?? "", /Architektur arm64 statt amd64/);
  assert.match(placementMisfit({ ...home, arch: null }, { requires: { arch: "arm64" } }) ?? "", /unbekannt/);
  assert.match(placementMisfit(home, { requires: { labels: ["gpu", "ssd"] } }) ?? "", /ssd/);
  // A runner's address: https, http only inside a private network, no login, no query
  assert.equal(runnerUrlProblem("https://runner.node1.example.com"), null);
  assert.equal(runnerUrlProblem("http://runner:8788"), null);
  assert.equal(runnerUrlProblem("http://10.0.0.5:8788"), null);
  assert.equal(runnerUrlProblem("http://runner.home.arpa:8788"), null);
  assert.equal(runnerUrlProblem("http://[::1]:8788"), null);
  assert.equal(runnerUrlProblem("http://runner.example.com"), "https");
  assert.equal(runnerUrlProblem("http://8.8.8.8:8788"), "https");
  assert.equal(runnerUrlProblem("https://user:pw@runner.example.com"), "credentials");
  assert.equal(runnerUrlProblem("https://runner.example.com/?token=x"), "invalid");
  assert.equal(runnerUrlProblem("ftp://runner"), "invalid");
});

test("Am wenigsten ausgelastet: neue Sandboxen gehen zum Runner mit Luft, die Sandbox eines Agenten bleibt, wo ihr Home ist, ein ausgeschalteter nimmt keine neuen", async () => {
  const [a, b, c] = await Promise.all([node("a"), node("b"), node("c")]);
  a.fake.machine = { load1: 3, cpus: 4 };
  b.fake.machine = { load1: 0.4, cpus: 4 };
  c.fake.machine = { load1: 0, cpus: 4, memory_free_bytes: 8 * 1024 ** 3 };
  const s = await poolOf([{ n: a }, { n: b }, { n: c, enabled: false }]);
  try {
    const run1 = await s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000001"));
    assert.equal(run1.runner, "b", "c ist ausgeschaltet, a ausgelastet");
    assert.ok(b.fake.boxes.has(run1.id));
    assert.equal((await s.store.placement(run1.id))?.runner, "b");
    // The runner never gets the placement: it is the core's business
    const placed = await s.pool.ensure(spec("agent-rechner", { placement: { runners: ["a", "b", "c"] } }));
    assert.equal(placed.runner, "b");
    assert.equal(b.fake.boxes.get("agent-rechner")?.spec.placement, undefined);
    // b fills up; the agent's sandbox stays there, a new run's goes to a
    b.fake.machine = { load1: 4, cpus: 4 };
    later(s);
    assert.equal((await s.pool.ensure(spec("agent-rechner"))).runner, "b", "das Home bleibt");
    const run2 = await s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000002"));
    assert.equal(run2.runner, "a");
    // Every call for a sandbox goes where it lives
    await s.pool.exec("agent-rechner", { command: "echo hallo", timeout_ms: 5_000 });
    assert.deepEqual(b.fake.commands.map((x) => x.command), ["echo hallo"]);
    assert.deepEqual(a.fake.commands, []);
    await s.pool.writeFiles("agent-rechner", "/home/agent/work", [{ path: "notiz.txt", content: Buffer.from("x") }]);
    assert.ok(b.fake.boxes.get("agent-rechner")?.files.has("/home/agent/work/notiz.txt"));
    assert.equal((await s.pool.status("agent-rechner"))?.runner, "b");
    assert.equal(await s.pool.status("agent-gibt-es-nicht"), null);
    // The list has every runner's sandboxes with their runner
    const survey = await s.pool.survey();
    assert.deepEqual(survey.sandboxes.map((x) => `${x.runner}:${x.id}`).sort(), ["a:run-0193e9d4-0000-7000-8000-000000000002", "b:agent-rechner", "b:run-0193e9d4-0000-7000-8000-000000000001"]);
    assert.deepEqual(survey.missing, []);
    // Removing forgets where it lived
    assert.equal(await s.pool.remove(run1.id), true);
    assert.equal(await s.store.placement(run1.id), null);
    assert.deepEqual(c.fake.boxes.size, 0, "der ausgeschaltete bekam keine");
    // Health: ready with every runner; with one only, exactly its own
    assert.equal((await s.pool.health()).ready, true);
    const states = await s.pool.states();
    // Without RUNNER_URL and Docker the implicit runner is there by name and says why it cannot serve
    assert.deepEqual(states.map((x) => [x.name, x.state, x.enabled]), [["default", "unusable", true], ["a", "ready", true], ["b", "ready", true], ["c", "ready", false]]);
    assert.equal(states[1]?.load?.load1, 3);
    assert.equal(states[1]?.token, "${env:RUNNER_TOKEN_A}", "die Referenz, nie der Wert");
    assert.ok(!JSON.stringify(states).includes(a.token), "kein Token in den Zuständen");
    assert.deepEqual(s.pool.tunnelRunners().map((r) => r.name).sort(), ["a", "b", "c"]);
  } finally {
    await s.cleanup();
    await Promise.all([a.app.close(), b.app.close(), c.app.close()]);
  }
});

test("Der erste, der passt, in der Reihenfolge des Agenten; ist er voll (max_sandboxes oder Last), nimmt der nächste; reihum geht jede neue zum nächsten", async () => {
  const [a, b, c] = await Promise.all([node("a"), node("b"), node("c")]);
  const s = await poolOf([{ n: a }, { n: b, max: 1 }, { n: c }]);
  try {
    const first = { runners: ["b", "a"], strategy: "first_fit" as const };
    assert.equal((await s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000011", { placement: first }))).runner, "b");
    assert.equal((await s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000012", { placement: first }))).runner, "a", "b hält höchstens eine");
    // A runner under load counts as full for first_fit: the next one in order takes it
    a.fake.machine = { load1: 4, cpus: 4 };
    later(s);
    assert.equal((await s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000013", { placement: { runners: ["a", "c"], strategy: "first_fit" } }))).runner, "c");
    // All full by max_sandboxes: refused for now, not escalated
    await assert.rejects(s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000014", { placement: { runners: ["b"] } })), (err: unknown) => err instanceof SandboxUnavailable && !(err instanceof SandboxStranded) && /voll: b 1\/1/.test(err.message));
  } finally {
    await s.cleanup();
  }
  a.fake.machine = {};
  const r = await poolOf([{ n: a }, { n: b }, { n: c }], { strategy: "round_robin" });
  try {
    const got: string[] = [];
    for (let i = 0; i < 4; i++) got.push((await r.pool.ensure(spec(`run-0193e9d4-0000-7000-8000-00000000002${i}`))).runner!);
    assert.deepEqual(got, ["a", "b", "c", "a"]);
    // An agent may choose its own strategy
    assert.equal((await r.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000030", { placement: { strategy: "first_fit", runners: ["c"] } }))).runner, "c");
  } finally {
    await r.cleanup();
    await Promise.all([a.app.close(), b.app.close(), c.app.close()]);
  }
});

test("Attribute und Netz: Ort, Knoten, Labels und Architektur wählen den Runner; allowlist nur, wo der Runner den Egress-Proxy erreicht, das öffentliche Netz nur, wo er es bietet", async () => {
  const [heim, wolke, mini] = await Promise.all([node("heim"), node("wolke"), node("mini")]);
  heim.fake.machine = { arch: "arm64", load1: 3, cpus: 4 };
  // The network allowlist: heim reaches the core's egress proxy (its tunnel is open), wolke does not, mini offers no public network
  heim.fake.egressProxy = "10.9.0.1:3128";
  wolke.fake.egressHealth = { state: "off", reason: said("egress.no_upstream") };
  wolke.fake.publicNetwork = true;
  mini.fake.publicNetwork = false;
  mini.fake.machine = { load1: 0, cpus: 8, memory_free_bytes: 8 * 1024 ** 3 };
  const s = await poolOf([
    { n: heim, attributes: { node: "node1", location: "home", labels: ["gpu", "ssd"] } },
    { n: wolke, attributes: { node: "node2", location: "cloud" } },
    { n: mini, attributes: { location: "cloud" } },
  ]);
  try {
    const at = async (id: string, more: Partial<SandboxSpec>): Promise<string> => (await s.pool.ensure(spec(id, more))).runner!;
    assert.equal(await at("run-0193e9d4-0000-7000-8000-000000000101", { placement: { requires: { location: "home" } } }), "heim");
    assert.equal(await at("run-0193e9d4-0000-7000-8000-000000000102", { placement: { requires: { arch: "arm64" } } }), "heim", "die Architektur, die der Runner meldet");
    assert.equal(await at("run-0193e9d4-0000-7000-8000-000000000103", { placement: { requires: { labels: ["gpu"] } } }), "heim");
    assert.equal(await at("run-0193e9d4-0000-7000-8000-000000000104", { placement: { requires: { node: "node2" } } }), "wolke");
    assert.equal(await at("run-0193e9d4-0000-7000-8000-000000000105", { placement: { runners: ["wolke", "heim"], requires: { location: "cloud" } } }), "wolke");
    // Nothing fits: the agent's placement can never be served as it is, a human decides
    await assert.rejects(s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000106", { placement: { requires: { location: "mars" } } })), (err: unknown) => err instanceof SandboxNoRunner && /Ort home statt mars/.test(err.message));
    await assert.rejects(s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000107", { placement: { runners: ["gibt-es-nicht"] } })), SandboxNoRunner);
    // The network allowlist only on heim, though it is the most loaded
    assert.equal(await at("run-0193e9d4-0000-7000-8000-000000000108", { network: "allowlist" }), "heim");
    // Within the cloud none reaches the egress proxy: refused, as a runner without it refuses
    await assert.rejects(
      s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000109", { network: "allowlist", placement: { requires: { location: "cloud" } } })),
      (err: unknown) => err instanceof SandboxRefusal && !(err instanceof SandboxNoRunner) && /Kein Netz allowlist/.test(err.message) && /SANDBOX_EGRESS_UPSTREAM/.test(err.message),
    );
    // The public network not on mini, though it is the least loaded
    assert.equal(await at("run-0193e9d4-0000-7000-8000-000000000110", { network: "none" }), "mini");
    assert.equal(await at("run-0193e9d4-0000-7000-8000-000000000111", { network: "public" }), "wolke");
    // One health for all: ready, the allowlist as firm as the best runner offers it
    const health = await s.pool.health();
    assert.equal(health.ready, true);
    assert.equal(health.egress?.state, "enforced");
    assert.equal(health.public, true);
  } finally {
    await s.cleanup();
    await Promise.all([heim.app.close(), wolke.app.close(), mini.app.close()]);
  }
});

test("Mehrere Core-Prozesse: solange mehr als einer lebt, bietet kein Runner das Netz allowlist, auch einer mit offenem Tunnel nicht; die anderen Netze gehen", async () => {
  const heim = await node("heim");
  heim.fake.egressProxy = "10.9.0.1:3128";
  const cores = { n: 2, fail: false };
  const s = await poolOf([{ n: heim }], {
    cores: async () => {
      if (cores.fail) throw new Error("cores nicht lesbar");
      return cores.n;
    },
  });
  try {
    await assert.rejects(
      s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000301", { network: "allowlist" })),
      (err: unknown) => err instanceof SandboxRefusal && !(err instanceof SandboxNoRunner) && /mehrere Core-Prozesse/.test(err.message),
    );
    // Off with its reason in the one health (agents.validate notes it) and for the runner itself (runners.list)
    const health = await s.pool.health();
    assert.equal(health.egress?.state, "off");
    assert.match(say("en", health.egress!.reason!), /several core processes/);
    const states = await s.pool.states(true);
    assert.equal(states.find((r) => r.name === "heim")?.health?.egress?.state, "off");
    assert.equal((await s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000302"))).runner, "heim", "without a network as before");
    // A count that does not come keeps the last one
    cores.fail = true;
    await s.pool.refresh();
    await assert.rejects(s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000303", { network: "allowlist" })), SandboxRefusal);
    // One core again: the runner's tunnel counts
    cores.fail = false;
    cores.n = 1;
    await s.pool.refresh();
    assert.equal((await s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000304", { network: "allowlist" }))).runner, "heim");
    assert.equal((await s.pool.health()).egress?.state, "enforced");
  } finally {
    await s.cleanup();
    await heim.app.close();
  }
});

test("Fällt ein Runner aus, beginnt die Sandbox eines Laufs anderswo neu; die eines Agenten wartet und ist nach langer Zeit gestrandet, ebenso auf einem gelöschten Runner, bis ein Mensch sie zurücksetzt", async () => {
  const [a, b] = await Promise.all([node("a"), node("b")]);
  b.fake.machine = { load1: 2, cpus: 4 };
  const s = await poolOf([{ n: a }, { n: b }]);
  try {
    const runId = "run-0193e9d4-0000-7000-8000-000000000201";
    assert.equal((await s.pool.ensure(spec(runId))).runner, "a");
    assert.equal((await s.pool.ensure(spec("agent-rechner"))).runner, "a");
    // a goes away
    await a.app.close();
    // The run's sandbox begins anew on b, as after a crash
    const again = await s.pool.ensure(spec(runId));
    assert.equal(again.runner, "b");
    assert.equal((await s.store.placement(runId))?.runner, "b");
    assert.ok(s.lines.some((l) => l.includes(runId) && l.includes("auf einem anderen Runner neu")));
    // A new one never goes to a while it is down
    assert.equal((await s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000202"))).runner, "b");
    // The agent's home is on a: it waits, without a human for now
    await assert.rejects(s.pool.ensure(spec("agent-rechner")), (err: unknown) => err instanceof SandboxUnavailable && !(err instanceof SandboxStranded));
    const down = (await s.pool.states()).find((x) => x.name === "a");
    assert.equal(down?.state, "down");
    assert.ok(down?.down_since);
    // After five minutes and more it is stranded: a human decides
    later(s, RUNNER_GONE_MS + 1_000);
    await assert.rejects(s.pool.ensure(spec("agent-rechner")), (err: unknown) => err instanceof SandboxStranded && err.why === "unreachable" && err.runner === "a" && /sandboxes\.reset/.test(err.message));
    assert.deepEqual((await s.pool.stranded()).map((p) => [p.id, p.why]), [["agent-rechner", "unreachable"]]);
    // a deleted: stranded because it is gone
    const record = await s.store.get("a");
    assert.ok(await s.store.delete("a", record!.rev));
    await s.pool.refresh();
    await assert.rejects(s.pool.ensure(spec("agent-rechner")), (err: unknown) => err instanceof SandboxStranded && err.why === "deleted");
    await assert.rejects(s.pool.exec("agent-rechner", { command: "true", timeout_ms: 1_000 }), SandboxStranded);
    assert.deepEqual((await s.pool.stranded()).map((p) => [p.id, p.why]), [["agent-rechner", "deleted"]]);
    // The reset forgets where it lived; the next run makes it anew on b
    assert.deepEqual(await s.pool.reset("agent-rechner"), { runner: "a", removed: false, reachable: false });
    assert.equal(await s.store.placement("agent-rechner"), null);
    assert.equal((await s.pool.ensure(spec("agent-rechner"))).runner, "b");
    assert.deepEqual(await s.pool.stranded(), []);
    // A reset where the runner answers removes the sandbox with its files
    assert.deepEqual(await s.pool.reset("agent-rechner"), { runner: "b", removed: true, reachable: true });
    assert.equal(b.fake.boxes.has("agent-rechner"), false);
    // A sandbox no longer allowed by the agent's placement: a run's moves, an agent's is stranded
    assert.equal((await s.pool.ensure(spec("agent-rechner"))).runner, "b");
    const c = await node("c");
    try {
      await s.store.create({ name: "c", url: c.url, token: "${env:RUNNER_TOKEN_C}", enabled: true, attributes: {}, created_at: "x", created_by: "t", updated_at: "x", updated_by: "t" });
      // The token reference cannot be opened in this pool: c is unusable, and says why
      await s.pool.refresh();
      const unusable = (await s.pool.states()).find((x) => x.name === "c");
      assert.equal(unusable?.state, "unusable");
      await assert.rejects(s.pool.ensure(spec("agent-rechner", { placement: { runners: ["c"] } })), (err: unknown) => err instanceof SandboxStranded && err.why === "not_allowed");
      // With its token c serves; a run's sandbox the agent now wants there moves, and leaves b
      s.env.RUNNER_TOKEN_C = c.token;
      await s.pool.refresh();
      const moved = await s.pool.ensure(spec("run-0193e9d4-0000-7000-8000-000000000202", { placement: { runners: ["c"] } }));
      assert.equal(moved.runner, "c");
      assert.equal((await s.store.placement(moved.id))?.runner, "c");
      assert.ok(c.fake.boxes.has(moved.id));
      for (let i = 0; i < 50 && b.fake.boxes.has(moved.id); i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(b.fake.boxes.has(moved.id), false, "auf b entfernt");
    } finally {
      await c.app.close();
    }
  } finally {
    await s.cleanup();
    await b.app.close();
  }
});

test("Die Platzierungen beendeter Läufe auf einem gelöschten Runner werden vergessen, die laufender und die der Agenten nicht", async () => {
  const [a, b] = await Promise.all([node("a"), node("b")]);
  b.fake.machine = { load1: 3, cpus: 4 };
  const s = await poolOf([{ n: a }, { n: b }]);
  try {
    const ended = "run-0193e9d4-0000-7000-8000-000000000301";
    const running = "run-0193e9d4-0000-7000-8000-000000000302";
    for (const id of [ended, running, "agent-rechner"]) assert.equal((await s.pool.ensure(spec(id))).runner, "a");
    const record = await s.store.get("a");
    assert.ok(await s.store.delete("a", record!.rev));
    await s.pool.refresh();
    assert.deepEqual((await s.pool.stranded()).map((p) => p.id).sort(), ["agent-rechner", ended, running]);
    const asked: string[][] = [];
    const forgotten = await s.pool.forgetEndedOnGone(async (runs) => {
      asked.push([...runs].sort());
      return new Set([ended.slice(4)]);
    });
    assert.deepEqual(asked, [[ended.slice(4), running.slice(4)].sort()], "nur Läufe, nie die Sandbox eines Agenten");
    assert.deepEqual(forgotten, [ended]);
    assert.deepEqual((await s.pool.stranded()).map((p) => p.id).sort(), ["agent-rechner", running]);
    // Once the other run ended its placement goes too; the agent's waits for a human's reset
    assert.deepEqual(await s.pool.forgetEndedOnGone(async () => new Set([running.slice(4)])), [running]);
    assert.deepEqual(await s.pool.forgetEndedOnGone(async () => new Set()), []);
  } finally {
    await s.cleanup();
    await Promise.all([a.app.close(), b.app.close()]);
  }
});

test("Eine Sandbox von vor den Runnern liegt auf dem impliziten Runner und wird dort gefunden; die Liste nennt Runner, die nicht antworten", async () => {
  const [d, b] = await Promise.all([node("d"), node("b")]);
  // From before the runners: the agent's sandbox on the runner of RUNNER_URL, no placement anywhere
  await d.fake.ensure(spec("agent-alt"));
  d.fake.machine = { load1: 4, cpus: 4 };
  const s = await poolOf([{ n: b }], { implicit: d });
  try {
    assert.equal((await s.pool.ensure(spec("agent-alt"))).runner, "default", "gefunden, wo sie liegt, obwohl b weniger zu tun hat");
    assert.equal((await s.store.placement("agent-alt"))?.runner, "default");
    // The implicit runner's token opens the tunnel too
    assert.deepEqual(s.pool.tunnelRunners().map((r) => r.name), ["default", "b"]);
    assert.equal(s.pool.kind, "runner");
    // b does not answer: the list says so and has the rest
    await b.app.close();
    const survey = await s.pool.survey();
    assert.deepEqual(survey.sandboxes.map((x) => `${x.runner}:${x.id}`), ["default:agent-alt"]);
    assert.deepEqual(survey.missing, ["b"]);
  } finally {
    await s.cleanup();
    await d.app.close();
  }
});

// ---------- A run's sandbox on runners (escalation and a lost command) ----------

const toolTurn = (id: string, name: string, args: Record<string, unknown>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name, args }],
  content: [{ type: "tool_use", id, name: name.replace(/\./g, "__"), input: args }],
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

test("Ein Lauf eskaliert, wenn die Sandbox seines Agenten gestrandet ist oder ein Befehl mit Netz mit seinem Runner verloren geht; ohne Netz liest das Modell nur den Fehler", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-pool-"));
  const [heim, wolke] = await Promise.all([node("heim"), node("wolke")]);
  const s = await poolOf([{ n: heim }, { n: wolke }]);
  const ts = await makeTestStore();
  try {
    const db = (ts.store as MongoStateStore).connection().db;
    const artifacts = new ArtifactStore(db);
    await artifacts.init();
    const tools = new ToolRegistry();
    registerNotifyTools(tools);
    registerSandboxTools(tools, join(dir, "ablage"));
    const mail = new FakeMailAdapter(join(dir, "mailbox"));
    let mailNo = 300;
    const run = async (agent: Record<string, unknown>, answers: ModelTurn[]) => {
      const msg = { ...structuredClone(DEMO.find((x) => x.id === "m-001")!), id: `m-${++mailNo}` };
      await mail.seed(msg);
      let n = 0;
      const deps: RunnerDeps = {
        mail,
        store: ts.store,
        ablageRoot: join(dir, "ablage"),
        model: "test-model",
        log: () => {},
        callModel: async () => answers[Math.min(n++, answers.length - 1)]!,
        sandbox: { provider: () => s.pool, reason: () => null, caps: { maxCpus: 2, maxMemoryBytes: 4 * 1024 ** 3 }, skillFiles: async () => [], artifacts },
      };
      const job = jobFromAgent({ description: "Rechnet", tools: ["sandbox.exec"], triggers: [{ id: "t", source: "demo-postfach", match: {}, task: "Rechne." }], ...agent });
      const res = await new Runner(deps, tools).processMail(job, msg);
      const events = await ts.store.eventsByRun(res.runId!);
      // What each call answered the model, as it read it
      const results = events
        .filter((e) => e.type === "tool.result")
        .map((e) => {
          const d = e.data as { ok: boolean; content?: string };
          return JSON.parse(d.content ?? "{}") as { ok: boolean; error?: string; uncertain?: boolean; need_human?: boolean };
        });
      return { res, events, results };
    };
    const exec = [toolTurn("tu_1", "sandbox.exec", { command: "echo 42" }), endTurn("Fertig.")];

    // The agent pinned to heim: its sandbox lives there
    const first = await run({ name: "rechner", sandbox: { runners: ["heim"] } }, exec);
    assert.equal(first.results[0]?.ok, true, JSON.stringify(first.results));
    assert.ok(heim.fake.boxes.has("agent-rechner"));
    // The agent now allows only wolke: its home stays on heim, the run escalates and names the reset
    const stranded = await run({ name: "rechner", sandbox: { runners: ["wolke"] } }, exec);
    assert.equal(stranded.results[0]?.need_human, true);
    assert.match(stranded.results[0]?.error ?? "", /liegt auf dem Runner „heim“, den der Agent nicht mehr zulässt.*sandboxes\.reset/);
    assert.equal(stranded.res.status, "escalated");
    assert.ok(stranded.events.some((e) => e.type === "run.escalation"));
    assert.equal(wolke.fake.boxes.size, 0, "nichts zieht von selbst um");
    // After a human's reset it begins anew on wolke
    await s.pool.reset("agent-rechner");
    const fresh = await run({ name: "rechner", sandbox: { runners: ["wolke"] } }, exec);
    assert.equal(fresh.results[0]?.ok, true);
    assert.ok(wolke.fake.boxes.has("agent-rechner"));
    assert.equal(heim.fake.boxes.has("agent-rechner"), false);

    // A command with the public network whose runner goes away while it runs, before it printed anything: unclear
    // what it did outside, never again
    let started: () => void = () => undefined;
    const hang = (): Promise<{ exit_code: number }> => {
      started();
      return new Promise(() => undefined);
    };
    const running = new Promise<void>((resolve) => (started = resolve));
    wolke.fake.handler = hang;
    const lostPublic = run({ name: "sender", policy: { network: "public" }, sandbox: { runners: ["wolke"] } }, exec);
    await running;
    wolke.fake.handler = () => ({ exit_code: 0 });
    // The runner answered at once (its headers): the core knows it took the command
    await new Promise((r) => setTimeout(r, 300));
    wolke.app.server.closeAllConnections();
    const lost = await lostPublic;
    assert.equal(lost.results[0]?.uncertain, true, JSON.stringify(lost.results));
    assert.equal(lost.results[0]?.need_human, true);
    assert.match(lost.results[0]?.error ?? "", /unklar/);
    assert.equal(lost.res.status, "escalated");
    // Without a network the same loss is only an error the model reads: it may run the command again
    const runningQuiet = new Promise<void>((resolve) => (started = resolve));
    heim.fake.handler = hang;
    const lostQuiet = run({ name: "stiller", sandbox: { runners: ["heim"] } }, exec);
    await runningQuiet;
    heim.fake.handler = () => ({ exit_code: 0 });
    await new Promise((r) => setTimeout(r, 300));
    heim.app.server.closeAllConnections();
    const quiet = await lostQuiet;
    assert.equal(quiet.results[0]?.ok, false);
    assert.equal(quiet.results[0]?.need_human, undefined);
    assert.equal(quiet.results[0]?.uncertain, undefined);
    assert.notEqual(quiet.res.status, "escalated");
    // The provider says what it was: lost, not unreachable
    assert.ok(new SandboxLost("x") instanceof SandboxUnavailable);
  } finally {
    await ts.cleanup();
    await s.cleanup();
    await Promise.all([heim.app.close(), wolke.app.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});
