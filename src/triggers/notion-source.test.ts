// Notion as a trigger source, against the fake of Notion's API
// shaped like a real "Aufgaben" database: a page that comes into the filter
// (a person sets Status to "Bereit") is one item, once, however often it is
// edited while it waits; Ergando's own edits start nothing; a page that leaves
// and comes back is a new item; a restart, a failed look and two looks at once
// lose and double nothing; `start: now` leaves what waits already; one look
// does bounded work. End to end: the page starts exactly one run, the
// agent reads it, sets its status, appends its result and comments.

import { strict as assert } from "node:assert";
import test from "node:test";
import { CursorStore } from "./cron.js";
import { NotionTriggerSource, type NotionSourceParams } from "./notion-source.js";
import { makeTestStore } from "../testing/store.js";
import { withFakeNotion, type FakeNotion } from "../testing/fake-notion.js";
import { withServer } from "../testing/server.js";
import { runTriggersOnce } from "../engine/loop.js";
import { Runner } from "../engine/runner.js";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { itemId } from "../core/ids.js";

const READY = { property: "Status", status: { equals: "Bereit" } };

async function withCursors<T>(fn: (cursors: CursorStore) => Promise<T>): Promise<T> {
  const t = await makeTestStore();
  try {
    const { db } = (t.store as MongoStateStore).connection();
    return await fn(new CursorStore(db));
  } finally {
    await t.cleanup();
  }
}

function source(fake: FakeNotion, cursors: CursorStore, database: string, params: Partial<NotionSourceParams> = {}, name = "aufgaben"): NotionTriggerSource {
  return new NotionTriggerSource(name, { token: fake.token, database, filter: READY, start: "now", max_pages: 10, ...params }, cursors, {
    client: { baseUrl: fake.url, sleep: async () => {} },
  });
}

/** A look as pollAll does it: collect, the inbox has them, commit */
async function look(src: NotionTriggerSource): Promise<string[]> {
  const items = await src.collect();
  await src.commit(items.map((i) => i.id));
  return items.map((i) => i.payload.subject);
}

