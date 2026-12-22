// The test MongoDB in memory (mongo-memory.ts): when a run takes it, that it does what the tests need of a replica
// set, and that it ends with the process that started it, however that ends.

import { strict as assert } from "node:assert";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { MongoClient } from "mongodb";
import { startMemoryMongo, testDbFor, testMongoImage } from "./mongo-memory.js";
import { localDockerHost } from "../sandbox/engine.js";

const skip = process.env.ERGANDO_TEST_DOCKER === "0" || !localDockerHost() ? "kein Docker erreichbar (ERGANDO_TEST_DOCKER=0 oder kein Socket)" : false;

test("Die Test-Datenbank liegt im Arbeitsspeicher, wo die Platte bremst, und ERGANDO_TEST_DB entscheidet es sonst", () => {
  assert.deepEqual(testDbFor({}, "darwin"), { where: "memory", asked: false });
  assert.deepEqual(testDbFor({}, "linux"), { where: "disk", asked: false });
  assert.deepEqual(testDbFor({ ERGANDO_TEST_DOCKER: "0" }, "darwin"), { where: "disk", asked: false });
  assert.deepEqual(testDbFor({ ERGANDO_TEST_DB: "memory", ERGANDO_TEST_DOCKER: "0" }, "linux"), { where: "memory", asked: true });
  assert.deepEqual(testDbFor({ ERGANDO_TEST_DB: "disk" }, "darwin"), { where: "disk", asked: true });
  assert.deepEqual(testDbFor({ ERGANDO_TEST_DB: "" }, "darwin"), { where: "memory", asked: false });
  assert.throws(() => testDbFor({ ERGANDO_TEST_DB: "ram" }, "darwin"), /ERGANDO_TEST_DB=ram/);
  assert.match(testMongoImage(), /^mongo:\d+\.\d+\.\d+$/);
});

test("Datenbank im Arbeitsspeicher: Transaktion und Change Stream gehen, und nach stop() ist sie weg", { skip }, async () => {
  const db = await startMemoryMongo();
  const client = new MongoClient(db.uri);
  try {
    const col = client.db("probe").collection<{ n: number }>("c");
    await col.insertOne({ n: 0 });
    const stream = col.watch<{ n: number }>();
    // Opens the stream on the server; nothing has happened since
    assert.equal(await stream.tryNext(), null);
    await client.withSession((s) =>
      s.withTransaction(async () => {
        await col.insertOne({ n: 1 }, { session: s });
        await col.insertOne({ n: 2 }, { session: s });
      }),
    );
    const seen: Array<number | undefined> = [];
    while (seen.length < 2) seen.push(((await stream.next()) as { fullDocument?: { n: number } }).fullDocument?.n);
    assert.deepEqual(seen, [1, 2]);
    await stream.close();
    assert.equal(await col.countDocuments(), 3);
    const { parsed } = (await client.db("admin").command({ getCmdLineOpts: 1 })) as { parsed: { setParameter: Record<string, unknown> } };
    assert.equal(Number(parsed.setParameter.transactionLifetimeLimitSeconds), 10, "eine Transaktion lebt höchstens 10 s, wie im Image");
  } finally {
    await client.close();
    await db.stop();
  }
  assert.equal(await listening(db.uri), false, "nach stop() antwortet niemand mehr");
});

test("Datenbank im Arbeitsspeicher: Sie endet auch, wenn der Prozess hart beendet wird, der sie startete", { skip }, async () => {
  const starter = spawn(
    process.execPath,
    ["--input-type=module", "-e", `const { startMemoryMongo } = await import(${JSON.stringify(new URL("./mongo-memory.js", import.meta.url).href)}); const db = await startMemoryMongo(); console.log(db.uri); setInterval(() => {}, 1000);`],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let out = "";
  for await (const chunk of starter.stdout) {
    out += String(chunk);
    if (out.includes("\n")) break;
  }
  const uri = out.trim();
  assert.equal(await listening(uri), true, `${uri} antwortet`);
  starter.kill("SIGKILL");
  if (starter.exitCode === null && starter.signalCode === null) await once(starter, "exit");
  const until = Date.now() + 60_000;
  while ((await listening(uri)) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  assert.equal(await listening(uri), false, "der Container endete mit seinem Prozess");
});

/** Whether something accepts connections at the database's address */
function listening(uri: string): Promise<boolean> {
  const { hostname, port } = new URL(uri);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname, port: Number(port) });
    socket.once("connect", () => {
      // Docker's proxy accepts for a container that is already ending, and closes at once: only a connection that stays counts
      const stays = setTimeout(() => {
        socket.destroy();
        resolve(true);
      }, 300);
      socket.once("close", () => {
        clearTimeout(stays);
        resolve(false);
      });
    });
    socket.once("error", () => resolve(false));
  });
}
