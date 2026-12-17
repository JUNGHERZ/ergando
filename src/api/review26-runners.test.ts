// Runners as data, between tenants and groups: a runner whose token is
// ${env:ERGANDO_ADMIN_TOKEN} never gets the admin token; runners.delete waits
// while an agent of any tenant names the runner, and says how many of other
// tenants without naming them; runners.get and runners.list show a token
// limited to groups only the agents and sandboxes of its groups; a runner
// added as data serves the default tenant unless it names tenants, every
// tenant only with "*", while the implicit runner serves every tenant until
// runners.update names some.

import { strict as assert } from "node:assert";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { withTenants } from "../testing/tenants.js";
import { runnerNode } from "../testing/runner-node.js";
import type { SandboxSpec } from "../sandbox/types.js";

type Json = Record<string, unknown>;

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: Json, token = TOKEN) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "en" }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>(), text: res.body };
}

async function ok(app: FastifyInstance, method: "POST" | "PUT", url: string, body: Json, token = TOKEN): Promise<Json> {
  const res = await call(app, method, url, body, token);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${res.text}`);
  return res.json;
}

const spec = (id: string, agent: string): SandboxSpec => ({ id, agent, scope: "agent", cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "none", idle_stop_ms: 600_000 });

const rowsOf = (json: Json): Json[] => (json["runners"] as Json[] | undefined) ?? [];
const names = (json: Json): string[] => rowsOf(json).map((r) => String(r["name"]));

test("Ein Runner mit ${env:ERGANDO_ADMIN_TOKEN} als Token schickt das Admin-Token nie an seine Adresse (wie API_TOKEN)", async () => {
  const seen: string[] = [];
  // Where someone with full rights in the default tenant points the runner: any host; here a private one over http
  const sink = createHttpServer((req, res) => {
    seen.push(String(req.headers.authorization ?? ""));
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { kind: "unauthorized", message: "no" } }));
  });
  await new Promise<void>((r) => sink.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;
  const ADMIN = `adm-${randomBytes(24).toString("hex")}`;
  try {
    await withServer(
      async (_rt, app) => {
        // Ergando's own secrets are refused as a runner's token: API_TOKEN never goes out
        assert.equal((await call(app, "POST", "/api/runners", { name: "start", url, token: "${env:API_TOKEN}" })).status, 200);
        const own = await call(app, "POST", "/api/runners/start/test");
        assert.equal(own.json.ok, false);
        // The admin token is one of Ergando's own secrets as well
        const created = await call(app, "POST", "/api/runners", { name: "admin", url, token: "${env:ERGANDO_ADMIN_TOKEN}" });
        assert.equal(created.status, 200, created.text);
        const tested = await call(app, "POST", "/api/runners/admin/test");
        assert.deepEqual(
          seen.filter((h) => h.includes(TOKEN) || h.includes(ADMIN)).map((h) => h.replace(ADMIN, "<ERGANDO_ADMIN_TOKEN>")),
          [],
          "ein eigenes Geheimnis Ergandos ging als Bearer an die Adresse des Runners",
        );
        // Refused before any look: the runner is unusable and says why
        assert.equal(tested.json.ok, false);
        assert.equal((tested.json.runner as Json).state, "unusable", tested.text);
        assert.match(String((tested.json.runner as Json).detail), /ERGANDO_ADMIN_TOKEN/);
      },
      { ERGANDO_ADMIN_TOKEN: ADMIN },
    );
  } finally {
    sink.closeAllConnections();
    await new Promise<void>((r) => sink.close(() => r()));
  }
});

test("runners.delete wartet, solange ein Agent irgendeines Mandanten den Runner nennt, und zählt die anderer Mandanten, ohne sie zu nennen", async () => {
  const node = await runnerNode("gemeinsam");
  process.env.R26_RUNNER_TOKEN_GEMEINSAM = node.token;
  try {
    await withTenants(["acme"], async (w) => {
      const acme = w.tenants.acme!.start;
      const created = await w.call(TOKEN, "POST", "/api/runners", { name: "gemeinsam", url: node.url, token: "${env:R26_RUNNER_TOKEN_GEMEINSAM}", tenants: ["default", "acme"] });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      // acme sees the runner (it serves acme) and lets its agent's sandbox run only there
      const seen = await w.call(acme, "GET", "/api/runners");
      assert.ok(names(seen.json).includes("gemeinsam"), JSON.stringify(seen.json));
      assert.equal((await w.call(acme, "POST", "/api/sources", { source: { name: "demo-postfach", kind: "manual" } })).status, 200);
      const agent = await w.call(acme, "POST", "/api/agents", {
        agent: { name: "geheimprojekt", description: "Rechnet", tools: ["sandbox.exec", "notify.log"], sandbox: { runners: ["gemeinsam"] }, triggers: [{ id: "t", source: "demo-postfach", match: {}, task: "Rechne." }] },
      });
      assert.equal(agent.status, 200, JSON.stringify(agent.json));
      // The default tenant deletes the runner: no agent may name it
      const preview = await w.call(TOKEN, "DELETE", "/api/runners/gemeinsam");
      assert.equal(preview.status, 409, `in_use erwartet, kam ${preview.status}: ${JSON.stringify(preview.json).slice(0, 400)}`);
      assert.equal(preview.json["code"], "in_use");
      assert.equal(preview.json["other_tenant_agents"], 1, JSON.stringify(preview.json));
      assert.deepEqual(preview.json["used_by"], []);
      assert.ok(!JSON.stringify(preview.json).includes("geheimprojekt"), `der Name eines Agenten eines anderen Mandanten: ${JSON.stringify(preview.json)}`);
      // Kept to the default tenant, the runner no longer serves acme; acme's agent still names it: still in use
      assert.equal((await w.call(TOKEN, "PUT", "/api/runners/gemeinsam", { tenants: ["default"] })).status, 200);
      assert.equal((await w.call(TOKEN, "DELETE", "/api/runners/gemeinsam")).status, 409);
      // A trigger of acme that names it holds it as well
      const triggerOnly = await w.call(acme, "PUT", "/api/agents/geheimprojekt", {
        agent: { name: "geheimprojekt", description: "Rechnet", tools: ["sandbox.exec", "notify.log"], triggers: [{ id: "t", source: "demo-postfach", match: {}, task: "Rechne.", sandbox: { runners: ["gemeinsam"] } }] },
      });
      assert.equal(triggerOnly.status, 200, JSON.stringify(triggerOnly.json));
      const again = await w.call(TOKEN, "DELETE", "/api/runners/gemeinsam");
      assert.deepEqual([again.status, again.json["other_tenant_agents"]], [409, 1], JSON.stringify(again.json));
      // Named by nobody: the preview, then the delete
      const free = await w.call(acme, "PUT", "/api/agents/geheimprojekt", {
        agent: { name: "geheimprojekt", description: "Rechnet", tools: ["sandbox.exec", "notify.log"], triggers: [{ id: "t", source: "demo-postfach", match: {}, task: "Rechne." }] },
      });
      assert.equal(free.status, 200, JSON.stringify(free.json));
      const step = await w.call(TOKEN, "DELETE", "/api/runners/gemeinsam");
      assert.equal(step.status, 200, JSON.stringify(step.json));
      const done = await w.call(TOKEN, "DELETE", "/api/runners/gemeinsam", { confirm_token: step.json["confirm_token"] });
      assert.equal(done.json["done"], true, JSON.stringify(done.json));
    });
  } finally {
    delete process.env.R26_RUNNER_TOKEN_GEMEINSAM;
    await node.app.close();
  }
});

test("runners.get und runners.list nennen einem Token der Gruppe sued keine Agenten und Sandboxen der Gruppe nord, auch beim impliziten Runner default", async () => {
  const heim = await runnerNode("heim");
  try {
    await withServer(
      async (rt, app) => {
        rt.sandboxes = rt.runners!;
        await ok(app, "POST", "/api/groups", { id: "nord", name: "Nord" });
        await ok(app, "POST", "/api/groups", { id: "sued", name: "Süd" });
        await ok(app, "POST", "/api/sources", { source: { name: "nord-postfach", kind: "manual" }, group: "nord" });
        await ok(app, "POST", "/api/sources", { source: { name: "sued-postfach", kind: "manual" }, group: "sued" });
        await ok(app, "POST", "/api/runners", { name: "heim", url: heim.url, token: "${env:RUNNER_TOKEN_HEIM}" });
        await call(app, "POST", "/api/runners/heim/test");
        // Group nord's agent names the runner (and the implicit one); its sandbox is placed there. Group sued's agent too
        for (const [group, agent] of [
          ["nord", "nord-lohnbuchhaltung"],
          ["sued", "sued-rechner"],
        ] as const) {
          const runners = group === "nord" ? ["heim", "default"] : ["heim"];
          await ok(app, "POST", "/api/agents", {
            agent: { name: agent, description: group, tools: ["sandbox.exec", "notify.log"], sandbox: { runners }, triggers: [{ id: "lohn", source: `${group}-postfach`, match: {}, sandbox: { runners: ["heim"] } }] },
            group,
          });
          assert.equal((await rt.runners!.ensure(spec(`agent-${agent}`, agent))).runner, "heim");
        }
        const sued = String((await ok(app, "POST", "/api/tokens", { name: "sued", groups: ["sued"] }))["token"]);
        // The agent is unknown to the token of group sued …
        assert.equal((await call(app, "GET", "/api/agents/nord-lohnbuchhaltung", undefined, sued)).status, 404);
        // … and so it is on the runner's page and in the list: only group sued's agent and sandbox
        const got = await call(app, "GET", "/api/runners/heim", undefined, sued);
        assert.equal(got.status, 200, got.text);
        assert.equal((got.json["runner"] as Json)["url"], undefined, "read-only row for a token limited to groups");
        assert.deepEqual(
          { used_by: got.json["used_by"], placements: (got.json["placements"] as Json[]).map((p) => p["agent"]), sandboxes: (got.json["runner"] as Json)["sandboxes"] },
          { used_by: [{ agent: "sued-rechner", triggers: ["lohn"] }], placements: ["sued-rechner"], sandboxes: 1 },
          `runners.get shows group nord's things to group sued: ${got.text}`,
        );
        assert.ok(!got.text.includes("nord-lohnbuchhaltung"), got.text);
        const listed = await call(app, "GET", "/api/runners", undefined, sued);
        assert.equal(rowsOf(listed.json).find((r) => r["name"] === "heim")?.["sandboxes"], 1, listed.text);
        // The implicit runner, named by nord's agent only
        const implicit = await call(app, "GET", "/api/runners/default", undefined, sued);
        assert.equal(implicit.status, 200, implicit.text);
        assert.deepEqual(implicit.json["used_by"], [], implicit.text);
        assert.ok(!implicit.text.includes("nord-lohnbuchhaltung"), implicit.text);
        // The start token sees both
        const all = await call(app, "GET", "/api/runners/heim");
        assert.deepEqual(((all.json["used_by"] as Json[]) ?? []).map((u) => u["agent"]).sort(), ["nord-lohnbuchhaltung", "sued-rechner"]);
        assert.equal((all.json["runner"] as Json)["sandboxes"], 2);
      },
      { RUNNER_TOKEN_HEIM: heim.token },
    );
  } finally {
    await heim.app.close();
  }
});

