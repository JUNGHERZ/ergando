// The handbook: chapters with a title, a summary and sections whose ids hold the two languages
// together, a chapter missing in one language from the other, and the search over sections.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Handbook, parseChapter, slugOf } from "./handbook.js";

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ergando-handbook-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const RUNS_DE = `# Läufe

Ein Lauf ist eine Ausführung eines Agenten. Hier siehst du, wie du Läufe findest, verfolgst und freigibst.

- Eine Liste vor dem ersten Absatz zählt nicht als Zusammenfassung.

## Die Liste der Läufe {#list}

Die Tabelle zeigt alle Läufe mit **Nummer**, Agent und Status.

## Wartet auf dich {#waiting}

Hier stehen Freigaben und Eskalationen. Eine Freigabe erteilst du mit „Freigeben“, über MCP mit \`runs_approve\`.

\`\`\`markdown
## Keine Überschrift, nur ein Beispiel im Code
\`\`\`

## Ohne Kennung

Ein Abschnitt ohne Kennung bekommt sie aus seinem Titel.
`;

test("Ein Kapitel: Titel, Zusammenfassung als Text, Abschnitte mit Kennung, eine Überschrift im Code ist keine", () => {
  const c = parseChapter("runs", "de", RUNS_DE);
  assert.equal(c.title, "Läufe");
  assert.equal(c.summary, "Ein Lauf ist eine Ausführung eines Agenten. Hier siehst du, wie du Läufe findest, verfolgst und freigibst.");
  assert.deepEqual(c.sections, [
    { id: "list", title: "Die Liste der Läufe" },
    { id: "waiting", title: "Wartet auf dich" },
    { id: "ohne-kennung", title: "Ohne Kennung" },
  ]);
  assert.match(c.markdown, /^# Läufe\n/);
  assert.match(c.markdown, /\n## Wartet auf dich\n/, "die Kennung steht nicht mehr in der Überschrift");
  assert.doesNotMatch(c.markdown, /\{#/);
  assert.match(c.markdown, /## Keine Überschrift, nur ein Beispiel im Code/, "der Code bleibt, wie er ist");
  assert.equal(slugOf("Größe & Ablauf: Übersicht"), "groesse-ablauf-uebersicht");
  // Without a title line the id names the chapter, without prose there is no summary
  const bare = parseChapter("leer", "en", "## Only {#only}\n\n- a list\n");
  assert.equal(bare.title, "leer");
  assert.equal(bare.summary, "");
});

test("Kapitel je Sprache in fester Reihenfolge, ein Kapitel nur in einer Sprache kommt in ihr, unbekannte Kennungen nicht", () => {
  const dir = folder({
    "de/runs.md": RUNS_DE,
    "de/getting-started.md": "# Erste Schritte\n\nSo fängst du an.\n\n## Anmelden {#sign-in}\n\nMit dem Token.\n",
    "en/runs.md": "# Runs\n\nA run is one pass of an agent.\n\n## The list of runs {#list}\n\nAll runs.\n\n## Waiting for you {#waiting}\n\nApprovals.\n\n## Without an id {#ohne-kennung}\n\nText.\n",
    "en/getting-started.md": "# Getting started\n\nHow to begin.\n\n## Signing in {#sign-in}\n\nWith the token.\n",
    "en/zz-extra.md": "# Extra\n\nOnly in English.\n",
    "en/README.md": "not a chapter",
    "en/Bad Name.md": "# Not a chapter id\n",
  });
  try {
    const book = new Handbook(dir);
    const de = book.chapters("de");
    assert.deepEqual(de.map((c) => [c.id, c.lang]), [["getting-started", "de"], ["runs", "de"], ["zz-extra", "en"]]);
    assert.deepEqual(book.chapters("en").map((c) => c.id), ["getting-started", "runs", "zz-extra"]);
    assert.equal(book.chapter("de", "runs")?.title, "Läufe");
    assert.equal(book.chapter("de", "zz-extra")?.lang, "en");
    assert.equal(book.chapter("de", "nope"), null);
    assert.equal(book.chapter("de", "../en/runs"), null);
    // A changed file is read anew
    const later = new Date(Date.now() + 5_000);
    writeFileSync(join(dir, "de/runs.md"), RUNS_DE.replace("# Läufe", "# Alle Läufe"));
    utimesSync(join(dir, "de/runs.md"), later, later);
    assert.equal(book.chapter("de", "runs")?.title, "Alle Läufe");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Suche: Abschnitte mit allen Wörtern, Überschriften zählen doppelt, mit Kapitel- und Abschnittskennung", () => {
  const dir = folder({
    "de/runs.md": RUNS_DE,
    "de/vault.md": "# Tresor\n\nWerte setzen und nie wieder sehen.\n\n## Wert setzen {#set}\n\nEine Freigabe braucht es dafür nicht.\n",
  });
  try {
    const book = new Handbook(dir);
    const hits = book.search("de", "Freigabe");
    assert.deepEqual(hits.map((h) => [h.chapter, h.section]), [["runs", "waiting"], ["vault", "set"]]);
    assert.equal(hits[0]!.section_title, "Wartet auf dich");
    assert.match(hits[0]!.text, /runs_approve/);
    // Every word must be there; the chapter's title counts for its intro
    assert.deepEqual(book.search("de", "Freigabe Eskalationen").map((h) => h.section), ["waiting"]);
    assert.deepEqual(book.search("de", "Läufe findest").map((h) => [h.chapter, h.section]), [["runs", null]]);
    assert.deepEqual(book.search("de", "x"), [], "Wörter unter zwei Zeichen zählen nicht");
    assert.equal(book.search("de", "Agent", 1).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
