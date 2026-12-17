// What a source did: its last fetch in the list,
// kept across a restart, with the source's own words when it failed and none
// of the database's; where it stands (a mailbox's mark, a schedule's position)
// and what came in today, duplicates counted; its newest items with what
// became of each (a run per agent with its number, a duplicate, no run, not
// routed yet) over REST and MCP; and a test step by step with durations that
// changes nothing — no mark moves, no mail is downloaded, nothing reaches the inbox.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { MongoServerError } from "mongodb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOKEN, withServer } from "../testing/server.js";
import { FakeImapServer } from "../testing/fake-imap.js";
import { buildTriggerRegistry, type TriggerRegistry } from "../triggers/index.js";
import { routeInbox } from "../engine/router.js";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import type { MailMessage } from "../core/types.js";

type Json = Record<string, unknown>;

const WEBHOOK_ON = { TRIGGER_WEBHOOK_ENABLED: "true", WEBHOOK_TOKEN: "hook-token" };

async function call(app: FastifyInstance, method: "GET" | "POST", url: string): Promise<{ status: number; body: Json }> {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, ...(method === "POST" ? { payload: {} } : {}) });
  return { status: res.statusCode, body: res.json<Json>() };
}

function mail(id: string, subject: string): MailMessage {
  return { id, folder: "INBOX", from: "lieferant@example.de", to: ["eingang@example.de"], subject, date: new Date().toISOString(), bodyText: "Text", seen: false, attachments: [] };
}

/** A pass of the sources into the inbox, as the loop does */
const poll = (rt: Runtime, triggers: TriggerRegistry = rt.triggers) => triggers.pollAll((items) => rt.inbox.ingest(items));

/** The trigger registry with the IMAP connections of a fake server in place of the runtime's */
async function withImap(rt: Runtime, server: FakeImapServer): Promise<TriggerRegistry> {
  const { db } = (rt.store as MongoStateStore).connection();
  const triggers = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, { db, inbox: rt.inbox, imapClient: () => () => server.client() });
  await rt.triggers.disposeAll();
  rt.triggers = triggers;
  return triggers;
}

async function imapSource(rt: Runtime, name = "postfach"): Promise<void> {
  process.env.ERGANDO_TEST_IMAP_PASSWORD = "geheim";
  const saved = await rt.agentRegistry.saveSource({ name, kind: "imap", params: { host: "imap.test", user: "postfach@example.de", password: "${env:ERGANDO_TEST_IMAP_PASSWORD}" } });
  assert.ok(saved.ok, JSON.stringify(saved));
  const loaded = await rt.triggers.refresh();
  assert.deepEqual(loaded.errors, []);
}

/** The documents of the marks, as text: what a test must leave as it is */
async function marks(rt: Runtime): Promise<string> {
  const { db } = (rt.store as MongoStateStore).connection();
  return JSON.stringify(await db.collection("cursors").find({}).sort({ _id: 1 }).toArray());
}

