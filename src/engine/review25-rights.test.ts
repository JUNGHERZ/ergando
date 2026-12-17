// The runner's threads refresh the run's rights at once, and their reads of
// the agent may end out of order. An older read never replaces a newer one,
// so a right taken away holds at the next step of every thread, also of one
// whose own read began before it went.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner, type Rights } from "./runner.js";
import { jobFromAgent } from "./jobs.js";
import { delegateTargets, rightsOf } from "./runtime.js";
import { DELEGATE_TOOL } from "./threads.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerNotifyTools } from "../tools/notify.js";
import { registerAgentTools } from "../tools/agent.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { makeTestRegistry } from "../testing/registry.js";
import type { MailMessage } from "../core/types.js";
import type { ToolResultData } from "../core/run-log.js";

function toolTurn(calls: Array<{ id: string; tool: string; args: Record<string, unknown> }>): ModelTurn {
  return {
    stopReason: "tool_use",
    text: "",
    toolCalls: calls.map((c) => ({ id: c.id, name: c.tool, args: c.args })),
    content: calls.map((c) => ({ type: "tool_use", id: c.id, name: c.tool.replace(/\./g, "__"), input: c.args })),
    usage: { in: 10, out: 5 },
  };
}
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });

/** The task a thread's model reads first */
const taskOf = (opts: ModelCallOptions): string => {
  const c = opts.messages[0]?.content;
  return typeof c === "string" ? c : JSON.stringify(c);
};

test("when two threads read the rights at once, an older read never replaces a newer one; a right taken away holds also in the thread whose read began before", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-rights-"));
  const testRegistry = await makeTestRegistry();
  try {
    const mail = new FakeMailAdapter(join(dir, "mailbox"));
    const msg: MailMessage = { id: "m-rights", folder: "INBOX", from: "lieferant@example.de", to: ["eingang@example.de"], subject: "Rechnung RE-78", date: "2026-12-16T08:00:00.000Z", bodyText: "Rechnung", seen: false, attachments: [] };
    await mail.seed(msg);
    const tools = new ToolRegistry();
    registerMailTools(tools);
    registerNotifyTools(tools);
    registerAgentTools(tools);
    const job = jobFromAgent({
      name: "koordinator",
      description: "Verteilt Arbeit",
      tools: [DELEGATE_TOOL, "mail.forward", "notify.log"],
      policy: { forward_recipients: ["buchhaltung@example.de", "chef@example.de"], max_threads: 2 },
      triggers: [{ id: "rechnungen", source: "eingang", match: {}, task: "Teile die Arbeit auf." }],
    });

    // The agent as it is now; the test takes chef@ away while thread A's read of it is under way
    let now: Rights = rightsOf(job.effective.tools, job.effective.policy, undefined);
    let phase: "start" | "a_reads" | "after" = "start";
    let finishA: () => void = () => {};
    let bInside: () => void = () => {};
    const bIsInside = new Promise<void>((resolve) => (bInside = resolve));
    let goB: () => void = () => {};
    const bMayGo = new Promise<void>((resolve) => (goB = resolve));
    const currentRights = async (): Promise<Rights> => {
      if (phase !== "a_reads") return now;
      // Thread A's read before its forward: it reads the agent before the right goes, and comes back late
      phase = "after";
      const seen = now;
      now = { ...now, forward_recipients: now.forward_recipients.filter((r) => r !== "chef@example.de") };
      const late = new Promise<Rights>((resolve) => (finishA = () => resolve(seen)));
      goB();
      return late;
    };
    const callModel = async (opts: ModelCallOptions): Promise<ModelTurn> => {
      const turn = opts.messages.filter((m) => m.role === "assistant").length;
      if (!opts.system.includes("# TEILAUFTRAG")) {
        if (turn > 0) return endTurn("Ergebnis: fertig.");
        return toolTurn([
          { id: "d_a", tool: DELEGATE_TOOL, args: { task: "Leite die Rechnung an chef@example.de weiter.", instruction: "Du leitest weiter." } },
          { id: "d_b", tool: DELEGATE_TOOL, args: { task: "Notiere den Eingang.", instruction: "Du notierst." } },
        ]);
      }
      if (taskOf(opts).includes("weiter")) {
        if (turn > 0) return endTurn("Erledigt.");
        // A asks to forward once B waits in its model call: the next read of the rights is A's
        await bIsInside;
        phase = "a_reads";
        return toolTurn([{ id: "w_chef", tool: "mail.forward", args: { to: "chef@example.de" } }]);
      }
      if (turn === 0) {
        bInside();
        await bMayGo;
        // B's reads of the rights begin after the right went: it notes something and asks its model again
        return toolTurn([{ id: "n_b", tool: "notify.log", args: { message: "Eingang notiert" } }]);
      }
      // By now B's newer reads are in force: A's older read comes back
      finishA();
      return endTurn("Notiert.");
    };
    const runner = new Runner(
      { mail, store: testRegistry.store, ablageRoot: join(dir, "ablage"), model: "test-model", log: () => {}, delegateTarget: delegateTargets(testRegistry.registry), callModel, currentRights },
      tools,
    );

    const res = await runner.processMail(job, msg);

    assert.equal(phase, "after", "A's read came back late");
    const events = await testRegistry.store.eventsByRun(res.runId ?? "");
    const results = new Map(events.filter((e) => e.type === "tool.result").map((e) => [(e.data as ToolResultData).id, e.data as ToolResultData]));
    assert.equal(results.get("n_b")?.ok, true);
    assert.equal(results.get("w_chef")?.ok, false, "the older read did not give the recipient back");
    assert.equal(results.get("w_chef")?.policy, true);
    const sent = join(dir, "mailbox", "_sent_chef");
    assert.equal(existsSync(sent) ? readdirSync(sent).filter((f) => f.endsWith(".json")).length : 0, 0, "nothing went to chef@");
  } finally {
    await testRegistry.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
