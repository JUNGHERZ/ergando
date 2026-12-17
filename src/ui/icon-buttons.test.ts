// Icon-only buttons and empty states of the web UI, checked in its sources:
// - every glk-button sized as an icon shows its name in a tooltip: wrapped by tip(…), or named by its id through
//   tipFor(…) or <glk-tooltip for="…">, never by `title` (GlassKit: it shows neither on focus nor on touch);
// - it keeps an aria-label with that name: a name before the tooltip binds, and before GlassKit Elements 1.44.1 the
//   only one that stayed (glk-button dropped the tooltip's one frame after it connected, GlassKit-Elements#103);
// - a glk-empty with content starts with its icon, so every empty state shows its own (before GlassKit Elements
//   1.44.1 the line break before the action button also left the plate without even the fallback, #104);
// - a glk-modal, and a glk-sheet with `dismissible`, names its close button in the UI's language (`close-label`),
//   else GlassKit names it "Close" in every language;
// - a glk-segmented with words says what it does where its options do not fit (`overflow="scroll"` or "wrap"),
//   else the row runs past the card's edge on a phone and cuts its last options off.
import { strict as assert } from "node:assert";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DIR = resolve("ui", "src");
const FILES = readdirSync(DIR)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ name: f, text: readFileSync(join(DIR, f), "utf8") }));

/** The start tag that begins at `at`, skipping `>` in quoted values and in ${…} (arrow functions, comparisons). */
function startTag(text: string, at: number): string {
  let depth = 0;
  let quote = false;
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i];
    if (depth > 0) {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      continue;
    }
    if (c === "$" && text[i + 1] === "{") {
      depth = 1;
      i++;
    } else if (c === '"') quote = !quote;
    else if (c === ">" && !quote) return text.slice(at, i + 1);
  }
  return text.slice(at);
}

const lineOf = (text: string, at: number): number => text.slice(0, at).split("\n").length;

/**
 * Whether the control whose start tag `tag` begins at `at` shows its name as a tooltip: named by its id through
 * tipFor(…) or <glk-tooltip for="…">, or wrapped by tip(…) or narrowTip(…) — the nearest one before the tag, with no
 * other element between, and the control in its slot "trigger". "" when it does, else why not.
 */
function tooltipOf(text: string, at: number, tag: string): string {
  const id = /\bid="([^"]+)"/.exec(tag)?.[1];
  if (id) {
    // id="x" → tipFor("x", …); id="${`x-${y}`}" → tipFor(`x-${y}`, …); or a glk-tooltip with for="…"
    const key = id.startsWith("${") ? id.slice(2, -1).trim() : JSON.stringify(id);
    return text.includes(`tipFor(${key}`) || text.includes(`for="${id}"`) ? "" : `#${id} ohne Tooltip`;
  }
  const before = text.slice(Math.max(0, at - 400), at);
  const k = Math.max(before.lastIndexOf("tip("), before.lastIndexOf("narrowTip("));
  const wrapped = k >= 0 && !before.slice(k).includes("<glk-") && before.trimEnd().endsWith("html`") && /\bslot="trigger"/.test(tag);
  return wrapped ? "" : "ohne Tooltip";
}

test("Symbolknöpfe zeigen ihren Namen als Tooltip und tragen ihn als aria-label, nie als title", () => {
  const found: string[] = [];
  let buttons = 0;
  for (const f of FILES) {
    for (const m of f.text.matchAll(/<glk-button\b/g)) {
      const tag = startTag(f.text, m.index);
      if (!/\bsize="[^"]*\bicon\b[^"]*"/.test(tag)) continue;
      buttons++;
      const where = `${f.name}:${lineOf(f.text, m.index)}`;
      if (!/\baria-label=/.test(tag)) found.push(`${where}: kein aria-label`);
      if (/\stitle=/.test(tag)) found.push(`${where}: title statt Tooltip`);
      const why = tooltipOf(f.text, m.index, tag);
      if (why) found.push(`${where}: ${why}`);
    }
  }
  assert.ok(buttons >= 38, `nur ${buttons} Symbolknöpfe gefunden – sucht der Test noch richtig?`);
  assert.deepEqual(found, []);
});

