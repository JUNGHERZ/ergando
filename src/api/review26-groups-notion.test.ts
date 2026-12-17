// A Notion target names a source by its name. A source an agent names in
// policy.notion_targets is not deleted (409 in_use), and a run keeps only the
// targets of its agent's group: otherwise a source made later under the freed
// name, in another group with that group's Notion token, would become the
// target of the first group's agent.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { narrowToGroup } from "../engine/group-narrow.js";
import type { EffectiveTrigger } from "../registry/narrow.js";
import { withTenants, type TenantWorld } from "../testing/tenants.js";

const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") };

async function ok(w: TenantWorld, token: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await w.call(token, method, url, body);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

test("Gruppen: eine Quelle, die ein Agent als Notion-Ziel nennt, lässt sich nicht löschen", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const start = w.tenants["alpha"]!.start;
      await ok(w, start, "POST", "/api/groups", { id: "nord", name: "Nord" });
      await ok(w, start, "POST", "/api/vaults", { name: "nord-tresor", group: "nord" });
      await ok(w, start, "PUT", "/api/credentials/nord-tresor/notion", { value: "secret_nord" });
      const notion = (name: string) => ({ name, kind: "notion", params: { token: "${vault:nord-tresor/notion}", database: "0123456789abcdef0123456789abcdef" } });
      await ok(w, start, "POST", "/api/sources", { source: notion("nord-notion"), group: "nord" });
      await ok(w, start, "POST", "/api/sources", { source: notion("nord-ablage"), group: "nord" });
      await ok(w, start, "POST", "/api/sources", { source: { name: "nord-hand", kind: "manual" }, group: "nord" });
      await ok(w, start, "POST", "/api/agents", {
        agent: {
          name: "nord-agent",
          description: "Nord",
          tools: ["notify.log", "notion.query"],
          policy: { notion_targets: ["item", "nord-notion", "nord-ablage"] },
          sandbox: { runners: ["default"] },
          triggers: [{ id: "hand", source: "nord-hand", enabled: true, policy: { notion_targets: ["nord-ablage"] } }],
        },
        group: "nord",
      });
      for (const name of ["nord-notion", "nord-ablage"]) {
        const preview = await ok(w, start, "DELETE", `/api/sources/${name}`);
        const res = await w.call(start, "DELETE", `/api/sources/${name}?confirm_token=${encodeURIComponent(String(preview["confirm_token"]))}`);
        assert.equal(res.status, 409, `${name}: ${JSON.stringify(res.json)}`);
        assert.deepEqual(res.json["used_by"], ["nord-agent"]);
      }
      // Once no agent names it, it goes
      await ok(w, start, "PUT", "/api/agents/nord-agent", {
        agent: { name: "nord-agent", description: "Nord", tools: ["notify.log"], sandbox: { runners: ["default"] }, triggers: [{ id: "hand", source: "nord-hand", enabled: true }] },
      });
      const preview = await ok(w, start, "DELETE", "/api/sources/nord-notion");
      const gone = await ok(w, start, "DELETE", `/api/sources/nord-notion?confirm_token=${encodeURIComponent(String(preview["confirm_token"]))}`);
      assert.equal(gone["deleted"], true);
    },
    ENV,
  ));

test("Gruppen: ein Lauf behält nur die Notion-Ziele der Gruppe seines Agenten", async () => {
  const groups: Record<string, string> = { "agents:nord-agent": "nord", "sources:nord-notion": "nord", "sources:sued-notion": "sued" };
  const effective = {
    tools: ["notion.query"],
    policy: { memory: [], vaults: [], delegate_to: [], notion_targets: ["item", "nord-notion", "sued-notion", "fehlt"] },
  } as unknown as EffectiveTrigger;
  const res = await narrowToGroup("nord-agent", effective, async (kind, name) => groups[`${kind}:${name}`] ?? null);
  assert.deepEqual(res.effective.policy.notion_targets, ["item", "nord-notion", "fehlt"]);
  assert.deepEqual(res.dropped, ["sources:sued-notion"]);
});
