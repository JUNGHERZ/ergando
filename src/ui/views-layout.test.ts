// The shell places each view of a place with the class e-view, and ui/ergando.css gives that class the room below
// the place's head: a flex column that may shrink (min-height 0), which with the rail scrolls in itself. A view
// placed without it grows with its content, past the window's lower edge, and nothing scrolls it there. The rule
// once named every view by its tag, and views added later were missing from the list.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string): string => readFileSync(`${ROOT}${path}`, "utf8");

/** The views the shell places in its main area: the views, blocks and connections of the places, and the handbook's page */
const VIEW = /<(ah-(?:view|blocks|conn)-[a-z]+(?:-[a-z]+)*|ah-handbook-page)(?![a-z-])/g;

test("Ansichten: jede Ansicht, die der Rahmen platziert, trägt die Klasse e-view", () => {
  const app = read("ui/src/app.ts");
  const found = [...app.matchAll(VIEW)];
  assert.ok(found.length >= 16, `${found.length} Ansichten gefunden`);
  const without = found.filter((m) => !app.startsWith(' class="e-view"', m.index! + m[0].length)).map((m) => m[1]);
  assert.deepEqual(without, [], "ohne class=\"e-view\"");
});

test("Ansichten: die Regel für e-view steht im CSS, keine Liste einzelner Ansichten", () => {
  const css = read("ui/ergando.css");
  const rule = (selector: string): string => {
    const at = css.indexOf(`${selector} {`);
    assert.ok(at >= 0, `${selector} fehlt`);
    return css.slice(at, css.indexOf("}", at));
  };
  assert.match(rule(".e-main > .e-view"), /min-height:\s*0/);
  assert.match(rule(".e-main > .e-view"), /flex:\s*1 1 auto/);
  assert.match(rule(".e-main--rail > .e-view"), /overflow-y:\s*auto/);
  // A list of tags would leave out the next view again
  assert.doesNotMatch(css, /\.e-main(?:--rail)? > :is\(ah-/);
  assert.doesNotMatch(css, /\.e-main(?:--rail)? > ah-(?:view|blocks|conn|handbook)-/);
});

test("Ansichten: der Test findet eine Ansicht ohne die Klasse", () => {
  const app = 'html`<ah-view-runs class="e-view" locale="x"></ah-view-runs>${x ? html`<ah-conn-new\n locale="y"></ah-conn-new>` : ""}<ah-handbook-sheet></ah-handbook-sheet>`';
  const found = [...app.matchAll(VIEW)];
  assert.deepEqual(found.map((m) => m[1]), ["ah-view-runs", "ah-conn-new"]);
  assert.deepEqual(found.filter((m) => !app.startsWith(' class="e-view"', m.index! + m[0].length)).map((m) => m[1]), ["ah-conn-new"]);
});