test("Quellen: die letzte Abholung steht in der Liste und übersteht einen Neustart; scheitert die Quelle, sagt sie warum, die Datenbank nicht", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake", params: { start: "all" } })).ok);
    await rt.triggers.refresh();
    const before = await call(app, "GET", "/api/sources");
    const fresh = (before.body.sources as Json[])[0]!;
    assert.deepEqual([fresh.fetch, fresh.last_item_at], [null, null], "vor dem ersten Durchlauf nichts");
    const box = rt.triggers.resolveMail("eingang") as FakeMailAdapter;
    await box.seed(mail("m-1", "Rechnung 1"));
    await box.seed(mail("m-2", "Rechnung 2"));
    assert.deepEqual((await poll(rt)).errors, []);
    const row = ((await call(app, "GET", "/api/sources")).body.sources as Json[])[0]!;
    const fetch = row.fetch as Json;
    assert.equal(fetch.ok, true);
    assert.deepEqual([fetch.items, fetch.fresh, fetch.duplicates], [2, 2, 0]);
    assert.equal(fetch.ok_at, fetch.at);
    assert.equal(typeof fetch.ms, "number");
    assert.ok(typeof row.last_item_at === "string" && row.last_item_at <= String(fetch.at));

    // Restarted: a new registry on the same database still knows the last fetch
    const { db } = (rt.store as MongoStateStore).connection();
    await rt.triggers.disposeAll();
    rt.triggers = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, { db, inbox: rt.inbox, vault: rt.vault ?? null });
    await rt.triggers.refresh();
    const again = ((await call(app, "GET", "/api/sources/eingang")).body.source as Json).fetch as Json;
    assert.equal(again.at, fetch.at, "nach dem Neustart dieselbe Abholung");

    // The database fails on the way into the inbox: the list says so, the driver's words stay in the server log
    await box.seed(mail("m-3", "Rechnung 3"));
    const errors: string[] = [];
    const keep = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      await rt.triggers.pollAll(async () => {
        throw new MongoServerError({ message: "Verbindung zu 10.9.8.7:27017 verloren" });
      });
    } finally {
      console.error = keep;
    }
    assert.ok(errors.some((e) => e.includes("10.9.8.7")), "das Server-Log hat die Einzelheiten");
    const listed = await app.inject({ method: "GET", url: "/api/sources", headers: { authorization: `Bearer ${TOKEN}` } });
    assert.ok(!listed.body.includes("10.9.8.7"), "die API nennt keinen Host der Datenbank");
    const failed = (listed.json<{ sources: Json[] }>().sources[0]!.fetch ?? {}) as Json;
    assert.deepEqual([failed.ok, failed.stage, failed.error], [false, "store", undefined]);
    assert.equal(failed.ok_at, fetch.at, "die letzte gute Abholung bleibt stehen");
    assert.deepEqual([failed.items, failed.fresh], [2, 2], "und was sie brachte");
  }));

test("Quellen: scheitert ein Postfach beim Abholen, nennt die Liste den Grund; die nächste gute Abholung löst ihn ab", () =>
  withServer(async (rt, app) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const triggers = await withImap(rt, server);
    try {
      await imapSource(rt);
      assert.deepEqual((await poll(rt)).errors, [], "neu angebunden: die Marke steht oben");
      server.breakAt = (command) => command === "select";
      const res = await poll(rt);
      assert.equal(res.errors.length, 1);
      const broken = ((await call(app, "GET", "/api/sources/postfach")).body.source as Json).fetch as Json;
      assert.deepEqual([broken.ok, broken.stage], [false, "collect"]);
      assert.match(String(broken.error), /Socket closed unexpectedly/);
      server.breakAt = undefined;
      server.deliver("INBOX", "neu-1@example.de", "Neu 1");
      assert.deepEqual((await poll(rt)).errors, []);
      const healed = ((await call(app, "GET", "/api/sources/postfach")).body.source as Json).fetch as Json;
      assert.deepEqual([healed.ok, healed.stage, healed.error, healed.items], [true, undefined, undefined, 1]);
    } finally {
      await triggers.disposeAll();
    }
  }));

