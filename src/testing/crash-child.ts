// A worker process for the crash matrix: it works one run —
// a stub model forwards the mail, moves it, and is done — and kills itself
// with SIGKILL at the point it is told: right after taking the run, after the
// forward went out, after its result was written, inside the model call,
// inside the transaction of the forward's result, or after a random time.
// Started again without a point, it resumes the run where the first one died.
// Forwards land as files in the fake mailbox: they are the SMTP journal.
//
// Environment: CRASH_MONGO_URI, CRASH_DB, CRASH_DIR, CRASH_RUN, CRASH_AGENT
// (the agent as JSON), CRASH_AT (after_claim | after_send | after_result |
// in_llm | in_txn | after_wake | after_answer | random:<ms> | empty, and for threads
// thread_in_llm | thread_after_send | thread_after_result | thread_answered |
// thread_ended), CRASH_DELAY (ms per model call), CRASH_WAIT (1: the model
// sleeps an hour between forward and move; a run that went to sleep ends the
// process normally), CRASH_THREADS (1: the model hands the forward to a thread
// with agent.delegate and moves the mail itself), CRASH_ASK (1: the model asks
// a human between forward and move, and moves only when it read the answer
// exactly once), CRASH_BATCH (the URL of a fake Anthropic API: the agent's
// turns go through batches of the provider "stapel"; the process works the
// run, collects and polls until the run ended, and dies at batch_submitted,
// batch_recorded or batch_result).

import { join } from "node:path";
import { MongoStateStore } from "../core/store-mongo.js";
import { InboxStore } from "../core/inbox.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerWaitTools } from "../tools/wait.js";
import { registerAgentTools } from "../tools/agent.js";
import { registerHumanTools } from "../tools/human.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { Runner } from "../engine/runner.js";
import { jobFromAgent } from "../engine/jobs.js";
import { BatchService } from "../engine/batches.js";
import { ModelRouter } from "../model/router.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import type { Provider } from "../registry/schema.js";

const env = process.env;
const point = env.CRASH_AT ?? "";
const delay = Number(env.CRASH_DELAY ?? "0");
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable");
};

if (point.startsWith("random:")) setTimeout(die, Number(point.slice("random:".length)));

/** Armed once the forward has gone out: the next transaction (its result) is where the process dies */
let armed = false;
const store = new MongoStateStore({
  uri: env.CRASH_MONGO_URI ?? "",
  dbName: env.CRASH_DB ?? "",
  probe: () => {
    if (point === "in_txn" && armed) die();
  },
});
await store.init();
const db = store.connection().db;
const inbox = new InboxStore(db);
await inbox.init();
const mail = new FakeMailAdapter(join(env.CRASH_DIR ?? "", "mailbox"));
const tools = new ToolRegistry();
registerMailTools(tools);
registerNotifyTools(tools);
registerWaitTools(tools);
registerAgentTools(tools);
registerHumanTools(tools);
const job = jobFromAgent(JSON.parse(env.CRASH_AGENT ?? "{}"));

function toolTurn(id: string, tool: string, args: Record<string, unknown>): ModelTurn {
  return {
    stopReason: "tool_use",
    text: "",
    toolCalls: [{ id, name: tool, args }],
    content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input: args }],
    usage: { in: 10, out: 5 },
  };
}

const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

