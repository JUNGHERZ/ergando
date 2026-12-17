// Two core processes share the work without doubles. Two
// real daemons (dist/main.js core) as child processes on one replica set and
// one data folder, with an agent whose model (a fake Anthropic API that takes
// its time) forwards every invoice, and a schedule every four seconds with an
// agent of its own: one process collects each source at a time, both work
// runs, ERGANDO_MAX_PARALLEL holds over both together. A process with runs
// under way is killed with SIGKILL; the time its leases need to run out is
// skipped by moving them into the past (as the crash matrix does with its
// second process). The other one takes over its sources and runs: every mail
// is forwarded at most once, exactly once for every run that succeeded, one
// run per mail, every run ends; the schedule goes on in the survivor, each due
// time one item and one run, its position never moved back.
//
// The kill comes while the model holds its answers: every run
// under way then waits for it, so the process killed has at least one, and a
// run cannot end between the look and the kill.

import { strict as assert } from "node:assert";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoStateStore } from "../core/store-mongo.js";
import { MongoRegistry } from "../registry/store-mongo.js";
import { scopedDb } from "../core/tenant-db.js";
import { DEFAULT_TENANT } from "../core/tenant.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { mongoTestUri, uniqueDbName } from "../testing/mongo.js";
import { FakeAnthropic, answersIn, textAnswer, toolUse, type FakeAnthropicOptions } from "../testing/fake-anthropic.js";
import type { StoredEvent } from "../core/run-log.js";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../main.js");
const TOKEN = "multicore-test-token-0123456789abcdef";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Forwards the invoice, then says so */
const forwardIt: FakeAnthropicOptions["answer"] = (params) =>
  answersIn(params) === 0 ? toolUse("tu_fwd", "mail.forward", { to: "buchhaltung@example.de" }) : textAnswer("Weitergeleitet.");

interface SlowModel {
  url: string;
  server: Server;
  asked: () => number;
  /** From now on requests wait for release() */
  hold: () => void;
  /** Requests waiting for release() */
  held: () => number;
  release: () => void;
}

/** The fake Anthropic API on a port of its own, each answer after `delayMs`: a run takes a while */
async function slowModel(delayMs: number, answer: FakeAnthropicOptions["answer"] = forwardIt): Promise<SlowModel> {
  let asked = 0;
  let waiting: Array<() => void> | null = null;
  const fake = new FakeAnthropic({ answer });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const messages = req.url?.startsWith("/v1/messages") === true;
      if (messages) asked++;
      const reply = (): void => {
        setTimeout(() => {
          const out = fake.handle(req.method ?? "GET", new URL(req.url ?? "/", "http://127.0.0.1"), Buffer.concat(chunks).toString("utf8"));
          res.writeHead(out.status, out.headers);
          res.end(out.body);
        }, delayMs);
      };
      if (messages && waiting) waiting.push(reply);
      else reply();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    server,
    asked: () => asked,
    hold: () => {
      waiting ??= [];
    },
    held: () => waiting?.length ?? 0,
    release: () => {
      const all = waiting ?? [];
      waiting = null;
      for (const reply of all) reply();
    },
  };
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

interface Core {
  child: ChildProcess;
  output: string[];
  exited: Promise<void>;
}

