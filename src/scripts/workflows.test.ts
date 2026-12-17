// The GitHub workflows: CI for pushes and pull requests, the release that
// publishes images, the npm package and the website only when a person
// publishes a release on GitHub (or starts it by hand), never on a push, and
// the website, built from a release's tag. Nothing here runs them; the test
// reads them and holds them to what the rest of the repository says: the
// targets of docker/Dockerfile, the folder of the npm package, scripts that
// take outside values only through the environment, and jobs that get no more
// than they need: no job that can mint an OIDC token runs the install scripts
// of the dependencies, and no checkout keeps a token.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { load as loadYaml } from "js-yaml";
import { Minimatch } from "minimatch";
import { CLI_STAGE, CLI_TEMPLATE } from "./pack-cli.js";

interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  "working-directory"?: string;
}
interface Job {
  uses?: string;
  with?: Record<string, unknown>;
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  strategy?: { matrix?: Record<string, unknown> };
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  steps?: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

function workflow(name: string): Workflow {
  return loadYaml(readFileSync(`.github/workflows/${name}`, "utf8")) as Workflow;
}

const ci = workflow("ci.yml");
const release = workflow("release.yml");
const pages = workflow("pages.yml");
const WORKFLOWS = [
  ["ci.yml", ci],
  ["release.yml", release],
  ["pages.yml", pages],
] as const;

/** The release's images: name on GHCR → target of docker/Dockerfile */
const RELEASE_IMAGES: Record<string, string> = { ergando: "runtime", "ergando-runner": "runner", "ergando-all": "all" };

/** What a job may do with the token of the run: its own permissions, else the workflow's */
const permissionsOf = (wf: Workflow, job: Job): Record<string, string> => job.permissions ?? wf.permissions ?? {};
const needsOf = (job: Job | undefined): string[] => [job?.needs ?? []].flat().sort();
const runsOf = (job: Job | undefined): string => (job?.steps ?? []).map((s) => s.run ?? "").join("\n");
const stepOf = (job: Job | undefined, action: string): Step | undefined => job?.steps?.find((s) => s.uses?.startsWith(`${action}@`));

test("Release: nur bei einem veröffentlichten Release oder von Hand, nie bei einem Push", () => {
  assert.deepEqual(Object.keys(release.on).sort(), ["release", "workflow_dispatch"]);
  assert.deepEqual((release.on.release as { types: string[] }).types, ["published"]);
  assert.deepEqual(release.permissions, { contents: "read" });
});

test("Release: erst die Prüfungen der CI mit dem Tag, dann Images und npm, zuletzt die Website", () => {
  assert.equal(release.jobs.check?.uses, "./.github/workflows/ci.yml");
  assert.equal(release.jobs.check?.with?.ref, "refs/tags/${{ needs.prepare.outputs.tag }}");
  assert.deepEqual(needsOf(release.jobs.image), ["check", "prepare"]);
  assert.deepEqual(needsOf(release.jobs.npm), ["check", "prepare"]);
  assert.deepEqual(needsOf(release.jobs["npm-publish"]), ["npm", "prepare"]);
  assert.deepEqual(needsOf(release.jobs.manifest), ["image", "prepare"]);
  assert.deepEqual(needsOf(release.jobs.website), ["manifest", "npm-publish", "prepare"]);
  for (const [name, job] of Object.entries(release.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("actions/checkout@") && name !== "prepare") assert.equal(step.with?.ref, "refs/tags/${{ needs.prepare.outputs.tag }}", `${name} checkt nicht den Tag aus`);
    }
  }
});

test("Release: drei Images aus den Zielen des Dockerfiles, für amd64 und arm64", () => {
  const dockerfile = readFileSync("docker/Dockerfile", "utf8");
  const matrix = release.jobs.image?.strategy?.matrix as { image: { name: string; target: string }[]; platform: { arch: string }[] };
  assert.deepEqual(Object.fromEntries(matrix.image.map((i) => [i.name, i.target])), RELEASE_IMAGES);
  for (const target of Object.values(RELEASE_IMAGES)) assert.match(dockerfile, new RegExp(`^FROM \\S+ AS ${target}$`, "m"), `Ziel ${target} fehlt im Dockerfile`);
  assert.deepEqual(matrix.platform.map((p) => p.arch).sort(), ["amd64", "arm64"]);
  const manifest = release.jobs.manifest?.strategy?.matrix as { image: { name: string; description: string }[] };
  assert.deepEqual(manifest.image.map((i) => i.name), matrix.image.map((i) => i.name));
  assert.deepEqual(manifest.image.map((i) => i.description), (matrix.image as unknown as { description: string }[]).map((i) => i.description));
  for (const job of ["image", "manifest"]) assert.deepEqual(release.jobs[job]?.permissions, { contents: "read", packages: "write" });
});

