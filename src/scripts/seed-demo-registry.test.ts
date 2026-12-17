// Tests for the demo seed. That the demo agents work is shown by the demo run
// from the registry (runtime and scheduler tests).
// The demo comes in English and German (demo/en/, demo/de/).

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import { loadConfig, type DemoLang } from "../core/config.js";
import { makeTestRegistry } from "../testing/registry.js";
import { DEMO_MAILS, DEMO_SOURCES } from "./seed-demo-mailbox.js";
import { demoFolder, demoLanguage, seedDemoRegistry } from "./seed-demo-registry.js";

const repo = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));

const SEEDED: Record<DemoLang, string[]> = {
  de: ["source demo-postfach", "agent buchhaltung", "agent lieferanten-anlagen", "agent newsletter-klassifizierung"],
  en: ["source demo-inbox", "agent accounting", "agent newsletter-classification", "agent supplier-attachments"],
};

for (const lang of ["de", "en"] as const) {
  test(`Demo-Seed (${lang}): legt Quelle und drei Agenten an, ein zweiter Seed ändert nichts`, async () => {
    const t = await makeTestRegistry();
    try {
      const first = await seedDemoRegistry(t.registry, repo(`demo/${lang}`));
      assert.deepEqual(first.failed, []);
      assert.deepEqual(first.created, SEEDED[lang]);
      const second = await seedDemoRegistry(t.registry, repo(`demo/${lang}`));
      assert.deepEqual(second.created, []);
      assert.deepEqual(second.changed, []);
      assert.equal(second.unchanged.length, 4);
      for (const agent of await t.registry.listAgents()) {
        assert.equal(agent.version, 1, `${agent.name} got a second version`);
        // The version says where it came from
        assert.deepEqual((await t.registry.getAgentVersion(agent.name, 1))?.by, { via: "seed" });
      }
    } finally {
      await t.cleanup();
    }
  });
}

/** The YAML files of a folder of a language's demo, by name */
function docs(lang: DemoLang, folder: "agents" | "sources"): Array<Record<string, unknown>> {
  const dir = repo(`demo/${lang}/${folder}`);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => yaml.load(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>);
}

/** What does not depend on the language: tools, model, budget, the policy's shape, the triggers' shape */
function shape(doc: Record<string, unknown>): unknown {
  const count = (v: unknown) => (Array.isArray(v) ? v.length : v);
  const counts = (o: unknown) => Object.fromEntries(Object.entries((o ?? {}) as Record<string, unknown>).map(([k, v]) => [k, count(v)]));
  const triggers = ((doc.triggers ?? []) as Array<Record<string, unknown>>).map((t) => ({
    match: counts(t.match),
    tools: t.tools,
    policy: counts(t.policy),
    fast_path: (t.fast_path as { action?: string } | undefined)?.action,
    task: typeof t.task === "string",
  }));
  return { kind: doc.kind, params: doc.params, tools: doc.tools, model: doc.model, budget: doc.budget, policy: counts(doc.policy), instruction: typeof doc.instruction === "string", triggers };
}

