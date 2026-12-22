// The test MongoDB of a whole run with its data in memory: the version the other tests use (package.json,
// config.mongodbMemoryServer), in a container whose /data/db is a tmpfs.
//
// mongod syncs every file of a collection and of an index to the disk as it makes it, about 200 times for one test
// database. On macOS each sync waits for the drive itself (F_FULLFSYNC, about 5 ms), one after the other, so the suite
// spent most of its time waiting: 36 minutes on the disk, about 5 in memory. On Linux a sync costs far less, and the
// suite stays with mongodb-memory-server on the disk there (mongo-server.ts), as in CI.
//
// The container lives as long as the process that started it, however that ends: it holds the container's standard
// input open, and what runs in the container ends mongod as soon as that input does. Nothing to clean up after a
// SIGKILL.
//
// Deliberately without node:test, like mongo-server.ts, which decides between the two.

import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";
import { connectDirect, ensureReplicaSet } from "../scripts/replset.js";

const run = promisify(execFile);

/** Where the tests' MongoDB keeps its data; `asked` when ERGANDO_TEST_DB says so, then there is no falling back */
export function testDbFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): { where: "memory" | "disk"; asked: boolean } {
  const wish = env.ERGANDO_TEST_DB?.trim();
  if (wish === "memory" || wish === "disk") return { where: wish, asked: true };
  if (wish) throw new Error(`ERGANDO_TEST_DB=${wish}: only "memory" or "disk"`);
  return { where: platform === "linux" || env.ERGANDO_TEST_DOCKER === "0" ? "disk" : "memory", asked: false };
}

/** What Docker needs at least: the suite takes up to 4 GB, and the tests' sandboxes run beside it */
const MIN_DOCKER_BYTES = 6e9;
const READY_MS = 60_000;

/** bash in the container: mongod, and beside it a reader of the standard input that ends it once the input ends */
const KEEPER = 'exec 3<&0; "$0" "$@" & db=$!; (cat <&3 >/dev/null; kill -KILL "$db") & wait "$db"';

export interface MemoryMongo {
  uri: string;
  image: string;
  /** Resolves if the database ends before stop(), with what it said last */
  ended: Promise<string>;
  stop(): Promise<void>;
}

/** The image of the tests' MongoDB version: the one package.json names for mongodb-memory-server */
export function testMongoImage(): string {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { config: { mongodbMemoryServer: { version: string } } };
  return `mongo:${pkg.config.mongodbMemoryServer.version}`;
}

/** The last lines of what a command said, for a message */
const lastOf = (text: string, chars = 600): string => text.trim().slice(-chars).trim();

/** Why Docker cannot take the database, or null */
async function dockerRefuses(): Promise<string | null> {
  try {
    const { stdout } = await run("docker", ["info", "--format", "{{.OSType}} {{.MemTotal}}"], { timeout: 15_000 });
    const [os, bytes] = stdout.trim().split(" ");
    if (os !== "linux") return `Docker runs ${os || "no"} containers`;
    if (Number(bytes) < MIN_DOCKER_BYTES) return `Docker has ${(Number(bytes) / 1e9).toFixed(1)} GB of memory, it takes ${MIN_DOCKER_BYTES / 1e9}`;
    return null;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    return e.code === "ENOENT" ? "Docker is not installed" : `Docker does not answer${e.stderr ? `: ${lastOf(e.stderr, 200)}` : ""}`;
  }
}

/** A port nobody listens on. The replica set names itself by it, so the container has the same one inside */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Starts it and waits until it takes writes. Throws with the reason where Docker cannot. */
export async function startMemoryMongo(opts: { transactionLifetimeSeconds?: number; note?: (line: string) => void } = {}): Promise<MemoryMongo> {
  const refusal = await dockerRefuses();
  if (refusal) throw new Error(refusal);
  const image = testMongoImage();
  try {
    await run("docker", ["image", "inspect", "--format", "{{.Id}}", image], { timeout: 15_000 });
  } catch {
    opts.note?.(`Fetching ${image} for the tests, once`);
    await run("docker", ["pull", "--quiet", image], { timeout: 15 * 60_000 });
  }

  const port = await freePort();
  const host = `127.0.0.1:${port}`;
  const child = spawn(
    "docker",
    [
      "run", "--rm", "--interactive", "--log-driver", "none", "--label", "ergando.test-mongo",
      "--tmpfs", "/data/db:rw,size=4g",
      // As in mongo-server.ts: hundreds of databases, each with its files open for a while
      "--ulimit", "nofile=65536:65536",
      "--publish", `${host}:${port}`,
      "--entrypoint", "bash", image, "-c", KEEPER, "mongod",
      "--replSet", "rs0", "--bind_ip_all", "--port", String(port), "--quiet", "--wiredTigerCacheSizeGB", "1",
      "--setParameter", `transactionLifetimeLimitSeconds=${opts.transactionLifetimeSeconds ?? 10}`,
      "--setParameter", "wiredTigerFileHandleCloseIdleTime=30",
      "--setParameter", "diagnosticDataCollectionEnabled=false",
    ],
    // A process group of its own: Ctrl+C ends the tests first, the database after them
    { stdio: ["pipe", "pipe", "pipe"], detached: true },
  );
  let said = "";
  const listen = (chunk: Buffer): void => {
    said = (said + chunk.toString("utf8")).slice(-4000);
  };
  child.stdout.on("data", listen);
  child.stderr.on("data", listen);
  child.stdin.on("error", () => {});

  let gone = false;
  let stopping = false;
  const closed = new Promise<void>((resolve) => {
    const end = (): void => {
      gone = true;
      resolve();
    };
    child.once("close", end);
    child.once("error", (err) => {
      said += `\n${err.message}`;
      end();
    });
  });
  const stop = async (): Promise<void> => {
    stopping = true;
    child.stdin.end();
    // A Docker that no longer answers must not hold up the end of the run
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    await closed;
    clearTimeout(timer);
  };

  const until = Date.now() + READY_MS;
  for (;;) {
    try {
      const client = await connectDirect(host, 0);
      try {
        await ensureReplicaSet(client, host);
      } finally {
        await client.close();
      }
      break;
    } catch (err) {
      if (!gone && Date.now() < until) continue;
      await stop();
      throw new Error(`the container of ${image} did not start: ${lastOf(said) || (err instanceof Error ? err.message : String(err))}`);
    }
  }
  return {
    uri: `mongodb://${host}/?replicaSet=rs0`,
    image,
    ended: new Promise((resolve) => void closed.then(() => (stopping ? undefined : resolve(lastOf(said, 1500))))),
    stop,
  };
}
