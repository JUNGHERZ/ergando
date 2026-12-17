// Deleting a tenant while several core processes serve it.
// The tenant's document stays as a tombstone that holds the id: every process
// that sees it seals the tenant's view of the database, ends its runtime and
// removes its data once more, then marks itself on it; the last step (once
// every process alive did so and the sandboxes are removed) removes what was
// written late, takes the tenant out of the runners' lists and frees the id.
// Were the id freed at once by the first process, a second one would write on
// until its next look, and a new tenant of the same id would see those runs.

import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Host } from "./host.js";
import { scopedDb } from "../core/tenant-db.js";
import { ADMIN, withTenants } from "../testing/tenants.js";
import type { SandboxInfo, SandboxProvider } from "../sandbox/types.js";

function runner(name: string, tenants: string[]): Record<string, unknown> {
  const now = new Date().toISOString();
  return { _id: name, name, url: "https://runner.example", token: "${env:RUNNER_X}", enabled: true, attributes: {}, tenants, created_at: now, created_by: "Admin-Token", updated_at: now, updated_by: "Admin-Token", rev: 1 };
}

test("Mandanten löschen: ein zweiter Prozess hinterlässt nichts, die ID bleibt bis dahin belegt", () =>
  withTenants(["acme", "beta"], async (w) => {
    const db = w.host.installation.db;
    // A second core process on the same database, alive in the registry of processes (as a daemon is)
    const second = await Host.open(w.host.config, () => {}, { sandboxes: { provider: null, reason: null }, noRefresh: true });
    try {
      await second.main.cluster!.start();
      const rtB = await second.runtime("acme");
      assert.ok(!("refused" in rtB));
      await rtB.store.createRun({ runId: "old-run-1", skill: "geheim/t", agent: "geheim", itemId: "item-1", mode: "agent" });
      await rtB.store.claimRun("old-run-1", "worker-b");
      // A request under way in the first process holds its runtime of acme
      const rtA = await w.host.runtime("acme");
      assert.ok(!("refused" in rtA));
      await db.collection("runners").insertMany([runner("nur-acme", ["acme"]), runner("geteilt", ["acme", "beta"])] as never[]);

      const preview = await w.call(ADMIN, "DELETE", "/api/tenants/acme");
      assert.equal(preview.status, 200, JSON.stringify(preview.json));
      const done = await w.call(ADMIN, "DELETE", "/api/tenants/acme", { confirm_token: preview.json["confirm_token"] });
      assert.equal(done.status, 200, JSON.stringify(done.json));
      // The second process has not let go yet: the deletion runs, the id is held
      assert.equal(done.json["deleted"], false, JSON.stringify(done.json));
      assert.equal(done.json["state"], "deleting");
      assert.match(String(done.json["hint"]), /core process/);
      const shown = await w.call(ADMIN, "GET", "/api/tenants/acme");
      assert.equal(shown.status, 200);
      assert.equal(shown.json["state"], "deleting");
      assert.equal((shown.json["deletion"] as { cores_done: number }).cores_done, 1);
      const again = await w.call(ADMIN, "POST", "/api/tenants", { id: "acme", name: "Andere Firma" });
      assert.equal(again.status, 409, JSON.stringify(again.json));
      assert.match(String(again.json["error"]), /being deleted/);
      assert.equal((await w.call(ADMIN, "DELETE", "/api/tenants/acme")).status, 409, "deleted once");
      // In the first process its view is closed: what the request under way writes now fails
      await assert.rejects(rtA.store.createRun({ runId: "late-a", skill: "geheim/t", agent: "geheim", itemId: "item-a", mode: "agent" }), /nimmt nichts mehr an/);
      assert.equal(await db.collection("runs").countDocuments({ tenant: "acme" }), 0);

      // The second process's pass, under way while the first deletes, writes on until it looks
      await rtB.store.createRun({ runId: "old-run-2", skill: "geheim/t", agent: "geheim", itemId: "item-2", mode: "agent" });
      assert.equal(await db.collection("runs").countDocuments({ tenant: "acme" }), 1);
      await (second as unknown as { look(): Promise<void> }).look();
      // It let go (its view closed too) and, as the last one, did the last step
      await assert.rejects(rtB.store.createRun({ runId: "late-b", skill: "geheim/t", agent: "geheim", itemId: "item-3", mode: "agent" }), /nimmt nichts mehr an/);
      for (const name of ["runs", "events", "inbox"]) assert.equal(await db.collection(name).countDocuments({ tenant: "acme" }), 0, name);
      assert.equal((await w.call(ADMIN, "GET", "/api/tenants/acme")).status, 404);
      // The runners forgot it: acme is in no list, and one kept to acme alone is switched off rather than passing to another tenant
      const alone = await db.collection("runners").findOne({ _id: "nur-acme" as never });
      assert.deepEqual(alone?.["tenants"], []);
      assert.equal(alone?.["enabled"], false);
      assert.equal(alone?.["rev"], 2);
      assert.deepEqual((await db.collection("runners").findOne({ _id: "geteilt" as never }))?.["tenants"], ["beta"]);

      // A file a request wrote late into its folder goes before a new tenant of the id has one
      mkdirSync(join(w.dir, "tenants", "acme"), { recursive: true });
      writeFileSync(join(w.dir, "tenants", "acme", "spaet.txt"), "vertraulich");
      const fresh = await w.call(ADMIN, "POST", "/api/tenants", { id: "acme", name: "Andere Firma" });
      assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
      assert.equal(existsSync(join(w.dir, "tenants", "acme", "spaet.txt")), false);
      const runs = await w.call(String(fresh.json["start_token"]), "GET", "/api/runs");
      assert.equal(runs.status, 200);
      assert.doesNotMatch(JSON.stringify(runs.json), /old-run-|late-/);
      // beta never noticed
      assert.equal((await w.call(w.tenants["beta"]!.start, "GET", "/api/agents")).status, 200);
    } finally {
      await second.close();
    }
  }));

