// Skills libraries of kind notion, against the fake of
// Notion's API shaped like the live "Skills-Bibliothek": a released entry
// becomes a bundle version (SKILL.md from the properties and the page content,
// the other files from the ZIP in Files) with `by` naming library, entry and
// version; an unchanged entry makes no new version, a changed page a new one;
// an entry no longer released withdraws its bundle and holds the agents that
// bind it until it is released again; a bundle made by hand stays untouched;
// a bad ZIP is an issue of its entry, never a failed sync. Status works as
// status or select, Version as text or number, Allowed tools as multi-select
// or text, an empty Files is a bundle of SKILL.md only.

import { strict as assert } from "node:assert";
import test from "node:test";
import { withFakeNotion, type FakeNotion } from "../testing/fake-notion.js";
import { withServer } from "../testing/server.js";
import type { Runtime } from "../engine/runtime.js";
import { parseLibrary, type LibrarySync } from "./store.js";
import { zipBundle } from "../registry/bundle.js";
import { heldReason, skillTexts } from "../engine/jobs.js";
import { say } from "../i18n/said.js";
import type { MongoStateStore } from "../core/store-mongo.js";

const SKILL_BODY = "# Notion-Seite zusammenfassen\n\n1. Seite lesen\n2. Abschnitt „Notiz“ in einem Satz zusammenfassen\n3. Ergebnis und Status setzen\n\n## Regeln\n- Nichts erfinden\n- Nur die Seite des Eintrags ändern";

function withLibrary(fn: (fake: FakeNotion, rt: Runtime, ids: ReturnType<FakeNotion["liveLike"]>) => Promise<void>): Promise<void> {
  return withFakeNotion((fake) => {
    process.env.ERGANDO_NOTION_API_URL = fake.url;
    process.env.NOTION_TEST_TOKEN = fake.token;
    return withServer((rt) => fn(fake, rt, fake.liveLike()));
  });
}

async function createLibrary(rt: Runtime, database: string, extra: Record<string, unknown> = {}, name = "skills"): Promise<void> {
  const parsed = parseLibrary({ name, kind: "notion", params: { token: "${env:NOTION_TEST_TOKEN}", database, ...extra } });
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.ok(await rt.libraries!.store.create(parsed.value));
}

async function sync(rt: Runtime, name = "skills"): Promise<LibrarySync> {
  const res = await rt.libraries!.sync(name);
  assert.ok("sync" in res, JSON.stringify(res));
  return res.sync;
}

const action = (s: LibrarySync, name: string): string | undefined => s.entries.find((e) => e.name === name)?.action;
const issue = (s: LibrarySync, name: string): string => {
  const e = s.entries.find((x) => x.name === name);
  return e?.issue !== undefined ? say("en", e.issue) : "";
};

async function zipOf(fake: FakeNotion, name: string, files: Record<string, string>, folder?: string): Promise<{ name: string; url: string }> {
  const data = await zipBundle(
    Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text) })),
    folder ? { folder } : {},
  );
  return fake.addFile(name, data);
}