test("Quellen: sources.get nennt die Marke eines Postfachs und den Stand eines Zeitplans, und was heute kam, Doppeltes gezählt", () =>
  withServer(async (rt, app) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const triggers = await withImap(rt, server);
    try {
      await imapSource(rt);
      const none = (await call(app, "GET", "/api/sources/postfach?tz=Europe/Berlin")).body.source as Json;
      assert.equal(none.mark, null, "vor dem ersten Durchlauf keine Marke");
      await poll(rt);
      server.deliver("INBOX", "a@example.de", "Rechnung A");
      server.deliver("INBOX", "b@example.de", "Rechnung B");
      await poll(rt);
      // The same mail a second time (sent to two addresses that land here): the inbox had it already
      server.deliver("INBOX", "a@example.de", "Rechnung A");
      await poll(rt);
      const src = (await call(app, "GET", "/api/sources/postfach?tz=Europe/Berlin")).body.source as Json;
      const mark = src.mark as Json;
      assert.deepEqual([mark.kind, mark.folder, mark.uidvalidity, mark.last_uid], ["mailbox", "INBOX", 1, 3]);
      assert.equal(typeof mark.checked_at, "string");
      const today = src.today as Json;
      assert.deepEqual([today.items, today.duplicates, today.tz], [2, 1, "Europe/Berlin"]);
      assert.equal(((src.fetch as Json).duplicates), 1, "die letzte Abholung brachte ein doppeltes");
      const zone = await call(app, "GET", "/api/sources/postfach?tz=Mond/Basis");
      assert.equal(zone.status, 400, "eine unbekannte Zeitzone wird abgewiesen");

      // A schedule: its position and its next time
      assert.ok((await rt.agentRegistry.saveSource({ name: "morgens", kind: "cron", params: { schedule: "0 7 * * *", timezone: "Europe/Berlin" } })).ok);
      await rt.triggers.refresh();
      await poll(rt);
      const cron = ((await call(app, "GET", "/api/sources/morgens")).body.source as Json).mark as Json;
      assert.equal(cron.kind, "schedule");
      assert.equal(cron.timezone, "Europe/Berlin");
      assert.ok(Date.parse(String(cron.next)) > Date.now(), "der nächste Termin liegt vorn");
      assert.ok(Date.parse(String(cron.position)) <= Date.now());
    } finally {
      await triggers.disposeAll();
    }
  }));

test("Quellen: sources.items nennt die neuesten Items und was daraus wurde — je Agent der Lauf mit Nummer, doppelt, ohne Lauf, noch nicht verteilt; über REST und MCP", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "shop", kind: "webhook" })).ok);
    for (const name of ["buchhaltung", "lager"]) {
      const res = await rt.agentRegistry.saveAgent({ name, description: name, tools: ["notify.log"], triggers: [{ id: "rechnungen", source: "shop", match: { subject_contains: ["invoice"] } }] });
      assert.ok(res.ok, JSON.stringify(res));
    }
    await rt.triggers.refresh();
    const post = async (event: string, key?: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/trigger/webhook/shop",
        headers: { authorization: "Bearer hook-token", ...(key ? { "idempotency-key": key } : {}) },
        payload: { event, order: { id: 7719 } },
      });
      assert.equal(res.statusCode, 202, res.body);
      return res.json<{ duplicate?: boolean }>();
    };
    await post("invoice.created", "k-7719");
    await post("order.paid");
    // The router makes the runs (the workers are not started here, so they stay queued)
    await routeInbox({ inbox: rt.inbox, store: rt.store, log: () => {} }, await rt.agentRegistry.listAgents(), new Map());
    assert.equal((await post("invoice.created", "k-7719")).duplicate, true, "derselbe Schlüssel: doppelt");
    await post("invoice.storno");

    const got = await call(app, "GET", "/api/sources/shop/items?limit=10");
    assert.equal(got.status, 200);
    const items = got.body.items as Json[];
    assert.deepEqual(
      items.map((i) => [i.subject, i.outcome, i.duplicate]),
      [
        ["[webhook:shop] invoice.storno", "pending", false],
        ["[webhook:shop] invoice.created", "duplicate", true],
        ["[webhook:shop] order.paid", "no_run", false],
        ["[webhook:shop] invoice.created", "run", false],
      ],
    );
    const runs = items[3]!.runs as Json[];
    assert.deepEqual(runs.map((r) => [r.agent, r.trigger, r.status]), [["buchhaltung", "rechnungen", "queued"], ["lager", "rechnungen", "queued"]]);
    assert.deepEqual(runs.map((r) => r.no).sort(), [1, 2], "jeder Lauf mit seiner Nummer");
    for (const r of runs) assert.equal((await rt.store.getRun(String(r.run_id)))?.agent, r.agent);
    assert.equal(items[1]!.item_id, items[3]!.item_id, "der doppelte ist dasselbe Item");
    assert.deepEqual(items[1]!.runs, []);
    assert.equal(((await call(app, "GET", "/api/sources/shop/items?limit=2")).body.items as Json[]).length, 2);
    assert.equal((await call(app, "GET", "/api/sources/gibt-es-nicht/items")).status, 404);

    // The same over MCP
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = new Client({ name: "ergando-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    try {
      const res = await client.callTool({ name: "sources_items", arguments: { name: "shop", limit: 10 } });
      assert.notEqual(res.isError, true, JSON.stringify(res));
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? "{}";
      assert.deepEqual((JSON.parse(text) as { items: Json[] }).items.map((i) => i.outcome), ["pending", "duplicate", "no_run", "run"]);
    } finally {
      await client.close();
    }
  }, WEBHOOK_ON));

