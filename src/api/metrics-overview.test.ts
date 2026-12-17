// system.metrics gives the overview all its figures in one call,
// by the calendar of the caller's time zone: today, the last hours, this week,
// the days of a month, the cache hit rate over all agents and the daily budget
// of every agent that has one. The calendar instants come from src/core/zoned.ts.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { StateStore } from "../core/store.js";
import { startOfZonedDay, startOfZonedHour, startOfZonedWeek, zonedInstant, zonedIsoWeek, zonedMonth, zonedMonthRange, zonedParts, zonedWeeks } from "../core/zoned.js";

type Json = Record<string, unknown>;

async function get(app: FastifyInstance, url: string) {
  const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
  return { status: res.statusCode, body: res.json() as Json };
}

/** A run of `agent` started at `at` (ISO) with the end it is given */
async function runAt(store: StateStore, id: string, agent: string, at: string, status: "succeeded" | "escalated" | "failed"): Promise<void> {
  await seedRun(store, { skill: `${agent}/t`, agent, trigger: "t", mode: "agent", source: "eingang", runId: id, itemId: id, subject: id, status, summary: { detail: id } });
  await (store as MongoStateStore).connection().db.collection("runs").updateOne({ run_id: id }, { $set: { ts_start: at } });
}

const iso = (n: number): string => new Date(n).toISOString();

test("Kalender in einer Zeitzone: Mitternacht über die Sommerzeit, Wochenbeginn, Monatsgrenzen, halbe Stunden", () => {
  // Berlin goes to summer time on 29 March 2026: that midnight is still winter time (UTC+1)
  assert.equal(iso(startOfZonedDay(Date.parse("2026-03-29T12:00:00Z"), "Europe/Berlin")), "2026-03-28T23:00:00.000Z");
  assert.equal(iso(startOfZonedDay(Date.parse("2026-03-30T12:00:00Z"), "Europe/Berlin")), "2026-03-29T22:00:00.000Z");
  // and back on 25 October
  assert.equal(iso(startOfZonedDay(Date.parse("2026-10-25T12:00:00Z"), "Europe/Berlin")), "2026-10-24T22:00:00.000Z");
  // 23:30 UTC on a Sunday is Monday in Berlin: the week starts that very midnight
  assert.equal(iso(startOfZonedWeek(Date.parse("2026-12-06T23:30:00Z"), "Europe/Berlin")), "2026-12-06T23:00:00.000Z");
  assert.equal(iso(startOfZonedWeek(Date.parse("2026-12-09T10:00:00Z"), "UTC")), "2026-12-07T00:00:00.000Z");
  // A month runs from its first local midnight to the next month's, December into January
  assert.deepEqual(
    Object.values(zonedMonthRange("2026-12", "Europe/Berlin")).map(iso),
    ["2026-11-30T23:00:00.000Z", "2026-12-31T23:00:00.000Z"],
  );
  assert.equal(zonedMonth(Date.parse("2026-11-30T23:30:00Z"), "Europe/Berlin"), "2026-12");
  // ISO weeks: 1 January 2027 is a Friday and still in 2026's week 53; 4 January 2027 starts week 1
  assert.equal(zonedIsoWeek(Date.parse("2027-01-01T12:00:00Z"), "UTC"), "2026-W53");
  assert.equal(zonedIsoWeek(Date.parse("2027-01-04T12:00:00Z"), "UTC"), "2027-W01");
  assert.equal(zonedIsoWeek(Date.parse("2026-12-09T12:00:00Z"), "Europe/Berlin"), "2026-W50");
  // Kolkata is UTC+5:30: its hours start at half past
  assert.equal(iso(startOfZonedHour(Date.parse("2026-12-09T10:10:00Z"), "Asia/Kolkata")), "2026-12-09T09:30:00.000Z");
  assert.equal(iso(startOfZonedHour(Date.parse("2026-12-09T10:10:00Z"), "Asia/Kolkata", 7)), "2026-12-09T02:30:00.000Z");
});

