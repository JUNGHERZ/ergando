// Who changed an agent and what it did since:
// every version keeps the door it came through (REST, the web UI, MCP) and the
// token, older versions name none; agents.versions counts the runs of each
// version; the trash says who moved an agent there and how many runs it had,
// and the delete preview names the versions and runs that stay. Skill bundle
// versions keep who uploaded them. The token comes apart (its kind, a client
// token's name), never as German text; a record written by an older version
// keeps its German `who` and is read as it is.

import { strict as assert } from "node:assert";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import type { Runtime } from "../engine/runtime.js";

type Json = Record<string, unknown>;
type Method = "GET" | "POST" | "PUT" | "DELETE";

async function call(app: FastifyInstance, method: Method, url: string, payload?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${TOKEN}`, ...headers },
    ...(payload !== undefined ? { payload: payload as Json } : {}),
  });
  return { status: res.statusCode, json: res.json<Json>() };
}

/** An MCP client with a client token of this name, over real HTTP */
async function mcpAs(rt: Runtime, app: FastifyInstance, name: string): Promise<{ tool: (tool: string, args: Json) => Promise<Json>; close: () => Promise<void> }> {
  const { token } = await rt.tokens!.create(name);
  if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = new Client({ name: "ergando-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return {
    tool: async (tool, args) => {
      const result = (await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
      const body = JSON.parse(result.content[0]?.text ?? "{}") as Json;
      assert.ok(!result.isError, `${tool}: ${JSON.stringify(body)}`);
      return body;
    },
    close: () => client.close(),
  };
}

const AGENT = { name: "pruefer", description: "Prüft Rechnungen", tools: ["notify.log"], triggers: [{ id: "t", source: "eingang" }] };

/** A finished run of the agent with this version (null: one from before versions) */
async function runOf(rt: Runtime, id: string, version: number | null): Promise<void> {
  await seedRun(rt.store, {
    runId: id,
    itemId: id,
    skill: "pruefer/t",
    agent: "pruefer",
    trigger: "t",
    ...(version !== null ? { agentVersion: version } : {}),
    source: "eingang",
    subject: `Rechnung ${id}`,
    mode: "agent",
  });
}

test("Versionen nennen, wer sie speicherte (REST, Oberfläche, MCP mit Token), ältere niemanden, und wie viele Läufe mit jeder liefen", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
    // v1 over REST, v2 from the web UI (it names itself in a header)
    assert.equal((await call(app, "POST", "/api/agents", { agent: AGENT })).status, 200);
    const ui = await call(app, "PUT", "/api/agents/pruefer", { agent: { ...AGENT, description: "Prüft Rechnungen und Lieferscheine" }, expected_version: 1 }, { "x-ergando-client": "ui" });
    assert.equal(ui.status, 200, JSON.stringify(ui.json));
    // v3 over MCP with a client token: pausing is a change too
    const mcp = await mcpAs(rt, app, "Claude Code");
    try {
      await mcp.tool("agents_pause", { name: "pruefer", reason: "Formatwechsel" });
    } finally {
      await mcp.close();
    }
    // v4 as a version from before origins were kept: the registry was given no origin
    const v3 = await rt.agentRegistry.getAgent("pruefer");
    assert.ok((await rt.agentRegistry.saveAgent({ ...v3!.spec, description: "Prüft Rechnungen genauer" })).ok);
    // v5: an older version saved anew over REST
    assert.equal((await call(app, "POST", "/api/agents/pruefer/restore", { version: 1, expected_version: 4 })).status, 200);

    // Runs keep their version: two with v1, one with v3, one from before versions
    await runOf(rt, "r-1", 1);
    await runOf(rt, "r-2", 1);
    await runOf(rt, "r-3", 3);
    await runOf(rt, "r-4", null);

    const res = await call(app, "GET", "/api/agents/pruefer/versions");
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const versions = res.json.versions as Array<{ version: number; by?: Json; runs: number; spec: Json }>;
    assert.deepEqual(
      versions.map((v) => [v.version, v.by ?? null, v.runs]),
      [
        [5, { via: "rest", token: { kind: "start" } }, 0],
        [4, null, 0],
        [3, { via: "mcp", token: { kind: "client", name: "Claude Code" } }, 1],
        [2, { via: "ui", token: { kind: "start" } }, 0],
        [1, { via: "rest", token: { kind: "start" } }, 2],
      ],
    );
    assert.equal(versions[2]?.spec.paused_reason, "Formatwechsel", "the document of each version stays as it was");

    // Paging keeps the counts
    const first = await call(app, "GET", "/api/agents/pruefer/versions?limit=2");
    const next = await call(app, "GET", `/api/agents/pruefer/versions?limit=2&cursor=${String(first.json.next_cursor)}`);
    assert.deepEqual((next.json.versions as Array<{ version: number; runs: number }>).map((v) => [v.version, v.runs]), [[3, 1], [2, 0]]);
  }));

test("Papierkorb: wer den Agenten hineinlegte und wie viele Läufe er hatte; die Vorschau nennt Versionen und Läufe, die bleiben", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
    assert.equal((await call(app, "POST", "/api/agents", { agent: AGENT })).status, 200);
    assert.equal((await call(app, "POST", "/api/agents/pruefer/disable")).status, 200);
    assert.equal((await call(app, "POST", "/api/agents/pruefer/enable")).status, 200);
    await runOf(rt, "r-1", 1);
    await runOf(rt, "r-2", 3);
    // Another agent's runs count for it alone
    await seedRun(rt.store, { runId: "x-1", itemId: "x-1", skill: "andere/t", agent: "andere", trigger: "t", agentVersion: 1, source: "eingang", subject: "x", mode: "agent" });

    // Deleted over MCP with a client token: the preview names what stays, the second call with its token does it
    const mcp = await mcpAs(rt, app, "n8n");
    try {
      const preview = await mcp.tool("agents_delete", { name: "pruefer" });
      assert.equal(preview.done, false);
      const p = preview.preview as Json;
      assert.deepEqual([p.version, p.versions, p.runs, p.triggers], [3, 3, 2, ["t"]]);
      const done = await mcp.tool("agents_delete", { name: "pruefer", confirm_token: preview.confirm_token });
      assert.equal(done.done, true);
    } finally {
      await mcp.close();
    }

    const trash = await call(app, "GET", "/api/agents?archived=1");
    const rows = trash.json.agents as Array<{ name: string; archived_at?: string; archived_by?: Json; runs?: number; version: number }>;
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.archived_at ?? "", /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(rows[0]?.archived_by, { via: "mcp", token: { kind: "client", name: "n8n" } });
    assert.equal(rows[0]?.runs, 2);
    assert.equal(rows[0]?.version, 3);
    // The list of agents has neither: only the trash counts runs this way
    assert.equal(((await call(app, "GET", "/api/agents")).json.agents as unknown[]).length, 0);

    // Back from the trash: the note goes with it, the new version names who brought it back
    assert.equal((await call(app, "POST", "/api/agents/pruefer/restore", { expected_version: 3 }, { "x-ergando-client": "ui" })).status, 200);
    const back = await rt.agentRegistry.getAgent("pruefer");
    assert.equal(back?.archived_at, undefined);
    assert.equal(back?.archived_by, undefined);
    assert.deepEqual((await rt.agentRegistry.getAgentVersion("pruefer", 4))?.by, { via: "ui", token: { kind: "start" } });
    assert.ok(((await call(app, "GET", "/api/agents")).json.agents as Array<Json>).every((a) => a.archived_by === undefined && a.runs === undefined));

    // Archived without a name (the local CLI before it names itself): the trash shows no one
    assert.ok(await rt.agentRegistry.archiveAgent("pruefer"));
    const again = (await call(app, "GET", "/api/agents?archived=1")).json.agents as Array<{ archived_by?: Json; runs?: number }>;
    assert.equal(again[0]?.archived_by, undefined);
    assert.equal(again[0]?.runs, 2);
  }));

test("Skill-Bündel: jede Version nennt, wer sie hochlud; gleicher Inhalt macht keine", () =>
  withServer(async (rt, app) => {
    const md = (text: string) => `---\nname: rechnungen\ndescription: Prüft Rechnungen.\n---\n\n${text}\n`;
    const first = await call(app, "POST", "/api/skills", { files: { "SKILL.md": md("# Eins") } }, { "x-ergando-client": "ui" });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const mcp = await mcpAs(rt, app, "Claude Code");
    try {
      await mcp.tool("skills_upload", { files: { "SKILL.md": md("# Zwei") } });
      const same = await mcp.tool("skills_upload", { files: { "SKILL.md": md("# Zwei") } });
      assert.equal(same.changed, false);
    } finally {
      await mcp.close();
    }
    // A version from before: the registry was given no origin
    assert.ok((await rt.agentRegistry.saveSkill([{ path: "SKILL.md", data: Buffer.from(md("# Drei")) }])).ok);

    const res = await call(app, "GET", "/api/skills/rechnungen/versions");
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(
      (res.json.versions as Array<{ version: number; by?: Json }>).map((v) => [v.version, v.by ?? null]),
      [
        [3, null],
        [2, { via: "mcp", token: { kind: "client", name: "Claude Code" } }],
        [1, { via: "ui", token: { kind: "start" } }],
      ],
    );
  }));

test("Herkunft von früher: ein Eintrag mit dem deutschen Text des Tokens bleibt lesbar, wie er ist", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
    // As versions and the trash kept it before the token came apart
    assert.ok((await rt.agentRegistry.saveAgent(AGENT, { origin: { via: "mcp", who: "Token „n8n“" } })).ok);
    assert.ok(await rt.agentRegistry.archiveAgent("pruefer", { via: "rest", who: "Start-Token" }));
    const trash = (await call(app, "GET", "/api/agents?archived=1")).json.agents as Array<{ archived_by?: Json }>;
    assert.deepEqual(trash[0]?.archived_by, { via: "rest", who: "Start-Token" });
    // Back over REST: the new version names the token apart, the old one keeps its text
    assert.equal((await call(app, "POST", "/api/agents/pruefer/restore", { expected_version: 1 })).status, 200);
    const versions = (await call(app, "GET", "/api/agents/pruefer/versions")).json.versions as Array<{ version: number; by?: Json }>;
    assert.deepEqual(
      versions.map((v) => [v.version, v.by ?? null]),
      [
        [2, { via: "rest", token: { kind: "start" } }],
        [1, { via: "mcp", who: "Token „n8n“" }],
      ],
    );
  }));