/** The stub model answers by how far the conversation got, so a resumed run goes on where it stood */
const sleeps = env.CRASH_WAIT === "1";
const threads = env.CRASH_THREADS === "1";
const asks = env.CRASH_ASK === "1";
const model = async (opts: ModelCallOptions): Promise<ModelTurn> => {
  const turns = opts.messages.filter((m) => m.role === "assistant").length;
  if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  // With a thread: the coordinator delegates the forward, then moves the mail; the thread forwards
  if (threads) {
    if (opts.system.includes("# TEILAUFTRAG")) {
      if (point === "thread_in_llm" && turns === 1) die();
      if (turns === 0) return toolTurn("th_fwd", "mail.forward", { to: "buchhaltung@example.de" });
      return endTurn("Weitergeleitet an die Buchhaltung.");
    }
    if (turns === 0) return toolTurn("tu_del", "agent.delegate", { task: "Leite die Rechnung an die Buchhaltung weiter.", title: "Weiterleiten", tools: ["mail.forward"] });
    if (turns === 1) return toolTurn("tu_mv", "mail.move", { folder: "Archiv" });
    return endTurn("Ergebnis: weitergeleitet und abgelegt.");
  }
  if (point === "in_llm" && turns === 1) die();
  if (turns === 0) return toolTurn("tu_fwd", "mail.forward", { to: "buchhaltung@example.de" });
  // With a sleep: an hour between the forward and the move
  if (sleeps && turns === 1) return toolTurn("tu_wait", "wait.timer", { after: "60m", note: "Dann ablegen." });
  // With a question: which folder; the answer must reach the model exactly once
  if (asks && turns === 1) return toolTurn("tu_ask", "human.ask", { question: "In welchen Ordner?", choices: ["Archiv", "Ablage"], deadline: "1d" });
  if (asks && turns === 2) {
    const seen = JSON.stringify(opts.messages).split("Gewählt: Archiv").length - 1;
    if (seen !== 1) return { stopReason: "end_turn", text: `Ergebnis: Antwort ${seen}-mal gelesen.`, toolCalls: [], content: [{ type: "text", text: `Ergebnis: Antwort ${seen}-mal gelesen.` }], usage: { in: 10, out: 5 } };
  }
  if (turns === (sleeps || asks ? 2 : 1)) return toolTurn("tu_mv", "mail.move", { folder: "Archiv" });
  return { stopReason: "end_turn", text: "Ergebnis: weitergeleitet und abgelegt.", toolCalls: [], content: [{ type: "text", text: "Ergebnis: weitergeleitet und abgelegt." }], usage: { in: 10, out: 5 } };
};

// Batches: the provider "stapel" is the fake API of the parent process
const batchUrl = env.CRASH_BATCH ?? "";
const stapel: Provider = { name: "stapel", kind: "anthropic", base_url: batchUrl, api_key: "${env:STAPEL_KEY}", batch: true };
const models = batchUrl
  ? new ModelRouter({
      registry: { listProviders: async () => [{ name: stapel.name, spec: stapel }] } as never,
      env: { apiKey: "", baseUrl: "https://api.anthropic.com" },
      environment: { STAPEL_KEY: "sk-ant-crash" },
    })
  : undefined;
await models?.refresh();
const batches = models
  ? new BatchService({
      store,
      client: (provider) => models.batchClient(provider),
      owner: `child-${process.pid}`,
      log: () => {},
      collectMs: 0,
      firstPollMs: 0,
      strandedMs: 0,
      probe: (at) => {
        if (at === point) die();
      },
    })
  : undefined;

const runner = new Runner(
  {
    mail,
    store,
    ablageRoot: join(env.CRASH_DIR ?? "", "ablage"),
    model: "stub",
    ...(models ? { resolveModel: (m) => models.resolve(m, "claude-sonnet-5") } : { callModel: model }),
    owner: `child-${process.pid}`,
    log: () => {},
    probe: (at, detail) => {
      // A batch's answer read, the turn not written yet
      if (at === "batch_result" && point === "batch_result") die();
      if (at === "after_claim" && point === "after_claim") die();
      if (at === "after_tool" && detail.tool === "mail.forward") {
        if (point === "after_send" || (point === "thread_after_send" && detail.thread)) die();
        armed = true;
      }
      if (at === "after_result" && detail.tool === "mail.forward" && (point === "after_result" || (point === "thread_after_result" && detail.thread))) die();
      if (at === "after_wake" && point === "after_wake") die();
      // A thread's final answer written, its end not yet; its end written, the coordinator's result not yet
      if ((at === "thread_answered" || at === "thread_ended") && point === at) die();
      if (at === "after_answer" && point === "after_answer") die();
    },
  },
  tools,
);

const runId = env.CRASH_RUN ?? "";
const run = await store.getRun(runId);
if (!run) throw new Error(`run ${runId} missing`);
const item = await inbox.get(run.item_id);
if (!item) throw new Error(`item ${run.item_id} missing`);
if (batches) {
  // Without hurry: the run, the collector and the poller in turn, until the run ended
  for (let round = 0; round < 40; round++) {
    const now = await store.getRun(runId);
    if (!now || ["succeeded", "failed", "cancelled"].includes(now.status)) break;
    if (now.status === "queued") await runner.runQueued(now, job, item);
    else if (now.status === "running") await runner.resumeRun(now, job, item);
    else await batches.tick();
  }
} else if (run.status === "queued") await runner.runQueued(run, job, item);
else if (run.status === "running") await runner.resumeRun(run, job, item);
await store.close();
process.exit(0);
