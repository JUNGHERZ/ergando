// The npm package of the remote CLI, as the release workflow publishes it:
// stageCliPackage assembles it from the build; it must name the right package,
// carry Ergando's version and license, hold exactly its files and run. Its
// bundle names no path of the machine that built it, and every link of its
// Markdown files leads somewhere: into the package, or to a full address.

import { strict as assert } from "node:assert";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectDocs, rewriteMarkdownLinks } from "../site/docs.js";
import { CLI_BUNDLE, CLI_PACKAGE_FILES, CLI_TEMPLATE, foreignImports, machinePaths, packageMarkdown, stageCliPackage } from "./pack-cli.js";

interface Manifest {
  name?: string;
  version?: string;
  private?: boolean;
  license?: string;
  type?: string;
  bin?: Record<string, string>;
  engines?: Record<string, string>;
  files?: string[];
  dependencies?: Record<string, string>;
  repository?: { url?: string; directory?: string };
  publishConfig?: { access?: string; provenance?: boolean };
}

const root = process.cwd();
const ergando = JSON.parse(readFileSync("package.json", "utf8")) as Manifest;

function staged(t: { after(fn: () => void): void }): { out: string; pkg: Manifest } {
  const out = mkdtempSync(join(tmpdir(), "ergando-cli-pack-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const pkg = stageCliPackage(root, out) as Manifest;
  return { out, pkg };
}

test("npm-Paket der Remote-CLI: Name, Version und Lizenz von Ergando, bin, keine Abhängigkeiten", (t) => {
  const { out, pkg } = staged(t);
  assert.deepEqual(JSON.parse(readFileSync(join(out, "package.json"), "utf8")), pkg);
  assert.equal(pkg.name, "@jungherz-de/ergando");
  assert.equal(pkg.version, ergando.version);
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.license, ergando.license);
  assert.equal(pkg.type, "module");
  assert.deepEqual(pkg.bin, { ergando: "bin/ergando.mjs" });
  assert.deepEqual(pkg.engines, ergando.engines);
  assert.equal(pkg.dependencies, undefined);
  // npm's provenance compares the repository with the one the workflow runs in
  assert.equal(pkg.repository?.url, "git+https://github.com/JUNGHERZ/ergando.git");
  assert.equal(pkg.repository?.directory, "packages/cli");
  assert.deepEqual(pkg.publishConfig, { access: "public", provenance: true });
  for (const { to } of CLI_PACKAGE_FILES) assert.ok(statSync(join(out, to)).size > 0, to);
  assert.ok((statSync(join(out, "bin/ergando.mjs")).mode & 0o111) !== 0, "bin/ergando.mjs ist nicht ausführbar");
  const bin = readFileSync(join(out, "bin/ergando.mjs"), "utf8");
  assert.ok(bin.startsWith("#!/usr/bin/env node\n"));
  assert.deepEqual(foreignImports(bin), []);
});

test("Die Vorlage packages/cli/package.json selbst ist nicht zu veröffentlichen", () => {
  const template = JSON.parse(readFileSync(CLI_TEMPLATE, "utf8")) as Manifest;
  assert.equal(template.private, true);
  assert.equal(template.version, "0.0.0");
});

test("Fremde Importe eines Bündels: nur Anweisungen am Zeilenanfang, Node selbst zählt nicht", () => {
  const bundle = [
    'import { createHash } from "node:crypto";',
    'import fs from "fs";',
    'import x from "zod";',
    '  * import { load } from "js-yaml"',
    'export { y } from "./y.js";',
    'import "side-effect";',
    'const m = await import("left-pad");',
  ].join("\n");
  assert.deepEqual(foreignImports(bundle), ["left-pad", "side-effect", "zod"]);
});

test("npm pack: genau die Dateien des Pakets, und die CLI läuft daraus", (t) => {
  const { out } = staged(t);
  const cache = mkdtempSync(join(tmpdir(), "ergando-npm-cache-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: cache, npm_config_cache: cache, npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
  const npm = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: out, encoding: "utf8", env, timeout: 60_000 });
  if (npm.error) {
    t.skip(`npm nicht aufrufbar: ${npm.error.message}`);
    return;
  }
  assert.equal(npm.status, 0, npm.stderr);
  const [info] = JSON.parse(npm.stdout) as { name: string; files: { path: string }[] }[];
  assert.equal(info!.name, "@jungherz-de/ergando");
  assert.deepEqual(info!.files.map((f) => f.path).sort(), ["LICENSE.md", "README.md", "SKILL.md", "THIRD-PARTY-NOTICES.md", "bin/ergando.mjs", "package.json"]);

  const run = spawnSync(process.execPath, [join(out, "bin/ergando.mjs"), "help"], { encoding: "utf8", env: { PATH: env.PATH, HOME: cache, LANG: "en_US.UTF-8" }, timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /ergando login/);
  // Its version is the package's, built into the bundle
  const version = spawnSync(process.execPath, [join(out, "bin/ergando.mjs"), "--version"], { encoding: "utf8", env: { PATH: env.PATH, HOME: cache }, timeout: 30_000 });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout, `${ergando.version}\n`);
});

/** The links of a Markdown text outside code, as rewriteMarkdownLinks finds them */
function linksOf(markdown: string): string[] {
  const links: string[] = [];
  rewriteMarkdownLinks(markdown, (href) => {
    links.push(href);
    return href;
  });
  return links;
}

test("npm-Paket der Remote-CLI: das Bündel nennt keine Pfade der Maschine, die es gebaut hat, und trägt keine Kommentare", (t) => {
  const { out } = staged(t);
  const bin = readFileSync(join(out, "bin/ergando.mjs"), "utf8");
  assert.deepEqual(machinePaths(bin, root), []);
  assert.doesNotMatch(bin, /(?:\.\.\/)+[^"'\s]*node_modules\//, "ein Pfad aus dem Checkout hinaus");
  assert.ok(!bin.includes(root), "der Ort des Checkouts");
  // esbuild's comments name the modules' paths; only the licences stay, at the end
  const comments = bin.split("\n").filter((line) => /^\s*\/\//.test(line));
  assert.deepEqual(comments, []);
});

test("Pfade der Maschine: in den Schlüsseln und Kommentaren eines Bündels erkannt, gewöhnlicher Code bleibt", () => {
  const checkout = "/home/runner/work/ergando/ergando";
  assert.deepEqual(machinePaths('var require_picocolors = __commonJS({"../../../../Users/someone/src/app/node_modules/picocolors/picocolors.js"(exports, module) {', checkout), [
    "../../../../Users/someone/src/app/node_modules/picocolors/picocolors.js",
  ]);
  assert.deepEqual(machinePaths("// ../../shared/node_modules/sisteransi/src/index.js", checkout), ["../../shared/node_modules/sisteransi/src/index.js"]);
  assert.deepEqual(machinePaths('const at = "/home/runner/work/ergando/ergando/dist/x.js";', checkout), ["/home/runner/work/ergando/ergando/dist/x.js"]);
  assert.deepEqual(machinePaths('const at = "/srv/build/ergando/src/x.ts";', "/srv/build/ergando"), ["/srv/build/ergando/src/x.ts"]);
  assert.deepEqual(machinePaths('const at = "C:\\\\Users\\\\someone\\\\app\\\\x.js";', checkout).length, 1);
  for (const code of [
    'var require_picocolors = __commonJS({"node_modules/picocolors/picocolors.js"(exports, module) {',
    'const up = "../"; path.join(base, "..", "x");',
    'const home = "/home/agent/work";',
    'fetch("https://example.org/Users/x/y")',
    'const app = "/app/data";',
  ]) {
    assert.deepEqual(machinePaths(code, "/app"), [], code);
  }
});

test("npm-Paket der Remote-CLI: ein Bündel mit Pfaden der Maschine geht nicht hinaus", (t) => {
  const fake = mkdtempSync(join(tmpdir(), "ergando-cli-fake-"));
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  mkdirSync(join(fake, dirname(CLI_BUNDLE)), { recursive: true });
  writeFileSync(join(fake, CLI_BUNDLE), '#!/usr/bin/env node\nvar x = __commonJS({"../../../Users/someone/node_modules/p/p.js"(e, m) {}});\n');
  assert.throws(() => stageCliPackage(fake, join(fake, "out")), /names paths of the machine that built it \(\.\.\/\.\.\/\.\.\/Users\/someone/);
  assert.equal(existsSync(join(fake, "out")), false);
});

test("npm-Paket der Remote-CLI: jeder relative Link seiner Markdown-Dateien führt zu einer Datei im Paket, die Doku auf ergando.dev", (t) => {
  const { out } = staged(t);
  const markdown = readdirSync(out, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".md"));
  assert.deepEqual(markdown.sort(), ["LICENSE.md", "README.md", "SKILL.md", "THIRD-PARTY-NOTICES.md"]);
  const nowhere: string[] = [];
  for (const file of markdown) {
    const text = readFileSync(join(out, file), "utf8");
    for (const href of linksOf(text)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(href)) continue;
      if (!existsSync(join(out, dirname(file), href.replace(/#.*$/, "")))) nowhere.push(`${file}: ${href}`);
    }
    if (/<(?:a|img)\s[^>]*(?:href|src)="(?![a-z][a-z0-9+.-]*:|#)/i.test(text)) nowhere.push(`${file}: ein relativer Link in HTML`);
    if (/^\s*\[[^\]]+\]:\s*(?![a-z][a-z0-9+.-]*:|#)\S/im.test(text)) nowhere.push(`${file}: eine relative Referenz`);
  }
  assert.deepEqual(nowhere, []);
  const skill = linksOf(readFileSync(join(out, "SKILL.md"), "utf8"));
  assert.ok(skill.includes("https://ergando.dev/docs/api/"), skill.join(", "));
  assert.ok(skill.some((href) => href.startsWith("https://ergando.dev/docs/handbook/")), skill.join(", "));
  assert.ok(linksOf(readFileSync(join(out, "THIRD-PARTY-NOTICES.md"), "utf8")).includes("LICENSE.md"));
});

test("Markdown des Pakets: Dateien im Paket relativ, die Doku auf ergando.dev, andere Dateien auf GitHub, Code bleibt", () => {
  const docs = collectDocs({ root, operations: 0 });
  const api = docs.find((p) => p.source === "docs/API.md");
  assert.ok(api);
  const file = { to: "SKILL.md", from: "SKILL.md" };
  assert.equal(
    packageMarkdown(root, docs, file, "[API](docs/API.md#tokens), [license](LICENSE.md), [here](#y), [web](https://example.org/x), [compose](deploy/compose.yaml), `[code](docs/API.md)`"),
    `[API](https://ergando.dev${api.url}#tokens), [license](LICENSE.md), [here](#y), [web](https://example.org/x), [compose](https://github.com/JUNGHERZ/ergando/blob/main/deploy/compose.yaml), \`[code](docs/API.md)\``,
  );
  // The package's README lies in packages/cli/; in the package at its top
  assert.equal(packageMarkdown(root, docs, { to: "README.md", from: "packages/cli/README.md" }, "[skill](../../SKILL.md)"), "[skill](SKILL.md)");
  assert.throws(() => packageMarkdown(root, docs, file, "[out](../elsewhere.md)"), /leads nowhere/);
});
