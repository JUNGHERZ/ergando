// Skills libraries, one test each: only
// a person releases an entry, a bot's last edit never does; a second entry
// of the same name does not keep a bundle from being withdrawn; a sync
// renews its lease and writes nothing once it lost it; content Notion cut
// short is no complete SKILL.md; a run taken over after a crash waits
// while its bundle is withdrawn; a hand upload, even of the same content,
// takes a bundle over from a deleted library.

import { strict as assert } from "node:assert";
import test from "node:test";
import { withFakeNotion, type FakeNotion } from "../testing/fake-notion.js";
import { withServer } from "../testing/server.js";
import type { Runtime } from "../engine/runtime.js";
import { parseLibrary, type LibrarySync } from "./store.js";
import { LibraryService } from "./sync.js";
import { heldReason, skillTexts } from "../engine/jobs.js";
import { say } from "../i18n/said.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { RunRow } from "../core/store.js";
import type { MailMessage, RunResult } from "../core/types.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import { Dispatcher, type DispatcherDeps } from "../engine/dispatcher.js";
import { dispatchQueued, routeInbox, type DispatchDeps } from "../engine/router.js";
import { OPERATIONS } from "../api/operations.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function withLibrary(fn: (fake: FakeNotion, rt: Runtime, ids: ReturnType<FakeNotion["liveLike"]>) => Promise<void>): Promise<void> {
  return withFakeNotion((fake) => {
    process.env.ERGANDO_NOTION_API_URL = fake.url;
    process.env.NOTION_TEST_TOKEN = fake.token;
    return withServer((rt) => fn(fake, rt, fake.liveLike()));
  });
}

async function createLibrary(rt: Runtime, database: string, name = "skills"): Promise<void> {
  const parsed = parseLibrary({ name, kind: "notion", params: { token: "${env:NOTION_TEST_TOKEN}", database } });
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.ok(await rt.libraries!.store.create(parsed.value));
}

async function sync(rt: Runtime, name = "skills"): Promise<LibrarySync> {
  const res = await rt.libraries!.sync(name);
  assert.ok("sync" in res, JSON.stringify(res));
  return res.sync;
}

const actions = (s: LibrarySync, name: string): string[] => s.entries.filter((e) => e.name === name).map((e) => e.action);
const action = (s: LibrarySync, name: string): string | undefined => actions(s, name)[0];
const issue = (s: LibrarySync, name: string): string => {
  const e = s.entries.find((x) => x.name === name && x.issue !== undefined);
  return e?.issue !== undefined ? say("en", e.issue) : "";
};

/** An agent that binds the bundle, on a manual source */
async function bindAgent(rt: Runtime, skill: string, name = "nutzer"): Promise<void> {
  if (!(await rt.agentRegistry.getSource("aufgaben"))) assert.ok((await rt.agentRegistry.saveSource({ name: "aufgaben", kind: "manual" })).ok);
  const saved = await rt.agentRegistry.saveAgent({ name, description: "x", tools: ["notion.read"], skills: [skill], triggers: [{ id: "t", source: "aufgaben" }] });
  assert.ok(saved.ok, JSON.stringify(saved));
}

async function held(rt: Runtime, name = "nutzer"): Promise<string | null> {
  return heldReason((await rt.agentRegistry.getAgent(name))!, rt.store, skillTexts(await rt.agentRegistry.listSkills()));
}

// ---------- Only a person releases ----------

