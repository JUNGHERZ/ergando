// docs/CONFIGURATION.md and docs/CONFIGURATION.de.md name every environment variable Ergando reads (the core, the
// runner and the sandbox engine, the images' entrypoint, the remote CLI and its install script) and nothing it no
// longer reads; and deploy/compose.yaml, the split setup from the published images, stays deploy/compose.split.yaml
// with the release's images in place of the build.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** Not settings: the system's, and what Ergando itself sets for a sandbox's command. */
const SYSTEM = new Set(["HOME", "PATH", "RUN_ID"]);

const PATTERNS = [
  /\benv\.([A-Z][A-Z0-9_]+)\b/g, // process.env.X, io.env.X, env.X
  /\benv\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\]/g, // env["X"]
  /\b[A-Z][A-Z0-9_]*_ENV\s*=\s*["']([A-Z][A-Z0-9_]+)["']/g, // const NOTION_API_ENV = "X"
  /\$\{([A-Z][A-Z0-9_]+):?[-=?+]/g, // ${X:-default} in shell, also inside a TS string
];

function scan(text: string, into: Set<string>): void {
  for (const pattern of PATTERNS) for (const m of text.matchAll(pattern)) if (!SYSTEM.has(m[1]!)) into.add(m[1]!);
}

/** What the code reads: TypeScript under src/ (with tests and test helpers or without) and the images' entrypoint. */
function readVariables(withTests: boolean): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (withTests || entry.name !== "testing") walk(path);
      } else if (entry.name.endsWith(".ts") && (withTests || !/\.(ui)?test\.ts$/.test(entry.name))) {
        scan(read(path), names);
      }
    }
  };
  walk("src");
  scan(read("docker/entrypoint.sh"), names);
  return names;
}

/** The variables a configuration doc lists: the backticked names in the first cell of its table rows, in order. */
function documented(path: string): string[] {
  const names: string[] = [];
  for (const line of read(path).split("\n")) {
    if (!line.startsWith("| `")) continue;
    const cell = line.split("|")[1]!;
    for (const m of cell.matchAll(/`([A-Z][A-Z0-9_]+)`/g)) names.push(m[1]!);
  }
  return names;
}

test("Konfiguration: docs/CONFIGURATION nennt jede Umgebungsvariable, die der Code liest, in beiden Sprachen gleich", () => {
  const en = documented("docs/CONFIGURATION.md");
  const de = documented("docs/CONFIGURATION.de.md");
  assert.deepEqual(de, en, "dieselben Variablen in derselben Reihenfolge");
  const listed = new Set(en);
  const missing = [...readVariables(false)].filter((name) => !listed.has(name));
  assert.deepEqual(missing, [], `in docs/CONFIGURATION.md fehlen: ${missing.join(", ")}`);
  // Nothing the code no longer reads (tests and the compose file's own placeholders count)
  const known = readVariables(true);
  for (const file of ["deploy/compose.yaml", "deploy/compose.split.yaml"]) scan(read(file), known);
  const stale = [...listed].filter((name) => !known.has(name));
  assert.deepEqual(stale, [], `docs/CONFIGURATION.md nennt, was niemand liest: ${stale.join(", ")}`);
  assert.ok(en.length > 70, `${en.length} Zeilen`);
});

interface Service {
  build?: { target?: string };
  image?: string;
  ports?: string[];
  [key: string]: unknown;
}

test("deploy/compose.yaml ist deploy/compose.split.yaml mit den Images des Releases statt des Builds", () => {
  const split = (loadYaml(read("deploy/compose.split.yaml")) as { services: Record<string, Service>; volumes: unknown }).services;
  const doc = loadYaml(read("deploy/compose.yaml")) as { services: Record<string, Service>; volumes: unknown };
  assert.deepEqual(Object.keys(doc.services), Object.keys(split), "dieselben Dienste");
  assert.deepEqual(doc.volumes, (loadYaml(read("deploy/compose.split.yaml")) as { volumes: unknown }).volumes, "dieselben Volumes");
  // The release's images by Dockerfile target, as .github/workflows/release.yml names them
  const release = loadYaml(read(".github/workflows/release.yml")) as {
    jobs: { image: { strategy: { matrix: { image: Array<{ name: string; target: string }> } } } };
  };
  const byTarget = new Map(release.jobs.image.strategy.matrix.image.map((i) => [i.target, i.name]));
  for (const [name, built] of Object.entries(split)) {
    const { build, ports: _builtPorts, ...rest } = built;
    const { image, ports, ...same } = doc.services[name]!;
    assert.ok(build?.target, `${name}: compose.split.yaml baut ein Ziel`);
    const published = byTarget.get(build.target!);
    assert.ok(published, `${name}: das Release veröffentlicht das Ziel ${build.target}`);
    assert.equal(image, `ghcr.io/jungherz/${published}:\${ERGANDO_VERSION:-latest}`, `${name}: das Image des Releases`);
    assert.deepEqual(same, rest, `${name}: alles andere wie in compose.split.yaml`);
    // Only the core is published, and only on the host itself: a reverse proxy goes in front
    if (name === "core") assert.deepEqual(ports, ["127.0.0.1:8787:8787"]);
    else assert.equal(ports, undefined, `${name}: kein Port`);
  }
});

test("deploy/compose.single.yaml reicht dem Container dieselben Einstellungen wie compose.split.yaml dem Kern und dem Runner", () => {
  type Doc = { services: Record<string, { environment: Record<string, string> }> };
  const split = (loadYaml(read("deploy/compose.split.yaml")) as Doc).services;
  const single = (loadYaml(read("deploy/compose.single.yaml")) as Doc).services["ergando"]!.environment;
  // What only split mode needs: the image all sets ERGANDO_MODE=single and keeps the egress proxy to itself
  const splitOnly = new Set(["ERGANDO_MODE", "RUNNER_URL", "RUNNER_TOKEN", "ERGANDO_EGRESS_PORT", "SANDBOX_EGRESS_UPSTREAM", "STOP_GRACE_SECONDS"]);
  for (const service of ["core", "runner"]) {
    for (const [name, value] of Object.entries(split[service]!.environment)) {
      if (splitOnly.has(name)) continue;
      assert.equal(single[name], value, `${name} wie in compose.split.yaml (${service})`);
    }
  }
});