test("Kalender: Mitternacht, die übersprungen wird, die doppelte Stunde im Herbst, Jahre vor 100", () => {
  // Santiago and Havana jump from midnight to 01:00: the day begins where they jump, on the day itself
  assert.equal(iso(startOfZonedDay(Date.parse("2026-09-06T16:00:00Z"), "America/Santiago")), "2026-09-06T04:00:00.000Z");
  assert.equal(zonedParts(startOfZonedDay(Date.parse("2026-09-06T16:00:00Z"), "America/Santiago"), "America/Santiago").day, 6);
  assert.equal(iso(startOfZonedDay(Date.parse("2026-03-08T17:00:00Z"), "America/Havana")), "2026-03-08T05:00:00.000Z");
  // Berlin's 02:00 on 29 March 2026 never shows: the hour begins where the clocks jump to 03:00 (01:00 UTC)
  assert.equal(iso(zonedInstant("Europe/Berlin", 2026, 3, 29, 2)), "2026-03-29T01:00:00.000Z");
  // 02:00 on 25 October 2026 shows twice: the first; the start of an hour never lies after the instant
  assert.equal(iso(zonedInstant("Europe/Berlin", 2026, 10, 25, 2)), "2026-10-25T00:00:00.000Z");
  assert.equal(iso(zonedInstant("Europe/Berlin", 2026, 10, 25, 3)), "2026-10-25T02:00:00.000Z");
  for (const at of ["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"]) {
    const start = startOfZonedHour(Date.parse(at), "Europe/Berlin");
    assert.ok(start <= Date.parse(at) && Date.parse(at) - start < 2 * 3_600_000, `${at}: ${iso(start)}`);
  }
  // Days and months run over as with Date.UTC; years before 100 stay what they are (Date.UTC reads 99 as 1999)
  assert.equal(iso(zonedInstant("UTC", 2027, 2, 30)), "2027-03-02T00:00:00.000Z");
  assert.equal(iso(zonedInstant("UTC", 99, 5, 1)), "0099-05-01T00:00:00.000Z");
  assert.deepEqual(Object.values(zonedMonthRange("0099-05", "UTC")).map(iso), ["0099-05-01T00:00:00.000Z", "0099-06-01T00:00:00.000Z"]);
});

test("Kalender: zwölf Wochen nach dem Kalender, die älteste ab ihrem Montag über die Zeitumstellung hinweg", () => {
  // From 10 December 2026 in Berlin: the oldest Monday, 21 September, still had summer time (UTC+2)
  const weeks = zonedWeeks(Date.parse("2026-12-10T12:00:00Z"), "Europe/Berlin", 12);
  assert.deepEqual([iso(weeks[0]!.start), weeks[0]!.key], ["2026-09-20T22:00:00.000Z", "2026-W39"]);
  assert.deepEqual([iso(weeks[11]!.start), weeks[11]!.key], ["2026-12-06T23:00:00.000Z", "2026-W50"]);
  assert.deepEqual(weeks.map((w) => w.key), Array.from({ length: 12 }, (_, i) => `2026-W${39 + i}`));
  // Across the turn of the year, in a zone without daylight saving time
  const turn = zonedWeeks(Date.parse("2027-01-06T12:00:00Z"), "UTC", 3);
  assert.deepEqual(turn.map((w) => [iso(w.start), w.key]), [
    ["2026-12-21T00:00:00.000Z", "2026-W52"],
    ["2026-12-28T00:00:00.000Z", "2026-W53"],
    ["2027-01-04T00:00:00.000Z", "2027-W01"],
  ]);
});