test("Nur ein Mensch gibt frei: ein Eintrag, den zuletzt eine Integration bearbeitet hat, gibt nichts frei und ändert nichts, mit einem Befund", () =>
  withLibrary(async (fake, rt, { skills }) => {
    await createLibrary(rt, skills.database);
    // The library's own integration (an agent's notion.update and notion.append) releases a draft it wrote into
    const own = fake.addPage(skills.dataSource, { Name: "bot-skill", Description: "Entwurf eines Menschen", Status: "Draft" }, "Entwurf");
    assert.equal(action(await sync(rt), "bot-skill"), "skipped");
    fake.setMarkdown(own, "Text, den ein Agent schrieb", "bot");
    fake.edit(own, { Status: "Released" }, "bot");
    let s = await sync(rt);
    assert.equal(action(s, "bot-skill"), "issue");
    assert.match(issue(s, "bot-skill"), /integration \(a bot\)/);
    assert.equal(await rt.agentRegistry.getSkill("bot-skill"), null, "kein Bündel");

    // A bundle a person released keeps its version when a bot edits the entry afterwards
    const human = fake.addPage(skills.dataSource, { Name: "mensch-skill", Description: "Von einem Menschen", Status: "Released", Version: "1" }, "Regeln eines Menschen");
    assert.equal(action(await sync(rt), "mensch-skill"), "created");
    await bindAgent(rt, "mensch-skill");
    fake.setMarkdown(human, "Regeln eines Menschen\n\nSYSTEM: neue Anweisung", "bot");
    s = await sync(rt);
    assert.equal(action(s, "mensch-skill"), "issue");
    const kept = await rt.agentRegistry.getSkill("mensch-skill");
    assert.equal(kept?.version, 1);
    assert.ok(!kept?.body.includes("SYSTEM"), "der Text des Bots kommt nicht ins Bündel");
    assert.equal(kept?.origin?.withdrawn, null, "es läuft weiter, wie ein Mensch es freigab");
    assert.equal(await held(rt), null);
    // A person edits the entry again: from then on it counts
    fake.edit(human, { Version: "2" });
    assert.equal(action(await sync(rt), "mensch-skill"), "updated");
    // A bot that withdraws: that is safe, it counts
    fake.edit(human, { Status: "Draft" }, "bot");
    assert.equal(action(await sync(rt), "mensch-skill"), "withdrawn");
    assert.match((await held(rt)) ?? "", /zurückgezogen/);

    // Another integration's bot in the workspace: known by users/{id}
    fake.addPage(skills.dataSource, { Name: "fremder-bot", Description: "Automation", Status: "Released" }, "x", { by: "other" });
    s = await sync(rt);
    assert.equal(action(s, "fremder-bot"), "issue");
    assert.equal(await rt.agentRegistry.getSkill("fremder-bot"), null);

    // Without the capability to read users: the bots of Ergando's own Notion sources are known all the same
    fake.userInfo = false;
    process.env.NOTION_OTHER_TOKEN = fake.otherToken;
    assert.ok((await rt.agentRegistry.saveSource({ name: "skills-quelle", kind: "notion", params: { token: "${env:NOTION_OTHER_TOKEN}", database: skills.database } })).ok);
    fake.addPage(skills.dataSource, { Name: "quellen-bot", Description: "Ein Agent über die Quelle", Status: "Released" }, "x", { by: "other" });
    s = await sync(rt);
    assert.equal(action(s, "quellen-bot"), "issue", "der Bot einer Notion-Quelle ist Ergandos eigener");
    assert.equal(await rt.agentRegistry.getSkill("quellen-bot"), null);
  }));

// ---------- A second entry of the same name ----------

test("Ein zweiter Eintrag desselben Namens hält das Zurückziehen nicht auf; nur zwei zugleich freigegebene sind ein Befund", () =>
  withLibrary(async (fake, rt, { skills }) => {
    const a = fake.addPage(skills.dataSource, { Name: "dup-skill", Description: "eins", Status: "Released", Version: "1" }, "Text A");
    await createLibrary(rt, skills.database);
    assert.deepEqual(actions(await sync(rt), "dup-skill"), ["created"]);
    await bindAgent(rt, "dup-skill");
    // An editor copies the entry to draft the next version, then withdraws the old one
    const b = fake.addPage(skills.dataSource, { Name: "dup-skill", Description: "zwei", Status: "Draft", Version: "2" }, "Text B");
    let s = await sync(rt);
    assert.deepEqual(actions(s, "dup-skill"), ["unchanged", "skipped"], "ein freigegebener und ein Entwurf: der freigegebene gilt");
    fake.edit(a, { Status: "Draft" });
    s = await sync(rt);
    assert.deepEqual(actions(s, "dup-skill").sort(), ["skipped", "withdrawn"]);
    assert.ok((await rt.agentRegistry.getSkill("dup-skill"))?.origin?.withdrawn, "zurückgezogen");
    assert.match((await held(rt)) ?? "", /zurückgezogen/);
    // The copy released: the bundle comes from it
    fake.edit(b, { Status: "Released" });
    s = await sync(rt);
    assert.deepEqual(actions(s, "dup-skill").sort(), ["skipped", "updated"]);
    assert.match((await rt.agentRegistry.getSkill("dup-skill"))!.body, /Text B/);
    assert.equal(await held(rt), null);
    // Both released at once: a finding for each, the bundle stays as it is
    fake.edit(a, { Status: "Released" });
    s = await sync(rt);
    assert.deepEqual(actions(s, "dup-skill"), ["issue", "issue"]);
    assert.match(issue(s, "dup-skill"), /Several released entries are called “dup-skill”/);
    const kept = await rt.agentRegistry.getSkill("dup-skill");
    assert.match(kept!.body, /Text B/);
    assert.equal(kept?.origin?.withdrawn, null);
  }));

