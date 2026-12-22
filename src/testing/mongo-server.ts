// The MongoDB replica set of the tests. A replica set, as in the container,
// because transactions and change streams need one. The version is set in
// package.json (config.mongodbMemoryServer) and matches the one in the
// container.
//
// startTestMongo() starts it where its data costs the least time: in memory, in
// a container (mongo-memory.ts), where the disk would hold the tests up, else on
// the disk with mongodb-memory-server.
//
// Deliberately without node:test: the startup of the test suite
// (src/scripts/run-tests.ts), which is not itself a test, loads this file too.

import type { EventEmitter } from "node:events";
import { startMemoryMongo, testDbFor } from "./mongo-memory.js";

export interface TestMongo {
  uri: string;
  /** Where its data is, for the first line of a run */
  what: string;
  inMemory: boolean;
  /** Resolves if it ends before stop(), with the reason */
  ended: Promise<string>;
  stop(): Promise<void>;
}

export interface TestMongoOptions {
  /** As in the container, a transaction lives at most 10 s; the crash tests take less, to wait less for a dead one */
  transactionLifetimeSeconds?: number;
  note?: (line: string) => void;
}

/** Starts a replica set for tests; ERGANDO_TEST_DB decides where, else what is quicker here (testDbFor) */
export async function startTestMongo(opts: TestMongoOptions = {}): Promise<TestMongo> {
  const { transactionLifetimeSeconds = 10, note = (line) => console.error(`# ${line}`) } = opts;
  const { where, asked } = testDbFor(process.env, process.platform);
  if (where === "memory") {
    try {
      const db = await startMemoryMongo({ transactionLifetimeSeconds, note });
      return { uri: db.uri, what: `in memory (a container of ${db.image})`, inMemory: true, ended: db.ended, stop: db.stop };
    } catch (err) {
      if (asked) throw err;
      const why = (err instanceof Error ? err.message : String(err)).replace(/[.?!\s]+$/, "");
      note(`No test MongoDB in memory: ${why}. It writes to the disk instead; on macOS the whole suite then takes over half an hour.`);
    }
  }
  return startOnDisk(transactionLifetimeSeconds);
}

async function startOnDisk(transactionLifetimeSeconds: number): Promise<TestMongo> {
  // Loaded only here: mongodb-memory-server is just a development dependency.
  const { MongoMemoryReplSet } = await import("mongodb-memory-server");
  // As in the container: a transaction lives at most 10 s. A file of a collection or an index closes after
  // 30 s without use instead of 600 s: the suite makes hundreds of databases in one mongod, and with 600 s it held
  // more than 32 767 files open about ten minutes into the run. On macOS stdio cannot open a file with a higher
  // number, so the diagnostics (FTDC) failed to write their file and mongod aborted, and the tests waited for it
  // forever. The diagnostics are of no use in tests, so they are off as well.
  const rs = await MongoMemoryReplSet.create({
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
  let stopping = false;
  const instance: EventEmitter | undefined = rs.servers[0]?.instanceInfo?.instance;
  return {
    uri: rs.getUri(),
    what: "on the disk",
    inMemory: false,
    ended: new Promise((resolve) => {
      instance?.once("instanceClosed", (code: number | null, signal: string | null) => {
        if (!stopping) resolve(`exit code ${String(code)}, signal ${String(signal)}`);
      });
    }),
    async stop() {
      stopping = true;
      await rs.stop();
    },
  };
}
