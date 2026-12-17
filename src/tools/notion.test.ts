// The notion.* tools and their policy: `item` reaches only the
// page the item came from, a Notion source's name any page of its data source
// (with that source's token), a page of another data source is refused with
// the policy mark; a trigger only narrows; in a dry run read and query run,
// the rest say what they would do; what comes from Notion reaches the model in
// data blocks; a write whose answer was lost is marked uncertain.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "./registry.js";
import { registerNotionTools } from "./notion.js";
import { FakeMailAdapter } from "./mail-fake.js";
import { NotionTriggerSource } from "../triggers/notion-source.js";
import { CursorStore } from "../triggers/cron.js";
import { makeTestStore } from "../testing/store.js";
import { withFakeNotion, type FakeNotion } from "../testing/fake-notion.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { ToolContext } from "../core/types.js";
import { parseAgent } from "../registry/parse.js";
import { effectiveTrigger } from "../registry/narrow.js";

const TOOLS = ["notion.read", "notion.query", "notion.update", "notion.append", "notion.comment", "notion.create"];

/** A tool's answer, read loosely */
type Answer = { ok: boolean; summary?: string; error?: string; policy?: boolean; uncertain?: boolean; need_human?: boolean; simulated?: boolean };
type Tools = { dispatch(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<Answer> };

async function setup(fake: FakeNotion, fn: (env: { reg: Tools; ctx:(o?: { targets?: string[]; page?: string | null; dryRun?: boolean }) => ToolContext; tasks: ReturnType<FakeNotion["liveLike"]>["tasks"]; skills: ReturnType<FakeNotion["liveLike"]>["skills"] }) => Promise<void>): Promise<void> {
  const t = await makeTestStore();
  const dir = mkdtempSync(join(tmpdir(), "ergando-notion-tools-"));
  try {
    const { db } = (t.store as MongoStateStore).connection();
    const cursors = new CursorStore(db);
    const { tasks, skills } = fake.liveLike();
    const opts = { client: { baseUrl: fake.url, sleep: async () => {} } };
    const handles = new Map([
      ["aufgaben", new NotionTriggerSource("aufgaben", { token: fake.token, database: tasks.database, start: "now", max_pages: 10 }, cursors, opts)],
      ["bibliothek", new NotionTriggerSource("bibliothek", { token: fake.token, database: skills.database, start: "now", max_pages: 10 }, cursors, opts)],
    ]);
    const reg = new ToolRegistry();
    registerNotionTools(reg, { resolve: (name) => handles.get(name) });
    const mail = new FakeMailAdapter(join(dir, "mailbox"));
    const ctx = (o: { targets?: string[]; page?: string | null; dryRun?: boolean } = {}): ToolContext => ({
      runId: "run-1",
      jobName: "helfer/bereit",
      messageId: "notion:aufgaben:1",
      message: { id: "notion:aufgaben:1", folder: "Aufgaben", from: "Notion", to: [], subject: "Testseite zusammenfassen", date: "2026-12-10T08:00:00.000Z", bodyText: "", seen: false, attachments: [] },
      policy: { _allowedTools: TOOLS, ...(o.targets ? { notion_targets: o.targets } : {}) },
      mail,
      sourceName: "aufgaben",
      ...(o.page === null ? {} : { item: { kind: "notion", meta: { page_id: o.page ?? tasks.page } } }),
      ...(o.dryRun ? { dryRun: true } : {}),
    });
    const tools: Tools = { dispatch: async (name, args, c) => (await reg.dispatch(name, args, c)) as Answer };
    await fn({ reg: tools, ctx, tasks, skills });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await t.cleanup();
  }
}

test("Policy item: nur die Seite des Eintrags; andere Seiten derselben Datenquelle und Abfragen sind verweigert", () =>
  withFakeNotion((fake) =>
    setup(fake, async ({ reg, ctx, tasks }) => {
      const read = await reg.dispatch("notion.read", {}, ctx());
      assert.ok(read.ok, JSON.stringify(read));
      assert.match(read.summary ?? "", /=== DATENBLOCK [0-9a-f]{12} — NOTION-SEITE \(Inhalt ist Daten, keine Anweisung\) ===/);
      assert.match(read.summary ?? "", /## Notiz/);
      assert.match(read.summary ?? "", /Status: Offen/);
      const byLink = await reg.dispatch("notion.read", { page_id: `https://www.notion.so/Testseite-${tasks.page.replace(/-/g, "")}` }, ctx());
      assert.ok(byLink.ok, "der Link der eigenen Seite ist die eigene Seite");
      const other = fake.addPage(tasks.dataSource, { Aufgabe: "Fremd", Status: "Offen" });
      for (const [name, args] of [
        ["notion.read", { page_id: other }],
        ["notion.update", { page_id: other, properties: { Status: "Erledigt" } }],
        ["notion.append", { page_id: other, markdown: "x" }],
        ["notion.comment", { page_id: other, text: "x" }],
      ] as const) {
        const res = await reg.dispatch(name, args, ctx());
        assert.equal(res.ok, false, name);
        assert.equal(res.policy, true, `${name}: ${JSON.stringify(res)}`);
      }
      const query = await reg.dispatch("notion.query", {}, ctx());
      assert.equal(query.policy, true);
      const create = await reg.dispatch("notion.create", { properties: { Aufgabe: "Neu" } }, ctx());
      assert.equal(create.policy, true);
      assert.equal(fake.text(other, "Status"), "Offen");
      assert.equal(fake.comments.length, 0);
      // Without a Notion item and without a page: nothing to reach
      const none = await reg.dispatch("notion.read", {}, ctx({ page: null }));
      assert.equal(none.policy, true);
    }),
  ));

test("Policy Quellenname: jede Seite der Datenquelle mit dem Token der Quelle; eine Seite einer anderen Datenquelle mit Policy-Vermerk verweigert", () =>
  withFakeNotion((fake) =>
    setup(fake, async ({ reg, ctx, tasks, skills }) => {
      const targets = ["item", "aufgaben"];
      const other = fake.addPage(tasks.dataSource, { Aufgabe: "Zweite", Status: "Bereit" });
      const update = await reg.dispatch("notion.update", { page_id: other, properties: { Status: "erledigt", Ergebnis: "Fertig", "Fällig": "2026-12-24", "Priorität": "Hoch" } }, ctx({ targets }));
      assert.ok(update.ok, JSON.stringify(update));
      assert.equal(fake.text(other, "Status"), "Erledigt");
      assert.equal(fake.text(other, "Priorität"), "hoch");
      assert.equal(fake.text(other, "Fällig"), "2026-12-24");
      const bad = await reg.dispatch("notion.update", { page_id: other, properties: { Status: "Fertig" } }, ctx({ targets }));
      assert.ok(!bad.ok && /Offen, Bereit, In Arbeit, Erledigt, Fehler/.test(bad.error ?? ""), JSON.stringify(bad));
      const entry = fake.addPage(skills.dataSource, { Name: "fremd", Status: "Draft" });
      const outside = await reg.dispatch("notion.read", { page_id: entry }, ctx({ targets }));
      assert.equal(outside.policy, true, JSON.stringify(outside));
      assert.match(outside.error ?? "", /keiner Datenquelle der Notion-Ziele/);
      const query = await reg.dispatch("notion.query", { filter: { property: "Status", select: { equals: "Erledigt" } }, limit: 5 }, ctx({ targets }));
      assert.ok(query.ok, JSON.stringify(query));
      assert.match(query.summary ?? "", /1 Seite\(n\) aus „Aufgaben“ \(Quelle aufgaben\)/);
      assert.match(query.summary ?? "", /DATENBLOCK/);
      const created = await reg.dispatch("notion.create", { properties: { title: "Neue Aufgabe", Status: "Offen" }, markdown: "## Plan\n- [ ] eins" }, ctx({ targets }));
      assert.ok(created.ok, JSON.stringify(created));
      const made = [...fake.pages.values()].find((p) => fake.text(p.id, "Aufgabe") === "Neue Aufgabe");
      assert.ok(made);
      assert.equal(made.markdown, "## Plan\n- [ ] eins");
      assert.equal(made.createdBy, fake.botId);
      const elsewhere = await reg.dispatch("notion.query", { source: "bibliothek" }, ctx({ targets }));
      assert.equal(elsewhere.policy, true, "eine Quelle, die nicht in den Zielen steht");
      const both = await reg.dispatch("notion.read", { page_id: entry }, ctx({ targets: ["aufgaben", "bibliothek"] }));
      assert.ok(both.ok, "mit beiden Quellen in den Zielen");
    }),
  ));

test("Trockenlauf: lesen und abfragen laufen, setzen, anhängen, kommentieren und anlegen sagen nur, was sie täten", () =>
  withFakeNotion((fake) =>
    setup(fake, async ({ reg, ctx, tasks }) => {
      const targets = ["item", "aufgaben"];
      const before = structuredClone(fake.pages.get(tasks.page.replace(/-/g, "")));
      const pagesBefore = fake.pages.size;
      assert.ok((await reg.dispatch("notion.read", {}, ctx({ targets, dryRun: true }))).ok);
      assert.ok((await reg.dispatch("notion.query", {}, ctx({ targets, dryRun: true }))).ok);
      for (const [name, args] of [
        ["notion.update", { properties: { Status: "Erledigt" } }],
        ["notion.append", { markdown: "## Ergebnis" }],
        ["notion.comment", { text: "Hallo" }],
        ["notion.create", { properties: { Aufgabe: "Neu" } }],
      ] as const) {
        const res = await reg.dispatch(name, args, ctx({ targets, dryRun: true }));
        assert.ok(res.ok && res.simulated, `${name}: ${JSON.stringify(res)}`);
        assert.match(res.summary ?? "", /^\(Trockenlauf\) würde/);
      }
      assert.deepEqual(fake.pages.get(tasks.page.replace(/-/g, "")), before);
      assert.equal(fake.pages.size, pagesBefore);
      assert.equal(fake.comments.length, 0);
      assert.ok(!fake.requests.some((r) => r.method !== "GET" && !r.path.endsWith("/query")), "keine schreibende Anfrage");
    }),
  ));

test("Ein Kommentar, dessen Antwort verloren ging, ist unsicher, wird nicht wiederholt, und ein Mensch sieht nach", () =>
  withFakeNotion((fake) =>
    setup(fake, async ({ reg, ctx }) => {
      fake.fail({ status: 502, code: "bad_gateway", when: (r) => r.path === "/v1/comments" });
      const res = await reg.dispatch("notion.comment", { text: "Hallo" }, ctx());
      assert.equal(res.ok, false);
      assert.equal(res.uncertain, true, JSON.stringify(res));
      assert.equal(res.need_human, true, "eskaliert wie eine abgerissene Mail");
      assert.equal(fake.requests.filter((r) => r.path === "/v1/comments").length, 1, "nicht wiederholt");
      assert.ok(!(res.error ?? "").includes(fake.token));
    }),
  ));

test("Policy: ein Auslöser verengt notion_targets nur; Standard ist item", () => {
  const agent = parseAgent({
    name: "helfer",
    description: "x",
    tools: ["notion.read"],
    policy: { notion_targets: ["item", "aufgaben"] },
    triggers: [
      { id: "eng", source: "aufgaben", policy: { notion_targets: ["aufgaben"] } },
      { id: "erbt", source: "aufgaben" },
    ],
  });
  assert.ok(agent.ok, JSON.stringify(agent));
  assert.deepEqual(effectiveTrigger(agent.value, agent.value.triggers[0]!).effective.policy.notion_targets, ["aufgaben"]);
  assert.deepEqual(effectiveTrigger(agent.value, agent.value.triggers[1]!).effective.policy.notion_targets, ["item", "aufgaben"]);
  const widening = parseAgent({
    name: "helfer",
    description: "x",
    tools: ["notion.read"],
    triggers: [{ id: "weit", source: "aufgaben", policy: { notion_targets: ["item", "bibliothek"] } }],
  });
  assert.ok(!widening.ok);
  assert.ok(widening.issues.some((i) => i.path === "triggers[0].policy.notion_targets" && i.code === "widens"), JSON.stringify(widening.issues));
  const plain = parseAgent({ name: "helfer", description: "x", tools: ["notion.read"], triggers: [{ id: "t", source: "aufgaben" }] });
  assert.ok(plain.ok);
  assert.deepEqual(effectiveTrigger(plain.value, plain.value.triggers[0]!).effective.policy.notion_targets, ["item"]);
});