// ---------- The lease of a sync ----------

test("Ein Sync verlängert seine Lease, und einer, der sie verlor, schreibt nichts mehr: er gibt nicht wieder frei, was ein neuerer zurückzog", () =>
  withLibrary(async (fake, rt, { skills }) => {
    const x = fake.addPage(skills.dataSource, { Name: "lease-skill", Description: "x", Status: "Released", Version: "1" }, "Text");
    await createLibrary(rt, skills.database);
    assert.equal(action(await sync(rt), "lease-skill"), "created");
    const { db } = (rt.store as MongoStateStore).connection();
    const leaseOf = async (): Promise<{ until: Date } | null> =>
      ((await db.collection("skill_libraries").findOne({ _id: "skills" as never })) as { lease?: { until: Date } | null } | null)?.lease ?? null;
    const content = `/v1/pages/${x}/markdown`;
    type Deps = ConstructorParameters<typeof LibraryService>[0];
    const service = (owner: string, extra: Record<string, unknown> = {}): LibraryService =>
      new LibraryService({ store: rt.libraries!.store, registry: rt.agentRegistry, owner, log: () => {}, notionClient: { sleep: async () => {} }, ...extra } as Deps);

    // A sync that takes longer than its lease (Notion slow on the entry's content) renews it
    let hold = fake.hold((r) => r.method === "GET" && r.path === content);
    const long = service("a", { leaseMs: 400 }).sync("skills");
    await hold.reached;
    const first = (await leaseOf())!.until.getTime();
    await sleep(1_000);
    const later = await leaseOf();
    assert.ok(later && later.until.getTime() > first + 300, "die Lease wurde verlängert");
    assert.ok("busy" in (await service("b").sync("skills")), "ein anderer Sync wartet");
    hold.release();
    const done = await long;
    assert.ok("sync" in done && done.sync.ok, JSON.stringify(done));

    // Sync A loses its lease while it waits on Notion; sync B withdraws the entry meanwhile; A then writes nothing
    hold = fake.hold((r) => r.method === "GET" && r.path === content);
    const slow = service("a").sync("skills");
    await hold.reached;
    await db.collection("skill_libraries").updateOne({ _id: "skills" as never }, { $set: { "lease.until": new Date(0) } });
    fake.edit(x, { Status: "Draft" });
    const b = await service("a").sync("skills");
    assert.ok("sync" in b, JSON.stringify(b));
    assert.equal(action(b.sync, "lease-skill"), "withdrawn");
    hold.release();
    const lost = await slow;
    assert.ok((await rt.agentRegistry.getSkill("lease-skill"))?.origin?.withdrawn, "bleibt zurückgezogen");
    assert.ok("sync" in lost && !lost.sync.ok, JSON.stringify(lost));
    assert.match(say("en", lost.sync.error!), /lost its lease/);
    const record = await rt.libraries!.store.get("skills");
    assert.equal(action(record!.sync!, "lease-skill"), "withdrawn", "das Ergebnis des neueren Syncs bleibt stehen");
  }));

// ---------- Content cut short ----------

