// A trigger on a schedule shows its month, "1 ran ·
// 3 planned" with the days. agents.month gives it per trigger: the runs it
// started in the month (by the caller's calendar, counted as runs.summary
// counts them) and what its schedule will still start, counted as
// system.metrics counts month.planned — one run per occurrence for a
// switched-on agent, by its first switched-on trigger on the schedule whose
// match accepts the occurrence, one per poll interval of a faster schedule, the
// cap named. Why a schedule starts nothing of a trigger
// is said (idle). runs.list and runs.summary filter by trigger as well. Over
// REST and MCP alike.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import { buildTriggerRegistry } from "../triggers/index.js";
import { routeInbox } from "../engine/router.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { StateStore } from "../core/store.js";
import type { Runtime } from "../engine/runtime.js";
import type { NewEvent } from "../core/run-log.js";

type Json = Record<string, unknown>;

interface TriggerMonth {
  trigger: string;
  source: string;
  schedule: string;
  timezone: string;
  ran: number;
  days: Array<{ at: string; runs: number; ok: number; escalated: number; failed: number }>;
  runs: Array<{ run_id: string; no: number | null; ts_start: string; status: string; outcome: string | null; step?: string }>;
  more_runs?: true;
  planned: number;
  planned_days: Array<{ at: string; runs: number }>;
  next: string[];
  idle?: string;
}

async function get(app: FastifyInstance, url: string) {
  const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
  return { status: res.statusCode, body: res.json() as Json };
}

