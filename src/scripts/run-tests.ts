// Launches the test suite (`npm test`): ONE test replica set for the whole run,
// then `node --test` with its address in MONGO_TEST_URI. Node 22 does not have
// --test-global-setup yet, and a replica set per test file cost seconds every
// time. Each test file creates its own databases inside it.
//
//   node dist/scripts/run-tests.js                               whole suite
//   node dist/scripts/run-tests.js dist/core/*.test.js           only these files
//   node dist/scripts/run-tests.js --test-name-pattern="Budget"  only these tests; options of node --test go through,
//                                                                 with their value after "="
//   node dist/scripts/run-tests.js --split=4 dist/ui/*.uitest.js a file with many tests runs in four parts side by side
//
// Where the database keeps its data (src/testing/mongo-server.ts): in memory, in a container, where Docker runs and
// the disk would hold the suite up (macOS); on the disk on Linux, without Docker and with ERGANDO_TEST_DOCKER=0.
// ERGANDO_TEST_DB=memory or =disk decides it. A MONGO_TEST_URI set beforehand is taken as it is.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startTestMongo, type TestMongo } from "../testing/mongo-server.js";

const given = process.env.MONGO_TEST_URI;
const db: TestMongo = given ? { uri: given, what: "the one MONGO_TEST_URI names", inMemory: false, ended: new Promise(() => {}), stop: () => Promise.resolve() } : await startTestMongo();
console.error(`# Test MongoDB: ${db.what}`);

/**
 * node --test runs files side by side, but the tests of one file one after the other. With --split=<n> a file that
 * takes its tests in parts (src/testing/parts.ts) gives way to n small files, one per part, so it is still one run with
 * one summary. They lie in a temporary folder of this run, not in dist/, which a test reads as a whole.
 */
let partsDir = "";
function inParts(file: string, parts: number): string[] {
  if (parts < 2 || !file.endsWith(".js") || !readFileSync(file, "utf8").includes("testing/parts.js")) return [file];
  partsDir ||= mkdtempSync(join(tmpdir(), "ergando-parts-"));
  return Array.from({ length: parts }, (_, i) => {
    const entry = join(partsDir, `${basename(file, ".js")}-${i + 1}-of-${parts}.mjs`);
    writeFileSync(entry, `process.env.ERGANDO_TEST_PART = "${i + 1}/${parts}";\nawait import(${JSON.stringify(pathToFileURL(resolve(file)).href)});\n`);
    return entry;
  });
}

const asked = process.argv.slice(2);
const splitInto = Number(asked.find((a) => a.startsWith("--split="))?.slice("--split=".length) ?? 1);
// Options may follow the files (npm run test:ui -- --test-name-pattern=…); node takes them only before
const options = asked.filter((a) => a.startsWith("-") && !a.startsWith("--split="));
const files = asked.filter((a) => !a.startsWith("-")).flatMap((a) => inParts(a, splitInto));
if (!files.length) files.push("dist/**/*.test.js");
// In memory the tests keep the processors busy instead of waiting for the disk: two stay free, for the database and
// for what else runs. Node's own default leaves one.
const atOnce = db.inMemory && !options.some((a) => a.startsWith("--test-concurrency")) ? [`--test-concurrency=${Math.max(1, availableParallelism() - 2)}`] : [];
// With only some tests chosen, most files have none to run. Node then calls their after() without waiting for a
// before() that takes its time, and what that one opens after all would keep the file from ever ending.
const chosen = options.some((a) => /^--test-(?:name|skip)-pattern\b|^--test-only$/.test(a)) ? ["--test-force-exit"] : [];
let code = 1;
try {
  // The tests run in a process group of their own, so that they can be stopped as a whole; Ctrl+C reaches them
  // through this process
  const child = spawn(process.execPath, ["--test", ...atOnce, ...chosen, ...options, ...files], {
    stdio: "inherit",
    // Without colours: tests compare the remote CLI's output as text, and picocolors turns colours on wherever CI is
    // set (as on GitHub Actions), even into a pipe
    env: { ...process.env, NO_COLOR: "1", MONGO_TEST_URI: db.uri },
    detached: true,
  });
  const signalTests = (signal: NodeJS.Signals): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, signal);
    } catch {
      // The group has ended already
    }
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => signalTests(signal));
  // If the test MongoDB ends before the tests do, they would wait for it forever: stop them and say why
  void db.ended.then((why) => {
    console.error(`\n# The test MongoDB ended during the run (${why}); stopping the tests.`);
    signalTests("SIGTERM");
    setTimeout(() => signalTests("SIGKILL"), 5000).unref();
  });
  code = await new Promise<number>((resolve) => {
    child.on("exit", (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
  });
} finally {
  if (partsDir) rmSync(partsDir, { recursive: true, force: true });
  await db.stop();
}
process.exit(code);
