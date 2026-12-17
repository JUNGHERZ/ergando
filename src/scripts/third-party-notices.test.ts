// THIRD-PARTY-NOTICES.md names what the images, the web UI and the remote CLI
// ship. The test renders it anew from package-lock.json, node_modules and the
// Dockerfiles and compares (npm run notices writes it), and every image copies
// it next to LICENSE.md.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dockerStages, lockPathOf, NOTICES_FILE, renderNotices, stagePackages } from "./third-party-notices.js";

test("THIRD-PARTY-NOTICES.md ist aktuell (npm run notices)", async () => {
  const next = await renderNotices(process.cwd());
  const current = readFileSync(NOTICES_FILE, "utf8");
  assert.ok(next === current, `${NOTICES_FILE} ist veraltet: npm run notices`);
  assert.match(current, /MongoDB Community Server [\d.]+ is licensed under the Server Side Public License/);
  assert.match(current, /https:\/\/github\.com\/mongodb\/mongo\/tree\/r[\d.]+/);
  // The bundles: hybrids in the web UI, js-yaml in the remote CLI, each with its license text
  assert.match(current, /\| \[hybrids\]\([^)]+\) \| [\d.]+ \| MIT \| UI \|/);
  assert.match(current, /\| \[js-yaml\]\([^)]+\) \| [\d.]+ \| MIT \| CLI \|/);
  assert.match(current, /### js-yaml [\d.]+\n\nMIT, bundled into the CLI\.\n\n`LICENSE`:\n\n```text\n/);
});

test("Jedes Image legt THIRD-PARTY-NOTICES.md neben LICENSE.md", () => {
  const dockerfile = readFileSync("docker/Dockerfile", "utf8");
  for (const target of ["runtime", "runner", "all"]) {
    const start = dockerfile.search(new RegExp(`^FROM \\S+ AS ${target}$`, "m"));
    assert.ok(start >= 0, `Stufe ${target} fehlt`);
    const rest = dockerfile.slice(start + 1);
    const next = rest.search(/^FROM /m);
    const stage = next < 0 ? rest : rest.slice(0, next);
    assert.match(stage, /^COPY [^\n]*\bLICENSE\.md\b[^\n]*\bTHIRD-PARTY-NOTICES\.md\b[^\n]* \.\/$/m, `${target} kopiert die Hinweise nicht`);
  }
});

test("Pakete im Lock: der Pfad des Pakets einer Datei, auch verschachtelt und mit Scope", () => {
  assert.equal(lockPathOf("node_modules/js-yaml/dist/js-yaml.mjs"), "node_modules/js-yaml");
  assert.equal(lockPathOf("../../x/node_modules/@clack/core/dist/index.mjs"), "node_modules/@clack/core");
  assert.equal(lockPathOf("node_modules/a/node_modules/@s/b/lib/c.js"), "node_modules/a/node_modules/@s/b");
  assert.equal(lockPathOf("src/remote-cli.ts"), undefined);
});

test("Dockerfile: Pakete je Ziel über die Kette der Stufen, purge nimmt sie wieder heraus", () => {
  const stages = dockerStages(
    [
      "FROM ubuntu:24.04 AS base",
      "RUN apt-get update \\",
      "    && apt-get install -y --no-install-recommends ca-certificates curl gnupg \\",
      "    && curl -fsSL https://example.org/setup | bash -",
      "# RUN apt-get install -y commented-out",
      "FROM base AS mongo",
      'RUN apt-get install -y "mongodb-org-server=${MONGO_VERSION}" && apt-get purge -y --auto-remove gnupg',
      "FROM base AS runner",
      "RUN apt-get install -y docker.io iptables",
      "FROM mongo AS runtime",
      "COPY a b",
    ].join("\n"),
  );
  assert.deepEqual(stagePackages(stages, "runtime"), { base: "ubuntu:24.04", packages: ["ca-certificates", "curl", "mongodb-org-server"] });
  assert.deepEqual(stagePackages(stages, "runner"), { base: "ubuntu:24.04", packages: ["ca-certificates", "curl", "docker.io", "gnupg", "iptables"] });
  const single = dockerStages("FROM ubuntu:24.04\nRUN apt-get install -y --no-install-recommends jq less");
  assert.deepEqual(stagePackages(single, "0"), { base: "ubuntu:24.04", packages: ["jq", "less"] });
});
