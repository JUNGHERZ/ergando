// Called by the container entrypoint as soon as the built-in mongod accepts
// connections: on first start (fresh volume) it sets up replica set rs0 and
// waits until the node is PRIMARY. After that it is a pure check step.
// Prints a JSON log line, like the entrypoint.

import { connectDirect, ensureReplicaSet } from "./replset.js";

const port = process.env.MONGO_PORT ?? "27017";
const host = `127.0.0.1:${port}`;

const line = (level: "info" | "error", msg: string): string =>
  JSON.stringify({ ts: new Date().toISOString(), level, msg: `mongo-init: ${msg}` });

try {
  const client = await connectDirect(host, 60_000);
  try {
    const initiated = await ensureReplicaSet(client, host, "rs0", 60_000);
    console.log(line("info", initiated ? `Replica-Set rs0 auf ${host} eingerichtet` : `Replica-Set rs0 bereit (${host})`));
  } finally {
    await client.close();
  }
} catch (err) {
  console.error(line("error", err instanceof Error ? err.message : String(err)));
  process.exit(1);
}
