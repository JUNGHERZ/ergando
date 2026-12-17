// The interface's service worker: the server fills the version and the
// file list into the template ui/sw.js, from a checksum over the files the
// interface loads. A changed file is a new version; sources and the worker
// itself are never part of a state.

import { strict as assert } from "node:assert";
import test from "node:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShellManifest, renderServiceWorker } from "./sw.js";
import { withServer } from "../testing/server.js";

/** An interface folder as the build leaves it, with the real template */
function uiDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ergando-ui-"));
  mkdirSync(join(dir, "dist"));
  mkdirSync(join(dir, "assets"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Ergando</title>");
  writeFileSync(join(dir, "boot.js"), "// boot");
  writeFileSync(join(dir, "ergando.css"), ".e-main {}");
  writeFileSync(join(dir, "dist", "app.js"), "console.log(1)");
  writeFileSync(join(dir, "assets", "logo.svg"), "<svg/>");
  writeFileSync(join(dir, "src", "app.ts"), "// source");
  writeFileSync(join(dir, "mockup.html"), "<p>other page</p>");
  cpSync("ui/sw.js", join(dir, "sw.js"));
  return dir;
}

test("Service Worker: der Stand umfasst, was die Oberfläche lädt, ohne Quellen und ohne den Worker", () => {
  const dir = uiDir();
  try {
    const m = buildShellManifest(dir);
    assert.deepEqual(m.files, ["/ui/assets/logo.svg", "/ui/boot.js", "/ui/dist/app.js", "/ui/ergando.css", "/ui/index.html"]);
    assert.match(m.version, /^[0-9a-f]{12}$/);
    assert.equal(buildShellManifest(dir).version, m.version, "gleiche Dateien, gleiche Version");
    writeFileSync(join(dir, "ergando.css"), ".e-main { margin: auto }");
    assert.notEqual(buildShellManifest(dir).version, m.version, "eine geänderte Datei ist eine neue Version");
    // The real template carries both marks
    const body = renderServiceWorker(readFileSync("ui/sw.js", "utf8"), m);
    assert.match(body, new RegExp(`/\\* ergando:version \\*/ '${m.version}'`));
    assert.ok(body.includes('"/ui/dist/app.js"'));
    assert.throws(() => renderServiceWorker("const x = 1;", m), /Marken/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Service Worker: GET /ui/sw.js liefert den Stand ohne Cache, eine Änderung ergibt eine neue Version", () => {
  const dir = uiDir();
  return withServer(
    async (_rt, app) => {
      const get = () => app.inject({ method: "GET", url: "/ui/sw.js" });
      const first = await get();
      assert.equal(first.statusCode, 200, "ohne Token: die Oberfläche ist offen");
      assert.match(String(first.headers["content-type"]), /^text\/javascript/);
      assert.equal(first.headers["cache-control"], "no-cache");
      assert.equal(first.headers["service-worker-allowed"], "/ui/");
      const version = /ergando:version \*\/ '([0-9a-f]{12})'/.exec(first.body)?.[1];
      assert.ok(version, "die Version ist eingesetzt");
      assert.ok(first.body.includes('"/ui/index.html"'));
      // The interface is rebuilt: a new state
      writeFileSync(join(dir, "dist", "app.js"), "console.log(2)");
      const later = new Date(Date.now() + 5_000);
      utimesSync(join(dir, "dist", "app.js"), later, later);
      const second = await get();
      const next = /ergando:version \*\/ '([0-9a-f]{12})'/.exec(second.body)?.[1];
      assert.ok(next && next !== version, "eine neue Version");
      // The static files are served as before
      assert.equal((await app.inject({ method: "GET", url: "/ui/ergando.css" })).statusCode, 200);
    },
    { UI_DIR: dir },
  ).finally(() => rmSync(dir, { recursive: true, force: true }));
});
