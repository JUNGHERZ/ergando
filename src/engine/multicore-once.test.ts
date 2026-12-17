// Exactly once with several core processes on one database: two
// routers routing the same items at the same moment make one run per item and
// agent (the routes' unique keys), two outbox senders send each mail once, two
// webhook senders take each delivery once. Two connections to the same data
// stand for two processes; the work of each starts at the same moment.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withServer } from "../testing/server.js";
import { makeMongoTestStore } from "../testing/store.js";
import { mongoTestUri } from "../testing/mongo.js";
import { MongoStateStore } from "../core/store-mongo.js";
import { MongoRegistry } from "../registry/store-mongo.js";
import { buildTriggerRegistry } from "../triggers/index.js";
import { InboxStore } from "../core/inbox.js";
import { routeInbox } from "./router.js";
import { Runner } from "./runner.js";
import { ToolRegistry } from "../tools/registry.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import type { StateStore } from "../core/store.js";
import type { Sealed } from "../core/secret-box.js";

test("Zwei Router zugleich auf denselben Items: je Item und Agent genau ein Lauf", () =>
  withServer(async (rt) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake", params: { folder: "INBOX" } })).ok);
    for (const name of ["a1", "a2", "a3"]) {
      const res = await rt.agentRegistry.saveAgent({ name, description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: "eingang", match: { unseen_only: false } }] });
      assert.ok(res.ok, JSON.stringify(res));
    }
    await rt.triggers.refresh();
    const box = rt.triggers.resolveMail("eingang") as FakeMailAdapter;
    for (let i = 0; i < 12; i++) {
      await box.seed({ id: `m-${i}`, folder: "INBOX", from: "l@example.de", to: ["e@example.de"], subject: `Mail ${i}`, date: "2026-12-08T08:00:00.000Z", bodyText: "Text", seen: false, attachments: [] });
    }
    await rt.triggers.pollAll(async (items) => {
      await rt.inbox.ingest(items);
    });
    // The second process: its own connection, store and inbox on the same data
    const db = (rt.store as MongoStateStore).connection().db;
    const other = new MongoStateStore({ uri: await mongoTestUri(), dbName: db.databaseName });
    await other.init();
    try {
      const otherInbox = new InboxStore(other.connection().db);
      await otherInbox.init();
      const agents = await rt.agentRegistry.listAgents();
      const skills = new Map((await rt.agentRegistry.listSkills()).map((s) => [s.name, { name: s.name, version: s.version, body: s.body }]));
      const queued = await Promise.all([
        routeInbox({ store: rt.store, inbox: rt.inbox, log: () => {} }, agents, skills),
        routeInbox({ store: other, inbox: otherInbox, log: () => {} }, agents, skills),
      ]);
      assert.equal(queued[0]! + queued[1]!, 36, `twelve items for three agents, once over both (${queued.join(" + ")})`);
      const runs = await rt.store.listRuns(100);
      assert.equal(runs.length, 36);
      assert.equal(new Set(runs.map((r) => `${r.item_id}|${r.agent}`)).size, 36, "no item twice for an agent");
    } finally {
      await other.close();
    }
  }));