/** Puts a queued run where a step leaves it: on a question or an approval (waiting_approval), asleep or on a batch (waiting) */
async function holdAt(rt: Runtime, runId: string, step: "question" | "approval" | "wait" | "batch"): Promise<void> {
  const { epoch } = await rt.store.claimRun(runId, "test");
  const since = new Date().toISOString();
  const until = new Date(Date.now() + 86_400_000).toISOString();
  const call = `c-${runId}`;
  if (step === "question")
    await rt.store.appendEvent(runId, epoch, { type: "question.asked", data: { call_id: call, question: "Welcher Ordner?", deadline: until }, status: "waiting_approval", current: { step, tool: "human.ask", call, until, since } });
  else if (step === "approval")
    await rt.store.appendEvent(runId, epoch, {
      type: "approval.requested",
      data: { call_id: call, tool: "mail.forward", args: { to: "buchhaltung@example.de" }, origin: "model" },
      status: "waiting_approval",
      current: { step, tool: "mail.forward", call, since },
    });
  else if (step === "wait")
    await rt.store.appendEvent(runId, epoch, { type: "wait.started", data: {}, status: "waiting", current: { step, tool: "wait.timer", call, until, since }, wait: { callId: call, tool: "wait.timer", kind: "timer", due_at: until, deadline: until } });
  else
    await rt.store.appendEvent(runId, epoch, {
      type: "wait.started",
      data: { call_id: call, tool: "model", kind: "batch", due_at: until, deadline: until, turn: 1, provider: "anthropic-direkt" },
      status: "waiting",
      current: { step, tool: "model", call, until, since },
      wait: { callId: call, tool: "model", kind: "batch", due_at: until, deadline: until, batch: { provider: "anthropic-direkt", turn: 1, params: "{}" } },
    });
}

test("Quellen: sources.items nennt bei einem offenen Lauf den Schritt, an dem er steht — eine Frage und eine Freigabe in waiting_approval, ein Stapel und ein Schlaf in waiting; ein beendeter oder wartender Lauf in der Schlange hat keinen", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "shop", kind: "webhook" })).ok);
    const saved = await rt.agentRegistry.saveAgent({ name: "buchhaltung", description: "Rechnungen", tools: ["notify.log"], triggers: [{ id: "alles", source: "shop", match: {} }] });
    assert.ok(saved.ok, JSON.stringify(saved));
    await rt.triggers.refresh();
    const events = ["frage", "freigabe", "stapel", "schlaf", "fertig", "neu"];
    for (const event of events) {
      const res = await app.inject({ method: "POST", url: "/trigger/webhook/shop", headers: { authorization: "Bearer hook-token" }, payload: { event } });
      assert.equal(res.statusCode, 202, res.body);
    }
    await routeInbox({ inbox: rt.inbox, store: rt.store, log: () => {} }, await rt.agentRegistry.listAgents(), new Map());
    const bySubject = new Map((await rt.store.listRuns(10, { agent: "buchhaltung" })).map((r) => [r.subject.replace("[webhook:shop] ", ""), r.run_id]));
    assert.deepEqual([...bySubject.keys()].sort(), [...events].sort());
    await holdAt(rt, bySubject.get("frage")!, "question");
    await holdAt(rt, bySubject.get("freigabe")!, "approval");
    await holdAt(rt, bySubject.get("stapel")!, "batch");
    await holdAt(rt, bySubject.get("schlaf")!, "wait");
    // One that waited on a question and ended: its step is gone with it
    await holdAt(rt, bySubject.get("fertig")!, "question");
    assert.equal((await rt.store.requestCancel(bySubject.get("fertig")!, { by: "test" }))?.status, "cancelled");

    const got = await call(app, "GET", "/api/sources/shop/items?limit=10");
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const step = new Map(
      (got.body.items as Array<{ subject: string; runs: Json[] }>).map((i) => [i.subject.replace("[webhook:shop] ", ""), i.runs.map((r) => [r.status, r.step ?? null])]),
    );
    assert.deepEqual(Object.fromEntries(step), {
      frage: [["waiting_approval", "question"]],
      freigabe: [["waiting_approval", "approval"]],
      stapel: [["waiting", "batch"]],
      schlaf: [["waiting", "wait"]],
      fertig: [["cancelled", null]],
      neu: [["queued", null]],
    });
  }, WEBHOOK_ON));

