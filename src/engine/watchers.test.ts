// Watchers: wait.until puts a run to sleep until a
// condition holds that Ergando checks itself, without a model: another run
// has ended, a new mail in the run's source matches, a page over https answers
// as expected. The run wakes with the value seen, its deadline wakes it in any
// case, and a check that keeps failing wakes it with check_failing. A page is
// reached over https only, on hosts the agent names, never at an internal
// address, without following redirects.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner, type RunnerDeps } from "./runner.js";
import { jobFromAgent, type Job } from "./jobs.js";
import { evaluate, fireDueWaits } from "./waits.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerWaitTools, planUntil } from "../tools/wait.js";
import { guardedGet, isInternalAddress, urlProblem, type HttpAnswer } from "../tools/watch-http.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { makeTestRegistry } from "../testing/registry.js";
import { withServer } from "../testing/server.js";
import { effectiveTrigger } from "../registry/narrow.js";
import { Agent } from "../registry/schema.js";
import { mailToItem, type IncomingItem } from "../triggers/types.js";
import type { MailMessage } from "../core/types.js";
import type { StateStore } from "../core/store.js";
import type { WaitFiredData } from "../core/run-log.js";

const AGENT = {
  name: "beobachter",
  description: "Beobachtet",
  tools: ["wait.until", "notify.log"],
  policy: { watch_hosts: ["status.example.com"] },
  triggers: [{ id: "auftraege", source: "eingang", match: { unseen_only: false }, task: "Warte, bis der Auftrag versandt ist." }],
};

function mail(id: string, subject = `Auftrag ${id}`): MailMessage {
  return { id, folder: "INBOX", from: "kunde@example.de", to: ["postfach@example.de"], subject, date: "2026-12-08T08:00:00.000Z", bodyText: "Bitte melden.", seen: false, attachments: [] };
}

const watchTurn = (args: Record<string, unknown>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id: "tu_watch", name: "wait.until", args }],
  content: [{ type: "tool_use", id: "tu_watch", name: "wait__until", input: args }],
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

function tools(): ToolRegistry {
  const t = new ToolRegistry();
  registerMailTools(t);
  registerNotifyTools(t);
  registerWaitTools(t);
  return t;
}