test("system.metrics: die älteste der zwölf Wochen zählt ab ihrem lokalen Montag, auch über eine Zeitumstellung; ein Monat vor 1970 wird abgewiesen", () =>
  withServer(async (rt, app) => {
    // Zones that set their clocks back at different times of the year (where the old bound came an hour late): in
    // many weeks one of them did within the last twelve; the calendar test above holds the rule on fixed dates
    const zones = ["Europe/Berlin", "America/New_York", "Australia/Sydney", "America/Santiago", "Pacific/Auckland"];
    const firsts = zones.map((tz, i) => {
      // The Monday eleven weeks before this week's, by the calendar; 00:30 local on it
      const p = zonedParts(startOfZonedWeek(Date.now(), tz), tz);
      return { tz, agent: `w${i}`, at: zonedInstant(tz, p.year, p.month, p.day - 77) + 30 * 60_000 };
    });
    for (const f of firsts) await runAt(rt.store, `run-${f.agent}`, f.agent, iso(f.at), "succeeded");
    for (const f of firsts) {
      const res = await get(app, `/api/metrics?tz=${f.tz}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const weeks = res.body.weeks as { keys: string[]; agents: Array<{ agent: string; runs: number[] }> };
      assert.equal(weeks.keys[0], zonedIsoWeek(f.at, f.tz));
      assert.equal(weeks.agents.find((w) => w.agent === f.agent)?.runs[0], 1, `${f.tz}: der Lauf um 00:30 am ersten Montag zählt in der ersten Woche`);
    }

    // A month is YYYY-MM from 1970 to 2999: 0099 is no year 1999
    for (const month of ["0099-05", "1969-12", "3000-01"]) {
      assert.equal((await get(app, `/api/metrics?month=${month}`)).status, 400, month);
      assert.equal((await get(app, `/api/agents/w0/month?month=${month}`)).status, 400, month);
    }
    const last = await get(app, "/api/metrics?month=2999-12&tz=UTC");
    assert.equal(last.status, 200);
    assert.deepEqual([(last.body.month as Json).from, (last.body.month as Json).to], ["2999-12-01T00:00:00.000Z", "3000-01-01T00:00:00.000Z"]);
  }));

test("system.metrics liefert die Zahlen der Übersicht in einem Aufruf: heute, Stunden, Woche, Monat, Cache und Tagesbudget", () =>
  withServer(async (rt, app) => {
    // A month in the past, by Berlin's calendar: 30 November 23:30 UTC is already 1 December there
    await runAt(rt.store, "m1", "a", "2026-11-10T09:00:00.000Z", "succeeded");
    await runAt(rt.store, "m2", "a", "2026-11-30T23:30:00.000Z", "escalated");
    await runAt(rt.store, "m3", "a", "2026-12-02T08:00:00.000Z", "failed");
    // Today, a second ago (UTC, the default zone)
    const now = Date.now();
    await runAt(rt.store, "t1", "b", iso(now - 1000), "succeeded");
    // An agent with a daily budget
    const saved = await rt.agentRegistry.saveAgent({ name: "b", description: "mit Budget", tools: ["notify.log"], triggers: [], budget: { max_runs_per_day: 5 } });
    assert.ok(saved.ok, JSON.stringify(saved));
    await (rt.store as MongoStateStore).connection().db.collection("runs").updateOne({ run_id: "t1" }, { $set: { started_at: iso(now - 1000) } });

    const res = await get(app, "/api/metrics?tz=Europe/Berlin&month=2026-12&hours=4");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = res.body as {
      tz: string;
      today: { total: number };
      hours: Array<{ at: string; runs: number }>;
      week: { total: number };
      month: { month: string; from: string; to: string; days: Array<Json> };
      cache: { read: number; input: number; hit_rate: number | null };
      agents: Array<{ cache_read: number; cache_input?: number }>;
      budgets: Array<Json>;
    };
    assert.equal(m.tz, "Europe/Berlin");
    assert.equal(m.month.month, "2026-12");
    assert.deepEqual([m.month.from, m.month.to], ["2026-11-30T23:00:00.000Z", "2026-12-31T23:00:00.000Z"]);
    // November's run stays out, the one at 23:30 UTC on 30 November counts on 1 December
    assert.deepEqual(
      m.month.days.filter((d) => String(d.at) < "2026-12-03").map((d) => [d.at, d.runs, d.escalated, d.failed]),
      [
        ["2026-12-01", 1, 1, 0],
        ["2026-12-02", 1, 0, 1],
      ],
    );
    // Today and this week hold the run of a second ago; the last hours count it in the current one
    assert.ok(m.today.total >= 1 && m.week.total >= m.today.total, JSON.stringify([m.today.total, m.week.total]));
    assert.ok(m.hours.length >= 1 && m.hours.at(-1)!.runs >= 1, JSON.stringify(m.hours));
    // The cache over all agents adds up what each agent reports
    assert.equal(m.cache.read, m.agents.reduce((s, a) => s + a.cache_read, 0));
    assert.equal(m.cache.input, m.agents.reduce((s, a) => s + (a.cache_input ?? 0), 0));
    // Only agents with a budget, with what counts against it today
    assert.deepEqual(m.budgets, [{ agent: "b", runs_today: 1, tokens_today: 0, max_runs_per_day: 5 }]);
    // Twelve ISO weeks per agent, the current one last (the list of agents)
    const weeks = (res.body as { weeks: { keys: string[]; agents: Array<{ agent: string; runs: number[] }> } }).weeks;
    assert.equal(weeks.keys.length, 12);
    assert.equal(weeks.keys.at(-1), zonedIsoWeek(Date.now(), "Europe/Berlin"));
    assert.ok((weeks.agents.find((w) => w.agent === "b")?.runs.at(-1) ?? 0) >= 1, JSON.stringify(weeks));

    // Defaults: UTC and the current month; an unknown zone or month is refused
    const plain = (await get(app, "/api/metrics")).body as { tz: string; month: { month: string }; hours: unknown[] };
    assert.equal(plain.tz, "UTC");
    assert.equal(plain.month.month, zonedMonth(Date.now(), "UTC"));
    assert.equal((await get(app, "/api/metrics?tz=Mars/Olympus")).status, 400);
    assert.equal((await get(app, "/api/metrics?month=2026-13")).status, 400);
  }));

test("system.metrics nennt die Läufe, die Zeitpläne im Monat noch starten werden, je Tag im Kalender des Aufrufers", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "taeglich", kind: "cron", params: { schedule: "0 9 * * *", timezone: "Europe/Berlin" } })).ok);
    // Two agents take the daily schedule, one of them twice (it counts once), a third has its trigger switched off
    for (const [name, triggers] of [
      ["c1", [{ id: "a", source: "taeglich", match: {} }, { id: "b", source: "taeglich", match: {} }]],
      ["c2", [{ id: "a", source: "taeglich", match: {} }]],
      ["c3", [{ id: "a", source: "taeglich", match: {}, enabled: false }]],
    ] as const) {
      const saved = await rt.agentRegistry.saveAgent({ name, description: name, tools: ["notify.log"], triggers: triggers as never });
      assert.ok(saved.ok, JSON.stringify(saved));
    }
    // A month ahead: every day of March 2027 at 09:00 in Berlin, two runs each
    const ahead = (await get(app, "/api/metrics?tz=Europe/Berlin&month=2027-03")).body as { month: { planned: Array<{ at: string; runs: number }> } };
    assert.equal(ahead.month.planned.length, 31);
    assert.deepEqual(ahead.month.planned[0], { at: "2027-03-01", runs: 2 });
    assert.ok(ahead.month.planned.every((p) => p.runs === 2));
    // 09:00 in Berlin is still the same day in New York's calendar, only earlier
    const ny = (await get(app, "/api/metrics?tz=America/New_York&month=2027-03")).body as { month: { planned: Array<{ at: string }> } };
    assert.equal(ny.month.planned[0]?.at, "2027-03-01");
    // A month gone by has nothing planned
    const past = (await get(app, "/api/metrics?tz=Europe/Berlin&month=2026-01")).body as { month: { planned: unknown[] } };
    assert.deepEqual(past.month.planned, []);
  }));