// A button whose words show only where there is room (`<span class="e-wide-only">`) is an
// icon alone on a phone and in a table laid out as cards, and a pill with nothing but its icon is one everywhere;
// both name themselves in a tooltip there too, and keep their name (aria-label, a pill's label).
test("Knöpfe mit Worten nur bei Platz und Pillen mit nur einem Symbol zeigen ihren Namen als Tooltip", () => {
  const found: string[] = [];
  let controls = 0;
  for (const f of FILES) {
    for (const m of f.text.matchAll(/<glk-(button|pill)\b/g)) {
      const tag = startTag(f.text, m.index);
      const rest = f.text.slice(m.index + tag.length);
      const end = rest.indexOf(`</glk-${m[1]}`);
      const body = end >= 0 ? rest.slice(0, end) : "";
      const iconOnly = m[1] === "pill" ? body.replace(/\$\{icon\.\w+\([^)]*\)\}/g, "").trim() === "" : /\bclass="e-wide-only"/.test(body);
      if (!iconOnly) continue;
      controls++;
      const where = `${f.name}:${lineOf(f.text, m.index)}`;
      if (!/\b(aria-label|label)=/.test(tag)) found.push(`${where}: ohne Namen`);
      if (/\stitle=/.test(tag)) found.push(`${where}: title statt Tooltip`);
      const why = tooltipOf(f.text, m.index, tag);
      if (why) found.push(`${where}: ${why}`);
    }
  }
  assert.ok(controls >= 8, `nur ${controls} solche Knöpfe gefunden – sucht der Test noch richtig?`);
  assert.deepEqual(found, []);
});

test("Leere Zustände mit Inhalt beginnen mit ihrem Symbol", () => {
  const found: string[] = [];
  for (const f of FILES) {
    for (const m of f.text.matchAll(/<glk-empty\b/g)) {
      const tag = startTag(f.text, m.index);
      const rest = f.text.slice(m.index + tag.length);
      const end = rest.indexOf("</glk-empty");
      const body = end >= 0 ? rest.slice(0, end) : rest;
      // Nothing at all slotted: GlassKit's own icon. Anything else must begin with an icon.
      if (body.length > 0 && !/^\s*\$\{icon\.\w+\(/.test(body)) found.push(`${f.name}:${lineOf(f.text, m.index)}`);
    }
  }
  assert.deepEqual(found, []);
});

test("Blätter und Dialoge nennen ihr × in der Sprache der Oberfläche", () => {
  const found: string[] = [];
  for (const f of FILES) {
    for (const m of f.text.matchAll(/<glk-(sheet|modal)\b/g)) {
      const tag = startTag(f.text, m.index);
      if ((m[1] === "modal" || /\bdismissible\b/.test(tag)) && !/\bclose-label=/.test(tag)) found.push(`${f.name}:${lineOf(f.text, m.index)}`);
    }
  }
  assert.deepEqual(found, []);
});

test("Wechselschalter mit Worten scrollen oder brechen um, wo ihre Optionen nicht nebeneinander passen", () => {
  const found: string[] = [];
  let rows = 0;
  for (const f of FILES) {
    for (const m of f.text.matchAll(/<glk-segmented\b/g)) {
      const tag = startTag(f.text, m.index);
      // Symbols alone are narrow; a row of words grows with the language and the number of options
      if (/\sicon-only\b/.test(tag)) continue;
      rows++;
      if (!/\soverflow="(scroll|wrap)"/.test(tag)) found.push(`${f.name}:${lineOf(f.text, m.index)}`);
    }
  }
  assert.ok(rows >= 17, `nur ${rows} Wechselschalter gefunden – sucht der Test noch richtig?`);
  assert.deepEqual(found, []);
});
