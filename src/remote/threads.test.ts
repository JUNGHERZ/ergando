// One thread of a run in the terminal: `ergando watch <run>
// --thread t1` follows only that thread's rows (the run's stream with the
// thread), and `ergando runs events <run> --thread t1` lists them; --thread
// without a run is a usage error, an unknown thread the server's.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import type { ActivityRow, NewEvent } from "../core/run-log.js";
import { dispatch } from "./dispatch.js";

interface Call {
  code: number;
  out: string;
  err: string;
}

/** Runs the CLI in this process against the server, as `ergando <argv>` */
function cliFor(url: string, home: string) {
  return async (argv: string[]): Promise<Call> => {
    let out = "";
    let err = "";
    const refuse = async (): Promise<never> => {
      throw new Error("unerwartete Frage");
    };
    const code = await dispatch({
      argv,
      env: { ERGANDO_URL: url, ERGANDO_TOKEN: TOKEN },
      stdout: {
        write: (s: string) => {
          out += s;
          return true;
        },
        isTTY: false,
        columns: 120,
      },
      stderr: {
        write: (s: string) => {
          err += s;
          return true;
        },
      },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      cwd: home,
      home,
      prompts: { confirm: refuse, secret: refuse, text: refuse },
      signal: new AbortController().signal,
    });
    return { code, out, err };
  };
}

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port : 0}`;
}

/** A thread that begins, notes a line of its own and ends */
function thread(id: string, call: string, note: string): NewEvent[] {
  const now = new Date().toISOString();
  return [
    { type: "tool.call", data: { id: call, name: "agent.delegate", args: { task: note }, origin: "model" } },
    {
      type: "thread.started",
      thread_id: id,
      data: { thread: id, call_id: call, title: `Teil ${id}`, tools: ["notify.log"], policy: { forward_recipients: [], allowed_paths: [], max_turns: 10, network: "none" }, provider: "", request: { model: "test", system: "…", tools: [], maxTokens: 1000, effort: "medium" } },
      thread: { id, set: { id, call_id: call, title: `Teil ${id}`, agent: null, mode: "inline", status: "running", turns: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, cost_usd: 0, started_at: now, ended_at: null } },
    },
    { type: "tool.call", thread_id: id, data: { id: `${call}-x`, name: "notify.log", args: { message: note }, origin: "model" } },
    { type: "tool.result", thread_id: id, data: { id: `${call}-x`, name: "notify.log", args: { message: note }, ok: true, summary: note, origin: "model" } },
    {
      type: "thread.ended",
      thread_id: id,
      data: { thread: id, call_id: call, status: "succeeded", text: "Fertig.", turns: 1, tokens_in: 10, tokens_out: 2, cache_read: 0, cache_write: 0, cost_usd: 0 },
      thread: { id, set: { status: "succeeded", ended_at: now } },
    },
  ];
}

test("watch <lauf> --thread t1: nur die Zeilen des Threads bis zum Ende des Laufs, wie runs events --thread t1", () =>
  withServer(async (rt, app) => {
    const url = await listen(app);
    const home = mkdtempSync(join(tmpdir(), "ergando-cli-threads-"));
    try {
      const cli = cliFor(url, home);
      await seedRun(rt.store, {
        runId: "cli-threads",
        skill: "koordinator/alles",
        agent: "koordinator",
        itemId: "cli-threads-item",
        mode: "agent",
        events: [{ type: "run.input", data: { content: "Teile auf." } }, ...thread("t1", "d1", "Notiz aus t1"), ...thread("t2", "d2", "Notiz aus t2")],
      });

      // The rows of t1 as runs.events lists them: the generic command takes the thread
      const listed = await cli(["runs", "events", "cli-threads", "--thread", "t1", "--json"]);
      assert.equal(listed.code, 0, listed.err);
      const rows = (JSON.parse(listed.out) as { events: ActivityRow[] }).events;
      assert.ok(rows.length >= 3 && rows.every((r) => r.thread_id === "t1"), listed.out);

      // watch --thread: the run, the rows of t1 only, the end
      const watched = await cli(["watch", "cli-threads", "--thread", "t1", "--json"]);
      assert.equal(watched.code, 0, watched.err);
      const events = watched.out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; data: { rows?: ActivityRow[]; status?: string } });
      assert.equal(events[0]?.type, "run");
      assert.equal(events.at(-1)?.type, "end");
      assert.equal(events.at(-1)?.data.status, "succeeded");
      const streamed = events.flatMap((e) => (e.type === "activity" ? (e.data.rows ?? []) : []));
      assert.deepEqual(
        streamed.map((r) => r.detail),
        rows.map((r) => r.detail),
        "dieselben Zeilen wie runs events --thread t1",
      );
      assert.ok(!watched.out.includes("Notiz aus t2"), "keine Zeile von t2");

      // For people, with --thread=t2: the thread named, its rows, none of t1
      const human = await cli(["watch", "cli-threads", "--thread=t2", "--lang", "de"]);
      assert.equal(human.code, 0, human.err);
      assert.match(human.out, /Thread t2 von Lauf cli-threads verfolgen/);
      assert.match(human.out, /Notiz aus t2/);
      assert.doesNotMatch(human.out, /Notiz aus t1/);
      // Without --thread the whole run, as before
      const whole = await cli(["watch", "cli-threads", "--json"]);
      assert.match(whole.out, /Notiz aus t1/);
      assert.match(whole.out, /Notiz aus t2/);

      // --thread needs a run and a value; an unknown thread is the server's 400
      const lone = await cli(["watch", "--thread", "t1", "--lang", "de"]);
      assert.equal(lone.code, 2);
      assert.match(lone.err, /--thread gehört zu einem Lauf/);
      const empty = await cli(["watch", "cli-threads", "--thread"]);
      assert.equal(empty.code, 2, empty.err);
      const other = await cli(["watch", "cli-threads", "--other", "x"]);
      assert.equal(other.code, 2, "andere Schalter bleiben unbekannt");
      const bad = await cli(["watch", "cli-threads", "--thread", "haupt"]);
      assert.equal(bad.code, 1, bad.err);
      assert.match(bad.err, /400, invalid_input/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }));
