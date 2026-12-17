// Set up a single-node replica set — shared by the container
// (docker/entrypoint.sh → mongo-init.ts) and local development (dev-mongo.ts).
// A replica set because transactions and change streams need one.

import { MongoClient, MongoServerError } from "mongodb";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits until mongod accepts connections at host:port; connects directly to the node, even before setup. */
export async function connectDirect(host: string, timeoutMs = 30_000): Promise<MongoClient> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const client = new MongoClient(`mongodb://${host}/?directConnection=true`, { serverSelectionTimeoutMS: 1_000 });
    try {
      await client.db("admin").command({ ping: 1 });
      return client;
    } catch (err) {
      await client.close();
      if (Date.now() > until) throw err;
      await sleep(500);
    }
  }
}

/**
 * Sets up the replica set with exactly this node if that has not happened yet
 * (fresh volume), and waits until it is PRIMARY. Returns whether it was set up.
 */
export async function ensureReplicaSet(client: MongoClient, host: string, name = "rs0", timeoutMs = 30_000): Promise<boolean> {
  const admin = client.db("admin");
  let initiated = false;
  try {
    await admin.command({ replSetGetStatus: 1 });
  } catch (err) {
    // 94 = NotYetInitialized
    if (!(err instanceof MongoServerError && err.code === 94)) throw err;
    await admin.command({ replSetInitiate: { _id: name, members: [{ _id: 0, host }] } });
    initiated = true;
  }
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const hello = await admin.command({ hello: 1 });
    if (hello.isWritablePrimary === true) return initiated;
    await sleep(250);
  }
  throw new Error(`Replica-Set ${name} wurde nicht innerhalb von ${timeoutMs / 1000} s PRIMARY`);
}