/** A runner that can be switched unreachable: its sandboxes in a map */
function fakeRunner(ids: string[]): { provider: SandboxProvider; reachable: { now: boolean }; sandboxes: Map<string, SandboxInfo> } {
  const reachable = { now: false };
  const sandboxes = new Map<string, SandboxInfo>(
    ids.map((id) => [id, { id, agent: "x", scope: "agent", state: "running", image: "i", cpus: 1, memory_bytes: 1, pids: 1, network: "none", idle_stop_ms: 1, created_at: new Date().toISOString(), active: 0 } as SandboxInfo]),
  );
  const down = (): never => {
    throw new Error("Runner nicht erreichbar (ECONNREFUSED)");
  };
  const provider = new Proxy(
    {
      kind: "local",
      list: async () => (reachable.now ? [...sandboxes.values()] : down()),
      remove: async (id: string) => (reachable.now ? sandboxes.delete(id) : down()),
      status: async (id: string) => (reachable.now ? (sandboxes.get(id) ?? null) : down()),
      health: async () => ({ ok: reachable.now }),
      prepare: () => undefined,
      close: async () => undefined,
    } as Record<string, unknown>,
    { get: (target, prop) => (prop in target ? target[prop as string] : async () => down()) },
  ) as unknown as SandboxProvider;
  return { provider, reachable, sandboxes };
}

async function placeSandbox(host: Host, tenant: string, id: string): Promise<void> {
  await scopedDb(host.installation.db, tenant)
    .collection("sandbox_placements")
    .insertOne({ _id: id as never, runner: "default", agent: "x", scope: "agent", at: new Date().toISOString() });
}

test("Mandanten löschen: Sandboxen auf einem Runner, der nicht erreichbar ist, halten die ID, bis er wieder da ist", async () => {
  const fake = fakeRunner(["acme.agent-x", "acme.run-1", "beta.agent-y"]);
  await withTenants(
    ["acme", "beta"],
    async (w) => {
      await placeSandbox(w.host, "acme", "agent-x");
      const preview = await w.call(ADMIN, "DELETE", "/api/tenants/acme");
      const done = await w.call(ADMIN, "DELETE", "/api/tenants/acme", { confirm_token: preview.json["confirm_token"] });
      assert.equal(done.json["deleted"], false, JSON.stringify(done.json));
      const shown = await w.host.get("acme");
      assert.equal(shown?.state, "deleting");
      assert.equal(shown?.deletion?.sandboxes_left.length, 1);
      assert.equal(shown?.deletion?.sandboxes_left[0]?.runner, "default");
      assert.deepEqual(shown?.deletion?.sandboxes_left[0]?.sandboxes, ["acme.agent-x"]);
      assert.match(shown?.deletion?.sandboxes_left[0]?.error ?? "", /nicht erreichbar/);
      // Its documents went all the same
      assert.equal(await w.host.installation.db.collection("sandbox_placements").countDocuments({ tenant: "acme" }), 0);
      // Back again: the next look removes every sandbox of acme there (also one without a placement) and frees the id
      fake.reachable.now = true;
      await (w.host as unknown as { look(): Promise<void> }).look();
      assert.deepEqual([...fake.sandboxes.keys()], ["beta.agent-y"]);
      assert.equal(await w.host.get("acme"), null);
      assert.equal((await w.call(ADMIN, "GET", "/api/tenants")).json["left_sandboxes"], undefined);
    },
    {},
    { sandboxes: { provider: fake.provider, reason: null }, deletion: { retryMs: 0 } },
  );
});

test("Mandanten löschen: nach der Frist ist die ID frei, die übrigen Sandboxen nennen Log und tenants.get", async () => {
  const fake = fakeRunner(["acme.agent-x", "beta.agent-y"]);
  const lines: string[] = [];
  await withTenants(
    ["acme", "beta"],
    async (w) => {
      await placeSandbox(w.host, "acme", "agent-x");
      const preview = await w.call(ADMIN, "DELETE", "/api/tenants/acme");
      const done = await w.call(ADMIN, "DELETE", "/api/tenants/acme", { confirm_token: preview.json["confirm_token"] });
      assert.equal(done.json["deleted"], true, JSON.stringify(done.json));
      assert.ok(lines.some((l) => /von Hand zu entfernen: acme\.agent-x/.test(l)), lines.join("\n"));
      const list = await w.call(ADMIN, "GET", "/api/tenants");
      const left = list.json["left_sandboxes"] as Array<{ tenant: string; runners: Array<{ runner: string; sandboxes: string[] }> }>;
      assert.equal(left[0]?.tenant, "acme");
      assert.deepEqual(left[0]?.runners[0]?.sandboxes, ["acme.agent-x"]);
      // A new tenant of the id hears of them when it is made, and tenants.get names them
      const fresh = await w.call(ADMIN, "POST", "/api/tenants", { id: "acme", name: "Andere Firma" });
      assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
      assert.match(String(fresh.json["hint"]), /left sandboxes/);
      const got = await w.call(ADMIN, "GET", "/api/tenants/acme");
      assert.deepEqual((got.json["left_sandboxes"] as Array<{ sandboxes: string[] }>)[0]?.sandboxes, ["acme.agent-x"]);
      assert.ok(fake.sandboxes.has("beta.agent-y"));
    },
    {},
    { sandboxes: { provider: fake.provider, reason: null }, deletion: { waitMs: 0 }, log: (line) => lines.push(line) },
  );
});