test("Ein freigegebener Eintrag wird eine Bündelversion mit den Dateien aus dem ZIP und by; ein Entwurf nicht", () =>
  withLibrary(async (fake, rt, { skills }) => {
    const zip = await zipOf(fake, "notion-zusammenfassung.zip", { "scripts/kurz.py": "print('kurz')\n", "reference.md": "# Referenz\n" }, "notion-zusammenfassung");
    const entry = fake.addPage(
      skills.dataSource,
      { Name: "notion-zusammenfassung", Description: "Fasst eine Notion-Aufgabe zusammen und schreibt das Ergebnis zurück", Status: "Released", Version: "1.0.0", "Allowed tools": ["notion.read", "notion.update"], Files: [zip] },
      SKILL_BODY,
    );
    fake.addPage(skills.dataSource, { Name: "notion-entwurf", Description: "Noch nicht fertig", Status: "Draft", Version: "0.1.0" }, "# Entwurf");
    await createLibrary(rt, skills.database);
    const s = await sync(rt);
    assert.ok(s.ok, JSON.stringify(s));
    assert.ok(s.complete);
    assert.equal(action(s, "notion-zusammenfassung"), "created");
    assert.equal(action(s, "notion-entwurf"), "skipped");
    assert.deepEqual({ created: s.counts.created, skipped: s.counts.skipped, issue: s.counts.issue }, { created: 1, skipped: 1, issue: 0 });
    const skill = await rt.agentRegistry.getSkill("notion-zusammenfassung");
    assert.ok(skill);
    assert.equal(skill.version, 1);
    assert.deepEqual(skill.files.map((f) => f.path).sort(), ["SKILL.md", "reference.md", "scripts/kurz.py"]);
    assert.equal(skill.manifest.description, "Fasst eine Notion-Aufgabe zusammen und schreibt das Ergebnis zurück");
    assert.deepEqual(skill.manifest["allowed-tools"], ["notion.read", "notion.update"]);
    assert.deepEqual(skill.manifest.metadata, { version: "1.0.0" });
    assert.match(skill.body, /^# Notion-Seite zusammenfassen/);
    assert.match(skill.body, /## Regeln\n- Nichts erfinden/);
    assert.deepEqual(skill.origin, { library: "skills", kind: "notion", entry, version: "1.0.0", url: skill.origin?.url, withdrawn: null });
    assert.match(skill.origin?.url ?? "", /^https:\/\/www\.notion\.so\//);
    const [version] = await rt.agentRegistry.skillVersions("notion-zusammenfassung");
    assert.deepEqual(version!.by, { via: "library", library: { name: "skills", entry, version: "1.0.0" } });
    assert.equal(await rt.agentRegistry.getSkill("notion-entwurf"), null);
    const file = await rt.agentRegistry.skillFile("notion-zusammenfassung", 1, "scripts/kurz.py", 1024);
    assert.equal(file?.data?.toString(), "print('kurz')\n");
    // The library's state: the last sync with its entries
    const record = await rt.libraries!.store.get("skills");
    assert.equal(record?.sync?.entries.length, 2);
    // The query asked only for the properties the library reads
    const query = fake.requests.find((r) => r.path.endsWith("/query"))!;
    assert.deepEqual(query.query.getAll("filter_properties").sort(), ["Allowed tools", "Description", "Files", "Name", "Status", "Version"]);
  }));

test("Unverändert keine neue Version, geänderte Seite eine neue; zurückgezogen hält ein Agent an, wieder freigegeben läuft er", () =>
  withLibrary(async (fake, rt, { skills }) => {
    const entry = fake.addPage(skills.dataSource, { Name: "notion-zusammenfassung", Description: "Fasst zusammen", Status: "Released", Version: "1.0.0", "Allowed tools": ["notion.read"] }, SKILL_BODY);
    await createLibrary(rt, skills.database);
    assert.equal(action(await sync(rt), "notion-zusammenfassung"), "created");
    assert.equal(action(await sync(rt), "notion-zusammenfassung"), "unchanged");
    assert.equal((await rt.agentRegistry.getSkill("notion-zusammenfassung"))?.version, 1);
    fake.setMarkdown(entry, `${SKILL_BODY}\n- Höflich bleiben`);
    const changed = await sync(rt);
    assert.equal(action(changed, "notion-zusammenfassung"), "updated");
    assert.equal(changed.entries[0]!.bundle_version, 2);
    fake.edit(entry, { Version: "1.1.0" });
    assert.equal(action(await sync(rt), "notion-zusammenfassung"), "updated", "eine neue Version des Eintrags ist neuer Inhalt");
    assert.equal((await rt.agentRegistry.getSkill("notion-zusammenfassung"))?.version, 3);

    assert.ok((await rt.agentRegistry.saveSource({ name: "aufgaben", kind: "manual" })).ok);
    const saved = await rt.agentRegistry.saveAgent({
      name: "zusammenfasser",
      description: "x",
      tools: ["notion.read", "notion.update"],
      skills: ["notion-zusammenfassung"],
      triggers: [{ id: "t", source: "aufgaben" }],
    });
    assert.ok(saved.ok, JSON.stringify(saved));
    const held = async () => heldReason((await rt.agentRegistry.getAgent("zusammenfasser"))!, rt.store, skillTexts(await rt.agentRegistry.listSkills()));
    assert.equal(await held(), null);

    fake.edit(entry, { Status: "Review" });
    const withdrawn = await sync(rt);
    assert.equal(action(withdrawn, "notion-zusammenfassung"), "withdrawn");
    const skill = await rt.agentRegistry.getSkill("notion-zusammenfassung");
    assert.equal(skill?.version, 3, "zurückziehen ändert den Inhalt nicht");
    assert.ok(skill?.origin?.withdrawn);
    assert.equal(say("en", skill.origin.withdrawn.reason), "status “Review” instead of “Released”");
    assert.match((await held()) ?? "", /Skill-Bündel zurückgezogen: notion-zusammenfassung \(Bibliothek „skills“: Status „Review“ statt „Released“\)/);
    assert.equal(action(await sync(rt), "notion-zusammenfassung"), "withdrawn", "bleibt zurückgezogen");

    fake.edit(entry, { Status: "Released" });
    const released = await sync(rt);
    assert.equal(action(released, "notion-zusammenfassung"), "released");
    assert.equal((await rt.agentRegistry.getSkill("notion-zusammenfassung"))?.version, 3, "dieselbe Version, wieder freigegeben");
    assert.equal((await rt.agentRegistry.getSkill("notion-zusammenfassung"))?.origin?.withdrawn, null);
    assert.equal(await held(), null);

    // Archived: gone from the library, the bundle is withdrawn as gone
    fake.trash(entry);
    const gone = await sync(rt);
    assert.deepEqual(gone.gone, ["notion-zusammenfassung"]);
    assert.match(say("de", (await rt.agentRegistry.getSkill("notion-zusammenfassung"))!.origin!.withdrawn!.reason), /nicht mehr in der Bibliothek/);
    assert.match((await held()) ?? "", /zurückgezogen/);
  }));

test("Ein Bündel von Hand bleibt unberührt; ein schlechtes ZIP ist ein Befund des Eintrags; doppelte und ungültige Namen", () =>
  withLibrary(async (fake, rt, { skills }) => {
    const hand = await rt.agentRegistry.saveSkill([{ path: "SKILL.md", data: Buffer.from("---\nname: handgemacht\ndescription: Von Hand\n---\n\nVon Hand.\n") }], { origin: { via: "rest" } });
    assert.ok(hand.ok);
    fake.addPage(skills.dataSource, { Name: "handgemacht", Description: "Aus Notion", Status: "Released", Version: "9.9.9" }, "Aus Notion.");
    fake.addPage(skills.dataSource, { Name: "kaputt", Description: "ZIP kaputt", Status: "Released", Version: "1.0.0", Files: [fake.addFile("kaputt.zip", Buffer.from("kein zip"))] }, "Text");
    fake.addPage(skills.dataSource, { Name: "kein-zip", Description: "PDF", Status: "Released", Files: [fake.addFile("anleitung.pdf", Buffer.from("%PDF"))] }, "Text");
    fake.addPage(skills.dataSource, { Name: "mit-skill-md", Description: "SKILL.md im ZIP", Status: "Released", Files: [await zipOf(fake, "b.zip", { "SKILL.md": "---\nname: x\n---\n" })] }, "Text");
    fake.addPage(skills.dataSource, { Name: "Notion Zusammenfassung", Description: "Leerzeichen", Status: "Released" }, "Text");
    fake.addPage(skills.dataSource, { Name: "zweimal", Description: "eins", Status: "Released" }, "Text");
    fake.addPage(skills.dataSource, { Name: "zweimal", Description: "zwei", Status: "Released" }, "Text");
    fake.addPage(skills.dataSource, { Name: "ohne-beschreibung", Status: "Released" }, "Text");
    fake.addPage(skills.dataSource, { Name: "gut", Description: "Läuft", Status: "Released", Version: "1.0.0" }, "Gut.");
    await createLibrary(rt, skills.database);
    const s = await sync(rt);
    assert.ok(s.ok, "ein schlechter Eintrag ist kein gescheiterter Sync");
    assert.equal(action(s, "gut"), "created");
    assert.equal(action(s, "handgemacht"), "issue");
    assert.match(issue(s, "handgemacht"), /did not make; it stays as it is/);
    const still = await rt.agentRegistry.getSkill("handgemacht");
    assert.equal(still?.version, 1);
    assert.equal(still?.origin, undefined);
    assert.equal(still?.manifest.description, "Von Hand");
    assert.equal(action(s, "kaputt"), "issue");
    assert.match(issue(s, "kaputt"), /The ZIP “kaputt.zip” cannot be used/);
    assert.match(issue(s, "kein-zip"), /“anleitung.pdf” is no ZIP file/);
    assert.match(issue(s, "mit-skill-md"), /holds a SKILL.md/);
    assert.match(issue(s, "Notion Zusammenfassung"), /is no bundle name/);
    assert.equal(s.entries.filter((e) => e.name === "zweimal" && e.action === "issue").length, 2);
    assert.match(issue(s, "ohne-beschreibung"), /does not pass the checks/);
    assert.equal(await rt.agentRegistry.getSkill("kaputt"), null);
    // A second library never takes over the first one's bundle
    await createLibrary(rt, skills.database, {}, "zweite");
    const second = await sync(rt, "zweite");
    assert.match(issue(second, "gut"), /comes from the library “skills”/);
    // Withdrawing in the second library does not touch the first one's bundle: it was never the second's
    assert.equal(second.gone.length, 0);
  }));

test("Typen wie in der Praxis: Status als Auswahl, Version als Zahl, erlaubte Tools als Text mit Kommas, Files leer; andere Namen", () =>
  withLibrary(async (fake, rt) => {
    const lib = fake.addDatabase({
      title: "Skills (Varianten)",
      properties: {
        Skill: { type: "title" },
        Beschreibung: { type: "rich_text" },
        Freigabe: { type: "select", options: ["Entwurf", "Freigegeben"] },
        Stand: { type: "number" },
        Werkzeuge: { type: "rich_text" },
        Anhang: { type: "files" },
      },
    });
    fake.addPage(lib.dataSource, { Skill: "varianten", Beschreibung: "Alle Varianten", Freigabe: "Freigegeben", Stand: 2, Werkzeuge: "notion.read, notion.comment" }, "Inhalt");
    await createLibrary(rt, `https://www.notion.so/acme/Skills-${lib.database.replace(/-/g, "")}?v=123`, {
      properties: { name: "Skill", description: "Beschreibung", status: "Freigabe", version: "Stand", allowed_tools: "Werkzeuge", files: "Anhang" },
      released: "freigegeben",
    });
    const s = await sync(rt);
    assert.ok(s.ok, JSON.stringify(s));
    assert.equal(action(s, "varianten"), "created", JSON.stringify(s.entries));
    const skill = await rt.agentRegistry.getSkill("varianten");
    assert.deepEqual(skill?.manifest["allowed-tools"], ["notion.read", "notion.comment"]);
    assert.deepEqual(skill?.manifest.metadata, { version: "2" });
    assert.deepEqual(skill?.files.map((f) => f.path), ["SKILL.md"]);
    assert.equal(skill?.origin?.version, "2");
  }));

test("Eine fehlende Eigenschaft oder ein falscher Typ lässt den Sync scheitern, ohne etwas zurückzuziehen; kein Token im Klartext", () =>
  withLibrary(async (fake, rt, { skills }) => {
    fake.addPage(skills.dataSource, { Name: "gut", Description: "Läuft", Status: "Released" }, "Gut.");
    await createLibrary(rt, skills.database);
    assert.equal(action(await sync(rt), "gut"), "created");
    const renamed = parseLibrary({ name: "skills", kind: "notion", params: { token: "${env:NOTION_TEST_TOKEN}", database: skills.database, properties: { status: "Freigabe" } } });
    assert.ok(renamed.ok);
    await rt.libraries!.store.update("skills", renamed.value);
    const missing = await sync(rt);
    assert.equal(missing.ok, false);
    assert.match(say("en", missing.error!), /no property “Freigabe” \(for status\)/);
    assert.equal(missing.entries.length, 1, "die Einträge des Syncs davor bleiben");
    assert.equal((await rt.agentRegistry.getSkill("gut"))?.origin?.withdrawn, null, "nichts zurückgezogen");
    const wrongType = parseLibrary({ name: "skills", kind: "notion", params: { token: "${env:NOTION_TEST_TOKEN}", database: skills.database, properties: { status: "Description" } } });
    assert.ok(wrongType.ok);
    await rt.libraries!.store.update("skills", wrongType.value);
    assert.match(say("en", (await sync(rt)).error!), /“Description” is of type rich_text; for status it must be one of status, select/);
    const { db } = (rt.store as MongoStateStore).connection();
    for (const name of await db.listCollections().map((c) => c.name).toArray()) {
      assert.ok(!JSON.stringify(await db.collection(name).find({}).toArray()).includes(fake.token), `Token im Klartext in ${name}`);
    }
  }));
