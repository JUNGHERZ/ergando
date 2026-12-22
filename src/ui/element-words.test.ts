// The words GlassKit's elements write themselves ("Close" on a sheet, "Copy" beside a code, "Remove example.com" on a
// chip) stand in the UI's catalogs under gk.<GlassKit's key> and are set once for all elements
// (ui/src/i18n/element-words.ts). GlassKit writes a word nobody set in English, on a German page as well, and most of
// them are heard, not seen. So this test compares the catalogs with GlassKit's own list: a new version that brings
// words along fails here until they are in both languages.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const DIR = resolve("ui", "src");
const SOURCES = readdirSync(DIR)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ name: f, text: readFileSync(join(DIR, f), "utf8") }));

/** Words of elements the UI does not use, with the element that would need them */
const UNUSED: Record<string, string> = { breadcrumbs: "glk-breadcrumbs", calendar: "glk-calendar", presets: "glk-calendar", imagePicker: "glk-image-picker", split: "glk-split" };

type Words = { [key: string]: string | Words };

/** GlassKit's own list, flat: "close", "pager.next" … with the English text */
async function glasskitWords(): Promise<Map<string, string>> {
  const url = pathToFileURL(resolve("node_modules", "@jungherz-de", "glasskit-elements", "dist", "components", "words.js")).href;
  const { ENGLISH } = (await import(url)) as { ENGLISH: Words };
  const flat = new Map<string, string>();
  for (const [key, value] of Object.entries(ENGLISH)) {
    if (typeof value === "string") flat.set(key, value);
    else for (const [name, text] of Object.entries(value)) flat.set(`${key}.${name}`, String(text));
  }
  return flat;
}

/** The gk.* texts of a UI catalog, without the prefix */
async function catalogWords(lang: "en" | "de"): Promise<Map<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-words-"));
  try {
    const source = readFileSync(join(DIR, "i18n", `${lang}.ts`), "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } });
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    writeFileSync(join(dir, `${lang}.js`), outputText);
    const catalog = ((await import(pathToFileURL(join(dir, `${lang}.js`)).href)) as Record<string, Record<string, string>>)[lang] ?? {};
    return new Map(Object.entries(catalog).filter(([k]) => k.startsWith("gk.")).map(([k, v]) => [k.slice(3), v]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const places = (text: string): string[] => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? ""))].sort();

test("Jedes Wort, das GlassKits Elemente selbst schreiben, steht in beiden Katalogen, und keines, das GlassKit nicht kennt", async () => {
  const own = await glasskitWords();
  assert.ok(own.size > 70, `nur ${own.size} Wörter gelesen – liest der Test noch richtig?`);
  const needed = [...own.keys()].filter((key) => !(key.split(".")[0]! in UNUSED));
  for (const lang of ["en", "de"] as const) {
    const words = await catalogWords(lang);
    assert.deepEqual(needed.filter((key) => !words.has(key)), [], `${lang}: Wörter fehlen`);
    assert.deepEqual([...words.keys()].filter((key) => !needed.includes(key)), [], `${lang}: Wörter, die kein Element kennt`);
    // A place GlassKit does not fill would stand on the page in braces; leaving one out is a choice of the text
    const strange = [...words].flatMap(([key, text]) => places(text).filter((p) => !places(own.get(key) ?? "").includes(p)).map((p) => `${key}: {${p}}`));
    assert.deepEqual(strange, [], `${lang}: Platzhalter, die GlassKit nicht füllt`);
    // Two texts in one: ascending|descending
    for (const [key, text] of words) assert.equal(text.split("|").length, (own.get(key) ?? "").split("|").length, `${lang}: ${key} hat so viele Teile wie bei GlassKit`);
  }
});

test("Elemente, deren Wörter fehlen, benutzt die Oberfläche nicht", () => {
  const found = SOURCES.flatMap((f) => Object.values(UNUSED).filter((tag) => new RegExp(`<${tag}\\b`).test(f.text)).map((tag) => `${f.name}: ${tag}`));
  assert.deepEqual(found, [], "dieses Element braucht seine Wörter in beiden Katalogen (gk.…)");
});

test("Kein Element wiederholt ein Wort als Attribut, das für alle gesetzt ist", () => {
  // What stays says something else than the word: the table of runs chooses "all runs shown", not all rows
  const allowed = new Set(["select-all-label"]);
  const general =
    /\s((?:close|copy|copied|reveal|current|done|other|denied|inherited|more|added|removed|remove|count|required|empty|create|choose|retry|range|approx|jump|size|prev|next|page|select|select-all|rank|light|dark|auto)-label|messages|labels|load-error)="/g;
  const found: string[] = [];
  for (const f of SOURCES) for (const m of f.text.matchAll(general)) if (!allowed.has(m[1] ?? "")) found.push(`${f.name}: ${m[1]}`);
  assert.deepEqual(found, [], "das Wort gehört in die Kataloge (gk.…), nicht an das einzelne Element");
});
