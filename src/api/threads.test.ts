// Delegation within a run over the API: agents.validate checks
// policy.delegate_to (agents that exist, a trigger only names fewer) and the
// limits max_threads and max_delegations, and shows them in the effective
// rights; runs.get lists a run's threads with their figures; runs.events,
// runs.export and the run's stream take a thread, the same over REST and MCP.

import { strict as assert } from "node:assert";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import type { ActivityRow, NewEvent, ThreadRow } from "../core/run-log.js";

type Method = "GET" | "POST" | "PUT" | "DELETE";
const inject = (app: FastifyInstance, method: Method, url: string, payload?: unknown, lang = "de") =>
  app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": lang }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });

function agent(policy: Record<string, unknown> = {}, trigger: Record<string, unknown> = {}, name = "koordinator"): Record<string, unknown> {
  return {
    name,
    description: "Verteilt Arbeit",
    instruction: "Du verteilst die Arbeit.",
    tools: ["agent.delegate", "notify.log"],
    policy: { forward_recipients: [], allowed_paths: [], ...policy },
    triggers: [{ id: "alles", source: "eingang", match: {}, ...trigger }],
  };
}

interface Issue {
  path: string;
  code: string;
  message: string;
}

test("agents.validate: delegate_to nennt nur Agenten, die es gibt, ein Trigger nur weniger, und die Grenzen nie über dem Agenten", () =>
  withServer(async (_rt, app) => {
    assert.equal((await inject(app, "POST", "/api/sources", { source: { name: "eingang", kind: "manual" } })).statusCode, 200);
    const check = async (doc: Record<string, unknown>, lang = "de") => {
      const res = await inject(app, "POST", "/api/agents/validate", { agent: doc }, lang);
      assert.equal(res.statusCode, 200, res.body);
      return JSON.parse(res.body) as { valid: boolean; issues: Issue[]; effective?: Array<{ policy: Record<string, unknown> }> };
    };
    // An agent that does not exist
    const unknown = await check(agent({ delegate_to: ["pruefer"] }));
    assert.equal(unknown.valid, false);
    assert.deepEqual(unknown.issues.map((i) => [i.path, i.code]), [["policy.delegate_to[0]", "unknown_reference"]]);
    assert.match(unknown.issues[0]!.message, /„pruefer“/);
    assert.match((await check(agent({ delegate_to: ["pruefer"] }), "en")).issues[0]!.message, /agent "pruefer" does not exist/);
    // Saved, it may be named; the agent itself too; the effective rights show the defaults
    const saved = await inject(app, "POST", "/api/agents", { agent: agent({}, {}, "pruefer") });
    assert.equal(saved.statusCode, 200, saved.body);
    const ok = await check(agent({ delegate_to: ["pruefer", "koordinator"] }));
    assert.equal(ok.valid, true, JSON.stringify(ok.issues));
    assert.deepEqual(ok.effective?.[0]?.policy.delegate_to, ["pruefer", "koordinator"]);
    assert.deepEqual([ok.effective?.[0]?.policy.max_threads, ok.effective?.[0]?.policy.max_delegations], [3, 10]);
    // A trigger names fewer and lower limits: they hold
    const narrowed = await check(agent({ delegate_to: ["pruefer", "koordinator"], max_threads: 4 }, { policy: { delegate_to: ["pruefer"], max_threads: 2, max_delegations: 5 } }));
    assert.equal(narrowed.valid, true, JSON.stringify(narrowed.issues));
    assert.deepEqual(narrowed.effective?.[0]?.policy.delegate_to, ["pruefer"]);
    assert.deepEqual([narrowed.effective?.[0]?.policy.max_threads, narrowed.effective?.[0]?.policy.max_delegations], [2, 5]);
    // A trigger never widens: another agent, more threads or delegations than the agent's
    const wider = await check(agent({ delegate_to: ["koordinator"], max_threads: 2 }, { policy: { delegate_to: ["pruefer"], max_threads: 3, max_delegations: 11 } }));
    assert.equal(wider.valid, false);
    assert.deepEqual(
      wider.issues.map((i) => [i.path, i.code]).sort(),
      [
        ["triggers[0].policy.delegate_to", "widens"],
        ["triggers[0].policy.max_delegations", "widens"],
        ["triggers[0].policy.max_threads", "widens"],
      ],
    );
    assert.match(wider.issues.find((i) => i.path === "triggers[0].policy.delegate_to")!.message, /nicht delegieren darf: "pruefer"/);
    // The limits' range
    const range = await check(agent({ max_threads: 9, max_delegations: 51 }));
    assert.equal(range.valid, false);
    assert.deepEqual(range.issues.map((i) => i.path).sort(), ["policy.max_delegations", "policy.max_threads"]);
    // A trigger's own unknown agent is named at its place
    const own = await check(agent({ delegate_to: ["pruefer"] }, { policy: { delegate_to: ["pruefer", "fehlt"] } }));
    assert.ok(own.issues.some((i) => i.path === "triggers[0].policy.delegate_to"), JSON.stringify(own.issues));
  }));