test("Quelle: start now, einmal je Episode, eigene Bearbeitungen starten nichts, raus und wieder rein ist neu", () =>
  withFakeNotion((fake) =>
    withCursors(async (cursors) => {
      const { tasks } = fake.liveLike();
      const waiting = fake.addPage(tasks.dataSource, { Aufgabe: "Wartet schon", Status: "Bereit" });
      const src = source(fake, cursors, tasks.database);
      assert.deepEqual(await look(src), [], "start now: was schon wartet, kommt nicht");
      fake.edit(tasks.page, { Status: "Bereit" });
      const items = await src.collect();
      assert.equal(items.length, 1);
      const [item] = items;
      assert.equal(item!.payload.subject, "Testseite zusammenfassen");
      assert.equal(item!.kind, "notion");
      assert.equal(item!.payload.meta?.page_id, tasks.page);
      assert.equal(item!.payload.meta?.data_source, tasks.dataSource);
      assert.equal(item!.payload.meta?.database, tasks.database);
      assert.deepEqual(item!.thread, [tasks.page]);
      // The title heads the text, on one line; outside the data block only the subject, cut
      assert.match(item!.payload.bodyText, /^Titel: Testseite zusammenfassen\n\nEigenschaften:\nStatus: Bereit\nErgebnis: –/);
      assert.match(item!.payload.bodyText, /## Notiz/);
      assert.equal(item!.folder, "Aufgaben");
      await src.commit([item!.id]);
      assert.deepEqual(await look(src), [], "einmal");
      fake.edit(tasks.page, { "Priorität": "hoch" });
      fake.setMarkdown(tasks.page, "Neuer Inhalt");
      assert.deepEqual(await look(src), [], "eine Bearbeitung, während sie wartet, startet nichts");
      fake.edit(tasks.page, { Ergebnis: "Teilergebnis" }, "bot");
      assert.deepEqual(await look(src), [], "die eigene Bearbeitung startet nichts");
      fake.edit(tasks.page, { Status: "Erledigt" }, "bot");
      assert.deepEqual(await look(src), []);
      fake.edit(tasks.page, { Status: "Bereit" });
      const again = await src.collect();
      assert.equal(again.length, 1, "raus und wieder rein: neu");
      assert.notEqual(again[0]!.id, item!.id);
      await src.commit(again.map((i) => i.id));
      const own = fake.addPage(tasks.dataSource, { Aufgabe: "Von Ergando", Status: "Offen" }, "", { by: "bot" });
      fake.edit(own, { Status: "Bereit" }, "bot");
      assert.deepEqual(await look(src), [], "eine Seite, die Ergando selbst in den Filter setzt, startet nichts");
      fake.edit(own, { "Priorität": "mittel" });
      assert.deepEqual(await look(src), [], "auch nicht, wenn ein Mensch sie danach bearbeitet, solange sie bleibt");
      fake.edit(waiting, { Status: "Offen" });
      assert.deepEqual(await look(src), []);
      fake.edit(waiting, { Status: "Bereit" });
      assert.deepEqual(await look(src), ["Wartet schon"], "die alte Seite kommt, sobald sie neu hineinkommt");
      const mark = await src.mark();
      assert.deepEqual({ ...mark, checked_at: "x" }, { kind: "notion", data_source: tasks.dataSource, in_filter: 3, delivered: 2, waiting: 0, checked_at: "x" });
    }),
  ));

test("Quelle: ein Lauf ohne commit, ein Fehler beim Bauen und ein Neustart verlieren und verdoppeln nichts", () =>
  withFakeNotion((fake) =>
    withCursors(async (cursors) => {
      const { tasks } = fake.liveLike();
      const src = source(fake, cursors, tasks.database);
      await look(src);
      fake.edit(tasks.page, { Status: "Bereit" });
      const second = fake.addPage(tasks.dataSource, { Aufgabe: "Zweite", Status: "Offen" });
      fake.edit(second, { Status: "Bereit" });
      // The item of the second page fails to build: that page waits for the next look, the other comes (one page
      // does not fail the look), nothing is lost
      fake.fail({ status: 400, code: "validation_error", when: (r) => r.method === "GET" && r.path === `/v1/pages/${second}` });
      const partial = await src.collect();
      assert.deepEqual(
        partial.map((i) => i.payload.meta?.page_id),
        [tasks.page],
      );
      const first = await src.collect();
      assert.equal(first.length, 2, "der nächste Blick bringt beide");
      // The inbox did not take them (no commit): the next look and a restarted process build the same IDs
      const again = await src.collect();
      assert.deepEqual(again.map((i) => i.id).sort(), first.map((i) => i.id).sort());
      const restarted = source(fake, cursors, tasks.database);
      const afterRestart = await restarted.collect();
      assert.deepEqual(afterRestart.map((i) => i.id).sort(), first.map((i) => i.id).sort());
      await restarted.commit(afterRestart.map((i) => i.id));
      assert.deepEqual(await look(restarted), [], "nach dem commit nichts doppelt");
      assert.deepEqual(await look(source(fake, cursors, tasks.database)), [], "auch nicht nach einem weiteren Neustart");
      assert.equal(first[0]!.id, itemId("notion", "aufgaben", `${first[0]!.payload.meta?.page_id}@${first[0]!.payload.meta?.entered_at}`));
    }),
  ));

test("Quelle: zwei Blicke zugleich liefern dieselben IDs; ein Blick liefert höchstens max_pages, der Rest beim nächsten", () =>
  withFakeNotion((fake) =>
    withCursors(async (cursors) => {
      const { tasks } = fake.liveLike();
      const a = source(fake, cursors, tasks.database, { max_pages: 4 });
      const b = source(fake, cursors, tasks.database, { max_pages: 4 });
      await look(a);
      const pages = Array.from({ length: 6 }, (_, i) => fake.addPage(tasks.dataSource, { Aufgabe: `Seite ${i}`, Status: "Offen" }));
      for (const p of pages) fake.edit(p, { Status: "Bereit" });
      const [fromA, fromB] = await Promise.all([a.collect(), b.collect()]);
      const ids = new Set([...fromA, ...fromB].map((i) => i.id));
      assert.equal(ids.size, 4, "dieselben vier, keine fünfte");
      assert.deepEqual(
        fromA.map((i) => i.payload.subject).sort(),
        ["Seite 0", "Seite 1", "Seite 2", "Seite 3"],
        "die ältesten zuerst",
      );
      await a.commit(fromA.map((i) => i.id));
      await b.commit(fromB.map((i) => i.id));
      assert.deepEqual((await look(a)).sort(), ["Seite 4", "Seite 5"]);
      assert.deepEqual(await look(b), []);
    }),
  ));

test("Quelle: start all liefert, was schon wartet; ein anderer Filter beginnt neu; test ändert nichts", () =>
  withFakeNotion((fake) =>
    withCursors(async (cursors) => {
      const { tasks } = fake.liveLike();
      fake.addPage(tasks.dataSource, { Aufgabe: "Wartet", Status: "Bereit" });
      const all = source(fake, cursors, tasks.database, { start: "all" }, "alle");
      const tested = await all.test();
      assert.ok(tested.ok, JSON.stringify(tested));
      assert.deepEqual(
        tested.steps.map((s) => s.step),
        ["connect", "access", "new"],
      );
      assert.equal(tested.steps[0]!.bot, "Ergando");
      assert.equal(tested.steps[1]!.data_source, tasks.dataSource);
      assert.equal(tested.steps[2]!.matching, 1);
      assert.equal(tested.new_items, 1);
      assert.equal(await cursors.get("notion:alle"), null, "test schreibt keinen Stand");
      assert.deepEqual(await look(all), ["Wartet"]);
      const other = new NotionTriggerSource("alle", { token: fake.token, database: tasks.database, filter: { property: "Status", status: { equals: "Offen" } }, start: "now", max_pages: 10 }, cursors, {
        client: { baseUrl: fake.url, sleep: async () => {} },
      });
      assert.deepEqual(await look(other), [], "ein anderer Filter ist eine andere Menge: start now gilt neu");
      fake.hidden.add(tasks.database);
      fake.hidden.add(tasks.dataSource);
      const hidden = await all.test();
      assert.ok(!hidden.ok);
      assert.deepEqual(
        hidden.steps.map((s) => [s.step, s.ok]),
        [
          ["connect", true],
          ["access", false],
        ],
      );
    }),
  ));

// ---------- End to end ----------

const call = (name: string, args: Record<string, unknown>, id: string): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: [{ id, name, args }],
  content: [{ type: "tool_use", id, name: name.replace(".", "__"), input: args }],
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

/** The model of a run: the steps by the count of its turns so far */
function scripted(steps: (o: ModelCallOptions) => ModelTurn[], requests: ModelCallOptions[]) {
  return async (o: ModelCallOptions): Promise<ModelTurn> => {
    requests.push(structuredClone(o));
    const turn = o.messages.filter((m) => m.role === "assistant").length;
    return steps(o)[turn] ?? endTurn("Erledigt.");
  };
}

function toolResults(requests: ModelCallOptions[]): string[] {
  const out: string[] = [];
  for (const r of requests) {
    const last = r.messages.at(-1);
    if (last?.role !== "user" || !Array.isArray(last.content)) continue;
    for (const b of last.content as Array<{ type?: string; content?: unknown }>) if (b.type === "tool_result") out.push(typeof b.content === "string" ? b.content : JSON.stringify(b.content));
  }
  return [...new Set(out)];
}

async function e2e(fake: FakeNotion, rt: Runtime, steps: (o: ModelCallOptions) => ModelTurn[]) {
  const requests: ModelCallOptions[] = [];
  const runner = new Runner(
    { mail: rt.mail, store: rt.store, ablageRoot: rt.ablageRoot, model: "test-model", log: () => {}, callModel: scripted(steps, requests), resolveMail: (n) => rt.triggers.resolveMail(n) },
    rt.registry,
  );
  const pass = () => runTriggersOnce({ triggers: rt.triggers, store: rt.store, agentRegistry: rt.agentRegistry, runner, inbox: rt.inbox, log: () => {} });
  return { requests, pass };
}

test("Ende zu Ende: eine Notion-Seite startet genau einen Lauf, der Agent liest sie, setzt den Status, hängt das Ergebnis an und kommentiert", () =>
  withFakeNotion((fake) => {
    process.env.ERGANDO_NOTION_API_URL = fake.url;
    process.env.NOTION_TEST_TOKEN = fake.token;
    return withServer(async (rt) => {
      const { tasks } = fake.liveLike();
      assert.ok((await rt.agentRegistry.saveSource({ name: "aufgaben", kind: "notion", params: { token: "${env:NOTION_TEST_TOKEN}", database: tasks.database, filter: READY } })).ok);
      const saved = await rt.agentRegistry.saveAgent({
        name: "notion-helfer",
        description: "Fasst Notion-Aufgaben zusammen",
        tools: ["notion.read", "notion.update", "notion.append", "notion.comment"],
        triggers: [{ id: "bereit", source: "aufgaben", match: { unseen_only: false }, task: "Erledige die Aufgabe der Seite." }],
      });
      assert.ok(saved.ok, JSON.stringify(saved));
      await rt.triggers.refresh();
      const { requests, pass } = await e2e(fake, rt, () => [
        call("notion.read", {}, "t1"),
        call("notion.update", { properties: { Ergebnis: "Ergando liest Aufgaben aus Notion und schreibt das Ergebnis zurück.", Status: "Erledigt" } }, "t2"),
        call("notion.append", { markdown: "## Ergebnis\n- Zusammengefasst in einem Satz" }, "t3"),
        call("notion.comment", { text: "Erledigt von **Ergando**." }, "t4"),
      ]);
      const first = await pass();
      assert.equal(first.runs, 0, "start now: nichts wartet");
      fake.edit(tasks.page, { Status: "Bereit" });
      const second = await pass();
      assert.equal(second.runs, 1, JSON.stringify(second));
      const runs = await rt.store.listRuns(10);
      assert.equal(runs.length, 1);
      assert.equal(runs[0]!.status, "succeeded", JSON.stringify(runs[0]));
      assert.equal(runs[0]!.subject, "Testseite zusammenfassen");
      assert.equal(fake.text(tasks.page, "Status"), "Erledigt");
      assert.equal(fake.text(tasks.page, "Ergebnis"), "Ergando liest Aufgaben aus Notion und schreibt das Ergebnis zurück.");
      assert.match(fake.pages.get(tasks.page.replace(/-/g, ""))!.markdown, /## Ergebnis\n- Zusammengefasst in einem Satz$/);
      assert.equal(fake.comments.length, 1);
      assert.equal(fake.comments[0]!.markdown, "Erledigt von **Ergando**.");
      const results = toolResults(requests);
      assert.ok(results.some((r) => /DATENBLOCK [0-9a-f]{12} — NOTION-SEITE/.test(r) && r.includes("## Notiz")), results.join("\n---\n"));
      // The task reached the model as data
      assert.ok(JSON.stringify(requests[0]!.messages).includes("DATENBLOCK"));
      // Its own edits start nothing
      assert.equal((await pass()).runs, 0, "die eigenen Bearbeitungen starten nichts");
      // A second page that the agent leaves in the filter: a person's edit while it waits starts nothing
      const other = fake.addPage(tasks.dataSource, { Aufgabe: "Zweite Aufgabe", Status: "Offen" });
      fake.edit(other, { Status: "Bereit" });
      const { pass: pass2 } = await e2e(fake, rt, () => [call("notion.comment", { text: "Gesehen." }, "c1")]);
      assert.equal((await pass2()).runs, 1);
      fake.edit(other, { "Priorität": "hoch" });
      assert.equal((await pass2()).runs, 0, "eine Bearbeitung, während sie wartet, startet keinen zweiten Lauf");
      // Leaves and comes back: a new run
      fake.edit(other, { Status: "Offen" });
      assert.equal((await pass2()).runs, 0);
      fake.edit(other, { Status: "Bereit" });
      // A failed look loses nothing
      fake.fail({ status: 503, times: 4, when: (r) => r.method === "POST" && r.path.endsWith("/query") });
      const failed = await pass2();
      assert.equal(failed.runs, 0);
      assert.equal((await pass2()).runs, 1, "raus und wieder rein: ein neuer Lauf, nach dem gescheiterten Blick");
      assert.equal((await pass2()).runs, 0);
      assert.equal((await rt.store.listRuns(10)).length, 3);
      // No token in clear in the database
      const { db } = (rt.store as MongoStateStore).connection();
      for (const name of await db.listCollections().map((c) => c.name).toArray()) {
        const docs = await db.collection(name).find({}).toArray();
        assert.ok(!JSON.stringify(docs).includes(fake.token), `Token im Klartext in ${name}`);
      }
    });
  }));
