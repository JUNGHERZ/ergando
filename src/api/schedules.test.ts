// Self-scheduled runs in the catalog: schedules.list, schedules.get and
// schedules.cancel over REST and MCP (titled in English and German), the
// occurrences of self-made schedules counted apart in agents.month
// (planned_self) and system.metrics (month.planned_self), and agents.delete
// ending an agent's schedules for good.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { planSchedule } from "../tools/schedule.js";
import { occurrencesIn, type ScheduleRow } from "../core/schedule.js";
import { zonedMonth, zonedMonthRange } from "../core/zoned.js";
import type { Runtime } from "../engine/runtime.js";

type Json = Record<string, unknown>;

const MIN = 60_000;
const DAY = 86_400_000;

async function call(app: FastifyInstance, method: "GET" | "POST" | "DELETE", url: string, payload?: Json, lang = "en") {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": lang }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.json() as Json };
}

/** The agent with the schedule tools, a mail trigger and one on a weekly cron source */
async function planner(rt: Runtime, over: Json = {}): Promise<void> {
  assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
  assert.ok((await rt.agentRegistry.saveSource({ name: "wochenplan", kind: "cron", params: { schedule: "0 7 * * 1", timezone: "Europe/Berlin" } })).ok);
  const saved = await rt.agentRegistry.saveAgent({
    name: "planer",
    description: "Plant sich selbst",
    tools: ["schedule.create", "schedule.list", "schedule.cancel", "notify.log"],
    triggers: [
      { id: "post", source: "eingang", match: {}, task: "Antworte." },
      { id: "bericht", source: "wochenplan", match: {}, task: "Fasse die Woche zusammen." },
    ],
    ...over,
  });
  assert.ok(saved.ok, JSON.stringify(saved));
}

let counter = 0;

/** A schedule the agent made in a run of a trigger (as schedule.create stores it), living `ageDays` */
async function made(rt: Runtime, args: Json, opts: { trigger?: string; ageDays?: number; agent?: string } = {}): Promise<ScheduleRow> {
  counter += 1;
  const agent = opts.agent ?? "planer";
  const trigger = opts.trigger ?? "post";
  const runId = `lauf-${Date.now()}-${counter}`;
  await rt.store.createRun({ runId, skill: `${agent}/${trigger}`, agent, trigger, itemId: `item-${runId}`, mode: "agent" });
  const id = `0193b3f0-0000-7000-8000-${String(Date.now() * 10 + counter).slice(-12)}`;
  const plan = planSchedule(args, Date.now(), { max_schedules: 50, min_interval_ms: 15 * MIN, max_age_ms: (opts.ageDays ?? 30) * DAY }, id);
  assert.ok(!("error" in plan), JSON.stringify(plan));
  const s = { ...plan, agent, trigger, run_id: runId, call_id: `tu_${counter}` };
  const res = await rt.store.createSchedule(s, { runId, epoch: 0 }, 50, {
    schedule_id: s.id,
    call_id: s.call_id,
    kind: s.kind,
    ...(s.cron !== undefined ? { cron: s.cron } : {}),
    ...(s.at !== undefined ? { at: s.at } : {}),
    tz: s.tz,
    task: s.task,
    offset_min: s.offset_min,
    next_at: s.next_at ?? "",
    ends_at: s.ends_at,
  });
  assert.ok("created" in res, JSON.stringify(res));
  return res.created;
}