async function month(app: FastifyInstance, query: string): Promise<Map<string, TriggerMonth>> {
  const res = await get(app, `/api/agents/wochenbericht/month?${query}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return new Map((res.body.triggers as TriggerMonth[]).map((t) => [t.trigger, t]));
}

/** A run of a trigger started at `at` (ISO) with the end it is given */
async function runAt(store: StateStore, id: string, agent: string, trigger: string, at: string, status: "succeeded" | "escalated" | "failed"): Promise<void> {
  await seedRun(store, { skill: `${agent}/${trigger}`, agent, trigger, mode: "agent", source: "wochenplan", runId: id, itemId: id, subject: id, status, summary: { detail: id } });
  await (store as MongoStateStore).connection().db.collection("runs").updateOne({ run_id: id }, { $set: { ts_start: at } });
}

/** Mondays at 07:00 in Berlin; the agent takes the schedule by its first trigger, a second one on it and a mail trigger beside */
async function weekly(rt: Runtime, over: Record<string, unknown> = {}): Promise<void> {
  assert.ok((await rt.agentRegistry.saveSource({ name: "wochenplan", kind: "cron", params: { schedule: "0 7 * * 1", timezone: "Europe/Berlin" } })).ok);
  assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake" })).ok);
  const saved = await rt.agentRegistry.saveAgent({
    name: "wochenbericht",
    description: "Montags ein Bericht",
    tools: ["notify.log"],
    triggers: [
      { id: "post", source: "eingang", match: {} },
      { id: "bericht", source: "wochenplan", match: {}, task: "Fasse die Woche zusammen." },
      { id: "zweiter", source: "wochenplan", match: {} },
    ],
    ...over,
  });
  assert.ok(saved.ok, JSON.stringify(saved));
}

test("agents.month: die Läufe eines Zeitplan-Triggers im Monat nach dem Kalender des Aufrufers, je Tag und einzeln; runs.list und runs.summary nach Trigger", () =>
  withServer(async (rt, app) => {
    await weekly(rt);
    // June 2026 in Berlin: the first two Mondays, one plainly, one escalated; the second trigger once
    await runAt(rt.store, "b1", "wochenbericht", "bericht", "2026-06-01T05:00:00.000Z", "succeeded");
    await runAt(rt.store, "b2", "wochenbericht", "bericht", "2026-06-08T05:00:00.000Z", "escalated");
    await runAt(rt.store, "z1", "wochenbericht", "zweiter", "2026-06-15T05:00:00.000Z", "failed");
    // Not in the month by Berlin's calendar: 31 May 23:30 there, 1 July 00:30 there
    await runAt(rt.store, "x1", "wochenbericht", "bericht", "2026-05-31T21:30:00.000Z", "succeeded");
    await runAt(rt.store, "x2", "wochenbericht", "bericht", "2026-06-30T22:30:00.000Z", "succeeded");
    // Another agent's trigger of the same name does not count
    await runAt(rt.store, "o1", "anderer", "bericht", "2026-06-02T05:00:00.000Z", "succeeded");

    const res = await get(app, "/api/agents/wochenbericht/month?tz=Europe/Berlin&month=2026-06");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.agent, res.body.month, res.body.tz, res.body.from, res.body.to], ["wochenbericht", "2026-06", "Europe/Berlin", "2026-05-31T22:00:00.000Z", "2026-06-30T22:00:00.000Z"]);
    const triggers = res.body.triggers as TriggerMonth[];
    // Only the triggers on a schedule, in the agent's order
    assert.deepEqual(triggers.map((t) => t.trigger), ["bericht", "zweiter"]);
    const bericht = triggers[0]!;
    assert.deepEqual([bericht.source, bericht.schedule, bericht.timezone], ["wochenplan", "0 7 * * 1", "Europe/Berlin"]);
    assert.equal(bericht.ran, 2);
    assert.deepEqual(
      bericht.days.map((d) => [d.at, d.runs, d.ok, d.escalated]),
      [
        ["2026-06-01", 1, 1, 0],
        ["2026-06-08", 1, 0, 1],
      ],
    );
    // The runs themselves, newest first, with number, start and status
    assert.deepEqual(bericht.runs.map((r) => [r.run_id, r.status, r.outcome]), [
      ["b2", "succeeded", "escalated"],
      ["b1", "succeeded", null],
    ]);
    assert.ok(bericht.runs.every((r) => typeof r.no === "number" && r.ts_start.startsWith("2026-06-")));
    assert.equal(bericht.more_runs, undefined);
    // A month gone by has nothing planned
    assert.deepEqual([bericht.planned, bericht.next, bericht.planned_days, bericht.idle], [0, [], [], undefined]);
    // The second trigger on the same schedule: its own runs, and the first one takes the occurrences
    const zweiter = triggers[1]!;
    assert.deepEqual([zweiter.ran, zweiter.idle, zweiter.planned], [1, "earlier_trigger", 0]);

    // runs.list and runs.summary narrow to the trigger as well
    const list = await get(app, "/api/runs?agent=wochenbericht&trigger=bericht&since=2026-05-31T22:00:00.000Z&until=2026-06-30T22:00:00.000Z");
    assert.deepEqual((list.body.runs as Json[]).map((r) => r.run_id), ["b2", "b1"]);
    const summary = await get(app, "/api/runs/summary?agent=wochenbericht&trigger=bericht");
    assert.equal((summary.body.summary as Json).total, 4, "alle Läufe des Triggers, ohne Monat");
    assert.equal(((await get(app, "/api/runs/summary?trigger=bericht")).body.summary as Json).total, 5, "ohne Agent: jeder Trigger dieses Namens");

    // Only one trigger; one not on a schedule, an unknown agent, a wrong month or zone are refused
    const one = await get(app, "/api/agents/wochenbericht/month?tz=Europe/Berlin&month=2026-06&trigger=zweiter");
    assert.deepEqual((one.body.triggers as TriggerMonth[]).map((t) => t.trigger), ["zweiter"]);
    const mail = await get(app, "/api/agents/wochenbericht/month?trigger=post");
    assert.equal(mail.status, 404);
    assert.equal(mail.body.error, "Trigger on a schedule “post” does not exist.");
    assert.equal((await get(app, "/api/agents/gibt-es-nicht/month")).status, 404);
    assert.equal((await get(app, "/api/agents/wochenbericht/month?month=2026-13")).status, 400);
    assert.equal((await get(app, "/api/agents/wochenbericht/month?tz=Mars/Olympus")).status, 400);
    // Defaults: the current month in UTC
    const plain = await get(app, "/api/agents/wochenbericht/month");
    assert.equal(plain.body.tz, "UTC");
    assert.equal(plain.body.month, new Date().toISOString().slice(0, 7));
  }));

test("agents.month: was der Zeitplan im Monat noch starten wird, mit den Zeiten, gezählt wie month.planned der Übersicht; ausgeschaltet sagt er, warum nichts", () =>
  withServer(async (rt, app) => {
    await weekly(rt);
    // March 2027 has five Mondays; 07:00 in Berlin is 06:00 UTC in winter time, 05:00 from the 29th (summer time)
    let m = await month(app, "tz=Europe/Berlin&month=2027-03");
    const bericht = m.get("bericht")!;
    assert.equal(bericht.planned, 5);
    assert.deepEqual(bericht.next, ["2027-03-01T06:00:00.000Z", "2027-03-08T06:00:00.000Z", "2027-03-15T06:00:00.000Z", "2027-03-22T06:00:00.000Z", "2027-03-29T05:00:00.000Z"]);
    assert.deepEqual(
      bericht.planned_days.map((d) => [d.at, d.runs]),
      [
        ["2027-03-01", 1],
        ["2027-03-08", 1],
        ["2027-03-15", 1],
        ["2027-03-22", 1],
        ["2027-03-29", 1],
      ],
    );
    assert.deepEqual([bericht.ran, bericht.runs, bericht.idle], [0, [], undefined]);
    assert.deepEqual([m.get("zweiter")?.planned, m.get("zweiter")?.idle], [0, "earlier_trigger"]);
    // The same count as the overview's month, where this agent alone takes the schedule
    const metrics = (await get(app, "/api/metrics?tz=Europe/Berlin&month=2027-03")).body as { month: { planned: Array<{ at: string; runs: number }> } };
    assert.deepEqual(metrics.month.planned, bericht.planned_days);
    // In another zone the days follow the caller's calendar: 06:00 UTC is still the same day in New York
    m = await month(app, "tz=America/New_York&month=2027-03");
    assert.equal(m.get("bericht")?.planned_days[0]?.at, "2027-03-01");

    // The first trigger switched off: the second takes the occurrences
    let agent = await rt.agentRegistry.getAgent("wochenbericht");
    const triggers = agent!.spec.triggers.map((t) => (t.id === "bericht" ? { ...t, enabled: false } : t));
    assert.ok((await rt.agentRegistry.saveAgent({ ...agent!.spec, triggers })).ok);
    m = await month(app, "tz=Europe/Berlin&month=2027-03");
    assert.deepEqual([m.get("bericht")?.planned, m.get("bericht")?.idle], [0, "trigger_off"]);
    assert.deepEqual([m.get("zweiter")?.planned, m.get("zweiter")?.idle], [5, undefined]);

    // The agent switched off: nothing will start, and it says so
    agent = await rt.agentRegistry.getAgent("wochenbericht");
    assert.ok((await rt.agentRegistry.saveAgent({ ...agent!.spec, enabled: false })).ok);
    m = await month(app, "tz=Europe/Berlin&month=2027-03");
    assert.deepEqual([m.get("zweiter")?.planned, m.get("zweiter")?.next, m.get("zweiter")?.idle], [0, [], "agent_off"]);
    assert.deepEqual(((await get(app, "/api/metrics?tz=Europe/Berlin&month=2027-03")).body.month as Json).planned, [], "die Übersicht zählt ebenso nichts");

    // Switched on again, the source switched off
    agent = await rt.agentRegistry.getAgent("wochenbericht");
    assert.ok((await rt.agentRegistry.saveAgent({ ...agent!.spec, enabled: true })).ok);
    assert.ok((await rt.agentRegistry.saveSource({ name: "wochenplan", kind: "cron", enabled: false, params: { schedule: "0 7 * * 1", timezone: "Europe/Berlin" } })).ok);
    m = await month(app, "tz=Europe/Berlin&month=2027-03");
    assert.deepEqual([m.get("zweiter")?.planned, m.get("zweiter")?.idle], [0, "source_off"]);
  }));

test("agents.month über MCP: dieselbe Antwort wie über REST", () =>
  withServer(async (rt, app) => {
    await weekly(rt);
    await runAt(rt.store, "b1", "wochenbericht", "bericht", "2026-06-01T05:00:00.000Z", "succeeded");
    const rest = (await get(app, "/api/agents/wochenbericht/month?tz=Europe/Berlin&month=2026-06")).body;
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = new Client({ name: "ergando-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    try {
      const res = await client.callTool({ name: "agents_month", arguments: { name: "wochenbericht", tz: "Europe/Berlin", month: "2026-06" } });
      assert.notEqual(res.isError, true, JSON.stringify(res));
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? "{}") as Json;
      assert.deepEqual(body, rest);
      assert.equal((body.triggers as TriggerMonth[])[0]?.ran, 1);
    } finally {
      await client.close();
    }
  }));

test("agents.month: ein offener Lauf nennt den Schritt, an dem er steht — eine Frage, eine Freigabe, ein Stapel, ein Schlaf; ein beendeter keinen", () =>
  withServer(async (rt, app) => {
    await weekly(rt);
    const since = new Date().toISOString();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const hold = async (id: string, ev: NewEvent): Promise<void> => {
      const { epoch } = await seedRun(rt.store, { skill: "wochenbericht/bericht", agent: "wochenbericht", trigger: "bericht", mode: "agent", source: "wochenplan", runId: id, itemId: id, subject: id, status: "running" });
      await rt.store.appendEvent(id, epoch, ev);
    };
    await hold("m-frage", { type: "question.asked", data: { call_id: "q", question: "Welche Woche?", deadline: until }, status: "waiting_approval", current: { step: "question", tool: "human.ask", call: "q", until, since } });
    await hold("m-freigabe", { type: "approval.requested", data: { call_id: "a", tool: "mail.forward", args: {}, origin: "model" }, status: "waiting_approval", current: { step: "approval", tool: "mail.forward", call: "a", since } });
    await hold("m-stapel", {
      type: "wait.started",
      data: { call_id: "b", tool: "model", kind: "batch", due_at: until, deadline: until, turn: 1, provider: "anthropic-direkt" },
      status: "waiting",
      current: { step: "batch", tool: "model", call: "b", until, since },
      wait: { callId: "b", tool: "model", kind: "batch", due_at: until, deadline: until, batch: { provider: "anthropic-direkt", turn: 1, params: "{}" } },
    });
    await hold("m-schlaf", { type: "wait.started", data: {}, status: "waiting", current: { step: "wait", tool: "wait.timer", call: "w", until, since }, wait: { callId: "w", tool: "wait.timer", kind: "timer", due_at: until, deadline: until } });
    await seedRun(rt.store, { skill: "wochenbericht/bericht", agent: "wochenbericht", trigger: "bericht", mode: "agent", source: "wochenplan", runId: "m-fertig", itemId: "m-fertig", subject: "m-fertig", status: "succeeded" });
    const runs = (await month(app, "")).get("bericht")?.runs ?? [];
    assert.deepEqual(Object.fromEntries(runs.map((r) => [r.run_id, [r.status, r.step ?? null]])), {
      "m-frage": ["waiting_approval", "question"],
      "m-freigabe": ["waiting_approval", "approval"],
      "m-stapel": ["waiting", "batch"],
      "m-schlaf": ["waiting", "wait"],
      "m-fertig": ["succeeded", null],
    });
  }));

/** The runs of an agent the router made, by trigger */
async function routedTriggers(rt: Runtime, agent: string): Promise<string[]> {
  return (await rt.store.listRuns(50, { agent })).map((r) => r.trigger);
}

test("agents.month: die Termine gehen an den ersten Trigger, dessen match sie annimmt, wie beim Router; sonst sagt idle no_match", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "taeglich", kind: "cron", params: { schedule: "0 9 * * *", timezone: "UTC" } })).ok);
    const saved = await rt.agentRegistry.saveAgent({
      name: "b1",
      description: "b1",
      tools: ["notify.log"],
      triggers: [
        { id: "rechnungen", source: "taeglich", match: { subject_contains: ["Rechnung"] } },
        { id: "morgens", source: "taeglich", match: {} },
      ],
    });
    assert.ok(saved.ok, JSON.stringify(saved));
    const month = async (query: string): Promise<Map<string, TriggerMonth>> => {
      const res = await get(app, `/api/agents/b1/month?${query}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return new Map((res.body.triggers as TriggerMonth[]).map((t) => [t.trigger, t]));
    };
    const m = await month("tz=UTC&month=2027-03");
    assert.deepEqual([m.get("rechnungen")?.planned, m.get("rechnungen")?.idle], [0, "no_match"], "sein match nimmt keinen Termin an");
    assert.deepEqual([m.get("morgens")?.planned, m.get("morgens")?.idle], [31, undefined], "der Router gibt sie diesem");
    // A month gone by: judged by the schedule's next occurrence
    const past = await month("tz=UTC&month=2026-06");
    assert.deepEqual([past.get("rechnungen")?.idle, past.get("morgens")?.idle], ["no_match", undefined]);
    // The overview counts the same: one run a day
    const metrics = (await get(app, "/api/metrics?tz=UTC&month=2027-03")).body as { month: { planned: Array<{ at: string; runs: number }> } };
    assert.equal(metrics.month.planned.length, 31);
    assert.ok(metrics.month.planned.every((d) => d.runs === 1));

    // And the router agrees: the schedule's item of 09:00, collected and routed, becomes a run of "morgens"
    let clock = new Date("2027-03-01T08:59:00.000Z");
    const { db } = (rt.store as MongoStateStore).connection();
    const triggers = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, { db, inbox: rt.inbox, now: () => clock });
    try {
      await triggers.refresh();
      await triggers.pollAll((items) => rt.inbox.ingest(items));
      clock = new Date("2027-03-01T09:00:30.000Z");
      assert.equal((await triggers.pollAll((items) => rt.inbox.ingest(items))).items, 1);
      await routeInbox({ inbox: rt.inbox, store: rt.store, log: () => {} }, await rt.agentRegistry.listAgents(), new Map());
      assert.deepEqual(await routedTriggers(rt, "b1"), ["morgens"]);
    } finally {
      await triggers.disposeAll();
    }
  }));

