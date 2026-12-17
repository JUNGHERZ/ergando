// Test store: a fresh, empty StateStore per call, in its own database of the
// test replica set (src/testing/mongo.ts). Tests should not know which store
// is behind it — if another one were added, only this file would change, and the
// contract test would run against it too.

import { MongoClient } from "mongodb";
import type { StateStore } from "../core/store.js";
import { MongoStateStore } from "../core/store-mongo.js";
import { mongoTestUri, uniqueDbName } from "./mongo.js";
import { scopedDb } from "../core/tenant-db.js";
import { DEFAULT_TENANT } from "../core/tenant.js";

export interface TestStore {
  store: StateStore;
  /** A second connection to the same data (such as the local CLI alongside the daemon). */
  reopen(): Promise<StateStore>;
  /** Close all connections and remove the test data. */
  cleanup(): Promise<void>;
}

export async function makeMongoTestStore(opts: { leaseMs?: number } = {}): Promise<TestStore> {
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const opened: StateStore[] = [];
  const open = async (): Promise<StateStore> => {
    const store = new MongoStateStore({ uri, dbName, ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}) });
    await store.init();
    opened.push(store);
    return store;
  };
  const store = await open();
  return {
    store,
    reopen: open,
    async cleanup(): Promise<void> {
      for (const s of opened) await s.close();
      const admin = new MongoClient(uri);
      try {
        await admin.db(dbName).dropDatabase();
      } finally {
        await admin.close();
      }
    },
  };
}

/** The store the tests run against. */
export const makeTestStore = makeMongoTestStore;

/**
 * A store in a tenant's view: the same contract, on a database where another tenant has runs, events,
 * marks and escalations of the same names. Whatever of the other tenant's data a store reached would show in the
 * contract's counts and lists.
 */
export async function makeTenantTestStore(opts: { leaseMs?: number } = {}): Promise<TestStore> {
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(dbName);
  const opened: StateStore[] = [];
  const open = async (tenant: string): Promise<StateStore> => {
    const store = new MongoStateStore({ uri, shared: { client, db: scopedDb(db, tenant) }, ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}) });
    await store.init();
    opened.push(store);
    return store;
  };
  // The other tenant: what the contract's tests write, under the same names
  const other = await open(DEFAULT_TENANT);
  for (const id of ["r-1", "r-2", "r-3"]) {
    await other.createRun({ runId: id, skill: "sk", agent: "ag", itemId: `i-${id}`, mode: "agent" });
    const { epoch } = await other.claimRun(id, "other-worker");
    await other.appendEvent(id, epoch, {
      type: "run.escalation",
      data: { tool: "notify.escalate", reason: "fremd" },
      escalation: { skill: "ag/t", message_id: `i-${id}`, subject: "Fremd", reason: "fremd" },
    });
  }
  await other.markProcessed("i-1", "sk", "ok");
  await other.markProcessed("i-1", "a", "ok");
  const store = await open("acme");
  return {
    store,
    reopen: () => open("acme"),
    async cleanup(): Promise<void> {
      for (const s of opened) await s.close();
      try {
        await db.dropDatabase();
      } finally {
        await client.close();
      }
    },
  };
}
