// The launcher of the suite (run-tests.ts): a file split into parts runs each of its tests exactly once, in one run
// with one summary; options of node --test go through, and a file none of whose tests is chosen ends as well; a failing
// test fails the run. With MONGO_TEST_URI set it starts no database, so nothing here needs one.

import { strict as assert } from "node:assert";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const RUN_TESTS = resolve("dist", "scripts", "run-tests.js");
const PARTS = pathToFileURL(resolve("dist", "testing", "parts.js")).href;

/** Runs the launcher with `dir` as its temporary folder, so that what it leaves there can be seen */
function launch(dir: string, args: string[]): { code: number | null; out: string; err: string } {
  // NODE_TEST_CONTEXT would make the inner node --test a part of this one
  const { NODE_TEST_CONTEXT: _outer, ERGANDO_TEST_PART: _part, ...env } = process.env;
  const r = spawnSync(process.execPath, [RUN_TESTS, "--test-reporter=tap", ...args], { encoding: "utf8", env: { ...env, TMPDIR: dir, MONGO_TEST_URI: "mongodb://127.0.0.1:1/?unused" }, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("Starter der Tests: --split nimmt jeden Test genau einmal, after gilt je Teil, ein Fehler macht den Lauf rot", () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-run-tests-"));
  try {
    const log = join(dir, "log.txt");
    const many = join(dir, "many.js");
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    writeFileSync(log, "");
    const body = (fail: string): string =>
      [
        `import test from ${JSON.stringify(PARTS)};`,
        'import { after } from "node:test";',
        'import { appendFileSync } from "node:fs";',
        `const say = (line) => appendFileSync(${JSON.stringify(log)}, line + "\\n");`,
        'after(() => say("after"));',
        `for (let i = 1; i <= 7; i++) test("fall " + i, () => { say("fall " + i); if (String(i) === ${JSON.stringify(fail)}) throw new Error("kaputt"); });`,
      ].join("\n");
    const lines = (): string[] => readFileSync(log, "utf8").split("\n").filter(Boolean).sort();
    const all = Array.from({ length: 7 }, (_, i) => `fall ${i + 1}`);

    writeFileSync(many, body(""));
    const good = launch(dir, ["--split=3", many]);
    assert.equal(good.code, 0, good.out + good.err);
    assert.match(good.out, /^# tests 7$/m);
    assert.match(good.out, /^# pass 7$/m);
    assert.deepEqual(lines(), ["after", "after", "after", ...all]);
    assert.match(good.err, /Test MongoDB: the one MONGO_TEST_URI names/);

    // Unsplit the file takes all of its tests in one process; an option of node --test reaches it either way
    writeFileSync(log, "");
    assert.equal(launch(dir, [many]).code, 0);
    assert.deepEqual(lines(), ["after", ...all]);
    writeFileSync(log, "");
    assert.equal(launch(dir, ["--split=3", "--test-name-pattern=fall 5", many]).code, 0);
    assert.deepEqual(lines().filter((l) => l.startsWith("fall")), ["fall 5"]);

    writeFileSync(many, body("6"));
    const bad = launch(dir, ["--split=3", many]);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /^# fail 1$/m);
    // Nothing of a run stays
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("ergando-parts-")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Starter der Tests: Mit einem Namensmuster endet auch eine Datei, von der kein Test läuft und deren before() länger braucht", () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-run-tests-"));
  try {
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    // What before() opens keeps the process alive until after() closes it, like a server or a browser
    writeFileSync(
      join(dir, "slow.js"),
      [
        'import test, { after, before } from "node:test";',
        "let open;",
        "before(async () => { await new Promise((r) => setTimeout(r, 300)); open = setInterval(() => {}, 1000); });",
        "after(() => clearInterval(open));",
        'test("anderes", () => {});',
      ].join("\n"),
    );
    writeFileSync(join(dir, "other.js"), 'import test from "node:test";\ntest("gesucht", () => {});');
    // Behind the files, as `npm run test:ui -- --test-name-pattern=…` puts it
    const r = launch(dir, [join(dir, "slow.js"), join(dir, "other.js"), "--test-name-pattern=gesucht"]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^ok \d+ - gesucht$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