test("agents.month: ein match auf die Uhrzeit im Betreff teilt die Termine eines Zeitplans zwischen zwei Triggern", () =>
  withServer(async (rt, app) => {
    // 09:00 and 17:00 in Berlin; the item's subject names the local time ("Zeitplan zweimal: 01.03.27, 09:00")
    assert.ok((await rt.agentRegistry.saveSource({ name: "zweimal", kind: "cron", params: { schedule: "0 9,17 * * *", timezone: "Europe/Berlin" } })).ok);
    const saved = await rt.agentRegistry.saveAgent({
      name: "c1",
      description: "c1",
      tools: ["notify.log"],
      triggers: [
        { id: "vormittag", source: "zweimal", match: { subject_regex: [", 09:00$"] } },
        { id: "rest", source: "zweimal", match: {} },
        { id: "nie", source: "zweimal", match: { subject_contains: ["Mitternacht"] } },
      ],
    });
    assert.ok(saved.ok, JSON.stringify(saved));
    const res = await get(app, "/api/agents/c1/month?tz=Europe/Berlin&month=2027-03");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = new Map((res.body.triggers as TriggerMonth[]).map((t) => [t.trigger, t]));
    assert.deepEqual([m.get("vormittag")?.planned, m.get("vormittag")?.next[0], m.get("vormittag")?.idle], [31, "2027-03-01T08:00:00.000Z", undefined]);
    assert.deepEqual([m.get("rest")?.planned, m.get("rest")?.next[0], m.get("rest")?.idle], [31, "2027-03-01T16:00:00.000Z", undefined]);
    assert.deepEqual([m.get("nie")?.planned, m.get("nie")?.idle], [0, "no_match"]);
    // A trigger whose match takes what an earlier one takes first
    const agent = await rt.agentRegistry.getAgent("c1");
    const triggers = [...agent!.spec.triggers, { id: "spaet", source: "zweimal", match: { subject_regex: ["09:00$"] } }];
    assert.ok((await rt.agentRegistry.saveAgent({ ...agent!.spec, triggers })).ok);
    const again = (await get(app, "/api/agents/c1/month?tz=Europe/Berlin&month=2027-03&trigger=spaet")).body.triggers as TriggerMonth[];
    assert.deepEqual([again[0]?.planned, again[0]?.idle], [0, "earlier_trigger"]);
  }));

