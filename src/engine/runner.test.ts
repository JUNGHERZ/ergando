// Tests for runner & loop: idempotency per agent, fast-path fallback,
// allowed_paths in the fast path, matching, the restriction flag and webhook
// trigger processing — all offline against FakeMailAdapter + test registry
// (demo heuristic, no network calls).

import { strict as assert } from "node:assert";
import { pollFrom, testInbox } from "../testing/inbox.js";
import test from "node:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner, boundedArgs, type RunnerDeps } from "./runner.js";
import { runTriggersOnce } from "./loop.js";
import { jobFromAgent, type Job } from "./jobs.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerNotifyTools } from "../tools/notify.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import type { StateStore } from "../core/store.js";
import { activityOf } from "../core/run-log.js";
import type { MailMessage } from "../core/types.js";
import type { ModelCaller } from "../model/types.js";
import type { Registry } from "../registry/store.js";
import { makeTestRegistry } from "../testing/registry.js";
import { WebhookTrigger } from "../triggers/webhook.js";
import type { TriggerRegistry } from "../triggers/index.js";
import type { IncomingItem } from "../triggers/types.js";

const SOURCE = "test-postfach";
const TOOLS = ["storage.save_attachments", "mail.forward", "mail.move", "mail.mark_seen", "notify.escalate", "notify.log"];

/** An agent with one trigger on SOURCE; `trigger` and `agent` override parts of it. */
function agentSpec(trigger: Record<string, unknown> = {}, agent: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "test-agent",
    description: "Test",
    tools: TOOLS,
    policy: { forward_recipients: ["buchhaltung@example.de"], allowed_paths: ["rechnungen", "lieferscheine"] },
    ...agent,
    triggers: [
      { id: "test", source: SOURCE, match: { subject_contains: ["rechnung"] }, task: "## Auftrag\nTest.", ...trigger },
    ],
  };
}

function makeJob(trigger: Record<string, unknown> = {}, agent: Record<string, unknown> = {}, version = 1): Job {
  return jobFromAgent(agentSpec(trigger, agent), undefined, version);
}

function makeMail(partial: Partial<MailMessage> = {}): MailMessage {
  return {
    id: "m-1",
    folder: "INBOX",
    from: "rechnungen@example.de",
    to: ["postfach@example.de"],
    subject: "Rechnung RE-1 über 10 EUR",
    date: new Date().toISOString(),
    bodyText: "Bitte bezahlen.",
    seen: false,
    attachments: [
      { filename: "RE-1.pdf", contentType: "application/pdf", size: 5, content: Buffer.from("pdf").toString("base64") },
    ],
    ...partial,
  };
}

/** A mail as an item of a source. */
function itemOf(msg: MailMessage, source = SOURCE): IncomingItem {
  return {
    source,
    kind: "email",
    id: msg.id,
    mailId: msg.id,
    folder: msg.folder,
    payload: {
      from: msg.from,
      to: msg.to,
      subject: msg.subject,
      date: msg.date,
      bodyText: msg.bodyText,
      seen: msg.seen,
      attachments: msg.attachments,
      meta: {},
    },
  };
}

/** A trigger registry that only hands out the given items. */
function stubTriggers(collect: () => Promise<IncomingItem[]>, mail: FakeMailAdapter): TriggerRegistry {
  return {
    sources: [],
    hasWebhook: () => true,
      webhookSignalKey: () => undefined,
    describe: () => [],
    collectAll: collect,
    pollAll: pollFrom(collect),
    backfill: async () => {},
    fetches: async () => new Map(),
    mark: async () => null,
    test: async () => ({ ok: false, enabled: false, ms: 0, steps: [] }),
    enqueueManual: async () => {
      throw new Error("no manual sources here");
    },
    inboundTargets: () => [],
    mailverseSource: () => null,
    refresh: async () => ({ added: [], removed: [], errors: [] }),
    resolveMail: () => mail,
    primaryMail: () => mail,
    disposeAll: async () => {},
  };
}

