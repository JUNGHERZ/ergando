// Local MongoDB for development (OrbStack or Docker): one container with
// replica set rs0 on 127.0.0.1:27017 — the same shape as in the Ergando container,
// so that transactions and change streams run the same way locally.
// After that, the default of MONGO_URI works without any further configuration.
//
//   npm run dev:mongo            start (creates the container and volume on first run)
//   npm run dev:mongo -- status  show state
//   npm run dev:mongo -- stop    stop; the data stays in the volume

import { execFileSync } from "node:child_process";
import { DEFAULT_MONGO_URI } from "../core/config.js";
import { connectDirect, ensureReplicaSet } from "./replset.js";

const NAME = "ergando-mongo";
/** Same version as in the container (docker/Dockerfile) and in the tests (package.json). */
const IMAGE = "mongo:8.0.38";
const VOLUME = "ergando-mongo-data";
const HOST = "127.0.0.1:27017";

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function containerState(): "running" | "stopped" | "missing" {
  try {
    return docker(["inspect", "-f", "{{.State.Status}}", NAME]) === "running" ? "running" : "stopped";
  } catch {
    return "missing";
  }
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "start";
  const state = containerState();

  if (command === "status") {
    console.log(`${NAME}: ${state === "missing" ? "nicht angelegt" : state}`);
    return;
  }
  if (command === "stop") {
    if (state === "running") docker(["stop", NAME]);
    console.log(`${NAME} angehalten (Daten im Volume ${VOLUME})`);
    return;
  }
  if (command !== "start") throw new Error(`Unbekannter Befehl "${command}" — start, status oder stop`);

  if (state === "missing") {
    console.log(`Lege ${NAME} an (${IMAGE}, Volume ${VOLUME}) …`);
    docker([
      "run", "-d", "--name", NAME,
      // Reachable only from this machine
      "-p", `${HOST}:27017`,
      "-v", `${VOLUME}:/data/db`,
      // A run's event and state are one short transaction: one that hangs is cut off after 10 s
      IMAGE, "--replSet", "rs0", "--bind_ip_all", "--setParameter", "transactionLifetimeLimitSeconds=10",
    ]);
  } else if (state === "stopped") {
    docker(["start", NAME]);
  }

  const client = await connectDirect(HOST);
  try {
    if (await ensureReplicaSet(client, HOST)) console.log("Replica-Set rs0 eingerichtet");
    // Also for a container created without the setting (holds until it restarts; the next start sets it again)
    await client.db("admin").command({ setParameter: 1, transactionLifetimeLimitSeconds: 10 });
  } finally {
    await client.close();
  }
  console.log(`MongoDB läuft: ${DEFAULT_MONGO_URI}`);
}

main().catch((err: unknown) => {
  console.error(`dev:mongo: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
