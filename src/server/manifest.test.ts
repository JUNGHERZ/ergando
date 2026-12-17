// The web app manifest: what makes the interface installable as an app.
// It comes in the browser's language, never from a cache, and every icon and
// shortcut it names exists and lies within the app's scope.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withServer } from "../testing/server.js";
import { MANIFEST_PATH, SHORTCUTS } from "./manifest.js";

interface Manifest {
  id: string;
  name: string;
  short_name: string;
  lang: string;
  start_url: string;
  scope: string;
  display: string;
  theme_color: string;
  background_color: string;
  icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
  shortcuts: Array<{ name: string; url: string; icons: Array<{ src: string; sizes: string }> }>;
}

/** Width and height from a PNG's IHDR chunk */
function pngSize(path: string): string {
  const head = readFileSync(path).subarray(0, 24);
  assert.equal(head.subarray(1, 4).toString("latin1"), "PNG", `${path} ist kein PNG`);
  return `${head.readUInt32BE(16)}x${head.readUInt32BE(20)}`;
}

test("Manifest: installierbar, in der Sprache des Browsers, ohne Cache", () =>
  withServer(async (_rt, app) => {
    const get = (lang: string) => app.inject({ method: "GET", url: MANIFEST_PATH, headers: { "accept-language": lang } });
    const de = await get("de-DE,de;q=0.9,en;q=0.8");
    assert.equal(de.statusCode, 200, "ohne Token: die Oberfläche ist offen");
    assert.match(String(de.headers["content-type"]), /^application\/manifest\+json/);
    assert.equal(de.headers["cache-control"], "no-cache");
    assert.match(String(de.headers.vary), /accept-language/i);
    const m = de.json<Manifest>();
    assert.equal(m.name, "Ergando");
    assert.equal(m.lang, "de");
    assert.equal(m.display, "standalone");
    assert.equal(m.id, "/ui/");
    assert.equal(m.scope, "/ui/");
    assert.ok(m.start_url.startsWith(m.scope));
    assert.equal(m.theme_color, "#0E2530", "Nachtblau nach MARKE.md");
    assert.deepEqual(m.shortcuts.map((s) => s.name), ["Läufe", "Wartet auf dich", "Neuer Agent"]);
    assert.deepEqual(m.shortcuts.map((s) => s.url), [SHORTCUTS.runs, SHORTCUTS.waiting, SHORTCUTS.newAgent]);
    for (const s of m.shortcuts) assert.ok(s.url.startsWith(m.scope), `${s.url} liegt im Bereich der App`);

    const en = (await get("en-US,en;q=0.9")).json<Manifest>();
    assert.equal(en.lang, "en");
    assert.deepEqual(en.shortcuts.map((s) => s.name), ["Runs", "Waiting for you", "New agent"]);
    assert.equal((await get("fr-FR")).json<Manifest>().lang, "en", "ohne passende Sprache Englisch");

    // Every icon exists with the size it states; one may be masked
    const icons = [...m.icons, ...m.shortcuts.flatMap((s) => s.icons)];
    for (const icon of icons) {
      assert.ok(icon.src.startsWith("/ui/assets/"), icon.src);
      assert.equal(pngSize(join("ui", icon.src.slice("/ui/".length))), icon.sizes, icon.src);
    }
    assert.deepEqual(m.icons.map((i) => `${i.sizes}:${i.purpose}`), ["192x192:any", "512x512:any", "512x512:maskable"]);
  }));

test("Manifest: die Seite verweist darauf, und der Service Worker hält es nie im Cache", () => {
  const page = readFileSync("ui/index.html", "utf8");
  assert.match(page, new RegExp(`<link rel="manifest" href="${MANIFEST_PATH.replace(/\./g, "\\.")}">`));
  assert.match(page, /<meta name="apple-mobile-web-app-title" content="Ergando">/);
  const worker = readFileSync("ui/sw.js", "utf8");
  assert.ok(worker.includes(`url.pathname === '${MANIFEST_PATH}'`), "der Worker lässt das Manifest zum Server durch");
});
