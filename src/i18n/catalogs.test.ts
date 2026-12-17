// Both languages say the same: the German
// catalogs of the server, of the web UI and of the remote CLI
// have exactly the keys of the English ones, every German text names the
// placeholders of its English one, and a plural has both of its forms.
// TypeScript already refuses a German catalog with a key missing or extra; this
// test also catches a placeholder one language forgot, which would show a wrong
// or empty value only at run time.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { en as serverEn } from "./en.js";
import { de as serverDe } from "./de.js";
import { en as cliEn } from "../remote/i18n/en.js";
import { de as cliDe } from "../remote/i18n/de.js";
import { EGRESS_ERROR_CODES, EGRESS_UNAVAILABLE_CODES } from "../core/run-log.js";

type Catalog = Readonly<Record<string, string>>;

/** The UI's catalogs are TypeScript outside the server build: transpiled here, then imported. */
async function uiCatalogs(): Promise<{ en: Catalog; de: Catalog }> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-i18n-"));
  try {
    for (const name of ["en", "de"]) {
      const source = readFileSync(resolve("ui", "src", "i18n", `${name}.ts`), "utf8");
      const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } });
      writeFileSync(join(dir, `${name}.js`), outputText);
    }
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    const en = (await import(pathToFileURL(join(dir, "en.js")).href)) as { en: Catalog };
    const de = (await import(pathToFileURL(join(dir, "de.js")).href)) as { de: Catalog };
    return { en: en.en, de: de.de };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The placeholders of a text, sorted; a "_one" form may say "one" instead of `{count}`. */
function placeholders(key: string, text: string): string {
  const names = new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? ""));
  if (key.endsWith("_one")) names.delete("count");
  return [...names].sort().join(",");
}

function check(name: string, en: Catalog, de: Catalog): void {
  const keys = Object.keys(en).sort();
  assert.ok(keys.length > 50, `${name}: nur ${keys.length} Schlüssel gelesen`);
  assert.deepEqual(Object.keys(de).sort(), keys, `${name}: beide Kataloge haben dieselben Schlüssel`);

  const differing = keys
    .filter((key) => placeholders(key, en[key] ?? "") !== placeholders(key, de[key] ?? ""))
    .map((key) => `${key}: en {${placeholders(key, en[key] ?? "")}} de {${placeholders(key, de[key] ?? "")}}`);
  assert.deepEqual(differing, [], `${name}: dieselben Platzhalter je Text`);

  const plural = /_(one|other)$/;
  const halves = keys.filter((key) => plural.test(key) && !(`${key.replace(plural, "")}_one` in en && `${key.replace(plural, "")}_other` in en));
  assert.deepEqual(halves, [], `${name}: jede Mehrzahl hat beide Formen`);

  const empty = keys.filter((key) => !(en[key] ?? "").trim() || !(de[key] ?? "").trim());
  assert.deepEqual(empty, [], `${name}: kein leerer Text`);
}

test("Kataloge des Servers: gleiche Schlüssel, gleiche Platzhalter, vollständige Mehrzahl", () => {
  check("Server", serverEn, serverDe);
});

test("Kataloge der Oberfläche: gleiche Schlüssel, gleiche Platzhalter, vollständige Mehrzahl", async () => {
  const { en, de } = await uiCatalogs();
  check("Oberfläche", en, de);
});

test("Kataloge der Remote-CLI: gleiche Schlüssel, gleiche Platzhalter, vollständige Mehrzahl", () => {
  check("Remote-CLI", cliEn, cliDe);
});

test("Jeder Code der Egress-Gründe und -Fehler hat seine Worte in beiden Sprachen der Oberfläche", async () => {
  const { en, de } = await uiCatalogs();
  const keys = [...EGRESS_UNAVAILABLE_CODES.map((c) => `run.net_why_${c}`), ...EGRESS_ERROR_CODES.map((c) => `run.net_err_${c}`)];
  for (const key of keys) {
    assert.ok(en[key], `${key} fehlt im englischen Katalog`);
    assert.ok(de[key], `${key} fehlt im deutschen Katalog`);
    // The parameters the proxy sends: host, detail, seconds, status
    for (const [, name] of `${en[key]}`.matchAll(/\{(\w+)\}/g)) assert.ok(["host", "detail", "seconds", "status"].includes(name ?? ""), `${key}: {${name}}`);
  }
  // And no text for a code the server does not send
  const known = new Set(keys);
  const stray = Object.keys(en).filter((k) => /^run\.net_(why|err)_/.test(k) && !known.has(k));
  assert.deepEqual(stray, []);
});
