// Tests for the registry in MongoDB: immutable versions, no new
// version without a change, optimistic locking, the trash, sources that cannot
// be deleted while in use, and racing saves.

import { strict as assert } from "node:assert";
import test from "node:test";
import { makeTestRegistry, type TestRegistry } from "../testing/registry.js";

const SOURCE = { name: "demo-postfach", kind: "fake" };

function agent(description = "Belegverarbeitung"): Record<string, unknown> {
  return {
    name: "buchhaltung",
    description,
    tools: ["mail.forward", "notify.log"],
    policy: { forward_recipients: ["buchhaltung@example.de"] },
    triggers: [
      { id: "rechnungen", source: "demo-postfach", match: { from_contains: ["@lieferant.example"] }, task: "Weiterleiten." },
    ],
  };
}

async function withRegistry(fn: (t: TestRegistry) => Promise<void>): Promise<void> {
  const t = await makeTestRegistry();
  try {
    const source = await t.registry.saveSource(SOURCE);
    assert.ok(source.ok);
    await fn(t);
  } finally {
    await t.cleanup();
  }
}

test("Registry-Speicher: neuer Agent bekommt Version 1, gleicher Inhalt keine neue Version", () =>
  withRegistry(async ({ registry }) => {
    const first = await registry.saveAgent(agent());
    assert.ok(first.ok);
    assert.equal(first.record.version, 1);
    assert.equal(first.created, true);
    assert.equal(first.changed, true);
    const again = await registry.saveAgent(agent());
    assert.ok(again.ok);
    assert.equal(again.record.version, 1);
    assert.equal(again.created, false);
    assert.equal(again.changed, false);
    assert.equal((await registry.agentVersions("buchhaltung")).length, 1);
  }));

test("Registry-Speicher: Änderung erzeugt Version 2, Version 1 bleibt unverändert", () =>
  withRegistry(async ({ registry }) => {
    await registry.saveAgent(agent());
    const changed = await registry.saveAgent(agent("Belege und Lieferscheine"));
    assert.ok(changed.ok);
    assert.equal(changed.record.version, 2);
    const versions = await registry.agentVersions("buchhaltung");
    assert.deepEqual(versions.map((v) => v.version), [2, 1]);
    assert.equal((await registry.getAgentVersion("buchhaltung", 1))?.spec.description, "Belegverarbeitung");
    assert.equal((await registry.getAgent("buchhaltung"))?.spec.description, "Belege und Lieferscheine");
  }));

test("Registry-Speicher: erwartete Version schützt vor überschriebenen Änderungen", () =>
  withRegistry(async ({ registry }) => {
    const created = await registry.saveAgent(agent(), { expectedVersion: 0 });
    assert.ok(created.ok);
    const stale = await registry.saveAgent(agent("Neu"), { expectedVersion: 0 });
    assert.ok(!stale.ok && "conflict" in stale);
    assert.equal(stale.conflict.current, 1);
    const fresh = await registry.saveAgent(agent("Neu"), { expectedVersion: 1 });
    assert.ok(fresh.ok);
    assert.equal(fresh.record.version, 2);
  }));

test("Registry-Speicher: ungültiger Agent und unbekannte Quelle werden abgelehnt, nichts wird gespeichert", () =>
  withRegistry(async ({ registry }) => {
    const invalid = await registry.saveAgent({ ...agent(), quatsch: 1 });
    assert.ok(!invalid.ok && "issues" in invalid);
    assert.equal(invalid.issues[0]?.code, "unknown_field");
    const unknownSource = agent();
    (unknownSource.triggers as Record<string, unknown>[])[0]!.source = "gibt-es-nicht";
    const result = await registry.saveAgent(unknownSource);
    assert.ok(!result.ok && "issues" in result);
    assert.equal(result.issues[0]?.path, "triggers[0].source");
    assert.equal(result.issues[0]?.code, "unknown_reference");
    const bundle = await registry.saveAgent({ ...agent(), skills: ["protokoll"] });
    assert.ok(!bundle.ok && "issues" in bundle);
    assert.equal(bundle.issues[0]?.path, "skills[0]");
    assert.equal(await registry.getAgent("buchhaltung"), null);
    assert.deepEqual(await registry.agentVersions("buchhaltung"), []);
  }));

test("Registry-Speicher: Papierkorb — archivierter Agent fehlt in der Liste, Speichern holt ihn zurück", () =>
  withRegistry(async ({ registry }) => {
    await registry.saveAgent(agent());
    assert.equal(await registry.archiveAgent("buchhaltung"), true);
    assert.equal(await registry.archiveAgent("buchhaltung"), false);
    assert.deepEqual(await registry.listAgents(), []);
    assert.deepEqual((await registry.listAgents({ archived: true })).map((a) => a.name), ["buchhaltung"]);
    const restored = await registry.saveAgent(agent());
    assert.ok(restored.ok);
    assert.equal(restored.changed, true);
    assert.equal(restored.record.version, 2);
    assert.equal(restored.record.archived_at, undefined);
    assert.deepEqual((await registry.listAgents()).map((a) => a.name), ["buchhaltung"]);
  }));

test("Registry-Speicher: Quelle speichern, ohne Änderung bleibt sie gleich, Löschen nur ohne Nutzer", () =>
  withRegistry(async ({ registry }) => {
    const same = await registry.saveSource(SOURCE);
    assert.ok(same.ok);
    assert.equal(same.changed, false);
    const plain = await registry.saveSource({
      name: "eingang",
      kind: "imap",
      params: { host: "imap.example.de", user: "postfach@example.de", password: "klartext" },
    });
    assert.ok(!plain.ok && "issues" in plain);
    await registry.saveAgent(agent());
    assert.deepEqual(await registry.deleteSource("demo-postfach"), { ok: false, usedBy: ["buchhaltung"] });
    await registry.archiveAgent("buchhaltung");
    assert.deepEqual(await registry.deleteSource("demo-postfach"), { ok: true, deleted: true });
    assert.equal(await registry.getSource("demo-postfach"), null);
  }));

test("Registry-Speicher: gleichzeitige Speicherungen — jede Version gibt es genau einmal", () =>
  withRegistry(async ({ registry }) => {
    await registry.saveAgent(agent());
    const results = await Promise.all(
      Array.from({ length: 6 }, (_v, i) => registry.saveAgent(agent(`Fassung ${i}`))),
    );
    const written = results.filter((r) => r.ok && r.changed).length;
    const versions = (await registry.agentVersions("buchhaltung")).map((v) => v.version);
    assert.equal(new Set(versions).size, versions.length, "no version number twice");
    assert.equal(versions.length, written + 1);
    assert.equal((await registry.getAgent("buchhaltung"))?.version, Math.max(...versions));
  }));
