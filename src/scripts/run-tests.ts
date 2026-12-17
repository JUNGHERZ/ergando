// Launches the test suite (`npm test`): ONE test replica set for the whole run,
// then `node --test` with its address in MONGO_TEST_URI. Node 22 does not have
// --test-global-setup yet, and a replica set per test file cost seconds every
// time. Each test file creates its own databases inside it.
//
//   node dist/scripts/run-tests.js                     whole suite
//   node dist/scripts/run-tests.js dist/core/*.test.js only these files

import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { startTestReplSet } from "../testing/mongo-server.js";

const files = process.argv.slice(2);
const rs = await startTestReplSet();
let code = 1;
let ending = false;
try {
  // The tests run in a process group of their own, so that they can be stopped as a whole; Ctrl+C reaches them
  // through this process
  const child = spawn(process.execPath, ["--test", ...(files.length > 0 ? files : ["dist/**/*.test.js"])], {
    stdio: "inherit",
    // Without colours: tests compare the remote CLI's output as text, and picocolors turns colours on wherever CI is
    // set (as on GitHub Actions), even into a pipe
    env: { ...process.env, NO_COLOR: "1", MONGO_TEST_URI: rs.getUri() },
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
  const instance: EventEmitter | undefined = rs.servers[0]?.instanceInfo?.instance;
  instance?.once("instanceClosed", (exitCode: number | null, signal: string | null) => {
    if (ending) return;
    console.error(`\n# The test MongoDB ended during the run (exit code ${String(exitCode)}, signal ${String(signal)}); stopping the tests.`);
    signalTests("SIGTERM");
    setTimeout(() => signalTests("SIGKILL"), 5000).unref();
  });
  code = await new Promise<number>((resolve) => {
    child.on("exit", (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
  });
} finally {
  ending = true;
  await rs.stop();
}
process.exit(code);