test("Quellen: der Test eines IMAP-Postfachs zeigt Verbinden, Ordner und neue Mails mit Dauer und verändert nichts", () =>
  withServer(async (rt, app) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    server.deliver("INBOX", "alt@example.de", "Alt");
    const triggers = await withImap(rt, server);
    try {
      await imapSource(rt);
      // Before the first pass: a newly connected mailbox begins at its mark, nothing is waiting
      const first = (await call(app, "POST", "/api/sources/postfach/test")).body;
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(first.new_items, 0);
      assert.equal(((first.steps as Json[])[2] as Json).mark, null);
      await poll(rt);
      for (const n of [1, 2, 3]) server.deliver("INBOX", `neu-${n}@example.de`, `Neu ${n}`);
      const before = { marks: await marks(rt), inbox: (await rt.inbox.counts()).total, fetched: server.counts.get("fetch-source") ?? 0, clients: server.clients.length };

      const res = await call(app, "POST", "/api/sources/postfach/test");
      assert.equal(res.status, 200);
      const body = res.body;
      assert.deepEqual([body.ok, body.enabled, body.folder, body.uidvalidity, body.new_items], [true, true, "INBOX", 1, 3]);
      const steps = body.steps as Json[];
      assert.deepEqual(steps.map((s) => [s.step, s.ok]), [["connect", true], ["folder", true], ["new", true]]);
      for (const s of steps) assert.equal(typeof s.ms, "number");
      assert.ok(typeof body.ms === "number" && body.ms >= steps.reduce((n, s) => n + Number(s.ms), 0) - 3);
      assert.deepEqual([steps[1]!.folder, steps[1]!.exists, steps[1]!.uidvalidity, steps[1]!.uidnext], ["INBOX", 4, 1, 5]);
      assert.deepEqual(steps[2]!.mark, { uidvalidity: 1, last_uid: 1 });

      // Nothing changed: the mark, the inbox, no mail downloaded; on a connection of its own, closed again
      assert.equal(await marks(rt), before.marks, "keine Marke bewegt");
      assert.equal((await rt.inbox.counts()).total, before.inbox, "nichts in der Inbox");
      assert.equal(server.counts.get("fetch-source") ?? 0, before.fetched, "keine Mail heruntergeladen");
      assert.equal(server.clients.length, before.clients + 1, "eine eigene Verbindung");
      assert.equal(server.clients.at(-1)?.usable, false, "danach abgemeldet");
      // What the test counted is what the next pass brings
      const pass = await triggers.pollAll((items) => rt.inbox.ingest(items));
      assert.equal(pass.items, 3);

      // A folder that cannot be opened: the step that failed, with its message, after the one that went through
      server.breakAt = (command) => command === "select";
      const broken = (await call(app, "POST", "/api/sources/postfach/test")).body;
      assert.equal(broken.ok, false);
      assert.deepEqual((broken.steps as Json[]).map((s) => [s.step, s.ok]), [["connect", true], ["folder", false]]);
      assert.match(String(broken.error), /Socket closed unexpectedly/);
      assert.equal(broken.folder, "INBOX");
    } finally {
      await triggers.disposeAll();
    }
  }));