async function env(answers: ModelTurn[], store?: StateStore) {
  const dir = mkdtempSync(join(tmpdir(), "ergando-watch-"));
  const reg = store ? undefined : await makeTestRegistry();
  const requests: ModelCallOptions[] = [];
  const model = async (o: ModelCallOptions): Promise<ModelTurn> => {
    requests.push(structuredClone(o));
    return answers[requests.length - 1] ?? endTurn("Ergebnis: fertig.");
  };
  const s = (store ?? reg!.store) as StateStore;
  const deps: RunnerDeps = { mail: new FakeMailAdapter(join(dir, "mailbox")), store: s, ablageRoot: join(dir, "ablage"), model: "test-model", log: () => {}, callModel: model };
  return {
    store: s,
    requests,
    runner: () => new Runner(deps, tools()),
    cleanup: async () => {
      await reg?.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const itemOf = (j: Job, msg: MailMessage): IncomingItem => mailToItem(j.effective.source, msg.folder, msg);

/** One round of the pool at the time the watcher is due next */
async function nextRound(store: StateStore, runId: string, deps: Parameters<typeof fireDueWaits>[1] = {}): Promise<number> {
  const [w] = await store.waitsOf(runId);
  return fireDueWaits(store, { ...deps, now: new Date(Date.parse(w!.due_at) + 1_000) });
}

test("Wächter: eine Seite springt nach drei Prüfungen um, der Lauf wacht mit dem gesehenen Wert in einem Datenblock auf", async () => {
  const e = await env([
    watchTurn({ check: "http", url: "https://status.example.com/orders/17", json_path: "order.status", equals: "shipped", every: "5m", deadline: "8h", note: "Dann Kunden informieren." }),
    endTurn("Ergebnis: versandt."),
  ]);
  try {
    const job = jobFromAgent(AGENT);
    const msg = mail("m-1");
    const first = await e.runner().processWithItem(job, itemOf(job, msg), msg);
    assert.equal(first.status, "sleeping");
    const [wait] = await e.store.waitsOf(first.runId!);
    assert.deepEqual([wait?.kind, wait?.every_ms, wait?.check?.kind], ["until", 300_000, "http"]);
    assert.ok(Math.abs(Date.parse(wait!.due_at) - (Date.now() + 300_000)) < 60_000, "die erste Prüfung nach 5 Minuten");

    const pages = ["open", "packing", "shipped"];
    const asked: string[] = [];
    const httpGet = async (url: string): Promise<HttpAnswer> => {
      asked.push(url);
      return { status: 200, body: JSON.stringify({ order: { id: 17, status: pages[asked.length - 1] } }) };
    };
    assert.equal(await nextRound(e.store, first.runId!, { httpGet }), 0);
    assert.equal((await e.store.waitsOf(first.runId!))[0]?.last_seen, 'Status 200 · order.status = "open"');
    assert.equal(await nextRound(e.store, first.runId!, { httpGet }), 0);
    assert.equal(await nextRound(e.store, first.runId!, { httpGet }), 1, "bei der dritten Prüfung springt sie um");
    assert.equal(asked.length, 3);
    assert.equal(e.requests.length, 1, "geprüft ohne Modell");

    const fired = (await e.store.eventsByRun(first.runId!)).find((ev) => ev.type === "wait.fired")?.data as WaitFiredData;
    assert.deepEqual([fired.reason, fired.checks, fired.observed], ["condition", 3, 'Status 200 · order.status = "shipped"']);
    const queued = await e.store.getRun(first.runId!);
    await e.runner().runQueued(queued!, job, itemOf(job, msg));
    const result = JSON.stringify(e.requests[1]!.messages[e.requests[1]!.messages.length - 1]!.content);
    assert.match(result, /Geweckt \(condition\): Die Bedingung des Wächters ist eingetreten/);
    assert.match(result, /DATENBLOCK [0-9a-f]{12} — ZULETZT GESEHENER WERT/);
    assert.match(result, /order\.status = .{0,8}shipped/);
    assert.match(result, /Deine Notiz: Dann Kunden informieren/);
  } finally {
    await e.cleanup();
  }
});

test("Wächter: eine Prüfung, die immer scheitert, weckt nach fünf Versuchen mit check_failing; die Frist weckt mit deadline", async () => {
  const e = await env([watchTurn({ check: "http", url: "https://status.example.com/x", deadline: "8h" }), endTurn("Ergebnis: aufgegeben.")]);
  try {
    const job = jobFromAgent(AGENT);
    const first = await e.runner().processWithItem(job, itemOf(job, mail("m-2")), mail("m-2"));
    const failing = async (): Promise<HttpAnswer> => {
      throw new Error("Verbindung abgelehnt");
    };
    for (let i = 1; i < 5; i++) {
      assert.equal(await nextRound(e.store, first.runId!, { httpGet: failing }), 0, `Versuch ${i}`);
      assert.equal((await e.store.waitsOf(first.runId!))[0]?.failures, i);
    }
    assert.equal(await nextRound(e.store, first.runId!, { httpGet: failing }), 1);
    const fired = (await e.store.eventsByRun(first.runId!)).find((ev) => ev.type === "wait.fired")?.data as WaitFiredData;
    assert.deepEqual([fired.reason, fired.error, fired.checks], ["check_failing", "Verbindung abgelehnt", 5]);
  } finally {
    await e.cleanup();
  }
  const d = await env([watchTurn({ check: "http", url: "https://status.example.com/x", deadline: "2h", every: "30m" })]);
  try {
    const job = jobFromAgent(AGENT);
    const run = await d.runner().processWithItem(job, itemOf(job, mail("m-3")), mail("m-3"));
    const [w] = await d.store.waitsOf(run.runId!);
    const never = async (): Promise<HttpAnswer> => ({ status: 503, body: "" });
    assert.equal(await fireDueWaits(d.store, { httpGet: never, now: new Date(Date.parse(w!.deadline) + 1_000) }), 1);
    const fired = (await d.store.eventsByRun(run.runId!)).find((ev) => ev.type === "wait.fired")?.data as WaitFiredData;
    assert.equal(fired.reason, "deadline");
  } finally {
    await d.cleanup();
  }
});

test("Wächter: ein Host, den der Agent nicht mehr nennt, gilt sofort: die Prüfung geht nicht hinaus, der Lauf wacht auf", async () => {
  const e = await env([watchTurn({ check: "http", url: "https://status.example.com/x", deadline: "8h" })]);
  try {
    const job = jobFromAgent(AGENT);
    const run = await e.runner().processWithItem(job, itemOf(job, mail("m-4")), mail("m-4"));
    let asked = 0;
    const httpGet = async (): Promise<HttpAnswer> => {
      asked++;
      return { status: 200, body: "" };
    };
    assert.equal(await nextRound(e.store, run.runId!, { httpGet, triggerNow: async () => ({ hosts: [], match: {}, minCheckMs: 60_000 }) }), 1);
    assert.equal(asked, 0, "kein Abruf");
    const fired = (await e.store.eventsByRun(run.runId!)).find((ev) => ev.type === "wait.fired")?.data as WaitFiredData;
    assert.equal(fired.reason, "check_failing");
    assert.match(fired.error ?? "", /watch_hosts ist leer/);
  } finally {
    await e.cleanup();
  }
});

test("Wächter: ein anderer Lauf endet; eine passende neue Mail in der Quelle des Laufs kommt", () =>
  withServer(async (rt) => {
    // The run waits for another run to end
    await rt.store.createRun({ runId: "r-anderer", skill: "x/y", agent: "x", trigger: "y", itemId: "i-x", mode: "agent" });
    const e = await env([watchTurn({ check: "run", run_id: "r-anderer", deadline: "1d", every: "1m" })], rt.store);
    try {
      const job = jobFromAgent(AGENT);
      const run = await e.runner().processWithItem(job, itemOf(job, mail("m-5")), mail("m-5"));
      assert.equal(await nextRound(rt.store, run.runId!), 0, "der andere läuft noch");
      await rt.store.requestCancel("r-anderer", { by: "Test" });
      assert.equal(await nextRound(rt.store, run.runId!), 1);
      const fired = (await rt.store.eventsByRun(run.runId!)).find((ev) => ev.type === "wait.fired")?.data as WaitFiredData;
      assert.deepEqual([fired.reason, fired.observed], ["condition", "Lauf r-anderer: cancelled"]);
    } finally {
      await e.cleanup();
    }
    // The run waits for a mail whose subject names a delivery note
    const m = await env([watchTurn({ check: "mail", subject_contains: ["Lieferschein"], deadline: "1d", every: "1m" })], rt.store);
    try {
      const job = jobFromAgent(AGENT);
      const own = mail("m-6");
      await rt.inbox.ingest([itemOf(job, own)]);
      const run = await m.runner().processWithItem(job, itemOf(job, own), own);
      await rt.inbox.ingest([itemOf(job, mail("m-7", "Rechnung 12"))]);
      assert.equal(await nextRound(rt.store, run.runId!, { inbox: rt.inbox }), 0, "keine passende Mail");
      await rt.inbox.ingest([itemOf(job, mail("m-8", "Lieferschein 4711"))]);
      assert.equal(await nextRound(rt.store, run.runId!, { inbox: rt.inbox }), 1);
      const fired = (await rt.store.eventsByRun(run.runId!)).find((ev) => ev.type === "wait.fired")?.data as WaitFiredData;
      assert.match(fired.observed ?? "", /Betreff: Lieferschein 4711/);
    } finally {
      await m.cleanup();
    }
  }));

test("Wächter: nur https, Port 443, Hosts aus der Policy, nie eine interne Adresse; eine Weiterleitung ist eine Antwort, kein Weg", async () => {
  const hosts = ["status.example.com"];
  assert.equal(urlProblem("https://status.example.com/a?b=1", hosts), null);
  assert.match(urlProblem("http://status.example.com/a", hosts) ?? "", /Nur https/);
  assert.match(urlProblem("https://status.example.com:8443/a", hosts) ?? "", /Port 443/);
  assert.match(urlProblem("https://evil.example/a", hosts) ?? "", /steht nicht unter den Hosts/);
  assert.match(urlProblem("https://user:pw@status.example.com/", hosts) ?? "", /Zugangsdaten/);
  assert.match(urlProblem("https://10.0.0.1/", ["10.0.0.1"]) ?? "", /keine IP-Adressen/);
  for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00:ec2::254", "fe80::1", "::ffff:127.0.0.1", "64:ff9b::a00:1"]) {
    assert.equal(isInternalAddress(a), true, a);
  }
  for (const a of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) assert.equal(isInternalAddress(a), false, a);
  // A name that resolves to a loopback address is refused before any connection
  await assert.rejects(guardedGet("https://localhost/status"), /interne Adresse/);
  // A redirect is an answer like any other: with an expectation of 200 it does not count
  const c = { kind: "http" as const, url: "https://status.example.com/a", status: 200 };
  assert.equal((evaluate(c, { status: 301, body: "" }, undefined) as { met: boolean }).met, false);
  // The tool refuses a host outside the agent's list before the run sleeps
  const plan = planUntil({ check: "http", url: "https://evil.example/x", deadline: "1h" }, Date.now(), { max_wait_ms: 86_400_000, min_check_ms: 60_000, watch_hosts: hosts });
  assert.match((plan as { error: string }).error, /steht nicht unter den Hosts/);
  assert.match((planUntil({ check: "http", url: "https://status.example.com/x", deadline: "1h", every: "10s" }, Date.now(), { max_wait_ms: 86_400_000, min_check_ms: 60_000, watch_hosts: hosts }) as { error: string }).error, /policy.min_check_interval/);
  // changed: against the first value seen
  const ch = { kind: "http" as const, url: "https://status.example.com/a", json_path: "v", changed: true };
  const firstSeen = evaluate(ch, { status: 200, body: '{"v":1}' }, undefined) as { met: boolean; baseline?: string };
  assert.deepEqual([firstSeen.met, firstSeen.baseline], [false, "1"]);
  assert.equal((evaluate(ch, { status: 200, body: '{"v":1}' }, "1") as { met: boolean }).met, false);
  assert.equal((evaluate(ch, { status: 200, body: '{"v":2}' }, "1") as { met: boolean }).met, true);
});

test("Wächter beim Speichern: ein Trigger darf weniger Hosts nennen und seltener prüfen, nie mehr und nie öfter", () => {
  const agent = Agent.parse({
    ...AGENT,
    policy: { watch_hosts: ["status.example.com", "api.example.com"], min_check_interval: "5m" },
    triggers: [{ ...AGENT.triggers[0]!, policy: { watch_hosts: ["status.example.com", "evil.example.com"], min_check_interval: "1m" } }],
  });
  const { effective, issues } = effectiveTrigger(agent, agent.triggers[0]!);
  assert.ok(issues.some((i) => i.path === "policy.watch_hosts" && i.message.includes("evil.example.com")));
  assert.ok(issues.some((i) => i.path === "policy.min_check_interval"));
  assert.deepEqual(effective.policy.watch_hosts, ["status.example.com"]);
  assert.equal(effective.policy.min_check_ms, 300_000);
});
