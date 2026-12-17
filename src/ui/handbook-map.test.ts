// The "?" of every place and tab of the web UI leads to a chapter that exists: the table in ui/src/handbook-map.ts
// covers every place and tab the web UI has (its tab types in ui/src/app.ts, the tabs of an agent in ui/src/views.ts),
// and each entry names a chapter that exists in docs/handbook/en and docs/handbook/de with a section id that exists
// in both. HANDBOOK_DIR reads another folder.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { parseChapter } from "../core/handbook.js";

type HelpMap = Readonly<Record<string, { chapter: string; section: string }>>;

const DOCS = process.env.HANDBOOK_DIR || resolve("docs", "handbook");

/** The UI's table is TypeScript outside the server build: transpiled here (its imports are types only), then imported */
async function helpMap(): Promise<HelpMap> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-help-map-"));
  try {
    const source = readFileSync(resolve("ui", "src", "handbook-map.ts"), "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } });
    writeFileSync(join(dir, "handbook-map.js"), outputText);
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    return ((await import(pathToFileURL(join(dir, "handbook-map.js")).href)) as { HANDBOOK_MAP: HelpMap }).HANDBOOK_MAP;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The members of a union of strings in a UI file: `type RunsTab = "list" | "live" | "waiting";` */
function union(file: string, name: string): string[] {
  const text = readFileSync(resolve("ui", "src", file), "utf8");
  const m = new RegExp(`type ${name} = ([^;]+);`).exec(text);
  assert.ok(m, `type ${name} fehlt in ${file}`);
  return [...m[1]!.matchAll(/"([a-z-]+)"/g)].map((x) => x[1]!);
}

test("Die Karte des „?“ hat einen Eintrag für jeden Ort und Reiter der Oberfläche", async () => {
  const map = await helpMap();
  // An agent's place: the list, the form, the trash, one agent with its overview, and each of its other tabs
  const agentTabs = union("views.ts", "AgentTab").filter((tab) => tab !== "overview");
  const want = [
    ...union("app.ts", "OverviewTab").map((tab) => `overview.${tab}`),
    ...["list", "agent", "form", "trash", ...agentTabs].map((s) => `agents.${s}`),
    ...union("app.ts", "RunsTab").map((tab) => `runs.${tab}`),
    ...union("app.ts", "BlocksTab").map((tab) => `blocks.${tab}`),
    ...union("app.ts", "ConnTab").map((tab) => `connections.${tab}`),
  ];
  assert.deepEqual(Object.keys(map).sort(), [...new Set(want)].sort());
  for (const place of union("app.ts", "Place").filter((p) => p !== "handbook")) {
    assert.ok(Object.keys(map).some((spot) => spot === place || spot.startsWith(`${place}.`)), `${place}: kein Kapitel`);
  }
  for (const [spot, to] of Object.entries(map)) assert.match(to.chapter, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${spot}: Kapitel`);
});

test(
  "Jeder Ort und Reiter führt zu einem Kapitel und einem Abschnitt, die es auf Englisch und auf Deutsch gibt",
  // The chapters come with their own branch; until they are there, this test waits for them
  { skip: existsSync(join(DOCS, "en")) && existsSync(join(DOCS, "de")) ? false : `keine Kapitel unter ${DOCS}` },
  async () => {
    const map = await helpMap();
    const missing: string[] = [];
    for (const [spot, to] of Object.entries(map)) {
      for (const lang of ["en", "de"] as const) {
        const file = join(DOCS, lang, `${to.chapter}.md`);
        if (!existsSync(file)) {
          missing.push(`${spot}: ${lang}/${to.chapter}.md fehlt`);
          continue;
        }
        if (!to.section) continue;
        const ids = parseChapter(to.chapter, lang, readFileSync(file, "utf8")).sections.map((s) => s.id);
        if (!ids.includes(to.section)) missing.push(`${spot}: ${lang}/${to.chapter}.md hat keinen Abschnitt {#${to.section}}`);
      }
    }
    assert.deepEqual(missing, []);
  },
);
