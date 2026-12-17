// High-water marks for mailboxes: a mailbox source collects
// only mails above its mark, oldest first, and moves the mark once they are in
// the inbox. A newly connected mailbox with start "now" begins at its current
// mark; older mails come in only through sources.backfill. A UIDVALIDITY reset
// neither duplicates nor loses mails. A mail with a 20 MB attachment goes
// through the inbox (GridFS) to the agent intact. A failing
// rescan holds back only itself; a mark from 0.3.5 in the middle of a rescan
// keeps its date; another folder or a source created anew begins like a new
// one; a reset in the middle of a backfill keeps the date asked for.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withServer, TOKEN } from "../testing/server.js";
import type { Runtime } from "../engine/runtime.js";
import { runTriggersOnce, type TriggerRunSummary } from "../engine/loop.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import type { MailMessage } from "../core/types.js";
import type { MongoStateStore } from "../core/store-mongo.js";

const BOX = "eingang";

function mail(id: string, subject: string, date = "2026-12-08T08:00:00.000Z", extra: Partial<MailMessage> = {}): MailMessage {
  return { id, folder: "INBOX", from: "lieferant@example.de", to: ["postfach@example.de"], subject, date, bodyText: "Text", seen: false, attachments: [], ...extra };
}

function pass(rt: Runtime): Promise<TriggerRunSummary> {
  return runTriggersOnce({ triggers: rt.triggers, store: rt.store, agentRegistry: rt.agentRegistry, runner: rt.runner, inbox: rt.inbox, log: () => {} });
}

async function setup(rt: Runtime, start: "now" | "all", agent: Record<string, unknown> = {}): Promise<FakeMailAdapter> {
  assert.ok((await rt.agentRegistry.saveSource({ name: BOX, kind: "fake", params: { folder: "INBOX", start } })).ok);
  const res = await rt.agentRegistry.saveAgent({
    name: "leser",
    description: "x",
    tools: ["notify.log"],
    ...agent,
    triggers: [{ id: "t", source: BOX, match: { unseen_only: false } }],
  });
  assert.ok(res.ok, JSON.stringify(res));
  await rt.triggers.refresh();
  return rt.triggers.resolveMail(BOX) as FakeMailAdapter;
}

const subjects = async (rt: Runtime): Promise<string[]> => (await rt.store.listRuns(50)).map((r) => r.subject).sort();

test("Postfach-Marke: ein neu angebundenes Postfach beginnt bei der aktuellen Marke, danach kommt nur Neues", () =>
  withServer(async (rt) => {
    const box = await setup(rt, "now");
    await box.seed(mail("alt-1", "Alt 1"));
    await box.seed(mail("alt-2", "Alt 2"));
    const first = await pass(rt);
    assert.deepEqual([first.items, first.runs], [0, 0], "nichts von vorher");
    await box.seed(mail("neu-1", "Neu 1"));
    const second = await pass(rt);
    assert.deepEqual([second.items, second.runs], [1, 1]);
    assert.deepEqual(await subjects(rt), ["Neu 1"]);
    const third = await pass(rt);
    assert.equal(third.items, 0, "über der Marke ist nichts mehr");
  }));

test("Postfach-Marke: sie rückt erst weiter, wenn die Mails in der Inbox sind", () =>
  withServer(async (rt) => {
    const box = await setup(rt, "all");
    await box.seed(mail("m-1", "Eins"));
    const failing = await rt.triggers.pollAll(async () => {
      throw new Error("Datenbank weg");
    });
    assert.equal(failing.errors.length, 1);
    // The next pass collects the same mail again: nothing is lost
    const ok = await pass(rt);
    assert.deepEqual([ok.items, ok.runs], [1, 1]);
    assert.deepEqual(await subjects(rt), ["Eins"]);
  }));