test("Release: jedes Image bekommt genau seine zwei Digests, nicht die der Images, deren Namen mit seinem beginnen", () => {
  // actions/download-artifact filters the artifacts' names with minimatch
  const image = release.jobs.image!;
  const matrix = image.strategy?.matrix as { image: { name: string }[]; platform: { arch: string }[] };
  const upload = stepOf(image, "actions/upload-artifact");
  const name = String(upload?.with?.name);
  const artifacts = matrix.image.flatMap((i) => matrix.platform.map((p) => name.replace("${{ matrix.image.name }}", i.name).replace("${{ matrix.platform.arch }}", p.arch)));
  assert.equal(new Set(artifacts).size, 6, artifacts.join(", "));
  const download = stepOf(release.jobs.manifest, "actions/download-artifact");
  assert.equal(download?.with?.["merge-multiple"], true);
  for (const { name: img } of (release.jobs.manifest?.strategy?.matrix as { image: { name: string }[] }).image) {
    const matcher: Minimatch = new Minimatch(String(download?.with?.pattern).replace("${{ matrix.image.name }}", img));
    assert.deepEqual(
      artifacts.filter((a) => matcher.match(a)),
      [`digest-${img}-amd64`, `digest-${img}-arm64`],
      img,
    );
  }
});

test("Release: die Images ohne geteilten Cache, nichts eines anderen Laufs geht in sie ein", () => {
  const build = stepOf(release.jobs.image, "docker/build-push-action");
  assert.ok(build, "kein Build der Images");
  for (const key of ["cache-from", "cache-to"]) assert.equal(build.with?.[key], undefined, `${key}: ${String(build.with?.[key])}`);
});

test("Release: das npm-Paket ohne OIDC-Token gebaut, veröffentlicht nur das gepackte Paket über Trusted Publishing, ohne Token", () => {
  const build = release.jobs.npm!;
  assert.deepEqual(build.permissions, { contents: "read" });
  assert.match(runsOf(build), /npm ci --ignore-scripts\b/);
  assert.match(runsOf(build), /npm run cli:pack/);
  assert.ok(runsOf(build).includes(`npm pack ./${CLI_STAGE} --ignore-scripts --pack-destination "$RUNNER_TEMP/npm"`), `packt nicht ./${CLI_STAGE}`);
  const uploaded = stepOf(build, "actions/upload-artifact")?.with?.name;

  const publish = release.jobs["npm-publish"]!;
  assert.deepEqual(publish.permissions, { "id-token": "write" });
  // Only the packed package: no checkout, nothing installed, the npm of a Node.js release fixed to its patch
  assert.equal(stepOf(publish, "actions/checkout"), undefined);
  assert.equal(stepOf(publish, "actions/download-artifact")?.with?.name, uploaded);
  assert.match(String(stepOf(publish, "actions/setup-node")?.with?.["node-version"]), /^\d+\.\d+\.\d+$/);
  assert.equal(stepOf(publish, "actions/setup-node")?.with?.["package-manager-cache"], false);
  assert.doesNotMatch(runsOf(publish), /\bnpm (?:ci|install|i)\b|npx /);
  const step = publish.steps?.find((s) => s.run?.includes("npm publish"));
  assert.match(step?.run ?? "", /npm publish "\$1" --access public --tag "\$NPM_TAG"/);
  // Trusted publishing only: no token in the job, npm adds the provenance itself
  assert.equal(step?.env?.NODE_AUTH_TOKEN, undefined);
  assert.doesNotMatch(JSON.stringify(publish), /secrets\./);
  // A version on npm already (the first one goes out by hand) is asked of the registry without signing in
  assert.ok((step?.run ?? "").includes('curl -fs -o /dev/null "https://registry.npmjs.org/@jungherz-de/ergando/$VERSION"'), "keine Prüfung, ob die Version schon auf npm liegt");
  const template = JSON.parse(readFileSync(CLI_TEMPLATE, "utf8")) as { name: string; publishConfig?: { access?: string; provenance?: boolean } };
  assert.equal(template.name, "@jungherz-de/ergando");
  // Asking for provenance in publishConfig would keep the first version from going out by hand
  assert.deepEqual(template.publishConfig, { access: "public" });
});

