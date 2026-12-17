// Test registry: a fresh, empty registry per call, on its own database of the
// test replica set, sharing the connection with a test StateStore like the
// runtime does.

import type { MongoStateStore } from "../core/store-mongo.js";
import { MongoRegistry } from "../registry/store-mongo.js";
import { makeMongoTestStore, type TestStore } from "./store.js";

export interface TestRegistry {
  registry: MongoRegistry;
  /** The StateStore on the same database */
  store: TestStore["store"];
  cleanup(): Promise<void>;
}

export async function makeTestRegistry(): Promise<TestRegistry> {
  const t = await makeMongoTestStore();
  const { client, db } = (t.store as MongoStateStore).connection();
  const registry = new MongoRegistry(client, db);
  await registry.init();
  return { registry, store: t.store, cleanup: () => t.cleanup() };
}