interface TestCtx {
  runner: Runner;
  store: StateStore;
  registry: Registry;
  mail: FakeMailAdapter;
  tools: ToolRegistry;
  ablageRoot: string;
  dir: string;
  deps: RunnerDeps;
  webhook: WebhookTrigger;
  /** Close the store and remove the temp directory */
  cleanup(): Promise<void>;
}

async function makeEnv(dirName = "ergando-runner-"): Promise<TestCtx> {
  const dir = mkdtempSync(join(tmpdir(), dirName));
  const t = await makeTestRegistry();
  const store = t.store;
  const mail = new FakeMailAdapter(join(dir, "mailbox"));
  const ablageRoot = join(dir, "ablage");
  const tools = new ToolRegistry();
  registerMailTools(tools);
  registerStorageTools(tools, ablageRoot);
  registerNotifyTools(tools);
  const deps: RunnerDeps = { mail, store, ablageRoot, model: "test-model", log: () => {} };
  const webhook = new WebhookTrigger(store);
  const cleanup = async (): Promise<void> => {
    await t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  };
  return { runner: new Runner(deps, tools), store, registry: t.registry, mail, tools, ablageRoot, dir, deps, webhook, cleanup };
}

test("Idempotenz: zweiter Lauf überspringt dieselbe Mail", async () => {
  const ctx = await makeEnv();
  try {
    const job = makeJob();
    const msg = makeMail();
    await ctx.mail.seed(msg);
    const first = await ctx.runner.processMail(job, msg);
    assert.equal(first.status, "ok");
    const second = await ctx.runner.processMail(job, msg);
    assert.equal(second.status, "skipped");
    assert.equal(second.events.length, 0);
    assert.equal((await ctx.store.stats()).processed, 1);
  } finally {
    await ctx.cleanup();
  }
});

test("Idempotenz je Agent: ein zweiter Trigger desselben Agenten nimmt das Item nicht noch einmal", async () => {
  const ctx = await makeEnv();
  try {
    const spec = agentSpec();
    (spec.triggers as Record<string, unknown>[]).push({ id: "zweiter", source: SOURCE, match: { from_contains: ["@example.de"] } });
    const first = jobFromAgent(spec, "test");
    const second = jobFromAgent(spec, "zweiter");
    const msg = makeMail();
    await ctx.mail.seed(msg);
    assert.equal((await ctx.runner.processMail(first, msg)).status, "ok");
    assert.equal((await ctx.runner.processMail(second, msg)).status, "skipped");
    // Another agent may still take it.
    const other = makeJob({}, { name: "anderer-agent" });
    assert.equal((await ctx.runner.processMail(other, msg)).status, "ok");
  } finally {
    await ctx.cleanup();
  }
});

test("Fast-Path save_attachments respektiert allowed_paths (Traversal abgefangen → Fallback auf Agent-Schiene)", async () => {
  const ctx = await makeEnv();
  try {
    // The registry already refuses such a folder when saving …
    assert.throws(() => makeJob({ fast_path: { action: "save_attachments", params: { folder: "../evil" } } }), /folder/);
    // … and should one get past it, the runner still catches the traversal:
    // the fast path fails and the agent rail (demo heuristic) takes over.
    const job = makeJob();
    job.effective.fast_path = { action: "save_attachments", params: { folder: "../evil" } };
    const msg = makeMail();
    await ctx.mail.seed(msg);
    const res = await ctx.runner.processMail(job, msg);
    assert.equal(res.status, "ok");
    assert.ok(!existsSync(join(ctx.dir, "evil")));
    assert.ok(res.events.some((e) => e.tool === "fast_path" && e.status === "error"));
  } finally {
    await ctx.cleanup();
  }
});

test("Fast-Path save_attachments schreibt unter erlaubter Wurzel", async () => {
  const ctx = await makeEnv();
  try {
    const job = makeJob({ fast_path: { action: "save_attachments", params: { folder: "lieferscheine" } } });
    const msg = makeMail();
    await ctx.mail.seed(msg);
    const res = await ctx.runner.processMail(job, msg);
    assert.equal(res.status, "ok");
    assert.ok(existsSync(join(ctx.ablageRoot, "lieferscheine", "RE-1.pdf")));
  } finally {
    await ctx.cleanup();
  }
});

