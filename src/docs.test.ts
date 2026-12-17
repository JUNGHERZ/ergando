// The documentation in two languages: every technical doc as docs/<NAME>.md in English and
// docs/<NAME>.de.md in German, linked to each other at the top, and the handbook with the same chapters and the same
// sections in the same order in both languages, the sections the web UI opens, and links between chapters that hold.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HANDBOOK_ORDER, parseChapter } from "./core/handbook.js";

const DOCS = fileURLToPath(new URL("../docs/", import.meta.url));
const BOOK = join(DOCS, "handbook");

test("Doku: zu jedem docs/<NAME>.md gibt es docs/<NAME>.de.md und umgekehrt, oben gegenseitig verlinkt", () => {
  const files = readdirSync(DOCS).filter((f) => f.endsWith(".md"));
  const english = files.filter((f) => !f.endsWith(".de.md"));
  const german = files.filter((f) => f.endsWith(".de.md"));
  assert.ok(english.length >= 9, `${english.length} englische Dokumente`);
  for (const en of english) {
    const de = en.replace(/\.md$/, ".de.md");
    assert.ok(german.includes(de), `${de} fehlt zu ${en}`);
    assert.match(readFileSync(join(DOCS, en), "utf8").split("\n")[0]!, new RegExp(`\\(${de.replace(/\./g, "\\.")}\\)`), `${en} verlinkt oben ${de}`);
    assert.match(readFileSync(join(DOCS, de), "utf8").split("\n")[0]!, new RegExp(`\\(${en.replace(/\./g, "\\.")}\\)`), `${de} verlinkt oben ${en}`);
  }
  for (const de of german) assert.ok(english.includes(de.replace(/\.de\.md$/, ".md")), `zu ${de} fehlt die englische Fassung`);
  // Every relative link of a doc names a file that exists
  for (const f of files) {
    for (const m of readFileSync(join(DOCS, f), "utf8").matchAll(/\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g)) {
      const target = m[1]!;
      if (/^[a-z]+:/.test(target)) continue;
      assert.ok(existsSync(join(DOCS, target)), `${f}: ${target} gibt es nicht`);
    }
  }
});

test("Handbuch: dieselben Kapitel und Abschnitte in beiden Sprachen, die Abschnitte der Oberfläche, Verweise, die halten", () => {
  const chapters = (lang: "en" | "de") =>
    readdirSync(join(BOOK, lang))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3))
      .sort();
  const en = chapters("en");
  assert.deepEqual(en, chapters("de"), "dieselben Kapitel");
  assert.deepEqual([...HANDBOOK_ORDER].sort(), en, "die Kapitel der festen Reihenfolge, nicht mehr und nicht weniger");
  const read = (lang: "en" | "de", id: string) => parseChapter(id, lang, readFileSync(join(BOOK, lang, `${id}.md`), "utf8"));
  const sections = new Map<string, string[]>();
  for (const id of en) {
    const [e, d] = [read("en", id), read("de", id)];
    for (const c of [e, d]) {
      assert.notEqual(c.title, id, `${c.lang}/${id}: ein Titel`);
      assert.ok(c.summary.length > 20, `${c.lang}/${id}: eine Kurzbeschreibung`);
      assert.ok(c.sections.length > 0, `${c.lang}/${id}: Abschnitte`);
    }
    assert.deepEqual(e.sections.map((s) => s.id), d.sections.map((s) => s.id), `${id}: dieselben Abschnitte in derselben Reihenfolge`);
    sections.set(id, e.sections.map((s) => s.id));
  }
  // What the web UI's "?" opens
  const required: Record<string, string[]> = {
    agents: ["list", "agent", "form", "triggers", "dry-run", "versions", "trash", "runs"],
    runs: ["list", "run", "live", "waiting"],
    connections: ["models", "mcp-and-tokens", "webhooks", "external-mcp-servers"],
  };
  for (const [id, ids] of Object.entries(required)) for (const s of ids) assert.ok(sections.get(id)?.includes(s), `${id}#${s}`);
  // Links between chapters name a chapter and, if any, one of its sections
  for (const lang of ["en", "de"] as const) {
    for (const id of en) {
      for (const m of readFileSync(join(BOOK, lang, `${id}.md`), "utf8").matchAll(/\]\(([a-z0-9-]+)\.md(?:#([a-z0-9-]+))?\)/g)) {
        assert.ok(sections.has(m[1]!), `${lang}/${id}: ${m[1]}.md gibt es nicht`);
        if (m[2]) assert.ok(sections.get(m[1]!)!.includes(m[2]), `${lang}/${id}: ${m[1]}.md#${m[2]} gibt es nicht`);
      }
    }
  }
});