/** A run with one thread: the coordinator delegates, the thread notes something and answers */
function threadEvents(): NewEvent[] {
  const started = new Date().toISOString();
  return [
    { type: "run.input", data: { content: "Teile die Arbeit auf." } },
    {
      type: "model.response",
      data: { turn: 1, content: [{ type: "tool_use", id: "d1", name: "agent__delegate", input: { task: "Notiere etwas." } }], stop_reason: "tool_use", usage: { in: 100, out: 20 }, cost_usd: 0.002, model: "test", tool_calls: [{ id: "d1", name: "agent.delegate", args: { task: "Notiere etwas." } }] },
    },
    { type: "tool.call", data: { id: "d1", name: "agent.delegate", args: { task: "Notiere etwas." }, origin: "model" } },
    {
      type: "thread.started",
      thread_id: "t1",
      data: {
        thread: "t1",
        call_id: "d1",
        title: "Notiz",
        tools: ["notify.log"],
        policy: { forward_recipients: [], allowed_paths: [], max_turns: 10, network: "none" },
        provider: "",
        request: { model: "test", system: "…", tools: [], maxTokens: 1000, effort: "medium" },
      },
      thread: { id: "t1", set: { id: "t1", call_id: "d1", title: "Notiz", agent: null, mode: "inline", status: "running", turns: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, cost_usd: 0, started_at: started, ended_at: null } },
    },
    { type: "run.input", thread_id: "t1", data: { content: "Teilauftrag t1: Notiz" } },
    {
      type: "model.response",
      thread_id: "t1",
      data: { turn: 1, content: [{ type: "tool_use", id: "x1", name: "notify__log", input: { message: "hallo" } }], stop_reason: "tool_use", usage: { in: 40, out: 8 }, cost_usd: 0.0004, model: "test", tool_calls: [{ id: "x1", name: "notify.log", args: { message: "hallo" } }] },
      thread: { id: "t1", inc: { turns: 1, tokens_in: 40, tokens_out: 8, cache_read: 0, cache_write: 0, cost_usd: 0.0004 } },
    },
    { type: "tool.call", thread_id: "t1", data: { id: "x1", name: "notify.log", args: { message: "hallo" }, origin: "model" } },
    { type: "tool.result", thread_id: "t1", data: { id: "x1", name: "notify.log", args: { message: "hallo" }, ok: true, summary: "hallo", origin: "model" } },
    {
      type: "model.response",
      thread_id: "t1",
      data: { turn: 2, content: [{ type: "text", text: "Notiert." }], stop_reason: "end_turn", usage: { in: 50, out: 4 }, model: "test" },
      thread: { id: "t1", inc: { turns: 1, tokens_in: 50, tokens_out: 4, cache_read: 0, cache_write: 0, cost_usd: 0 }, cost_unknown: true },
    },
    {
      type: "thread.ended",
      thread_id: "t1",
      data: { thread: "t1", call_id: "d1", status: "succeeded", text: "Notiert.", turns: 2, tokens_in: 90, tokens_out: 12, cache_read: 0, cache_write: 0, cost_usd: null },
      thread: { id: "t1", set: { status: "succeeded", ended_at: new Date().toISOString() } },
    },
    { type: "tool.result", data: { id: "d1", name: "agent.delegate", args: { task: "Notiere etwas." }, ok: true, summary: "Ergebnis von Teilauftrag t1", origin: "model" } },
  ];
}