test("Matching: Absender-Kriterium verhindert Run bei anderem Absender", async () => {
  const ctx = await makeEnv();
  try {
    const job = makeJob({ match: { from_contains: ["@papeterie.example"] } });
    const msg = makeMail({ from: "anders@wohin.example", subject: "Rechnung RE-2" });
    const res = await ctx.runner.processMail(job, msg);
    assert.equal(res.status, "skipped");
    assert.equal((await ctx.store.stats()).processed, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("Eskalation via Heuristik: Werbung vom Rechnungs-Absender → escalated", async () => {
  const ctx = await makeEnv();
  try {
    const job = makeJob({ match: { from_contains: ["@example.de"] } }, { name: "buchhaltung" });
    const msg = makeMail({ subject: "Sonderaktion 20% auf alles" });
    const res = await ctx.runner.processMail(job, msg);
    assert.equal(res.status, "escalated");
    const open = await ctx.store.listEscalations(true);
    assert.equal(open.length, 1);
    assert.match(String(open[0]?.reason), /Vorschlag: Inhalt manuell prüfen/);
    assert.equal(open[0]?.skill, "buchhaltung/test");
    // One tool call, one event — not one from the tool and another from the runner
    assert.deepEqual(res.events.map((e) => `${e.tool}:${e.status}`), ["notify.escalate:escalated"]);
  } finally {
    await ctx.cleanup();
  }
});

test("notifyEscalation-Callback wird bei Eskalation gerufen", async () => {
  const ctx = await makeEnv();
  try {
    const calls: Array<{ skill: string; subject: string }> = [];
    ctx.deps.notifyEscalation = async (info) => {
      calls.push({ skill: info.skill, subject: info.subject });
    };
    const runner = new Runner(ctx.deps, ctx.tools);
    const job = makeJob({ match: { from_contains: ["@example.de"] } }, { name: "buchhaltung" });
    await runner.processMail(job, makeMail({ subject: "Nur Werbung" }));
    // Fire-and-forget: the mail goes beside the run, so look a while (a busy suite takes longer than a tick)
    for (let i = 0; i < 150 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.skill, "buchhaltung/test");
  } finally {
    await ctx.cleanup();
  }
});

test("Webhook-Trigger: enqueue → collect → Loop verarbeitet Item", async () => {
  const ctx = await makeEnv("ergando-loop-");
  try {
    await ctx.webhook.enqueue("test", { event: "notion.updated", text: "Neue Notiz" }, {});
    assert.equal(await ctx.store.countWebhookItems(), 1);

    const items: IncomingItem[] = await ctx.webhook.collect();
    assert.equal(items.length, 1);
    assert.equal(items[0]?.kind, "webhook");
    // Every hook name is a webhook source of its own
    assert.equal(items[0]?.source, "test");
    assert.equal(items[0]?.folder, "hooks/test");
    assert.ok(items[0]?.id.startsWith("webhook:test:"));
    assert.equal(await ctx.store.countWebhookItems(), 1, "ansehen nimmt nichts aus der Queue");
    await ctx.webhook.commit(items.map((i) => i.id));
    assert.equal(await ctx.store.countWebhookItems(), 0, "erst danach ist sie leer");

    // An agent with a trigger on the webhook source "test"
    assert.ok((await ctx.registry.saveSource({ name: "test", kind: "webhook" })).ok);
    const saved = await ctx.registry.saveAgent({
      name: "webhook-logger",
      description: "Test-Webhook-Logger",
      tools: ["notify.log"],
      triggers: [{ id: "log", source: "test", task: "Logge Webhook-Events." }],
    });
    assert.ok(saved.ok);

    // Enqueue a new item (the first one was consumed by the collect above)
    await ctx.webhook.enqueue("test", { event: "notion.updated", text: "Zweite Notiz" }, {});
    const summary = await runTriggersOnce({
      triggers: stubTriggers(() => ctx.webhook.collect(), ctx.mail),
      store: ctx.store,
      agentRegistry: ctx.registry,
      runner: new Runner(ctx.deps, ctx.tools),
      inbox: await testInbox(ctx.store),
      log: () => {},
    });
    assert.equal(summary.runs, 1);
    assert.equal(summary.byStatus["ok"], 1);
    assert.equal(summary.agentsActive, 1);
  } finally {
    await ctx.cleanup();
  }
});

test("Loop-Idempotenz: zweiter Durchlauf ohne Runs", async () => {
  const ctx = await makeEnv("ergando-loop2-");
  try {
    await ctx.mail.seed(makeMail());
    assert.ok((await ctx.registry.saveSource({ name: SOURCE, kind: "fake" })).ok);
    assert.ok((await ctx.registry.saveAgent(agentSpec({ tools: ["notify.log"] }))).ok);
    const deps = {
      triggers: stubTriggers(
        async () => (await ctx.mail.list("INBOX", false, 25)).map((m) => itemOf(m)),
        ctx.mail,
      ),
      store: ctx.store,
      agentRegistry: ctx.registry,
      runner: new Runner(ctx.deps, ctx.tools),
      inbox: await testInbox(ctx.store),
      log: () => {},
    };
    const first = await runTriggersOnce(deps);
    assert.equal(first.runs, 1);
    const second = await runTriggersOnce(deps);
    assert.equal(second.runs, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("Quelle: Trigger nimmt nur Items seiner eigenen Quelle", async () => {
  const ctx = await makeEnv();
  try {
    const job = makeJob({ source: "imap-eingang" });
    const msg = makeMail();
    const skip = await ctx.runner.processWithItem(job, itemOf(msg, "fake-mailbox"), msg);
    assert.equal(skip.status, "skipped");
    const run = await ctx.runner.processWithItem(job, itemOf(msg, "imap-eingang"), msg);
    assert.equal(run.status, "ok");
  } finally {
    await ctx.cleanup();
  }
});

test("Regex-Pre-Filter: subject_regex matched nur Treffer (kein LLM im Miss-Fall)", async () => {
  const ctx = await makeEnv();
  try {
    const job = makeJob({ match: { subject_regex: ["^Rechnung\\s+RE-\\d+"] } });
    const hit = makeMail();
    const miss = makeMail({ id: "m-2", subject: "Angebot für Büromaterial" });
    assert.equal((await ctx.runner.processMail(job, hit)).status, "ok");
    const resMiss = await ctx.runner.processMail(job, miss);
    assert.equal(resMiss.status, "skipped");
    assert.equal(resMiss.events.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("Mail-Routing: forward geht an die Adapter-Instanz der Item-Quelle", async () => {
  const ctx = await makeEnv();
  try {
    const otherMail = new FakeMailAdapter(join(ctx.dir, "mailbox-b"));
    const msg = makeMail();
    await otherMail.seed(msg);
    ctx.deps.resolveMail = (sourceName: string) => (sourceName === "eingang-b" ? otherMail : ctx.mail);
    const runner = new Runner(ctx.deps, ctx.tools);
    const job = makeJob({ source: "eingang-b", fast_path: { action: "forward", params: { to: "buchhaltung@example.de" } } });
    const res = await runner.processWithItem(job, itemOf(msg, "eingang-b"), msg);
    assert.equal(res.status, "ok");
    // The forward must have landed in eingang-b's mailbox (folder _sent_buchhaltung)
    assert.ok(existsSync(join(ctx.dir, "mailbox-b", "_sent_buchhaltung")));
    assert.ok(!existsSync(join(ctx.dir, "mailbox", "_sent_buchhaltung")));
  } finally {
    await ctx.cleanup();
  }
});

test("Fast Path nutzt die wirksame Policy: der Agent gibt den Empfänger vor", async () => {
  const ctx = await makeEnv();
  try {
    // The trigger itself names no recipient — the recipient is allowed via the agent
    const job = makeJob(
      { tools: ["mail.forward", "mail.mark_seen"], fast_path: { action: "forward", params: { to: "buchhaltung@example.de" } } },
      { name: "buchhaltung", tools: ["mail.forward", "mail.mark_seen"], policy: { forward_recipients: ["buchhaltung@example.de"] } },
    );
    const msg = makeMail();
    await ctx.mail.seed(msg);
    const run = await ctx.runner.processMail(job, msg);
    assert.equal(run.status, "ok");
    assert.ok(run.events.some((e) => e.tool === "mail.forward" && /^Fast Path: /.test(e.detail)));
    assert.ok(existsSync(join(ctx.dir, "mailbox", "_sent_buchhaltung")));
  } finally {
    await ctx.cleanup();
  }
});

test("Fast Path: ein Werkzeug außerhalb der Allowlist läuft nicht", async () => {
  const ctx = await makeEnv();
  try {
    const fastForward = { action: "forward", params: { to: "buchhaltung@example.de" } };
    // The registry refuses the trigger when saving …
    assert.throws(() => makeJob({ tools: ["notify.log"], fast_path: fastForward }), /needs the tool "mail\.forward"/);
    // … and the runner refuses the action should such a job get past it.
    const job = makeJob({ tools: ["notify.log"] });
    job.effective.fast_path = { action: "forward", params: { to: "buchhaltung@example.de", then_mark_seen: true } };
    const msg = makeMail();
    await ctx.mail.seed(msg);
    await ctx.runner.processMail(job, msg);
    assert.ok(!existsSync(join(ctx.dir, "mailbox", "_sent_buchhaltung")), "keine Weiterleitung");
    const events = activityOf(await ctx.store.recentEvents(50));
    assert.ok(events.some((e) => e.tool === "fast_path" && e.status === "error" && /nicht erlaubt/.test(e.detail)));
  } finally {
    await ctx.cleanup();
  }
});

test("Sperrkennzeichen: kein Modell und keine Heuristik, nur der Fast Path", async () => {
  const ctx = await makeEnv();
  try {
    let modelCalls = 0;
    const callModel: ModelCaller = async () => {
      modelCalls++;
      throw new Error("must not be called");
    };
    const runner = new Runner({ ...ctx.deps, callModel }, ctx.tools);
    // Without a fast path, the restricted job escalates without touching a model.
    const restricted = makeJob({}, { name: "vertraulich", restricted: { reason: "KI-Verbot im Vertrag" } });
    const msg = makeMail();
    await ctx.mail.seed(msg);
    const res = await runner.processMail(restricted, msg);
    assert.equal(res.status, "escalated");
    assert.equal(modelCalls, 0);
    assert.match(res.events.at(-1)?.detail ?? "", /Gesperrt \(KI-Verbot im Vertrag\)/);
    // With a fast path, the deterministic action still runs.
    const withFastPath = makeJob(
      { fast_path: { action: "save_attachments", params: { folder: "rechnungen" } } },
      { name: "vertraulich-ablage", restricted: { reason: "VS-NfD" } },
    );
    const second = makeMail({ id: "m-2" });
    await ctx.mail.seed(second);
    assert.equal((await runner.processMail(withFastPath, second)).status, "ok");
    assert.equal(modelCalls, 0);
    assert.ok(existsSync(join(ctx.ablageRoot, "rechnungen", "RE-1.pdf")));
  } finally {
    await ctx.cleanup();
  }
});

test("Lauf merkt sich Trigger und Agent-Version", async () => {
  const ctx = await makeEnv();
  try {
    const job = makeJob({}, {}, 3);
    const msg = makeMail();
    await ctx.mail.seed(msg);
    await ctx.runner.processMail(job, msg);
    const [run] = await ctx.store.listRuns(1);
    assert.equal(run?.skill, "test-agent/test");
    assert.equal(run?.agent, "test-agent");
    assert.equal(run?.trigger, "test");
    assert.equal(run?.agent_version, 3);
  } finally {
    await ctx.cleanup();
  }
});

test("Protokoll: sehr lange Argumente werden gekürzt abgelegt", () => {
  const short = { folder: "rechnungen" };
  assert.equal(boundedArgs(short), short);
  const long = boundedArgs({ content: "x".repeat(10_000) });
  assert.equal(long._gekuerzt, true);
  assert.equal(typeof long._zeichen, "number");
  assert.ok(String(long.auszug).length <= 2_000);
});