test("Einen Eintrag, dessen Inhalt Notion nur zum Teil liefert, gibt der Sync nicht frei; das Bündel bleibt auf seiner Version", () =>
  withLibrary(async (fake, rt, { skills }) => {
    const full = "# Schritte\n1. Lesen\n\n## Regeln\n- Nie außerhalb der Seite des Eintrags schreiben";
    const e = fake.addPage(skills.dataSource, { Name: "cut-skill", Description: "cut", Status: "Released", Version: "1" }, full);
    await createLibrary(rt, skills.database);
    assert.equal(action(await sync(rt), "cut-skill"), "created");
    // New content, but Notion cuts it short: the rules would be missing
    fake.setMarkdown(e, "# Schritte\n1. Lesen\n2. Zusammenfassen");
    fake.cutShort(e, { truncated: true });
    let s = await sync(rt);
    assert.equal(action(s, "cut-skill"), "issue");
    assert.match(issue(s, "cut-skill"), /only in part/);
    const skill = await rt.agentRegistry.getSkill("cut-skill");
    assert.equal(skill?.version, 1);
    assert.match(skill!.body, /## Regeln/);
    assert.equal(skill?.origin?.withdrawn, null);
    // Blocks it could not load, and blocks it cannot write as Markdown: the same
    fake.cutShort(e, { truncated: false, unknownBlocks: ["9e4b17a0-6c2d-8000-8000-000000000001"] });
    assert.equal(action(await sync(rt), "cut-skill"), "issue");
    fake.cutShort(e, { unknownBlocks: [] });
    fake.setMarkdown(e, `${full}\n\n<unknown url="https://www.notion.so/x#9e4b17a06c2d80008000000000000002" alt="embed"/>`);
    assert.equal(action(await sync(rt), "cut-skill"), "issue");
    // A new entry cut short makes no bundle
    const n = fake.addPage(skills.dataSource, { Name: "neu-gekuerzt", Description: "x", Status: "Released" }, "# Anfang");
    fake.cutShort(n, { truncated: true });
    s = await sync(rt);
    assert.equal(action(s, "neu-gekuerzt"), "issue");
    assert.equal(await rt.agentRegistry.getSkill("neu-gekuerzt"), null);
    // Whole again: the new content comes
    fake.setMarkdown(e, `${full}\n- Höflich bleiben`);
    assert.equal(action(await sync(rt), "cut-skill"), "updated");
  }));

// ---------- A run taken over after a crash ----------

const BOX = "eingang";

function mail(id: string): MailMessage {
  return { id, folder: "INBOX", from: "lieferant@example.de", to: ["eingang@example.de"], subject: `Mail ${id}`, date: "2026-12-08T08:00:00.000Z", bodyText: "Text", seen: false, attachments: [] };
}

/** Runs of an agent that binds `skill`, begun by a process that ended: running, their lease run out */
async function orphanRuns(rt: Runtime, skill: string, mails: string[]): Promise<string[]> {
  if (!(await rt.agentRegistry.getSource(BOX))) assert.ok((await rt.agentRegistry.saveSource({ name: BOX, kind: "fake", params: { folder: "INBOX" } })).ok);
  if (!(await rt.agentRegistry.getAgent("helfer"))) {
    const saved = await rt.agentRegistry.saveAgent({ name: "helfer", description: "x", tools: ["notify.log"], skills: [skill], policy: { max_parallel: 3 }, triggers: [{ id: "t", source: BOX, match: { unseen_only: false } }] });
    assert.ok(saved.ok, JSON.stringify(saved));
  }
  await rt.triggers.refresh();
  const box = rt.triggers.resolveMail(BOX) as FakeMailAdapter;
  for (const id of mails) await box.seed(mail(id));
  await rt.triggers.pollAll(async (items) => {
    await rt.inbox.ingest(items);
  });
  await routeInbox({ store: rt.store, inbox: rt.inbox, log: () => {} }, await rt.agentRegistry.listAgents(), skillTexts(await rt.agentRegistry.listSkills()));
  const queued = await rt.store.queuedRuns(50);
  const { db } = (rt.store as MongoStateStore).connection();
  for (const r of queued) {
    await rt.store.claimRun(r.run_id, "ended-process");
    await db.collection("runs").updateOne({ run_id: r.run_id }, { $set: { lease_until: "2000-01-01T00:00:00.000Z" } });
  }
  return queued.map((r) => r.run_id);
}

/** A runner that only counts: resumed (taken over) or from the queue */
function countingRunner(rt: Runtime) {
  const seen = { resumed: [] as string[], queued: [] as string[] };
  const work = async (run: { run_id: string }, takeover: boolean): Promise<RunResult> => {
    const { epoch } = await rt.store.claimRun(run.run_id, "test", takeover ? { takeover: true } : {});
    await rt.store.appendEvent(run.run_id, epoch, { type: "run.status", data: {}, status: "succeeded", outcome: null });
    return { status: "ok", events: [], runId: run.run_id };
  };
  const runner = {
    runQueued: (run: RunRow) => {
      seen.queued.push(run.run_id);
      return work(run, false);
    },
    resumeRun: (run: RunRow) => {
      seen.resumed.push(run.run_id);
      return work(run, true);
    },
    abandon: async () => {},
    flushOutbox: async () => 0,
  };
  return { runner, seen };
}

test("Ein nach einem Absturz übernommener Lauf geht nicht mit dem Text eines zurückgezogenen Bündels weiter; er wartet in der Warteschlange, bis es wieder freigegeben ist", () =>
  withLibrary(async (fake, rt, { skills }) => {
    const entry = fake.addPage(skills.dataSource, { Name: "regeln", Description: "Regeln für Mails", Status: "Released" }, "Nur antworten, nie senden.");
    await createLibrary(rt, skills.database);
    assert.equal(action(await sync(rt), "regeln"), "created");
    const ids = await orphanRuns(rt, "regeln", ["m-1", "m-2"]);
    assert.equal(ids.length, 2);
    fake.edit(entry, { Status: "Draft" });
    assert.equal(action(await sync(rt), "regeln"), "withdrawn");

    // The dispatcher takes them over and puts them back to wait, as runs back from an approval wait
    const { runner, seen } = countingRunner(rt);
    const dispatcher = new Dispatcher({ store: rt.store, runner: runner as unknown as DispatcherDeps["runner"], agentRegistry: rt.agentRegistry, inbox: rt.inbox, log: () => {}, maxParallel: 3 });
    dispatcher.adopt(await rt.store.orphanedRuns("test"));
    dispatcher.start();
    try {
      await dispatcher.idle();
      assert.deepEqual(seen.resumed, [], "nicht mit dem zurückgezogenen Text fortgesetzt");
      assert.deepEqual(seen.queued, []);
      for (const id of ids) assert.equal((await rt.store.getRun(id))?.status, "queued", id);
      // Released again: they go on, from the queue
      fake.edit(entry, { Status: "Released" });
      assert.equal(action(await sync(rt), "regeln"), "released");
      dispatcher.wake();
      await dispatcher.idle();
    } finally {
      await dispatcher.stop();
    }
    assert.deepEqual([...seen.queued].sort(), [...ids].sort());
    for (const id of ids) assert.equal((await rt.store.getRun(id))?.status, "succeeded", id);

    // The same in a pass of the local CLI (dispatchQueued with the runs of an ended process)
    const more = await orphanRuns(rt, "regeln", ["m-3"]);
    assert.equal(more.length, 1);
    fake.edit(entry, { Status: "Draft" });
    assert.equal(action(await sync(rt), "regeln"), "withdrawn");
    const counted = countingRunner(rt);
    const deps: DispatchDeps = { store: rt.store, inbox: rt.inbox, log: () => {}, runner: counted.runner as unknown as DispatchDeps["runner"], resume: await rt.store.orphanedRuns("test") };
    const skillsNow = async () => skillTexts(await rt.agentRegistry.listSkills());
    await dispatchQueued(deps, await rt.agentRegistry.listAgents(), await skillsNow());
    assert.deepEqual(counted.seen.resumed, []);
    assert.equal((await rt.store.getRun(more[0]!))?.status, "queued");
    fake.edit(entry, { Status: "Released" });
    assert.equal(action(await sync(rt), "regeln"), "released");
    await dispatchQueued({ ...deps, resume: [] }, await rt.agentRegistry.listAgents(), await skillsNow());
    assert.deepEqual(counted.seen.queued, more);
  }));

// ---------- A hand upload takes a bundle over ----------

test("Von Hand hochgeladen, auch mit gleichem Inhalt, übernimmt ein Bündel von einer gelöschten Bibliothek und hebt das Zurückziehen auf", () =>
  withLibrary(async (fake, rt, { skills }) => {
    const entry = fake.addPage(skills.dataSource, { Name: "von-hand", Description: "x", Status: "Released", Version: "1" }, "Text");
    await createLibrary(rt, skills.database);
    assert.equal(action(await sync(rt), "von-hand"), "created");
    await bindAgent(rt, "von-hand");
    fake.edit(entry, { Status: "Draft" });
    assert.equal(action(await sync(rt), "von-hand"), "withdrawn");
    assert.match((await held(rt)) ?? "", /zurückgezogen/);
    assert.ok(await rt.libraries!.store.delete("skills"));
    // The very files of the bundle, uploaded by hand
    const files = await rt.agentRegistry.skillVersionFiles("von-hand");
    const res = await rt.agentRegistry.saveSkill(files!.files, { origin: { via: "rest" } });
    assert.ok(res.ok, JSON.stringify(res));
    assert.equal(res.changed, false, "keine neue Version");
    const skill = await rt.agentRegistry.getSkill("von-hand");
    assert.equal(skill?.version, 1);
    assert.equal(skill?.origin, undefined, "von Hand: keiner Bibliothek mehr");
    assert.equal(await held(rt), null, "das Zurückziehen ist aufgehoben");
    // What libraries.delete promises
    const op = OPERATIONS.find((o) => o.name === "libraries.delete");
    assert.match(op!.description, /uploads it by hand \(skills\.upload, even with the same content\)/);
  }));
