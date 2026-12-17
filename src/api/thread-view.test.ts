// The web UI for threads over the API: runs.list and runs.get
// count the threads a run began (thread_count, the list's column "Threads"),
// and runs.list and runs.summary tell the runs in waiting_approval apart by
// their step (approval or question): the chips "Waits for approval" and
// "Waits for an answer" and the parts of the status legend. The same over REST
// and MCP.

import { strict as assert } from "node:assert";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import type { NewEvent, ThreadRow } from "../core/run-log.js";
import type { Runtime } from "../engine/runtime.js";

const inject = (app: FastifyInstance, url: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" } });

const BASE = { skill: "koordinator/alles", agent: "koordinator", mode: "agent" as const };

/** A thread that begins, works one turn and (unless it still runs) ends */
function thread(id: string, call: string, title: string, ends: ThreadRow["status"] | null): NewEvent[] {
  const now = new Date().toISOString();
  const events: NewEvent[] = [
    { type: "tool.call", data: { id: call, name: "agent.delegate", args: { task: title }, origin: "model" } },
    {
      type: "thread.started",
      thread_id: id,
      data: { thread: id, call_id: call, title, tools: ["notify.log"], policy: { forward_recipients: [], allowed_paths: [], max_turns: 10, network: "none" }, provider: "", request: { model: "test", system: "…", tools: [], maxTokens: 1000, effort: "medium" } },
      thread: { id, set: { id, call_id: call, title, agent: null, mode: "inline", status: "running", turns: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, cost_usd: 0, started_at: now, ended_at: null } },
    },
    {
      type: "model.response",
      thread_id: id,
      data: { turn: 1, content: [{ type: "text", text: "Erledigt." }], stop_reason: "end_turn", usage: { in: 30, out: 5 }, cost_usd: 0.0003, model: "test" },
      thread: { id, inc: { turns: 1, tokens_in: 30, tokens_out: 5, cache_read: 0, cache_write: 0, cost_usd: 0.0003 } },
    },
  ];
  if (ends) {
    events.push({
      type: "thread.ended",
      thread_id: id,
      data: { thread: id, call_id: call, status: ends, text: "Erledigt.", turns: 1, tokens_in: 30, tokens_out: 5, cache_read: 0, cache_write: 0, cost_usd: 0.0003 },
      thread: { id, set: { status: ends, ended_at: now } },
    });
  }
  return events;
}

/** A run that waits at a step, as approval.requested and question.asked leave it */
async function seedWait(rt: Runtime, runId: string, step: "approval" | "question"): Promise<void> {
  const r = await seedRun(rt.store, { ...BASE, runId, itemId: runId, status: "running" });
  await rt.store.appendEvent(runId, r.epoch, {
    type: step === "approval" ? "approval.requested" : "question.asked",
    data: step === "approval" ? { call_id: `c-${runId}`, tool: "mail.forward", args: { to: "a@example.de" }, origin: "model" } : { call_id: `q-${runId}`, question: "Welcher Ordner?", deadline: new Date(Date.now() + 86_400_000).toISOString() },
    status: "waiting_approval",
    current: { step, tool: step === "approval" ? "mail.forward" : "human.ask", call: `${step === "approval" ? "c" : "q"}-${runId}`, since: new Date().toISOString() },
  });
}

async function mcpClient(app: FastifyInstance): Promise<{ call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>; close: () => Promise<void> }> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const client = new Client({ name: "ergando-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  return {
    call: async (name, args) => {
      const out = await client.callTool({ name, arguments: args });
      const body = (out.content as Array<{ text: string }>)[0]!.text;
      assert.ok(!out.isError, body);
      return JSON.parse(body) as Record<string, unknown>;
    },
    close: () => client.close(),
  };
}

test("runs.list und runs.get: thread_count zählt die Threads, die ein Lauf begann, über REST und MCP gleich", () =>
  withServer(async (rt, app) => {
    await seedRun(rt.store, { ...BASE, runId: "r-ohne", itemId: "i-ohne", events: [{ type: "run.input", data: { content: "Allein." } }] });
    await seedRun(rt.store, {
      ...BASE,
      runId: "r-drei",
      itemId: "i-drei",
      status: "running",
      events: [{ type: "run.input", data: { content: "Teile auf." } }, ...thread("t1", "d1", "Agenda lesen", "succeeded"), ...thread("t2", "d2", "Transkript gliedern", "failed"), ...thread("t3", "d3", "Protokoll schreiben", null)],
    });
    const list = JSON.parse((await inject(app, "/api/runs?limit=10")).body) as { runs: Array<{ run_id: string; thread_count?: number; threads?: unknown }> };
    const row = (id: string) => list.runs.find((r) => r.run_id === id);
    assert.equal(row("r-drei")?.thread_count, 3, "drei begonnene Threads, ob beendet oder nicht");
    assert.equal(row("r-ohne")?.thread_count, undefined, "ein Lauf ohne Threads trägt keine Zahl");
    assert.equal(row("r-drei")?.threads, undefined, "die Zeile der Liste trägt die Threads selbst nicht");
    const got = JSON.parse((await inject(app, "/api/runs/r-drei")).body) as { run: { thread_count?: number }; threads: ThreadRow[] };
    assert.equal(got.run.thread_count, 3);
    assert.deepEqual(got.threads.map((x) => [x.id, x.status]), [["t1", "succeeded"], ["t2", "failed"], ["t3", "running"]]);
    // A thread's later events count nothing more
    const before = got.run.thread_count;
    const mcp = await mcpClient(app);
    try {
      const listed = (await mcp.call("runs_list", { limit: 10 })).runs as Array<{ run_id: string; thread_count?: number }>;
      assert.deepEqual(listed.map((r) => [r.run_id, r.thread_count]).sort(), list.runs.map((r) => [r.run_id, r.thread_count]).sort());
      assert.equal(((await mcp.call("runs_get", { id: "r-drei" })).run as { thread_count?: number }).thread_count, before);
    } finally {
      await mcp.close();
    }
  }));

test("runs.list und runs.summary: step trennt Läufe, die auf eine Freigabe warten, von denen, die auf eine Antwort warten", () =>
  withServer(async (rt, app) => {
    await seedWait(rt, "r-frei-1", "approval");
    await seedWait(rt, "r-frei-2", "approval");
    await seedWait(rt, "r-frage", "question");
    await seedRun(rt.store, { ...BASE, runId: "r-fertig", itemId: "i-fertig" });
    const ids = async (query: string) => ((JSON.parse((await inject(app, `/api/runs?${query}`)).body) as { runs: Array<{ run_id: string }> }).runs.map((r) => r.run_id).sort());
    assert.deepEqual(await ids("status=waiting_approval"), ["r-frage", "r-frei-1", "r-frei-2"], "der Status allein nimmt beide");
    assert.deepEqual(await ids("status=waiting_approval&step=approval"), ["r-frei-1", "r-frei-2"]);
    assert.deepEqual(await ids("status=waiting_approval&step=question"), ["r-frage"]);
    assert.deepEqual(await ids("step=question"), ["r-frage"]);
    // The summary: the open runs per step, beside the status
    type Summary = { total: number; status: Record<string, number>; steps: Record<string, number> };
    const all = (JSON.parse((await inject(app, "/api/runs/summary")).body) as { summary: Summary }).summary;
    assert.equal(all.status.waiting_approval, 3);
    assert.deepEqual(all.steps, { approval: 2, question: 1 }, "ein beendeter Lauf steht an keinem Schritt");
    const asked = (JSON.parse((await inject(app, "/api/runs/summary?status=waiting_approval&step=question")).body) as { summary: Summary }).summary;
    assert.equal(asked.total, 1);
    assert.deepEqual(asked.steps, { question: 1 });
    // Only the steps a run can be at
    for (const url of ["/api/runs?step=frage", "/api/runs/summary?step=answer"]) {
      const bad = await inject(app, url);
      assert.equal(bad.statusCode, 400, url);
      assert.equal((JSON.parse(bad.body) as { code: string }).code, "invalid_input", url);
    }
    const mcp = await mcpClient(app);
    try {
      const listed = (await mcp.call("runs_list", { status: "waiting_approval", step: "question" })).runs as Array<{ run_id: string }>;
      assert.deepEqual(listed.map((r) => r.run_id), ["r-frage"]);
      assert.deepEqual(((await mcp.call("runs_summary", {})).summary as Summary).steps, all.steps);
      assert.equal(((await mcp.call("runs_summary", { status: "waiting_approval", step: "approval" })).summary as Summary).total, 2);
    } finally {
      await mcp.close();
    }
  }));