test("Quellen: der Test eines Postfachs hat eine Frist für alles zusammen, nicht je Schritt, und schließt danach seine Verbindung", () =>
  withServer(async (rt, app) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    server.deliver("INBOX", "alt@example.de", "Alt");
    const { db } = (rt.store as MongoStateStore).connection();
    // A deadline of 2 s for the test (30 s in the runtime)
    const triggers = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, { db, inbox: rt.inbox, imapClient: () => () => server.client(), testTimeoutMs: 2_000 });
    await rt.triggers.disposeAll();
    rt.triggers = triggers;
    try {
      await imapSource(rt);
      await poll(rt);
      // A slow server: opening the folder and searching take 0.9 s each, every step stays below 2 s, all of them do not
      server.delay = (command) => (command === "select" || command === "search" ? 900 : 0);
      const started = Date.now();
      const res = await call(app, "POST", "/api/sources/postfach/test");
      const took = Date.now() - started;
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, false, JSON.stringify(res.body));
      assert.ok(took < 2_600, `the test took ${took} ms`);
      assert.deepEqual((res.body.steps as Json[]).map((s) => [s.step, s.ok]), [["connect", true], ["folder", true], ["new", false]]);
      assert.match(String(res.body.error), /binnen 2 s keine Antwort/);
      assert.equal(server.clients.at(-1)?.usable, false, "die Verbindung des Tests ist zu");
      // The commands still under way end on the closed connection
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    } finally {
      await triggers.disposeAll();
    }
  }));

test("Quellen: new_items ist, was der nächste Durchlauf bringt, höchstens max_emails oder 25 Einträge; waiting alles, was wartet", () =>
  withServer(async (rt, app) => {
    // A mailbox with 30 mails and max_emails 25 (MAX_EMAILS_PER_RUN)
    assert.ok((await rt.agentRegistry.saveSource({ name: "demo", kind: "fake", params: { start: "all" } })).ok);
    await rt.triggers.refresh();
    const box = rt.triggers.resolveMail("demo") as FakeMailAdapter;
    for (let i = 0; i < 30; i++) await box.seed(mail(`m-${i}`, `Mail ${i}`));
    const before = (await call(app, "POST", "/api/sources/demo/test")).body;
    assert.deepEqual([before.new_items, before.waiting], [25, 30]);
    const step = (before.steps as Json[]).find((s) => s.step === "new")!;
    assert.deepEqual([step.new_items, step.waiting, step.max_emails], [25, 30, 25]);
    assert.equal((await poll(rt)).items, 25, "so viele bringt der Durchlauf");
    const after = (await call(app, "POST", "/api/sources/demo/test")).body;
    assert.deepEqual([after.new_items, after.waiting], [5, 5]);
    assert.equal((await poll(rt)).items, 5);

    // A manual source: a pass takes 25 entries
    assert.ok((await rt.agentRegistry.saveSource({ name: "hand", kind: "manual" })).ok);
    await rt.triggers.refresh();
    for (let i = 0; i < 30; i++) await rt.triggers.enqueueManual("hand", { subject: `Auftrag ${i}`, text: "x" });
    const manual = (await call(app, "POST", "/api/sources/hand/test")).body;
    assert.deepEqual([manual.new_items, manual.waiting], [25, 30]);
    assert.deepEqual([((manual.steps as Json[])[0] as Json).new_items, ((manual.steps as Json[])[0] as Json).waiting], [25, 30]);
    assert.equal((await poll(rt)).items, 25, "so viele bringt der Durchlauf");
    assert.deepEqual([(await call(app, "POST", "/api/sources/hand/test")).body.new_items, (await call(app, "POST", "/api/sources/hand/test")).body.waiting], [5, 5]);
    await poll(rt);

    // ... and at most 32 MB of files: four entries of 8 MB, the fifth waits
    for (let i = 0; i < 5; i++) await rt.triggers.enqueueManual("hand", { subject: `Groß ${i}`, files: [{ filename: "scan.bin", data: Buffer.alloc(8 * 1024 * 1024) }] });
    const big = (await call(app, "POST", "/api/sources/hand/test")).body;
    assert.deepEqual([big.new_items, big.waiting], [4, 5]);
  }));