function startCore(env: NodeJS.ProcessEnv, cwd: string): Core {
  const child = spawn(process.execPath, [MAIN, "core"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const output: string[] = [];
  child.stdout?.on("data", (d: Buffer) => output.push(d.toString("utf8")));
  child.stderr?.on("data", (d: Buffer) => output.push(d.toString("utf8")));
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  return { child, output, exited };
}

function invoice(n: number) {
  return { id: `m-${n}`, folder: "INBOX", from: "lieferant@example.de", to: ["eingang@example.de"], subject: `Rechnung RE-${n}`, date: "2026-12-17T08:00:00.000Z", bodyText: "Rechnung", seen: false, attachments: [] };
}

test("Zwei Core-Prozesse teilen sich die Arbeit ohne Doppel, auch wenn einer mitten in Läufen stirbt", { timeout: 900_000 }, async (t) => {
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const dir = mkdtempSync(join(tmpdir(), "ergando-multicore-"));
  // An empty working folder: the daemon reads a .env from where it starts
  const cwd = mkdtempSync(join(tmpdir(), "ergando-multicore-cwd-"));
  const model = await slowModel(400);
  // The schedule's agent only takes note, at once
  const noting = await slowModel(0, () => textAnswer("Notiert."));
  const store = new MongoStateStore({ uri, dbName });
  await store.init();
  const { client, db } = store.connection();
  // The daemons serve the default tenant: what the test saves goes through its view of the database, as theirs does
  const registry = new MongoRegistry(client, scopedDb(db, DEFAULT_TENANT));
  await registry.init();
  const cores: Core[] = [];
  let sampling = true;
  let sampler: Promise<void> = Promise.resolve();
  try {
    assert.ok((await registry.saveProvider({ name: "stub", kind: "anthropic", base_url: model.url, api_key: "${env:STUB_KEY}" })).ok);
    assert.ok((await registry.saveSource({ name: "eingang", kind: "fake", params: { folder: "INBOX" } })).ok);
    assert.ok((await registry.saveProvider({ name: "notiz", kind: "anthropic", base_url: noting.url, api_key: "${env:STUB_KEY}" })).ok);
    const takt = { name: "takt", kind: "cron" as const, params: { schedule: "*/4 * * * * *", timezone: "UTC" } };
    assert.ok((await registry.saveSource(takt)).ok);
    const timed = await registry.saveAgent({
      name: "taktgeber",
      description: "Notiert den Takt",
      tools: ["notify.log"],
      model: { provider: "notiz", name: "claude-sonnet-5" },
      triggers: [{ id: "takt", source: "takt", task: "Den Takt notieren." }],
    });
    assert.ok(timed.ok, JSON.stringify(timed));
    const saved = await registry.saveAgent({
      name: "buchhaltung",
      description: "Leitet Rechnungen weiter",
      tools: ["mail.forward", "notify.log"],
      model: { provider: "stub", name: "claude-sonnet-5" },
      // Its own limit above the global one: ERGANDO_MAX_PARALLEL is the one that holds
      policy: { forward_recipients: ["buchhaltung@example.de"], max_parallel: 4 },
      triggers: [{ id: "rechnungen", source: "eingang", match: { unseen_only: false }, task: "Weiterleiten." }],
    });
    assert.ok(saved.ok, JSON.stringify(saved));
    const box = new FakeMailAdapter(join(dir, "mailbox", "eingang"));
    for (let i = 0; i < 16; i++) await box.seed(invoice(i));

    const env = (port: number): NodeJS.ProcessEnv => ({
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      MODE: "fake",
      MONGO_URI: uri,
      MONGO_DB: dbName,
      DATA_DIR: dir,
      HTTP_PORT: String(port),
      API_TOKEN: TOKEN,
      POLL_INTERVAL_MS: "1000",
      ERGANDO_MAX_PARALLEL: "2",
      FAKE_SEED_ON_START: "false",
      // No sandboxes: no runner named
      ERGANDO_MODE: "split",
      STUB_KEY: "sk-ant-test",
    });
    cores.push(startCore(env(await freePort()), cwd), startCore(env(await freePort()), cwd));

    // While they work: the runs whose lease holds, over both processes, never more than ERGANDO_MAX_PARALLEL; and who
    // held the lease of each source until the kill (one whose beats stood still for a minute loses it to
    // the other, which then collects it as well)
    let most = 0;
    let killing = false;
    const leaseOwners = new Map<string, Set<string>>([
      ["eingang", new Set()],
      ["takt", new Set()],
    ]);
    sampler = (async () => {
      while (sampling) {
        const live = await db.collection("runs").countDocuments({ status: "running", lease_until: { $gte: new Date().toISOString() } });
        most = Math.max(most, live);
        if (!killing) {
          for (const l of await db.collection<{ _id: string; owner: string }>("leases").find({ _id: { $in: ["source:eingang", "source:takt"] } }).toArray()) {
            leaseOwners.get(l._id.slice("source:".length))?.add(l.owner);
          }
        }
        await sleep(40);
      }
    })();

    // Both are alive in the registry, one holds the source
    // Generous deadlines: each returns as soon as its condition holds, and the whole suite at once makes runs slow
    const until = async (what: string, cond: () => Promise<boolean>, ms = 300_000): Promise<void> => {
      const end = Date.now() + ms;
      while (!(await cond())) {
        if (Date.now() > end) {
          // What the database says, for the reader of a failure
          const runs = await db.collection<{ status: string; owner?: string; lease_until?: string }>("runs").find({}, { projection: { status: 1, owner: 1, lease_until: 1 } }).toArray();
          const state = runs.map((r) => `${r.status}@${(r.owner ?? "-").split(":")[0]}${r.status === "running" ? `<${r.lease_until ?? "-"}` : ""}`).join(" ");
          const leases = JSON.stringify(await db.collection("leases").find({}).toArray());
          throw new Error(`Zeit abgelaufen: ${what}\nruns: ${state}\nleases: ${leases}\n${cores.map((c, i) => `--- core ${i} (${c.child.pid})\n${c.output.join("").slice(-3_000)}`).join("\n")}`);
        }
        await sleep(100);
      }
    };
    await until("zwei Core-Prozesse leben", async () => (await db.collection("cores").countDocuments({})) === 2);
    await until("eine Lease der Quelle", async () => (await db.collection("leases").countDocuments({ _id: "source:eingang" as never })) === 1);
    // Mid-run: a process with an invoice under way dies. The model holds its answers first, until every run under way
    // waits for one: none of them ends between the look and the kill
    model.hold();
    let holder = "";
    await until("Läufe unterwegs, jeder wartet auf das Modell", async () => {
      const running = await db.collection<{ owner?: string }>("runs").find({ status: "running", agent: "buchhaltung" }, { projection: { owner: 1 } }).toArray();
      holder = running[0]?.owner ?? "";
      return running.length >= 1 && model.held() >= running.length;
    });
    const victim = cores.find((c) => holder.startsWith(`${c.child.pid}:`));
    assert.ok(victim, `the owner ${holder} is one of the two`);
    const survivor = cores.find((c) => c !== victim)!;
    killing = true;
    victim.child.kill("SIGKILL");
    await victim.exited;
    model.release();
    const heldSource = (await db.collection<{ _id: string; owner: string }>("leases").findOne({ _id: "source:eingang" }))?.owner === holder;
    // Its leases would run out within a minute: moved into the past instead
    const past = new Date(Date.now() - 1_000);
    const killedAt = new Date();
    const killedRuns = await db.collection("runs").countDocuments({ status: "running", owner: holder });
    assert.ok(killedRuns >= 1, "the process died with a run under way");
    await db.collection("runs").updateMany({ status: "running", owner: holder }, { $set: { lease_until: past.toISOString() } });
    await db.collection("leases").updateMany({ owner: holder }, { $set: { until: past } });
    await db.collection("cores").updateOne({ _id: holder as never }, { $set: { beat_at: new Date(Date.now() - 3_600_000) } });
    // Mail that comes after: the survivor collects it
    for (let i = 16; i < 20; i++) await box.seed(invoice(i));
    let survivorOwner = "";
    await until("der Überlebende hält beide Quellen", async () => {
      const leases = await db.collection<{ _id: string; owner: string }>("leases").find({ _id: { $in: ["source:eingang", "source:takt"] } }).toArray();
      survivorOwner = leases.find((l) => l._id === "source:eingang")?.owner ?? "";
      return leases.length === 2 && leases.every((l) => l.owner !== holder && l.owner.startsWith(`${survivor.child.pid}:`));
    });
    // The schedule goes on in the survivor: a due time after the kill becomes an item
    const scheduled = async (): Promise<string[]> =>
      (await db.collection<{ item: string | null }>("inbox").find({ source: "takt" }, { projection: { item: 1 } }).toArray()).map(
        (d) => (JSON.parse(d.item ?? "{}") as { payload?: { meta?: { scheduled_for?: string } } }).payload?.meta?.scheduled_for ?? "",
      );
    await until("zwei Takte nach dem Tod", async () => (await scheduled()).filter((at) => at > killedAt.toISOString()).length >= 2);
    // Switched off, so that the runs come to an end; the survivor's next pass builds it anew without collecting it
    const offAt = new Date();
    assert.ok((await registry.saveSource({ ...takt, enabled: false })).ok);
    await until("der Zeitplan ist aus", async () => (await db.collection("live").countDocuments({ type: "sources:refresh", origin: survivorOwner, at: { $gt: offAt }, "data.added": "takt" })) > 0);
    await until("alle Läufe beendet", async () => {
      const runs = await db.collection("runs").find({}, { projection: { status: 1, agent: 1 } }).toArray();
      const due = (await scheduled()).length;
      return (
        runs.filter((r) => r.agent === "buchhaltung").length === 20 &&
        runs.filter((r) => r.agent === "taktgeber").length === due &&
        runs.every((r) => ["succeeded", "failed", "cancelled"].includes(r.status as string))
      );
    });
    sampling = false;
    await sampler;

    // One run per mail, every one ended; the ones the dead process had were taken over by the other
    const all = await store.listRuns(500);
    const runs = all.filter((r) => r.agent === "buchhaltung");
    assert.equal(runs.length, 20);
    assert.equal(new Set(runs.map((r) => r.item_id)).size, 20, "one run per mail");
    const resumed = await db.collection("runs").countDocuments({ resumes: { $gte: 1 } });
    assert.ok(resumed >= 1, `${resumed} taken over of ${killedRuns} under way at the kill`);
    // Only a run taken over may end otherwise than plainly (an effect whose end its process did not live to see)
    const takenOver = await db.collection("runs").countDocuments({ agent: "buchhaltung", resumes: { $gte: 1 } });
    // Every run asked the model (the demo rules never stood in)
    assert.ok(model.asked() >= 20, `${model.asked()} model requests`);
    // Every mail forwarded at most once, and exactly once for every run that succeeded plainly
    const sentDir = join(dir, "mailbox", "eingang", "_sent_buchhaltung");
    const sent = readdirSync(sentDir, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".json"))
      .map((f) => (JSON.parse(readFileSync(join(sentDir, f), "utf8")) as { id: string }).id.replace(/^fwd-(.*)-\d+$/, "$1"));
    const perMail = new Map<string, number>();
    for (const id of sent) perMail.set(id, (perMail.get(id) ?? 0) + 1);
    assert.ok([...perMail.values()].every((n) => n === 1), `never twice: ${JSON.stringify([...perMail])}`);
    const plain = runs.filter((r) => r.status === "succeeded" && r.outcome === null);
    const otherwise = runs.filter((r) => !plain.includes(r)).map((r) => `${r.run_id} ${r.status}/${r.outcome ?? "-"}`);
    assert.ok(plain.length >= 20 - takenOver, `${plain.length} plainly succeeded, ${takenOver} taken over (${killedRuns} under way at the kill); the others: ${otherwise.join(", ")}`);
    for (const r of plain) {
      const events = await store.eventsByRun(r.run_id);
      const forwarded = events.some((e: StoredEvent) => e.type === "tool.result" && (e.data as { name?: string; ok?: boolean }).name === "mail.forward" && (e.data as { ok?: boolean }).ok);
      assert.ok(forwarded, `run ${r.run_id} forwarded`);
    }
    assert.ok(sent.length >= plain.length && sent.length <= 20, `${sent.length} forwards`);
    // The schedule: each due time one item and one run that ended well, before the kill and after it in the survivor;
    // its position is the last due time handed out, never moved back by a slower process
    const times = await scheduled();
    assert.ok(times.length >= 2, `${times.length} due times`);
    assert.equal(new Set(times).size, times.length, "each due time once");
    const timedRuns = all.filter((r) => r.agent === "taktgeber");
    assert.equal(timedRuns.length, times.length, "one run per due time");
    assert.equal(new Set(timedRuns.map((r) => r.item_id)).size, timedRuns.length);
    assert.ok(timedRuns.every((r) => r.status === "succeeded"), JSON.stringify(timedRuns.map((r) => r.status)));
    const position = await db.collection<{ _id: string; value: string }>("cursors").findOne({ _id: { $regex: "^cron:takt" } as never });
    assert.equal(position?.value, times.sort().at(-1), "the position is the last due time");
    // Which process collected which source, as the global stream says: before the kill one process for each, after it
    // the survivor alone
    const passes = await db
      .collection<{ origin: string; at: Date; data: { sources?: string[] } }>("live")
      .find({ type: "poll:end", "data.sources.0": { $exists: true } })
      .toArray();
    for (const name of ["eingang", "takt"]) {
      const by = (from: Date, to: Date) => new Set(passes.filter((p) => p.at >= from && p.at < to && p.data.sources!.includes(name)).map((p) => p.origin));
      const before = by(new Date(0), killedAt);
      const after = by(killedAt, new Date(8.64e15));
      // Before the kill only by a process that held its lease then: one, unless a process stood still past its lease
      const held = leaseOwners.get(name)!;
      assert.ok(
        [...before].every((o) => held.has(o)),
        `${name} collected before the kill only by a holder of its lease: ${[...before].join(", ")} (held by ${[...held].join(", ")})`,
      );
      assert.deepEqual([...after], [survivorOwner], `${name} collected by the survivor alone after the kill`);
    }
    // The limit over both processes
    assert.ok(most <= 2, `at most two runs at once over both processes (${most})`);
    // The survivor goes on alone
    assert.equal(survivor.child.exitCode, null, "the survivor still runs");
    const byCore = new Map<string, number>();
    for (const r of await db.collection<{ owner?: string }>("runs").find({}, { projection: { owner: 1 } }).toArray()) {
      const pid = (r.owner ?? "").split(":")[0] ?? "";
      byCore.set(pid, (byCore.get(pid) ?? 0) + 1);
    }
    t.diagnostic(`killed ${victim.child.pid} with ${killedRuns} run(s) under way${heldSource ? " and the source" : ""}; ${model.asked()} model requests; ${resumed} taken over; at most ${most} at once; ${sent.length} forwards; ${plain.length} plainly succeeded; ${times.length} due times; last owner per run ${JSON.stringify([...byCore])}; ends ${JSON.stringify(runs.map((r) => `${r.status}/${r.outcome ?? "-"}`).reduce<Record<string, number>>((acc, k) => ({ ...acc, [k]: (acc[k] ?? 0) + 1 }), {}))}`);
    if (process.env.MULTICORE_LOGS) for (const [i, c] of cores.entries()) t.diagnostic(`core ${i} (${c.child.pid}):\n${c.output.join("")}`);
  } finally {
    sampling = false;
    await sampler.catch(() => undefined);
    for (const c of cores) {
      if (c.child.exitCode === null && c.child.signalCode === null) c.child.kill("SIGTERM");
    }
    await Promise.race([Promise.all(cores.map((c) => c.exited)), sleep(20_000)]);
    for (const c of cores) if (c.child.exitCode === null && c.child.signalCode === null) c.child.kill("SIGKILL");
    await store.close();
    await new Promise<void>((r) => model.server.close(() => r()));
    await new Promise<void>((r) => noting.server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