async function mcp(app: FastifyInstance, query = ""): Promise<Client> {
  if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = new Client({ name: "ergando-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp${query}`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  return client;
}

function body(result: unknown): Json {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  return JSON.parse(content[0]?.text ?? "{}") as Json;
}

test("schedules.list, schedules.get und schedules.cancel über REST und MCP; Titel auf Englisch und Deutsch", () =>
  withServer(async (rt, app) => {
    await planner(rt);
    const daily = await made(rt, { cron: "0 9 * * *", task: "Jeden Morgen das Postfach prüfen", max_runs: 4 });
    const once = await made(rt, { at: new Date(Date.now() + 3 * 3_600_000).toISOString(), task: "Einmal nachfassen" });
    const third = await made(rt, { cron: "30 17 * * 1-5", task: "Feierabendbericht" }, { trigger: "bericht" });

    // Newest first, by agent and state, paged by next_cursor
    const all = await call(app, "GET", "/api/schedules?agent=planer");
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.deepEqual((all.body.schedules as ScheduleRow[]).map((s) => s.id), [third.id, once.id, daily.id]);
    const first = await call(app, "GET", "/api/schedules?agent=planer&limit=2");
    assert.equal((first.body.schedules as ScheduleRow[]).length, 2);
    assert.equal(first.body.next_cursor, once.id);
    const rest = await call(app, "GET", `/api/schedules?agent=planer&limit=2&cursor=${String(first.body.next_cursor)}`);
    assert.deepEqual((rest.body.schedules as ScheduleRow[]).map((s) => s.id), [daily.id]);
    assert.equal(rest.body.next_cursor, undefined);
    assert.equal(((await call(app, "GET", "/api/schedules?state=ended")).body.schedules as ScheduleRow[]).length, 0);
    assert.equal(((await call(app, "GET", "/api/schedules?agent=niemand")).body.schedules as ScheduleRow[]).length, 0);
    assert.equal((await call(app, "GET", "/api/schedules?state=offen")).status, 400);

    // One with its next occurrences (up to its max_runs) and the runs it started
    const got = await call(app, "GET", `/api/schedules/${daily.id}`);
    assert.equal(got.status, 200);
    const next = got.body.next as string[];
    assert.equal(next.length, 4, "max_runs 4: vier Termine");
    assert.equal(next[0], daily.next_at);
    assert.deepEqual(next, occurrencesIn(daily, Date.parse(daily.next_at!), Date.parse(daily.ends_at) + 1, 4).at.map((n) => new Date(n).toISOString()));
    assert.deepEqual(got.body.runs, []);
    assert.equal(((await call(app, "GET", `/api/schedules/${once.id}`)).body.next as string[]).length, 1);
    const missing = await call(app, "GET", "/api/schedules/gibt-es-nicht", undefined, "de");
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "not_found");
    assert.equal(missing.body.error, "Selbst geplanter Zeitplan „gibt-es-nicht“ gibt es nicht.");

    // Ended over REST: who did it is kept; again changes nothing
    const ended = await call(app, "POST", `/api/schedules/${once.id}/cancel`);
    assert.equal(ended.status, 200);
    assert.equal(ended.body.cancelled, true);
    const row = ended.body.schedule as ScheduleRow;
    assert.deepEqual([row.state, row.end_reason, row.next_at], ["ended", "cancelled", null]);
    assert.deepEqual(row.by, { via: "rest", token: { kind: "start" } });
    const again = await call(app, "POST", `/api/schedules/${once.id}/cancel`);
    assert.deepEqual([again.status, again.body.cancelled], [200, false]);
    assert.equal((await call(app, "POST", "/api/schedules/gibt-es-nicht/cancel")).status, 404);
    assert.deepEqual(((await call(app, "GET", "/api/schedules?state=ended")).body.schedules as ScheduleRow[]).map((s) => s.id), [once.id]);

    // Over MCP: titled in both languages, the same answers
    const english = await mcp(app);
    try {
      const { tools } = await english.listTools();
      const title = (name: string) => tools.find((t) => t.name === name)?.title;
      assert.deepEqual(["schedules_list", "schedules_get", "schedules_cancel"].map(title), ["List self-made schedules", "Get a self-made schedule", "End a self-made schedule"]);
      const listed = body(await english.callTool({ name: "schedules_list", arguments: { agent: "planer", state: "active" } }));
      assert.deepEqual((listed.schedules as ScheduleRow[]).map((s) => s.id), [third.id, daily.id]);
      const one = body(await english.callTool({ name: "schedules_get", arguments: { id: third.id } }));
      assert.equal((one.schedule as ScheduleRow).task, "Feierabendbericht");
      assert.equal((one.next as string[]).length, 10);
      const cancelled = body(await english.callTool({ name: "schedules_cancel", arguments: { id: third.id } }));
      assert.equal(cancelled.cancelled, true);
      assert.deepEqual((cancelled.schedule as ScheduleRow).by, { via: "mcp", token: { kind: "start" } });
    } finally {
      await english.close();
    }
    const german = await mcp(app, "?lang=de");
    try {
      const { tools } = await german.listTools();
      const title = (name: string) => tools.find((t) => t.name === name)?.title;
      assert.deepEqual(["schedules_list", "schedules_get", "schedules_cancel"].map(title), ["Selbst geplante Zeitpläne auflisten", "Selbst geplanten Zeitplan abrufen", "Selbst geplanten Zeitplan beenden"]);
    } finally {
      await german.close();
    }
  }));

/** The next calendar month in Berlin, YYYY-MM, and its span */
function nextMonth(): { month: string; from: number; to: number } {
  const now = zonedMonthRange(zonedMonth(Date.now(), "Europe/Berlin"), "Europe/Berlin");
  const month = zonedMonth(now.to + DAY, "Europe/Berlin");
  return { month, ...zonedMonthRange(month, "Europe/Berlin") };
}

test("schedules.get: ein offener Lauf des Zeitplans nennt den Schritt, an dem er steht, wie runs.list — eine Frage, ein Stapel; ein beendeter keinen", () =>
  withServer(async (rt, app) => {
    await planner(rt);
    const daily = await made(rt, { cron: "0 9 * * *", task: "Jeden Morgen das Postfach prüfen" });
    // Runs its occurrences started (they carry the schedule's id): one on a question, one on a batch, one that ended
    const { db } = (rt.store as MongoStateStore).connection();
    const since = new Date().toISOString();
    const until = new Date(Date.now() + DAY).toISOString();
    const base = { skill: "planer/post", agent: "planer", trigger: "post", agentVersion: 1, mode: "agent" as const, source: "eingang" };
    for (const runId of ["lauf-frage", "lauf-stapel", "lauf-fertig"]) {
      const { epoch } = await seedRun(rt.store, { ...base, runId, itemId: `item-${runId}`, status: runId === "lauf-fertig" ? "succeeded" : "running" });
      await db.collection("runs").updateOne({ run_id: runId }, { $set: { schedule_id: daily.id } });
      if (runId === "lauf-frage")
        await rt.store.appendEvent(runId, epoch, { type: "question.asked", data: { call_id: "q", question: "Welcher Ordner?", deadline: until }, status: "waiting_approval", current: { step: "question", tool: "human.ask", call: "q", until, since } });
      if (runId === "lauf-stapel")
        await rt.store.appendEvent(runId, epoch, {
          type: "wait.started",
          data: { call_id: "b", tool: "model", kind: "batch", due_at: until, deadline: until, turn: 1, provider: "anthropic-direkt" },
          status: "waiting",
          current: { step: "batch", tool: "model", call: "b", until, since },
          wait: { callId: "b", tool: "model", kind: "batch", due_at: until, deadline: until, batch: { provider: "anthropic-direkt", turn: 1, params: "{}" } },
        });
    }
    const got = await call(app, "GET", `/api/schedules/${daily.id}`);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const runs = got.body.runs as Array<{ run_id: string; status: string; step?: string }>;
    assert.deepEqual(Object.fromEntries(runs.map((r) => [r.run_id, [r.status, r.step ?? null]])), {
      "lauf-frage": ["waiting_approval", "question"],
      "lauf-stapel": ["waiting", "batch"],
      "lauf-fertig": ["succeeded", null],
    });
  }));

test("agents.month und system.metrics zählen die Termine selbst geplanter Zeitpläne getrennt (planned_self), je Lauf einer", () =>
  withServer(async (rt, app) => {
    await planner(rt);
    const span = nextMonth();
    // Daily at 09:00 on the mail trigger, living long enough for the whole next month; one on the cron trigger with max_runs
    const daily = await made(rt, { cron: "0 9 * * *", task: "Jeden Morgen" }, { ageDays: 120 });
    const capped = await made(rt, { cron: "15 12 * * *", task: "Vierzig Mal", max_runs: 40 }, { trigger: "bericht", ageDays: 120 });
    const expected = (s: ScheduleRow, from: number, to: number, max = 2000) => occurrencesIn(s, Math.max(from, Date.parse(s.next_at!)), Math.min(to, Date.parse(s.ends_at) + 1), max).at;
    const dailyAt = expected(daily, span.from, span.to);
    // 40 runs, those before the month come first
    const before = occurrencesIn(capped, Date.parse(capped.next_at!), span.from, 40).at.length;
    const cappedAt = expected(capped, span.from, span.to, Math.max(0, 40 - before));
    assert.ok(dailyAt.length >= 28, "jeden Tag des Monats");

    const res = await call(app, "GET", `/api/agents/planer/month?tz=Europe/Berlin&month=${span.month}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const triggers = new Map((res.body.triggers as Array<Json & { trigger: string }>).map((t) => [t.trigger, t]));
    // The mail trigger is in the month for its own schedule: no cron, nothing planned by a source
    const post = triggers.get("post")!;
    assert.ok(post, "der Mail-Trigger mit eigenem Zeitplan hat einen Monat");
    assert.deepEqual([post.schedule, post.timezone, post.planned, post.idle], ["", "", 0, undefined]);
    assert.equal(post.planned_self, dailyAt.length);
    assert.equal(post.planned_self_capped, false);
    assert.deepEqual(post.next_self, dailyAt.map((n) => new Date(n).toISOString()));
    assert.equal((post.planned_self_days as Array<{ runs: number }>).reduce((n, d) => n + d.runs, 0), dailyAt.length);
    // The cron trigger keeps its own planned runs (Mondays) and has the self-made ones apart
    const bericht = triggers.get("bericht")!;
    assert.equal(bericht.schedule, "0 7 * * 1");
    assert.ok(Number(bericht.planned) >= 4);
    assert.equal(bericht.planned_self, cappedAt.length);

    // system.metrics: month.planned_self per day, beside month.planned
    const metrics = await call(app, "GET", `/api/metrics?tz=Europe/Berlin&month=${span.month}`);
    assert.equal(metrics.status, 200, JSON.stringify(metrics.body));
    const month = metrics.body.month as { planned: Array<{ runs: number }>; planned_self: Array<{ at: string; runs: number }>; planned_self_capped: boolean };
    assert.equal(month.planned_self.reduce((n, d) => n + d.runs, 0), dailyAt.length + cappedAt.length);
    assert.equal(month.planned.reduce((n, d) => n + d.runs, 0), Number(bericht.planned), "die geplanten der Quelle bleiben, wie sie waren");
    assert.equal(month.planned_self_capped, false);

    // Switched off: its schedules deliver nothing, so nothing is planned
    const record = (await rt.agentRegistry.getAgent("planer"))!;
    assert.ok((await rt.agentRegistry.saveAgent({ ...record.spec, enabled: false })).ok);
    const off = await call(app, "GET", `/api/metrics?tz=Europe/Berlin&month=${span.month}`);
    assert.deepEqual((off.body.month as { planned_self: unknown[] }).planned_self, []);
  }));

test("agents.delete beendet die Zeitpläne des Agenten (agent_deleted); die Vorschau nennt sie, Wiederherstellen holt sie nicht zurück", () =>
  withServer(async (rt, app) => {
    await planner(rt);
    const a = await made(rt, { cron: "0 9 * * *", task: "a" });
    const b = await made(rt, { cron: "0 18 * * *", task: "b" });
    const preview = await call(app, "DELETE", "/api/agents/planer");
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal((preview.body.preview as Json).schedules, 2);
    const done = await call(app, "DELETE", `/api/agents/planer?confirm_token=${encodeURIComponent(String(preview.body.confirm_token))}`);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.schedules_ended, 2);
    for (const s of [a, b]) {
      const row = (await rt.store.getSchedule(s.id))!;
      assert.deepEqual([row.state, row.end_reason, row.next_at], ["ended", "agent_deleted", null]);
    }
    const restored = await call(app, "POST", "/api/agents/planer/restore", {});
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal((await rt.store.getSchedule(a.id))!.state, "ended", "nicht wiederbelebt");
    assert.equal(((await call(app, "GET", "/api/schedules?agent=planer&state=active")).body.schedules as unknown[]).length, 0);
  }));
