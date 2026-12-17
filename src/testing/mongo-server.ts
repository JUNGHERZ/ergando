// A MongoDB replica set for tests (mongodb-memory-server). A replica set, as in
// the container, because transactions and change streams need
// one. The version is set in package.json (config.mongodbMemoryServer) and
// matches the one in the container.
//
// Deliberately without node:test: the startup of the test suite
// (src/scripts/run-tests.ts), which is not itself a test, loads this file too.

import type { MongoMemoryReplSet } from "mongodb-memory-server";

export async function startTestReplSet(transactionLifetimeSeconds = 10): Promise<MongoMemoryReplSet> {
  // Loaded only here: mongodb-memory-server is just a development dependency.
  const { MongoMemoryReplSet } = await import("mongodb-memory-server");
  // As in the container: a transaction lives at most 10 s. A file of a collection or an index closes after
  // 30 s without use instead of 600 s: the suite makes hundreds of databases in one mongod, and with 600 s it held
  // more than 32 767 files open about ten minutes into the run. On macOS stdio cannot open a file with a higher
  // number, so the diagnostics (FTDC) failed to write their file and mongod aborted, and the tests waited for it
  // forever. The diagnostics are of no use in tests, so they are off as well.
  return MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: "wiredTiger",
      args: [
        "--setParameter",
        `transactionLifetimeLimitSeconds=${transactionLifetimeSeconds}`,
        "--setParameter",
        "wiredTigerFileHandleCloseIdleTime=30",
        "--setParameter",
        "diagnosticDataCollectionEnabled=false",
      ],
    },
  });
}
