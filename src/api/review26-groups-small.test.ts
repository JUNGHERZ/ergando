// Small things between groups: a token limited to groups sees only what lies
// in its groups, in the scheduler's state in the answers of agents.run,
// /api/run and system.stats (the agent and the sources of a pass), in the
// previews of vaults.archive and credentials.archive (the sources that use the
// vault) and in memory.stores (the agents that bind the store).

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { SchedulerStatus } from "../engine/scheduler.js";
import { withTenants, type TenantWorld } from "../testing/tenants.js";

const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") };

async function ok(w: TenantWorld, token: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await w.call(token, method, url, body);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

test("Gruppen: Planer, Vorschauen und Bindungen nennen nichts aus anderen Gruppen", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const start = w.tenants["alpha"]!.start;
      await ok(w, start, "POST", "/api/groups", { id: "nord", name: "Nord" });
      await ok(w, start, "POST", "/api/groups", { id: "sued", name: "Süd" });
      const sued = String((await ok(w, start, "POST", "/api/tokens", { name: "sued-token", rights: "full", groups: ["sued"] }))["token"]);
      const agent = (name: string, memory: Array<{ store: string; access: "read" | "write" }> = []) => ({
        name,
        description: name,
        tools: ["notify.log", "memory.read"],
        memory,
        sandbox: { runners: ["default"] },
        triggers: [{ id: "hand", source: "hand", enabled: true }],
      });
      await ok(w, start, "POST", "/api/sources", { source: { name: "hand", kind: "manual" }, group: "sued" });
      await ok(w, start, "POST", "/api/sources", { source: { name: "nord-hand", kind: "manual" }, group: "nord" });
      await ok(w, start, "PUT", "/api/memory/stores/geteilt-speicher", { description: "Nord", group: "nord" });
      await ok(w, start, "POST", "/api/agents", { agent: { ...agent("nordonly-agent", [{ store: "geteilt-speicher", access: "read" }]), triggers: [{ id: "hand", source: "nord-hand", enabled: true }] }, group: "nord" });
      await ok(w, start, "POST", "/api/agents", { agent: agent("sued-agent"), group: "sued" });

      // A pass for nord's agent is under way, collecting from nord's source
      const rt = await w.host.runtime("alpha");
      assert.ok(!("refused" in rt));
      const real = rt.scheduler.status.bind(rt.scheduler);
      rt.scheduler.status = (): SchedulerStatus => ({
        ...real(),
        running: true,
        currentJob: { id: "job-1", reason: "api", onlyAgent: "nordonly-agent", sources: ["nord-hand", "hand"], queuedAt: new Date().toISOString() },
      });
      const answers = [
        await ok(w, sued, "POST", "/api/run", { agent: "sued-agent" }),
        await ok(w, sued, "GET", "/api/stats"),
        await ok(w, sued, "POST", "/api/agents/sued-agent/run", {}),
      ];
      for (const a of answers) {
        const job = (a["scheduler"] as SchedulerStatus).currentJob;
        assert.ok(job, JSON.stringify(a));
        assert.equal(job.onlyAgent, undefined, JSON.stringify(a));
        assert.deepEqual(job.sources, ["hand"]);
      }
      // The start token sees the pass whole
      assert.equal(((await ok(w, start, "GET", "/api/stats"))["scheduler"] as SchedulerStatus).currentJob?.onlyAgent, "nordonly-agent");
      rt.scheduler.status = real;

      // A source of nord names a vault of sued (saved by the start token): sued's previews do not name it
      await ok(w, start, "POST", "/api/vaults", { name: "sued-tresor", group: "sued" });
      await ok(w, start, "PUT", "/api/credentials/sued-tresor/pw", { value: "geheim" });
      await ok(w, start, "POST", "/api/sources", {
        source: { name: "nord-postfach", kind: "imap", params: { host: "imap.example.com", user: "a@example.com", password: "${vault:sued-tresor/pw}" } },
        group: "nord",
      });
      const vaultPreview = await ok(w, sued, "DELETE", "/api/vaults/sued-tresor");
      const credPreview = await ok(w, sued, "DELETE", "/api/credentials/sued-tresor/pw");
      for (const p of [vaultPreview, credPreview]) assert.equal(JSON.stringify(p).includes("nord-postfach"), false, JSON.stringify(p));
      const startPreview = await ok(w, start, "DELETE", "/api/credentials/sued-tresor/pw");
      assert.ok(JSON.stringify(startPreview).includes("source:nord-postfach"));

      // A store of sued that an agent of nord still binds (data from before): memory.stores names only sued's agents
      const { db } = (rt.store as MongoStateStore).connection();
      await db.collection<{ _id: string }>("memory_stores").updateOne({ _id: "geteilt-speicher" }, { $set: { group: "sued" } });
      await w.host.runtime("alpha");
      const stores = (await ok(w, sued, "GET", "/api/memory/stores"))["stores"] as Array<{ name: string; bound_by: Array<{ agent: string }> }>;
      const row = stores.find((s) => s.name === "geteilt-speicher");
      assert.ok(row, JSON.stringify(stores));
      assert.deepEqual(row.bound_by, []);
      const all = (await ok(w, start, "GET", "/api/memory/stores"))["stores"] as Array<{ name: string; bound_by: Array<{ agent: string }> }>;
      assert.deepEqual(all.find((s) => s.name === "geteilt-speicher")?.bound_by.map((b) => b.agent), ["nordonly-agent"]);
    },
    ENV,
  ));