test("Postfach-Marke: ein UIDVALIDITY-Reset doppelt nichts und verliert nichts, Altes von vor der Marke bleibt draußen", () =>
  withServer(async (rt) => {
    const box = await setup(rt, "now");
    // Before the mark began: an old mail
    await box.seed(mail("vorher", "Vorher", "2020-01-01T08:00:00.000Z"));
    await pass(rt);
    await box.seed(mail("m-1", "Eins", new Date().toISOString()));
    await box.seed(mail("m-2", "Zwei", new Date().toISOString()));
    assert.equal((await pass(rt)).runs, 2);
    // The server resets the folder: new UIDVALIDITY, every mail a new UID; a new mail arrives
    await box.resetUidValidity("INBOX");
    await box.seed(mail("m-3", "Drei", new Date().toISOString()));
    const after = await pass(rt);
    assert.equal(after.runs, 1, "nur die neue Mail");
    assert.deepEqual(await subjects(rt), ["Drei", "Eins", "Zwei"], "keine doppelt, keine verloren, die alte nicht");
    // And from then on the new UIDs hold
    await box.seed(mail("m-4", "Vier", new Date().toISOString()));
    assert.equal((await pass(rt)).runs, 1);
  }));

test("sources.backfill: ältere Mails ab einem Datum kommen nach, ältere davor nicht, keine doppelt", () =>
  withServer(async (rt, app) => {
    const box = await setup(rt, "now");
    await box.seed(mail("sehr-alt", "Sehr alt", "2025-01-01T08:00:00.000Z"));
    await box.seed(mail("alt", "Alt", "2026-12-01T08:00:00.000Z"));
    assert.equal((await pass(rt)).runs, 0);
    await box.seed(mail("neu", "Neu", new Date().toISOString()));
    assert.equal((await pass(rt)).runs, 1);

    // The operation starts a pass itself: wait for it, instead of racing it with one of our own
    const ended: Array<{ jobId: string; runs: number }> = [];
    const unsubscribe = rt.bus.subscribe((e) => {
      if (e.type === "poll:end") ended.push(e.data as { jobId: string; runs: number });
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/sources/${BOX}/backfill`,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { since: "2026-11-01" },
    });
    assert.equal(res.statusCode, 200, res.body);
    const jobId = (JSON.parse(res.body) as { job_id: string }).job_id;
    for (let i = 0; i < 200 && !ended.some((e) => e.jobId === jobId); i++) await new Promise((r) => setTimeout(r, 25));
    unsubscribe();
    assert.equal(ended.find((e) => e.jobId === jobId)?.runs, 1, "nur die Mail vom Dezember; die neue hat die Inbox schon");
    assert.deepEqual(await subjects(rt), ["Alt", "Neu"]);
    // Only for mailboxes
    assert.ok((await rt.agentRegistry.saveSource({ name: "hand", kind: "manual" })).ok);
    const refused = await app.inject({ method: "POST", url: "/api/sources/hand/backfill", headers: { authorization: `Bearer ${TOKEN}` }, payload: { since: "2026-11-01" } });
    assert.equal(refused.statusCode, 400);
  }));

test("Inbox: eine Mail mit 20 MB Anhang kommt über GridFS unverändert beim Agenten an", () =>
  withServer(async (rt) => {
    const box = await setup(rt, "all", {
      tools: ["storage.save_attachments", "notify.log"],
      policy: { allowed_paths: ["belege"] },
    });
    const saved = await rt.agentRegistry.getAgent("leser");
    assert.ok(saved);
    assert.ok((await rt.agentRegistry.saveAgent({
      ...saved.spec,
      triggers: [{ id: "t", source: BOX, match: { unseen_only: false }, fast_path: { action: "save_attachments", params: { folder: "belege" } } }],
    })).ok);
    const data = Buffer.alloc(20 * 1024 * 1024, 7);
    data.write("PDF-Anfang", 0);
    await box.seed(mail("gross", "Großer Beleg", undefined, { attachments: [{ filename: "beleg.pdf", contentType: "application/pdf", size: data.length, content: data.toString("base64") }] }));
    const done = await pass(rt);
    assert.equal(done.runs, 1);
    const file = join(rt.ablageRoot, "belege", "beleg.pdf");
    assert.ok(existsSync(file), "abgelegt");
    const back = readFileSync(file);
    assert.equal(back.length, data.length);
    assert.ok(back.equals(data), "Byte für Byte");
    const { db } = (rt.store as unknown as { connection(): { db: import("mongodb").Db } }).connection();
    assert.equal(await db.collection("inbox_data.files").countDocuments({}), 1, "das Item liegt in GridFS");
  }));

// ---------- Catching up: backfills and sources without a mark ----------

test("Nachholen hält neue Post nicht auf und lädt nur Mails ab dem Tag, nicht den ganzen Ordner", () =>
  withServer(async (rt, app) => {
    const box = await setup(rt, "now");
    // A big folder from last year, and three mails since December
    for (let i = 0; i < 60; i++) await box.seed(mail(`alt-${String(i).padStart(2, "0")}`, `Alt ${i}`, "2025-03-01T08:00:00.000Z"));
    for (const n of [1, 2, 3]) await box.seed(mail(`dez-${n}`, `Dezember ${n}`, `2026-12-0${n}T08:00:00.000Z`));
    assert.equal((await pass(rt)).items, 0, "neu angebunden: nichts von vorher");
    // The backfill starts a pass of its own; here the test's passes are the only ones (two passes at once: one may
    // not write its mark, the mail comes again and the inbox drops it as a double; under load that makes the test flaky)
    rt.scheduler.enqueue = () => ({ jobId: "test", queued: 0, deduped: true });
    const res = await app.inject({ method: "POST", url: `/api/sources/${BOX}/backfill`, headers: { authorization: `Bearer ${TOKEN}` }, payload: { since: "2026-12-01" } });
    assert.equal(res.statusCode, 200, res.body);
    await box.seed(mail("neu-1", "Neu 1"));
    // One pass: the new mail first, then the page of older ones since the day, nothing from last year
    await rt.triggers.refresh();
    const got: string[] = [];
    await rt.triggers.pollAll(async (items) => {
      got.push(...items.map((i) => i.payload.subject));
      await rt.inbox.ingest(items);
    });
    assert.deepEqual(got, ["Neu 1", "Dezember 1", "Dezember 2", "Dezember 3"]);
    const again: string[] = [];
    await rt.triggers.pollAll(async (items) => {
      again.push(...items.map((i) => i.payload.subject));
    });
    assert.deepEqual(again, [], "das Nachholen ist fertig, nichts kommt doppelt");
  }));

test("Eine Quelle von vor den Marken (0.3.1) holt nach dem Update nach, was kam, während Ergando stand", () =>
  withServer(async (rt) => {
    const box = await setup(rt, "now");
    // As 0.3.1 left it: the inbox has the source's items, but there is no mark
    const earlier = mail("vorher", "Vorher", "2026-12-07T08:00:00.000Z");
    await box.seed(earlier);
    const { mailToItem } = await import("./types.js");
    await rt.inbox.ingest([mailToItem(BOX, "INBOX", { ...earlier, uid: 1 })]);
    // While the daemon was stopped for the update
    await box.seed(mail("waehrend", "Während des Updates", new Date().toISOString()));
    const first = await pass(rt);
    assert.equal(first.items, 1, "die Mail aus der Pause kommt");
    assert.ok((await subjects(rt)).includes("Während des Updates"));
  }));

test("Ein Nachholen, das während eines Durchlaufs kommt, überschreibt der Durchlauf nicht", () =>
  withServer(async (rt) => {
    const box = await setup(rt, "now");
    await box.seed(mail("dez-1", "Dezember 1", "2026-12-01T08:00:00.000Z"));
    assert.equal((await pass(rt)).items, 0);
    await box.seed(mail("neu-1", "Neu 1"));
    // The pass has read the mark; the backfill lands before it writes its own
    await rt.triggers.pollAll(async (items) => {
      await rt.inbox.ingest(items);
      await rt.triggers.backfill(BOX, "2026-12-01T00:00:00.000Z");
    });
    const got: string[] = [];
    await rt.triggers.pollAll(async (items) => {
      got.push(...items.map((i) => i.payload.subject));
      await rt.inbox.ingest(items);
    });
    assert.ok(got.includes("Dezember 1"), `das Nachholen gilt noch: ${got.join(", ")}`);
  }));

// ---------- The mark in edge cases ----------

/** console.warn of the trigger code, caught for the length of `fn` */
async function warnings(fn: () => Promise<void>): Promise<string[]> {
  const caught: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    caught.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return caught;
}

const cursorsOf = (rt: Runtime) => (rt.store as MongoStateStore).connection().db.collection<{ _id: string; value: string }>("cursors");

test("Ein Fehler beim Nachholen hält neue Post nicht auf, und das Nachholen kommt danach", () =>
  withServer(async (rt) => {
    const box = await setup(rt, "now");
    for (const n of [1, 2, 3]) await box.seed(mail(`nov-${n}`, `November ${n}`, `2026-11-1${n}T08:00:00.000Z`));
    assert.equal((await pass(rt)).items, 0, "neu angebunden");
    await rt.triggers.backfill(BOX, "2026-11-01T00:00:00.000Z");
    await box.seed(mail("neu-1", "Neu 1", new Date().toISOString()));
    // The server fails the older mails twice (a connection that breaks, a time out)
    const rescan = box.rescan.bind(box);
    let failures = 2;
    box.rescan = async (...args: Parameters<FakeMailAdapter["rescan"]>) => {
      if (failures-- > 0) throw new Error("Verbindung abgebrochen");
      return rescan(...args);
    };
    const said = await warnings(async () => {
      const first = await pass(rt);
      assert.equal(first.items, 1, "die neue Mail kommt trotzdem");
      assert.deepEqual(await subjects(rt), ["Neu 1"]);
      assert.equal((await pass(rt)).items, 0, "das Nachholen scheitert noch einmal, neu ist nichts");
      assert.equal((await pass(rt)).items, 3, "dann kommt es");
    });
    assert.deepEqual(await subjects(rt), ["Neu 1", "November 1", "November 2", "November 3"]);
    assert.equal(said.filter((w) => /Nachholen in INBOX fehlgeschlagen \(Verbindung abgebrochen\)/.test(w)).length, 2);
  }));

test("Eine Marke von 0.3.5 mitten im Nachholen behält ihr Datum: Altes darüber kommt nicht als neu", () =>
  withServer(
    async (rt) => {
      const box = await setup(rt, "now");
      for (let i = 1; i <= 6; i++) await box.seed(mail(`alt-${i}`, `Alt 2020 ${i}`, `2020-01-0${i}T08:00:00.000Z`));
      await box.seed(mail("dez-1", "Dezember 1", "2026-12-05T08:00:00.000Z"));
      await box.seed(mail("dez-2", "Dezember 2", "2026-12-06T08:00:00.000Z"));
      assert.equal((await pass(rt)).runs, 0, "neu angebunden: die Marke steht oben");
      // As 0.3.5 left it right after sources.backfill(since 2026-12-01): its walk at UID 0
      const doc = await cursorsOf(rt).findOne({ _id: { $regex: `^mail:${BOX}:` } });
      assert.ok(doc);
      const mark = JSON.parse(doc.value) as { uidvalidity: number; started_at: string };
      await cursorsOf(rt).updateOne(
        { _id: doc._id },
        { $set: { value: JSON.stringify({ uidvalidity: mark.uidvalidity, last_uid: 0, started_at: mark.started_at, rescan_since: "2026-12-01T00:00:00.000Z" }) } },
      );
      for (let i = 0; i < 6; i++) await pass(rt);
      assert.deepEqual(await subjects(rt), ["Dezember 1", "Dezember 2"], "nur, was das Nachholen ab Dezember meinte");
      const after = JSON.parse((await cursorsOf(rt).findOne({ _id: doc._id }))!.value) as Record<string, unknown>;
      assert.deepEqual([after["last_uid"], after["rescan_since"], after["rescan"]], [8, undefined, undefined], "die Marke steht oben, das Nachholen ist fertig");
    },
    { MAX_EMAILS_PER_RUN: "3" },
  ));

test("Ein Postfach in einem anderen Ordner beginnt dort wie neu, auch mit start: now", () =>
  withServer(async (rt) => {
    const box = await setup(rt, "now");
    assert.equal((await pass(rt)).runs, 0);
    await box.seed(mail("neu-1", "Neu 1", new Date().toISOString()));
    assert.equal((await pass(rt)).runs, 1);
    // Mails filed by hand long ago in another folder
    for (const n of [1, 2, 3]) await box.seed(mail(`r-${n}`, `Schon abgelegt ${n}`, new Date().toISOString(), { folder: "Rechnungen" }));
    assert.ok((await rt.agentRegistry.saveSource({ name: BOX, kind: "fake", params: { folder: "Rechnungen", start: "now" } })).ok);
    await rt.triggers.refresh();
    await pass(rt);
    assert.deepEqual(await subjects(rt), ["Neu 1"], "nichts von dort, was schon lag");
    await box.seed(mail("r-4", "Neu abgelegt", new Date().toISOString(), { folder: "Rechnungen" }));
    await pass(rt);
    assert.deepEqual(await subjects(rt), ["Neu 1", "Neu abgelegt"]);
  }));

test("Eine Quelle, die unter altem Namen neu angelegt wird, holt nichts von der alten nach", () =>
  withServer(async (rt) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: BOX, kind: "fake", params: { folder: "INBOX", start: "now" } })).ok);
    await rt.triggers.refresh();
    const box = rt.triggers.resolveMail(BOX) as FakeMailAdapter;
    const poll = () =>
      rt.triggers.pollAll(async (items) => {
        await rt.inbox.ingest(items);
      });
    await poll();
    await box.seed(mail("neu-1", "Neu 1", new Date().toISOString()));
    assert.equal((await poll()).items, 1);
    // The source is deleted, mails keep arriving, and a source of the same name is created anew
    assert.equal((await rt.agentRegistry.deleteSource(BOX)).ok, true);
    await rt.triggers.refresh();
    // Even without any mark left of the old source: only its creation time tells them apart
    await cursorsOf(rt).deleteMany({ _id: { $regex: `^mail:${BOX}:` } });
    for (const n of [1, 2]) await box.seed(mail(`da-${n}`, `Schon da ${n}`, new Date().toISOString()));
    await new Promise((r) => setTimeout(r, 5));
    assert.ok((await rt.agentRegistry.saveSource({ name: BOX, kind: "fake", params: { folder: "INBOX", start: "now" } })).ok);
    await rt.triggers.refresh();
    assert.equal((await poll()).items, 0, "die neue Quelle beginnt bei der aktuellen Marke");
    await box.seed(mail("neu-2", "Neu 2", new Date().toISOString()));
    assert.equal((await poll()).items, 1);
  }));

test("Ein Reset mitten im Nachholen behält das erbetene Datum: alles kommt, nichts doppelt", () =>
  withServer(
    async (rt) => {
      const box = await setup(rt, "now");
      for (let i = 1; i <= 6; i++) await box.seed(mail(`nov-${i}`, `November ${i}`, `2026-11-1${i}T08:00:00.000Z`));
      assert.equal((await pass(rt)).runs, 0, "neu angebunden");
      await rt.triggers.backfill(BOX, "2026-11-01T00:00:00.000Z");
      assert.equal((await pass(rt)).runs, 2, "die erste Seite des Nachholens");
      // The server renumbers the folder (a migration, a restore)
      await box.resetUidValidity("INBOX");
      const said = await warnings(async () => {
        for (let i = 0; i < 4; i++) await pass(rt);
      });
      assert.deepEqual(await subjects(rt), ["November 1", "November 2", "November 3", "November 4", "November 5", "November 6"]);
      assert.ok(said.some((w) => /neu nummeriert; das Nachholen ab 2026-11-01 beginnt von vorn/.test(w)), said.join("\n"));
    },
    { MAX_EMAILS_PER_RUN: "2" },
  ));
