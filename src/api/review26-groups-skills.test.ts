// A skill bundle belongs to the whole tenant, the agents using it do not.
// skills.list, skills.get and skills.validate show a token limited to groups
// the agents of its groups and only a count of the others, so a guessed
// allowed-tools in skills.validate does not tell which tools an agent of
// another group lacks.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { withTenants, type TenantWorld } from "../testing/tenants.js";

const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") };
const NORD_AGENT = "nordonly-agent";
const SUED_AGENT = "sued-agent";
const SKILL_MD = (tools: string): string => `---\nname: geteilt-skill\ndescription: Rechnungen prüfen\nallowed-tools: ${tools}\n---\n# Rechnungen\n`;

async function ok(w: TenantWorld, token: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await w.call(token, method, url, body);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}

test("Gruppen: skills.list, skills.get und skills.validate nennen nur Agenten der eigenen Gruppen", () =>
  withTenants(
    ["alpha"],
    async (w) => {
      const start = w.tenants["alpha"]!.start;
      await ok(w, start, "POST", "/api/groups", { id: "nord", name: "Nord" });
      await ok(w, start, "POST", "/api/groups", { id: "sued", name: "Süd" });
      await ok(w, start, "POST", "/api/skills", { files: { "SKILL.md": SKILL_MD("notify.log") } });
      const agent = (name: string, tools: string[]) => ({ name, description: name, tools, skills: ["geteilt-skill"], sandbox: { runners: ["default"] }, triggers: [] });
      await ok(w, start, "POST", "/api/agents", { agent: agent(NORD_AGENT, ["notify.log", "memory.read"]), group: "nord" });
      await ok(w, start, "POST", "/api/agents", { agent: agent(SUED_AGENT, ["notify.log", "notify.escalate", "memory.read"]), group: "sued" });
      const sued = String((await ok(w, start, "POST", "/api/tokens", { name: "sued-token", rights: "full", groups: ["sued"] }))["token"]);

      const list = await ok(w, sued, "GET", "/api/skills");
      const row = (list["skills"] as Array<Record<string, unknown>>).find((s) => s["name"] === "geteilt-skill");
      assert.deepEqual(row?.["used_by"], [SUED_AGENT]);
      assert.equal(row?.["other_groups"], 1);
      const got = await ok(w, sued, "GET", "/api/skills/geteilt-skill");
      assert.deepEqual(got["used_by"], [SUED_AGENT]);
      assert.equal(got["other_groups"], 1);
      assert.deepEqual((got["narrowing"] as { agents: Array<{ agent: string }> }).agents.map((a) => a.agent), [SUED_AGENT]);
      // A guess at allowed-tools: what nord's agent lacks or has stays unsaid
      const guess = await ok(w, sued, "POST", "/api/skills/validate", { files: { "SKILL.md": SKILL_MD("notify.log notify.escalate memory.read mail.forward") } });
      const narrowing = guess["narrowing"] as { agents: Array<{ agent: string; missing: string[] }>; other_groups?: number };
      assert.deepEqual(narrowing.agents.map((a) => a.agent), [SUED_AGENT]);
      assert.equal(narrowing.other_groups, 1);
      // What sued's own agent lacks it does learn
      assert.deepEqual(narrowing.agents[0]!.missing, ["mail.forward"]);
      const words = JSON.stringify([list, got, guess]);
      assert.equal(words.includes(NORD_AGENT), false, words);
      // A guess only nord's agent fails answers sued as one nord's agent passes: valid, every check ok
      const fails = await ok(w, sued, "POST", "/api/skills/validate", { files: { "SKILL.md": SKILL_MD("notify.log notify.escalate") } });
      const passes = await ok(w, sued, "POST", "/api/skills/validate", { files: { "SKILL.md": SKILL_MD("notify.log memory.read") } });
      assert.deepEqual([fails["valid"], fails["checks"], fails["issues"]], [passes["valid"], passes["checks"], passes["issues"]]);
      assert.equal(fails["valid"], true);

      // The start token sees every agent and the issue that names nord's
      const all = await ok(w, start, "POST", "/api/skills/validate", { files: { "SKILL.md": SKILL_MD("notify.log notify.escalate") } });
      assert.deepEqual((all["narrowing"] as { agents: Array<{ agent: string }> }).agents.map((x) => x.agent).sort(), [NORD_AGENT, SUED_AGENT].sort());
      assert.equal(all["valid"], false);
      assert.ok(JSON.stringify(all["issues"]).includes(NORD_AGENT));
      assert.equal((all["narrowing"] as { other_groups?: number }).other_groups, undefined);
    },
    ENV,
  ));
