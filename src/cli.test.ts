// The local CLI: administration only (import, seed, the
// roles, help); a command the API covers says which remote CLI command replaced
// it. Started as its own process in an empty folder, so no .env is read.

import { strict as assert } from "node:assert";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "cli.js");

function run(argv: string[]): Promise<{ code: number; out: string }> {
  const cwd = mkdtempSync(join(tmpdir(), "ergando-local-cli-"));
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...argv], { cwd, env: { PATH: process.env.PATH ?? "" }, timeout: 30_000 }, (error, stdout) => {
      rmSync(cwd, { recursive: true, force: true });
      const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? 1 : 0;
      done({ code, out: stdout });
    });
  });
}

test("Lokale CLI: help nennt Import, Seed und die Rollen, und für jeden entfallenen Befehl den der Remote-CLI", async () => {
  const help = await run(["help"]);
  assert.equal(help.code, 0);
  for (const line of [/import <datei\.yaml>/, /seed --demo/, /core \| runner \| all/, /agents:retry-failed \[agent\]\s+→ ergando runs list --status failed/, /providers:test \[a\] \[m\]\s+→ ergando providers test/, /dev\s+→ npm run dev/]) {
    assert.match(help.out, line);
  }
  const none = await run([]);
  assert.equal(none.code, 0, "ohne Befehl die Hilfe");
  assert.match(none.out, /lokale Verwaltung/);
});

test("Lokale CLI: ein entfallener Befehl sagt, was ihn ersetzt, ein unbekannter endet mit 2", async () => {
  const moved = await run(["agents"]);
  assert.equal(moved.code, 2);
  assert.match(moved.out, /„agents“ gibt es in der lokalen CLI nicht mehr; das geht jetzt über die API: ergando agents/);
  const alias = await run(["skills:run", "x"]);
  assert.match(alias.out, /ergando run <agent>/);
  const unknown = await run(["gibt-es-nicht"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.out, /Unbekannter Befehl: gibt-es-nicht/);
  const missing = await run(["import"]);
  assert.equal(missing.code, 2);
  assert.match(missing.out, /Nutzung: import <datei\.yaml>/);
});

test("Lokale CLI (0.11.7): seed nimmt die Sprache der Demo mit --lang en|de; eine andere endet mit 2, bevor eine Datenbank geöffnet wird", async () => {
  const help = await run(["help"]);
  assert.match(help.out, /seed --lang en\|de\s+die Demo in dieser Sprache/);
  for (const argv of [["seed", "--lang", "fr"], ["seed", "--demo", "--lang=xx"], ["seed", "--lang"]]) {
    const wrong = await run(argv);
    assert.equal(wrong.code, 2, argv.join(" "));
    assert.match(wrong.out, /Nutzung: seed \[--demo\] \[--lang en\|de\]/);
  }
});