test("Demo in two languages (0.11.7): the English demo has the German one's structure, its mails the same roles", () => {
  // By role: the German file names sort as the English ones do not
  const de = docs("de", "agents");
  const en = docs("en", "agents");
  const pairs: Array<[string, string]> = [
    ["buchhaltung", "accounting"],
    ["lieferanten-anlagen", "supplier-attachments"],
    ["newsletter-klassifizierung", "newsletter-classification"],
  ];
  assert.equal(de.length, pairs.length);
  assert.equal(en.length, pairs.length);
  for (const [german, english] of pairs) {
    const g = de.find((d) => d.name === german)!;
    const e = en.find((d) => d.name === english)!;
    assert.ok(g && e, `${german} and ${english}`);
    assert.deepEqual(shape(e), shape(g), `${english} is built like ${german}`);
    // Its triggers name the source of its own language
    for (const t of (e.triggers ?? []) as Array<{ source: string }>) assert.equal(t.source, DEMO_SOURCES.en);
    for (const t of (g.triggers ?? []) as Array<{ source: string }>) assert.equal(t.source, DEMO_SOURCES.de);
  }
  const [gs] = docs("de", "sources");
  const [es] = docs("en", "sources");
  assert.deepEqual([gs?.name, es?.name], [DEMO_SOURCES.de, DEMO_SOURCES.en]);
  assert.deepEqual(shape(es!), shape(gs!));
  // The mails: the same IDs, attachments and senders in the same roles
  const roles = (lang: DemoLang) => DEMO_MAILS[lang].map((m) => ({ id: m.id, attachments: m.attachments.map((a) => [a.contentType, a.size]), sameSenderAsFirst: m.from === DEMO_MAILS[lang][0]!.from }));
  assert.deepEqual(roles("en"), roles("de"));
  // Nothing German in the English mails
  for (const m of DEMO_MAILS.en) assert.doesNotMatch(`${m.subject} ${m.bodyText}`, /Rechnung|Lieferschein|Grüße|Sehr geehrte|über|ä|ö|ü|ß/, m.id);
});

test("Demo language (0.11.7): ERGANDO_DEMO_LANG wins; unset, the demo the database holds keeps its language, else English", async () => {
  // The setting: en or de in any case, empty as not set; another value stops a start in fake mode only
  assert.equal(loadConfig({}).demoLang, undefined);
  assert.equal(loadConfig({ ERGANDO_DEMO_LANG: "" }).demoLang, undefined);
  assert.equal(loadConfig({ ERGANDO_DEMO_LANG: " DE " }).demoLang, "de");
  assert.equal(loadConfig({ ERGANDO_DEMO_LANG: "en" }).demoLang, "en");
  assert.throws(() => loadConfig({ ERGANDO_DEMO_LANG: "fr" }), /ERGANDO_DEMO_LANG: „fr“ ist keine Sprache der Demo \(en oder de\)/);
  assert.equal(loadConfig({ MODE: "imap", ERGANDO_DEMO_LANG: "fr" }).demoLang, undefined, "imap seeds no demo");

  const t = await makeTestRegistry();
  try {
    assert.equal(await demoLanguage(t.registry, undefined), "en", "a fresh database: English");
    assert.equal(await demoLanguage(t.registry, "de"), "de");
    // A database with the German demo, as every one seeded before 0.11.7, stays German unless the setting says otherwise
    assert.deepEqual((await seedDemoRegistry(t.registry, repo("demo/de"))).failed, []);
    assert.equal(await demoLanguage(t.registry, undefined), "de");
    assert.equal(await demoLanguage(t.registry, "en"), "en");
    // Both demos: the default again
    assert.deepEqual((await seedDemoRegistry(t.registry, repo("demo/en"))).failed, []);
    assert.equal(await demoLanguage(t.registry, undefined), "en");
  } finally {
    await t.cleanup();
  }

  // The folder: demo/<lang>/, or a DEMO_DIR of one's own laid out as before (sources/ and agents/ in it)
  assert.equal(demoFolder(repo("demo"), "en"), join(repo("demo"), "en"));
  assert.equal(demoFolder(repo("demo"), "de"), join(repo("demo"), "de"));
  const own = mkdtempSync(join(tmpdir(), "ergando-demo-"));
  try {
    mkdirSync(join(own, "sources"));
    writeFileSync(join(own, "sources", "eigen.yaml"), "name: eigen\nkind: fake\nparams:\n  folder: INBOX\n");
    assert.equal(demoFolder(own, "en"), own);
    const t2 = await makeTestRegistry();
    try {
      assert.deepEqual((await seedDemoRegistry(t2.registry, demoFolder(own, "de"))).created, ["source eigen"]);
    } finally {
      await t2.cleanup();
    }
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});