test("runs.get, runs.events, runs.export und der Stream eines Laufs: seine Threads und ein Thread allein, über REST und MCP gleich", () =>
  withServer(async (rt, app) => {
    await seedRun(rt.store, { runId: "r-threads", skill: "koordinator/alles", agent: "koordinator", itemId: "i-threads", mode: "agent", events: threadEvents() });
    // REST
    const got = JSON.parse((await inject(app, "GET", "/api/runs/r-threads")).body) as { run: Record<string, unknown>; threads: ThreadRow[]; events: ActivityRow[] };
    assert.equal(got.threads.length, 1);
    const [row] = got.threads;
    assert.deepEqual(
      [row?.id, row?.call_id, row?.title, row?.agent, row?.mode, row?.status, row?.turns, row?.tokens_in, row?.tokens_out, row?.cost_usd],
      ["t1", "d1", "Notiz", null, "inline", "succeeded", 2, 90, 12, null],
      "eine unbekannte Kostenangabe macht die Kosten des Threads unbekannt",
    );
    assert.ok(row?.started_at && row.ended_at);
    assert.equal(got.run.threads, undefined, "die Zeile des Laufs trägt keine Threads");
    assert.equal(got.run.turns, 3, "die Durchgänge des Laufs zählen die des Threads mit");
    assert.deepEqual([...new Set(got.events.map((e) => e.thread_id))], ["main", "t1"]);
    const events = JSON.parse((await inject(app, "GET", "/api/runs/r-threads/events?thread=t1")).body) as { events: ActivityRow[]; last_seq: number };
    assert.ok(events.events.length >= 4);
    assert.ok(events.events.every((e) => e.thread_id === "t1"));
    assert.ok(events.events.some((e) => e.tool === "agent.thread" && /begonnen/.test(e.detail)));
    assert.ok(events.events.some((e) => e.tool === "agent.thread" && /fertig nach 2 Durchgängen/.test(e.detail)));
    const main = JSON.parse((await inject(app, "GET", "/api/runs/r-threads/events?thread=main")).body) as { events: ActivityRow[] };
    assert.ok(main.events.length > 0 && main.events.every((e) => e.thread_id === "main"));
    const exported = JSON.parse((await inject(app, "GET", "/api/runs/r-threads/export?thread=t1")).body) as { events: Array<{ type: string; thread_id: string }> };
    assert.deepEqual(exported.events.map((e) => e.type), ["thread.started", "run.input", "model.response", "tool.call", "tool.result", "model.response", "thread.ended"]);
    assert.ok(exported.events.every((e) => e.thread_id === "t1"));
    for (const url of ["/api/runs/r-threads/events?thread=x1", "/api/runs/r-threads/export?thread=t0", "/api/runs/r-threads/stream?thread=haupt"]) {
      const bad = await inject(app, "GET", url);
      assert.equal(bad.statusCode, 400, url);
      assert.equal((JSON.parse(bad.body) as { code: string }).code, "invalid_input", url);
    }
    // The stream of one thread: its rows only, then the end of the ended run
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    // In the language runs.events was asked in: the rows Ergando wrote say themselves in it
    const res = await fetch(`${url}/api/runs/r-threads/stream?thread=t1`, { headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, signal: AbortSignal.timeout(10_000) });
    assert.equal(res.status, 200);
    const text = await res.text();
    const rows = text
      .split("\n\n")
      .filter((block) => block.includes("event: activity"))
      .flatMap((block) => (JSON.parse(block.split("\n").find((l) => l.startsWith("data: "))!.slice(6)) as { rows: ActivityRow[] }).rows);
    assert.deepEqual(rows.map((r) => r.detail), events.events.map((r) => r.detail), "der Stream zeigt dieselben Zeilen wie runs.events");
    assert.match(text, /event: end/);
    // MCP: the same, asked in the same language (the rows say themselves in it)
    const client = new Client({ name: "ergando-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}`, "Accept-Language": "de" } } }));
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const out = await client.callTool({ name, arguments: args });
        const body = (out.content as Array<{ text: string }>)[0]!.text;
        assert.ok(!out.isError, body);
        return JSON.parse(body) as Record<string, unknown>;
      };
      assert.deepEqual((await call("runs_get", { id: "r-threads" })).threads, got.threads);
      assert.deepEqual((await call("runs_events", { id: "r-threads", thread: "t1" })).events, events.events);
      assert.deepEqual(((await call("runs_export", { id: "r-threads", thread: "t1" })).events as unknown[]).length, exported.events.length);
      const refused = await client.callTool({ name: "runs_events", arguments: { id: "r-threads", thread: "t-1" } });
      assert.equal(refused.isError, true);
    } finally {
      await client.close();
    }
  }));
