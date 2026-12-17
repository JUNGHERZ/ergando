// What the image runs reaches only production dependencies: the image prunes
// the development ones (npm prune --omit=dev), and a script that imports one
// fails there and nowhere else (0.4.5: the sandbox self-check imported fflate
// and could not start on the test server). Follows the imports of the entry points
// through dist/ and names every bare package that is no dependency. And the
// images carry no tests: the build stage of docker/Dockerfile deletes them and
// the test helpers from dist/; what stays must not import what it deleted.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(resolve(DIST, "..", "package.json"), "utf8")) as { dependencies?: Record<string, string> };
const allowed = new Set(Object.keys(pkg.dependencies ?? {}));
const builtins = new Set(builtinModules);

/** The entry points the image and its operators run */
const ENTRIES = ["main.js", "cli.js", "scripts/mongo-init.js", "scripts/sandbox-check.js"];

const IMPORT_RE = [/\b(?:import|export)\s[^'"`;]*?\bfrom\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, /^\s*import\s+["']([^"']+)["']/gm];

function packageOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

test("Was das Image ausführt, braucht nur Abhängigkeiten für den Betrieb, keine der Entwicklung", () => {
  const seen = new Set<string>();
  const missing: string[] = [];
  const queue = ENTRIES.map((e) => join(DIST, e));
  for (const e of queue) assert.ok(existsSync(e), `${e} fehlt (npm run build)`);
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const re of IMPORT_RE) {
      for (const m of text.matchAll(re)) {
        const spec = m[1]!;
        if (spec.startsWith(".")) {
          const next = resolve(dirname(file), spec);
          if (existsSync(next)) queue.push(next);
          continue;
        }
        if (spec.startsWith("node:") || builtins.has(spec) || builtins.has(packageOf(spec))) continue;
        if (!allowed.has(packageOf(spec))) missing.push(`${file.slice(DIST.length + 1)} → ${packageOf(spec)}`);
      }
    }
  }
  assert.ok(seen.size > 50, `nur ${seen.size} Dateien gefunden`);
  assert.deepEqual(missing, []);
});

/** What the build stage of docker/Dockerfile deletes from dist/: paths with rm -rf, names with find -delete */
function deletedByDockerfile(): { paths: string[]; names: RegExp[] } {
  const dockerfile = readFileSync(resolve(DIST, "..", "docker/Dockerfile"), "utf8").replace(/\\\n/g, " ");
  const stage = /^FROM \S+ AS build$([\s\S]*?)^FROM /m.exec(dockerfile)?.[1] ?? "";
  const run = stage.split("\n").find((line) => line.startsWith("RUN ") && line.includes("npm run build")) ?? "";
  const paths = [...run.matchAll(/\brm -rf ((?:dist\/\S+\s*)+)/g)].flatMap((m) => m[1]!.trim().split(/\s+/));
  const find = /\bfind dist \\\(([^)]*)\\\) -delete/.exec(run)?.[1] ?? "";
  const names = [...find.matchAll(/-name '([^']+)'/g)].map((m) => {
    const glob = m[1]!.split("*").map((part) => part.replace(/[.+?^$()|[\]{}\\]/g, "\\$&"));
    return new RegExp(`^${glob.join(".*")}$`);
  });
  return { paths, names };
}

function filesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(join(dir, e.name)) : [join(dir, e.name)]));
}

test("Die Images tragen keine Tests und keine Testhelfer, und was bleibt, importiert nichts davon", () => {
  const { paths, names } = deletedByDockerfile();
  assert.ok(paths.includes("dist/testing"), `rm -rf ${paths.join(" ")}`);
  assert.equal(names.length, 2, "find dist ( -name … ) -delete");
  const all = new Set(
    filesIn(DIST)
      .map((f) => relative(resolve(DIST, ".."), f).split(sep).join("/"))
      .filter((f) => !f.startsWith("dist/npm/")),
  );
  const gone = (f: string): boolean => paths.some((p) => f === p || f.startsWith(`${p}/`)) || names.some((re) => re.test(f.slice(f.lastIndexOf("/") + 1)));
  const kept = new Set([...all].filter((f) => !gone(f)));
  const before = [...all];
  assert.ok(before.some((f) => f.endsWith(".test.js")) && before.some((f) => f.endsWith(".uitest.js")) && before.some((f) => f.startsWith("dist/testing/")), "dist/ ohne Tests (npm run build)");
  assert.deepEqual([...kept].filter((f) => /\.(?:ui)?test\.js$/.test(f) || f.startsWith("dist/testing/")), []);
  for (const entry of ENTRIES) assert.ok(kept.has(`dist/${entry}`), `dist/${entry} fehlt im Image`);
  // A file that stays and imports one that the image no longer has
  const broken: string[] = [];
  for (const file of kept) {
    if (!/\.m?js$/.test(file)) continue;
    const text = readFileSync(resolve(DIST, "..", file), "utf8");
    for (const re of IMPORT_RE) {
      for (const m of text.matchAll(re)) {
        if (!m[1]!.startsWith(".")) continue;
        const target = relative(resolve(DIST, ".."), resolve(dirname(resolve(DIST, "..", file)), m[1]!)).split(sep).join("/");
        if (all.has(target) && !kept.has(target)) broken.push(`${file} → ${target}`);
      }
    }
  }
  assert.deepEqual(broken, []);
});