test("Zwei Prozesse holen dasselbe Postfach zugleich: jede Mail einmal im Eingang, je Mail ein Lauf, danach nichts mehr", () =>
  withServer(async (rt) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "eingang", kind: "fake", params: { folder: "INBOX" } })).ok);
    assert.ok((await rt.agentRegistry.saveAgent({ name: "a1", description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: "eingang", match: { unseen_only: false } }] })).ok);
    await rt.triggers.refresh();
    const box = rt.triggers.resolveMail("eingang") as FakeMailAdapter;
    for (let i = 0; i < 15; i++) {
      await box.seed({ id: `m-${i}`, folder: "INBOX", from: "l@example.de", to: ["e@example.de"], subject: `Mail ${i}`, date: "2026-12-08T08:00:00.000Z", bodyText: "Text", seen: false, attachments: [] });
    }
    // The second process: its own connection, registry, inbox and sources on the same data and the same mailbox
    const db = (rt.store as MongoStateStore).connection().db;
    const other = new MongoStateStore({ uri: await mongoTestUri(), dbName: db.databaseName });
    await other.init();
    try {
      const { client, db: otherDb } = other.connection();
      const otherRegistry = new MongoRegistry(client, otherDb);
      await otherRegistry.init();
      const otherInbox = new InboxStore(otherDb);
      await otherInbox.init();
      const otherTriggers = buildTriggerRegistry(rt.config, other, otherRegistry, { db: otherDb, inbox: otherInbox });
      await otherTriggers.refresh();
      try {
        // A pass a person asked for in each process at the same moment: both collect every source
        const fresh: string[][] = [[], []];
        await Promise.all([
          rt.triggers.pollAll(async (items) => void fresh[0]!.push(...(await rt.inbox.ingest(items))), undefined, { everySource: true }),
          otherTriggers.pollAll(async (items) => void fresh[1]!.push(...(await otherInbox.ingest(items))), undefined, { everySource: true }),
        ]);
        assert.equal(fresh[0]!.length + fresh[1]!.length, 15, `new over both: ${fresh[0]!.length} + ${fresh[1]!.length}`);
        assert.equal(await db.collection("inbox").countDocuments({}), 15, "each mail once in the inbox");
        // Routed in both at the same moment: one run per mail
        const agents = await rt.agentRegistry.listAgents();
        await Promise.all([
          routeInbox({ store: rt.store, inbox: rt.inbox, log: () => {} }, agents, new Map()),
          routeInbox({ store: other, inbox: otherInbox, log: () => {} }, agents, new Map()),
        ]);
        const runs = await rt.store.listRuns(100);
        assert.equal(runs.length, 15);
        assert.equal(new Set(runs.map((r) => r.item_id)).size, 15);
        // The mark stands behind the last mail: the next passes of both bring nothing
        const again: string[] = [];
        await Promise.all([
          rt.triggers.pollAll(async (items) => void again.push(...(await rt.inbox.ingest(items))), undefined, { everySource: true }),
          otherTriggers.pollAll(async (items) => void again.push(...(await otherInbox.ingest(items))), undefined, { everySource: true }),
        ]);
        assert.deepEqual(again, []);
      } finally {
        await otherTriggers.disposeAll();
      }
    } finally {
      await other.close();
    }
  }));

test("Ausgang über alle Prozesse: zwei Prozesse senden zugleich, jede Mail geht genau einmal hinaus", async () => {
  const t = await makeMongoTestStore();
  const dir = mkdtempSync(join(tmpdir(), "ergando-outbox-"));
  try {
    const other = await t.reopen();
    for (let i = 0; i < 10; i++) {
      const runId = `r-${i}`;
      await t.store.createRun({ runId, skill: "a/t", agent: "a", trigger: "t", itemId: `i-${i}`, mode: "agent" });
      const { epoch } = await t.store.claimRun(runId, "tot");
      await t.store.appendEvent(runId, epoch, { type: "run.escalation", data: {}, escalation: { skill: "a/t", message_id: `i-${i}`, subject: `Betreff ${i}`, reason: "unklar", notify: true } });
    }
    const sent: number[] = [];
    const sender = (store: StateStore, owner: string) =>
      new Runner(
        {
          mail: new FakeMailAdapter(join(dir, owner)),
          store,
          ablageRoot: join(dir, "ablage"),
          model: "x",
          owner,
          log: () => {},
          notifyEscalation: async (info) => {
            sent.push(info.escalationId);
            await new Promise((r) => setTimeout(r, 10));
          },
        },
        new ToolRegistry(),
      );
    const [a, b] = await Promise.all([sender(t.store, "eins").flushOutbox(), sender(other, "zwei").flushOutbox()]);
    assert.equal(a + b, 10);
    assert.equal(sent.length, 10, "each mail once");
    assert.equal(new Set(sent).size, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await t.cleanup();
  }
});

test("Webhooks über alle Prozesse: zwei Absender nehmen zugleich, jede Zustellung genau einer", async () => {
  const t = await makeMongoTestStore();
  try {
    const other = await t.reopen();
    await t.store.createWebhook({ id: "wh-1", url: "https://example.de/hook", events: ["run.finished"], agents: [], description: "", secret: { v: 1 } as unknown as Sealed, secret_prefix: "whsec_x" });
    for (let i = 0; i < 12; i++) {
      const runId = `r-${i}`;
      await t.store.createRun({ runId, skill: "a/t", agent: "a", trigger: "t", itemId: `i-${i}`, mode: "agent" });
      const { epoch } = await t.store.claimRun(runId, "p");
      await t.store.appendEvent(runId, epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    }
    const [a, b] = await Promise.all([t.store.claimDeliveries("eins", 20, 60_000), other.claimDeliveries("zwei", 20, 60_000)]);
    const ids = [...a, ...b].map((d) => d.id);
    assert.equal(ids.length, 12, `${a.length} + ${b.length}`);
    assert.equal(new Set(ids).size, 12, "no delivery taken twice");
  } finally {
    await t.cleanup();
  }
});
