// Test MongoDB for test files. `npm test` starts ONE replica set for the whole
// run (src/scripts/run-tests.ts) and passes its address on as MONGO_TEST_URI —
// Node 22 has no --test-global-setup yet. If a test file is started on its own,
// it gets its own replica set here and stops it again after its last test.

import { after } from "node:test";
import type { MongoMemoryReplSet } from "mongodb-memory-server";
import { startTestReplSet } from "./mongo-server.js";

let local: MongoMemoryReplSet | undefined;
let starting: Promise<string> | undefined;

after(async () => {
  await local?.stop();
  local = undefined;
  starting = undefined;
});

/** Address of a running test replica set. */
export function mongoTestUri(): Promise<string> {
  const shared = process.env.MONGO_TEST_URI;
  if (shared) return Promise.resolve(shared);
  starting ??= startTestReplSet().then((rs) => {
    local = rs;
    return rs.getUri();
  });
  return starting;
}

let counter = 0;

/** A separate database per test store: test files and tests never share data. */
export function uniqueDbName(): string {
  counter += 1;
  return `ah_${process.pid}_${counter}_${Date.now().toString(36)}`;
}