test("Quellen: der Test eines Demo-Postfachs, eines Zeitplans, einer manuellen Quelle und eines Webhooks, ohne etwas zu verändern", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "demo", kind: "fake", params: { start: "all" } })).ok);
    await rt.triggers.refresh();
    const box = rt.triggers.resolveMail("demo") as FakeMailAdapter;
    await box.seed(mail("d-1", "Eins"));
    await box.seed(mail("d-2", "Zwei"));
    const demo = (await call(app, "POST", "/api/sources/demo/test")).body;
    assert.deepEqual((demo.steps as Json[]).map((s) => s.step), ["folder", "new"], "ein Demo-Postfach verbindet sich nicht");
    assert.deepEqual([demo.ok, demo.new_items, ((demo.steps as Json[])[0] as Json).exists], [true, 2, 2], "start: all, noch ohne Marke: alle");
    assert.equal((await rt.inbox.counts()).total, 0);
    await poll(rt);
    await box.seed(mail("d-3", "Drei"));
    assert.equal((await call(app, "POST", "/api/sources/demo/test")).body.new_items, 1);

    // A schedule: its next time; an occurrence due since its position counts, and the position stays
    assert.ok((await rt.agentRegistry.saveSource({ name: "taeglich", kind: "cron", params: { schedule: "0 7 * * *", timezone: "UTC" } })).ok);
    await rt.triggers.refresh();
    await poll(rt);
    const { db } = (rt.store as MongoStateStore).connection();
    const cursors = db.collection<{ _id: string; value: string }>("cursors");
    const key = (await cursors.findOne({ _id: { $regex: "^cron:taeglich" } } as never))?._id;
    assert.ok(key);
    await cursors.updateOne({ _id: key }, { $set: { value: new Date(Date.now() - 3 * 86_400_000).toISOString() } });
    const kept = await marks(rt);
    const cron = (await call(app, "POST", "/api/sources/taeglich/test")).body;
    assert.deepEqual((cron.steps as Json[]).map((s) => [s.step, s.ok]), [["schedule", true], ["new", true]]);
    assert.equal(cron.new_items, 1, "verpasste Termine werden ein Item");
    assert.ok(Number(((cron.steps as Json[])[1] as Json).missed) >= 1);
    assert.ok(Date.parse(String(((cron.steps as Json[])[0] as Json).next)) > Date.now());
    assert.equal(await marks(rt), kept, "der Stand bleibt");

    // A manual source: the entries waiting
    assert.ok((await rt.agentRegistry.saveSource({ name: "hand", kind: "manual" })).ok);
    await rt.triggers.refresh();
    await rt.triggers.enqueueManual("hand", { subject: "Bitte prüfen", text: "x" });
    const manual = (await call(app, "POST", "/api/sources/hand/test")).body;
    assert.deepEqual([manual.ok, manual.new_items, ((manual.steps as Json[])[0] as Json).step], [true, 1, "queue"]);

    // A webhook while the server takes no posts: the test says so
    assert.ok((await rt.agentRegistry.saveSource({ name: "shop", kind: "webhook" })).ok);
    const hook = (await call(app, "POST", "/api/sources/shop/test")).body;
    assert.equal(hook.ok, false);
    assert.match(String(hook.error), /TRIGGER_WEBHOOK_ENABLED/);
    assert.equal(((hook.steps as Json[])[0] as Json).path, "/trigger/webhook/shop");

    // Switched off: not ready, no steps
    assert.ok((await rt.agentRegistry.saveSource({ name: "demo", kind: "fake", enabled: false, params: { start: "all" } })).ok);
    const off = (await call(app, "POST", "/api/sources/demo/test")).body;
    assert.deepEqual([off.ok, off.enabled, off.steps], [false, false, []]);
  }));