test("Release: deploy/compose.yaml als Datei jedes Releases, die READMEs holen sie von dort", () => {
  const job = release.jobs.compose!;
  assert.deepEqual(job.permissions, { contents: "write" });
  // Once the images are out: the file never names images that are not there yet
  assert.deepEqual(needsOf(job), ["manifest", "prepare"]);
  assert.match(runsOf(job), /gh release upload "\$TAG" deploy\/compose\.yaml --clobber/);
  for (const readme of ["README.md", "README.de.md"]) {
    const text = readFileSync(readme, "utf8");
    assert.ok(text.includes("curl -fsSLO https://github.com/JUNGHERZ/ergando/releases/latest/download/compose.yaml"), `${readme} holt compose.yaml nicht vom Release`);
    assert.doesNotMatch(text, /raw\.githubusercontent\.com\/JUNGHERZ\/ergando\/main\//, readme);
  }
});

test("Website: nur vom Tag eines Releases, aus dem Release nach Images und npm oder von Hand, nie bei einem Push", () => {
  assert.deepEqual(Object.keys(pages.on).sort(), ["workflow_call", "workflow_dispatch"]);
  assert.equal((pages.on.workflow_call as { inputs: { tag: { required: boolean } } }).inputs.tag.required, true);
  const website = release.jobs.website!;
  assert.equal(website.uses, "./.github/workflows/pages.yml");
  assert.equal(website.with?.tag, "${{ needs.prepare.outputs.tag }}");
  // With `latest`, and not while the repository is private
  assert.equal(website.if, "needs.prepare.outputs.latest == 'true' && !github.event.repository.private");
  assert.deepEqual(website.permissions, { contents: "read", pages: "write", "id-token": "write" });
  const checkout = stepOf(pages.jobs.build, "actions/checkout");
  assert.equal(checkout?.with?.ref, "refs/tags/${{ steps.tag.outputs.tag }}");
  assert.equal(pages.jobs.deploy?.if, "${{ !github.event.repository.private }}");
  assert.deepEqual(needsOf(pages.jobs.deploy), ["build"]);
  assert.equal(pages.jobs.deploy?.concurrency?.group, "pages");
});

test("Website: Rechte je Job, das Deployment allein darf auf Pages schreiben", () => {
  assert.deepEqual(pages.permissions, { contents: "read" });
  assert.deepEqual(pages.jobs.build?.permissions, { contents: "read" });
  assert.deepEqual(pages.jobs.deploy?.permissions, { pages: "write", "id-token": "write" });
  assert.equal(pages.jobs.deploy?.steps?.length, 1, "das Deployment führt nichts aus dem Repository aus");
  assert.match(runsOf(pages.jobs.build), /npm ci --ignore-scripts\b/);
});

test("CI: Push nur auf main, Pull Requests, von Hand und als Teil des Release", () => {
  assert.deepEqual(Object.keys(ci.on).sort(), ["pull_request", "push", "workflow_call", "workflow_dispatch"]);
  assert.deepEqual((ci.on.push as { branches: string[] }).branches, ["main"]);
  assert.deepEqual(ci.permissions, { contents: "read" });
  assert.equal(ci.jobs.test?.env?.ERGANDO_TEST_DOCKER, "0");
  const tests = (ci.jobs.test?.steps ?? []).map((s) => s.run ?? "").join("\n");
  assert.match(tests, /node dist\/scripts\/run-tests\.js "--test-shard=\$SHARD\/4" 'dist\/\*\*\/\*\.test\.js'/);
  for (const job of ["build", "test"]) {
    const checkout = ci.jobs[job]?.steps?.find((s) => s.uses?.startsWith("actions/checkout@"));
    assert.equal(checkout?.with?.ref, "${{ inputs.ref }}", `${job} prüft nicht den Stand, den das Release nennt`);
  }
});

test("Workflows: kein Job, der ein OIDC-Token bekommen kann, führt Install-Skripte von Abhängigkeiten aus oder holt npm@latest", () => {
  const found: string[] = [];
  for (const [file, wf] of WORKFLOWS) {
    for (const [name, job] of Object.entries(wf.jobs)) {
      if (permissionsOf(wf, job)["id-token"] !== "write" || job.uses !== undefined) continue;
      for (const step of job.steps ?? []) {
        const run = step.run ?? "";
        if (/\bnpm (?:ci|install|i)\b/.test(run) && !/--ignore-scripts/.test(run)) found.push(`${file} ${name}: ${run.trim().split("\n")[0]}`);
        if (/@latest\b/.test(run)) found.push(`${file} ${name}: ${run.trim().split("\n")[0]}`);
        if (step.uses?.startsWith("actions/checkout@")) found.push(`${file} ${name}: checkt aus`);
      }
    }
  }
  assert.deepEqual(found, []);
});

test("Workflows: kein Checkout behält ein Token, setup-node in der aktuellen Hauptversion", () => {
  const found: string[] = [];
  for (const [file, wf] of WORKFLOWS) {
    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith("actions/checkout@") && step.with?.["persist-credentials"] !== false) found.push(`${file} ${name}: Checkout behält das Token`);
        if (step.uses?.startsWith("actions/setup-node@") && step.uses !== "actions/setup-node@v6") found.push(`${file} ${name}: ${step.uses}`);
      }
    }
  }
  assert.deepEqual(found, []);
});

test("Workflows: Skripte nehmen Werte von außen nur über die Umgebung, Actions mit Version", () => {
  for (const [file, wf] of WORKFLOWS) {
    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.run !== undefined) assert.ok(!step.run.includes("${{"), `${file} ${name}: Ausdruck im Skript statt in env:\n${step.run}`);
        if (step.uses !== undefined) assert.match(step.uses, /^[\w.-]+\/[\w.-]+@v\d+$/, `${file} ${name}: ${step.uses}`);
      }
    }
  }
});