test("agents.month und system.metrics: ein Zeitplan schneller als das Abholintervall startet einen Lauf je Durchlauf; der erste Termin des Monats zählt; die Kappung wird genannt", () =>
  withServer(async (rt, app) => {
    // Every ten seconds from 09:00 to 09:59 on 1 March: a pass every 30 s (POLL_INTERVAL_MS) takes one of three
    assert.ok((await rt.agentRegistry.saveSource({ name: "sekunden", kind: "cron", params: { schedule: "*/10 * 9 1 3 *", timezone: "UTC" } })).ok);
    // At midnight every day: the first lies on the month's first instant
    assert.ok((await rt.agentRegistry.saveSource({ name: "mitternacht", kind: "cron", params: { schedule: "0 0 * * *", timezone: "UTC" } })).ok);
    // Every quarter hour: 2976 occurrences in March, more than are counted
    assert.ok((await rt.agentRegistry.saveSource({ name: "viertel", kind: "cron", params: { schedule: "*/15 * * * *", timezone: "UTC" } })).ok);
    const saved = await rt.agentRegistry.saveAgent({
      name: "d1",
      description: "d1",
      tools: ["notify.log"],
      triggers: [
        { id: "schnell", source: "sekunden", match: {} },
        { id: "nachts", source: "mitternacht", match: {} },
        { id: "oft", source: "viertel", match: {} },
      ],
    });
    assert.ok(saved.ok, JSON.stringify(saved));
    const res = await get(app, "/api/agents/d1/month?tz=UTC&month=2027-03");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = new Map((res.body.triggers as Array<TriggerMonth & { planned_capped: boolean }>).map((t) => [t.trigger, t]));
    const schnell = m.get("schnell")!;
    assert.equal(schnell.planned, 120, "3600 s / 30 s");
    assert.deepEqual(schnell.next.slice(0, 3), ["2027-03-01T09:00:00.000Z", "2027-03-01T09:00:30.000Z", "2027-03-01T09:01:00.000Z"]);
    assert.equal(schnell.planned_capped, false);
    const nachts = m.get("nachts")!;
    assert.deepEqual([nachts.planned, nachts.next[0], nachts.planned_capped], [31, "2027-03-01T00:00:00.000Z", false]);
    const oft = m.get("oft")!;
    assert.deepEqual([oft.planned, oft.planned_capped], [2000, true], "gekappt, und es steht da");
    // The overview says so too; without the quarter-hour schedule nothing is capped
    const metrics = (await get(app, "/api/metrics?tz=UTC&month=2027-03")).body as { month: { planned: Array<{ runs: number }>; planned_capped: boolean } };
    assert.equal(metrics.month.planned_capped, true);
    assert.equal(metrics.month.planned.reduce((n, d) => n + d.runs, 0), 120 + 31 + 2000);
    const agent = await rt.agentRegistry.getAgent("d1");
    assert.ok((await rt.agentRegistry.saveAgent({ ...agent!.spec, triggers: agent!.spec.triggers.filter((t) => t.id !== "oft") })).ok);
    const without = (await get(app, "/api/metrics?tz=UTC&month=2027-03")).body as { month: { planned: Array<{ runs: number }>; planned_capped: boolean } };
    assert.deepEqual([without.month.planned_capped, without.month.planned.reduce((n, d) => n + d.runs, 0)], [false, 151]);
  }));
