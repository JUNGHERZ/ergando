// The search of the website (site/assets/site.js) shows each hit with an excerpt of its text, the terms marked. The
// excerpt must show the text as it is, whatever someone searches for: a term never lands inside an entity or a tag,
// a folded term ("ubersicht", "strasse") marks what it found ("Übersicht", "Straße"), and the window never cuts a
// character in two. The functions run here as the page has them.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync("site/assets/site.js", "utf8");

/** A function of the page's script by its name, as written there (two spaces in, inside the script's closure) */
function pick(name: string): string | null {
  return new RegExp(`\\n  function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}`).exec(source)?.[0] ?? null;
}

const functions = ["fold", "escapeHtml", "foldMap", "excerpt"].map(pick).filter((f): f is string => f !== null);
const page = runInNewContext(`${functions.join("\n")}\n({ fold: fold, excerpt: excerpt })`) as {
  fold: (text: string) => string;
  excerpt: (text: string, terms: string[]) => string;
};

/** The terms of a query as the search makes them */
const terms = (query: string): string[] => page.fold(query).split(/\s+/).filter(Boolean);
const excerpt = (text: string, query: string): string => page.excerpt(text, terms(query));

/**
 * What a browser shows for an excerpt: each text between two tags decoded on its own, the tags dropped. A reference
 * cut by a tag ("&#<mark>39</mark>;") is no reference: its characters show.
 */
const shown = (html: string): string =>
  html
    .split(/(<[^>]+>)/)
    .filter((part) => !part.startsWith("<"))
    .map((text) => text.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]!))
    .join("");

/** The tags of an excerpt: only <mark> and </mark>, in pairs, never nested */
function marks(html: string): string[] {
  const tags = html.match(/<[^>]*>/g) ?? [];
  let open = false;
  for (const tag of tags) {
    assert.ok(tag === (open ? "</mark>" : "<mark>"), `${tag} in ${html}`);
    open = !open;
  }
  assert.equal(open, false, html);
  return [...html.matchAll(/<mark>([\s\S]*?)<\/mark>/g)].map((m) => shown(m[1]!));
}

test("Suche der Website: der Auszug zeigt den Text, wie er ist, was auch immer man sucht", () => {
  const text = "An agent's run & its 39 steps < 40 \"quoted\"";
  for (const query of ["agent", "39", "amp", "lt", "quot", "gt", "#39", "agent 39", "s r"]) {
    const html = excerpt(text, query);
    assert.equal(shown(html), text, `${query}: ${html}`);
    marks(html);
  }
  assert.deepEqual(marks(excerpt(text, "39")), ["39"]);
  assert.deepEqual(marks(excerpt("Tom & Jerry: x < y", "amp lt")), []);
  // "mark" itself, and two terms where one lies in the other
  const html = excerpt("Mark the mark, then remark", "mark ar");
  assert.equal(shown(html), "Mark the mark, then remark", html);
  assert.deepEqual(marks(html).join("|").toLowerCase().split("|"), ["mark", "mark", "mark"]);
});

test("Suche der Website: ein gefalteter Begriff markiert, was er gefunden hat, Umlaute, ß und zerlegte Zeichen", () => {
  assert.deepEqual(marks(excerpt("Die Übersicht der Läufe", "ubersicht laufe")), ["Übersicht", "Läufe"]);
  assert.deepEqual(marks(excerpt("Die Straße ist lang", "strasse")), ["Straße"]);
  assert.deepEqual(marks(excerpt("Die Straße ist lang", "sse")), ["ße"]);
  assert.deepEqual(marks(excerpt("Die Übersicht", "ubersicht")), ["Übersicht"]);
  assert.equal(shown(excerpt("Die Übersicht", "ubersicht")), "Die Übersicht");
});

test("Suche der Website: das Fenster um den ersten Treffer, Auslassungspunkte, kein halbes Zeichen", () => {
  const long = `${"a ".repeat(250)}needle in the haystack ${"z ".repeat(200)}`;
  const html = excerpt(long, "needle");
  assert.ok(html.startsWith("…") && html.endsWith("…"), html);
  assert.deepEqual(marks(html), ["needle"]);
  assert.ok(long.includes(shown(html).slice(1, -1)), html);
  assert.ok(shown(html).length <= 152, `${shown(html).length}`);

  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  for (const text of [`${"😀".repeat(100)}xneedle`, `needle!${"😀".repeat(100)}`, `${"😀".repeat(100)}needle${"😀".repeat(100)}`]) {
    const cut = excerpt(text, "needle");
    assert.doesNotMatch(cut, lone, cut);
    assert.deepEqual(marks(cut), ["needle"]);
  }
  // Without a hit in the text: its start
  assert.equal(shown(excerpt("Short text", "nothing")), "Short text");
});