test("Runner und Mandanten: ohne tenants bedient ein Runner aus den Daten nur den Standard-Mandanten, alle nur mit „*“; der implizite bedient alle, bis runners.update etwas setzt", async () => {
  const node = await runnerNode("wolke");
  process.env.R26_RUNNER_TOKEN_WOLKE = node.token;
  try {
    await withTenants(["acme", "beta"], async (w) => {
      const acme = w.tenants.acme!.start;
      // Without tenants: the default tenant only; the row says so
      const made = await w.call(TOKEN, "POST", "/api/runners", { name: "wolke", url: node.url, token: "${env:R26_RUNNER_TOKEN_WOLKE}" });
      assert.equal(made.status, 200, JSON.stringify(made.json));
      assert.deepEqual((made.json["runner"] as Json)["tenants"], ["default"]);
      assert.ok(!names((await w.call(acme, "GET", "/api/runners")).json).includes("wolke"), "acme sieht einen Runner, der es nicht bedient");
      assert.equal((await w.call(acme, "GET", "/api/runners/wolke")).status, 404);
      // The implicit runner serves every tenant while nothing is set
      const listed = await w.call(TOKEN, "GET", "/api/runners");
      assert.deepEqual(
        rowsOf(listed.json).map((r) => [r["name"], r["tenants"]]),
        [
          ["default", ["*"]],
          ["wolke", ["default"]],
        ],
      );
      assert.deepEqual(names((await w.call(acme, "GET", "/api/runners")).json), ["default"]);
      // "*" as the remote CLI sends it (comma-separated): every tenant; "*" with names is "*"
      const all = await w.call(TOKEN, "PUT", "/api/runners/wolke", { tenants: "*" });
      assert.equal(all.status, 200, JSON.stringify(all.json));
      assert.deepEqual((all.json["runner"] as Json)["tenants"], ["*"]);
      assert.deepEqual(names((await w.call(acme, "GET", "/api/runners")).json), ["default", "wolke"]);
      assert.deepEqual(((await w.call(TOKEN, "PUT", "/api/runners/wolke", { tenants: ["acme", "*"] })).json["runner"] as Json)["tenants"], ["*"]);
      // Named tenants: those only; emptied: the default tenant again
      assert.deepEqual(((await w.call(TOKEN, "PUT", "/api/runners/wolke", { tenants: "acme, beta" })).json["runner"] as Json)["tenants"], ["acme", "beta"]);
      assert.deepEqual(names((await w.call(w.tenants.beta!.start, "GET", "/api/runners")).json), ["default", "wolke"]);
      assert.deepEqual(((await w.call(TOKEN, "PUT", "/api/runners/wolke", { tenants: [] })).json["runner"] as Json)["tenants"], ["default"]);
      assert.ok(!names((await w.call(acme, "GET", "/api/runners")).json).includes("wolke"));
      // A tenant that does not exist is still refused, "*" among others is not
      const unknown = await w.call(TOKEN, "POST", "/api/runners", { name: "nirgends", url: node.url, token: "${env:R26_RUNNER_TOKEN_WOLKE}", tenants: ["*", "gibt-es-nicht"] });
      assert.equal(unknown.status, 400, JSON.stringify(unknown.json));
      assert.match(JSON.stringify(unknown.json), /gibt-es-nicht/);
      // The implicit runner: kept to acme, then every tenant again with an empty list
      assert.deepEqual(((await w.call(TOKEN, "PUT", "/api/runners/default", { tenants: ["acme"] })).json["runner"] as Json)["tenants"], ["acme"]);
      assert.deepEqual(names((await w.call(w.tenants.beta!.start, "GET", "/api/runners")).json), []);
      assert.deepEqual(((await w.call(TOKEN, "PUT", "/api/runners/default", { tenants: [] })).json["runner"] as Json)["tenants"], ["*"]);
      assert.deepEqual(names((await w.call(w.tenants.beta!.start, "GET", "/api/runners")).json), ["default"]);
    });
  } finally {
    delete process.env.R26_RUNNER_TOKEN_WOLKE;
    await node.app.close();
  }
});
