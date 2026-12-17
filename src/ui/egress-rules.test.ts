// The web UI checks host patterns and the names of variables before saving:
// ui/src/egress-rules.ts must decide as the server does
// (src/egress/hosts.ts, src/egress/names.ts), or a form would refuse what the
// server takes, or let through what it refuses.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { isHostPattern } from "../egress/hosts.js";
import { secretNameProblem } from "../egress/names.js";

interface UiRules {
  isHostPattern(raw: string): boolean;
  normalizePattern(raw: string): string;
  secretNameProblem(name: string): "format" | "reserved" | null;
  envValueProblem(value: string): "chars" | "short" | null;
  ENV_VALUE_MIN: number;
  ENV_HOSTS_MAX: number;
}

/** The UI's rules are TypeScript outside the server build: transpiled here (no imports), then imported */
async function uiRules(): Promise<UiRules> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-egress-rules-"));
  try {
    const source = readFileSync(resolve("ui", "src", "egress-rules.ts"), "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } });
    writeFileSync(join(dir, "egress-rules.js"), outputText);
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    return (await import(pathToFileURL(join(dir, "egress-rules.js")).href)) as UiRules;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Hostmuster: die Oberfläche entscheidet wie der Server", async () => {
  const ui = await uiRules();
  const samples = [
    "api.example.com",
    "API.Example.com",
    " api.notion.com ",
    "*.example.com",
    "*.a.b.example.co.uk",
    "example",
    "*",
    "*.com",
    "*example.com",
    "a.*.example.com",
    "10.0.0.1",
    "1.2.3.4",
    "api.example.com:443",
    "https://api.example.com",
    "api.example.com/v1",
    "-bad.example.com",
    "bad-.example.com",
    "xn--bcher-kva.example",
    "localhost",
    "my_host.example.com",
    `${"a".repeat(63)}.example.com`,
    `${"a".repeat(64)}.example.com`,
    `${"a.".repeat(126)}com`,
    `${"a.".repeat(127)}com`,
    "host.123",
    "host.123a",
    "",
  ];
  for (const raw of samples) {
    const server = isHostPattern(raw.trim().toLowerCase());
    assert.equal(ui.isHostPattern(raw), server, `${JSON.stringify(raw)}: Server ${server}`);
  }
});

test("Namen der Variablen und Werte: die Oberfläche entscheidet wie der Server, auch für jeden reservierten Namen", async () => {
  const ui = await uiRules();
  // Every name and prefix the server reserves, read from its source
  const source = readFileSync(resolve("src", "egress", "names.ts"), "utf8");
  const names = [.../const RESERVED_NAMES = new Set\(\[([\s\S]*?)\]\)/.exec(source)![1]!.matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]!);
  const prefixes = [.../const RESERVED_PREFIXES = \[([\s\S]*?)\];/.exec(source)![1]!.matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]!);
  assert.ok(names.length > 40 && prefixes.length > 15, `${names.length} Namen, ${prefixes.length} Präfixe gelesen`);
  const samples = [
    ...names,
    ...prefixes.map((p) => `${p}X`),
    ...prefixes,
    "NOTION_API_KEY",
    "GITHUB_TOKEN",
    "_PRIVATE",
    "notion_key",
    "1KEY",
    "KEY-1",
    "HTTPS_PROXY",
    "https_proxy",
    "PROXY",
    "NO_PROXY",
    "MY_PROXY_KEY",
    "A".repeat(128),
    "A".repeat(129),
    "",
  ];
  for (const name of samples) assert.equal(ui.secretNameProblem(name), secretNameProblem(name), name);
  // A value: visible ASCII, at least 8 characters, as the vault refuses it (src/core/vault.ts)
  const vault = readFileSync(resolve("src", "core", "vault.ts"), "utf8");
  assert.match(vault, new RegExp(`ENV_VALUE_MIN = ${ui.ENV_VALUE_MIN};`));
  assert.match(vault, new RegExp(`ENV_HOSTS_MAX = ${ui.ENV_HOSTS_MAX};`));
  assert.equal(ui.envValueProblem("sk-1234"), "short");
  assert.equal(ui.envValueProblem("sk-12345"), null);
  assert.equal(ui.envValueProblem("two words!"), "chars");
  assert.equal(ui.envValueProblem("schlüssel-123"), "chars");
  assert.equal(ui.envValueProblem(""), null);
});
