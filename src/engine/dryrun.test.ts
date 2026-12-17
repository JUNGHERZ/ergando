// Tests for dry runs: every tool that changes something only
// reports what it would do, the policy still says no where it would, and a dry
// run of a whole agent leaves the mailbox, the storage and the database as
// they were.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import * as yaml from "js-yaml";
import type { FastifyInstance } from "fastify";
import type { MailMessage, ToolContext } from "../core/types.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerStorageTools } from "../tools/storage.js";
import { registerNotifyTools } from "../tools/notify.js";
import { DEMO, seedDemoMailbox } from "../scripts/seed-demo-mailbox.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { Runtime } from "./runtime.js";

const INVOICE: MailMessage = DEMO.find((m) => m.id === "m-001") as MailMessage;

function dryContext(mail: FakeMailAdapter, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: "dry-1",
    jobName: "buchhaltung/rechnungen",
    messageId: INVOICE.id,
    message: INVOICE,
    mail,
    sourceName: "test-postfach",
    dryRun: true,
    policy: {
      forward_recipients: ["buchhaltung@example.de"],
      allowed_paths: ["rechnungen"],
      _allowedTools: ["mail.forward", "mail.move", "mail.mark_seen", "storage.save_attachments", "storage.save_text_file"],
    },
    ...overrides,
  };
}

test("Trockenlauf je veränderndem Werkzeug: meldet, was es täte, Postfach und Ablage bleiben unberührt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-dry-"));
  try {
    const mail = new FakeMailAdapter(join(dir, "mailbox"));
    await mail.seed(INVOICE);
    const ablage = join(dir, "ablage");
    const reg = new ToolRegistry();
    registerMailTools(reg);
    registerStorageTools(reg, ablage);
    registerNotifyTools(reg);

    const writeTools = reg.names().filter((n) => reg.definitionsFor([n])[0]?.effect === "write").sort();
    assert.deepEqual(writeTools, ["mail.forward", "mail.mark_seen", "mail.move", "storage.save_attachments", "storage.save_text_file"]);

    const calls: Array<[string, Record<string, unknown>]> = [
      ["mail.forward", { to: "buchhaltung@example.de" }],
      ["mail.move", { folder: "Archiv/Buchhaltung" }],
      ["mail.mark_seen", {}],
      ["storage.save_attachments", { folder: "rechnungen/2026-12" }],
      ["storage.save_text_file", { folder: "rechnungen", filename: "daten.json", content: "{}" }],
    ];
    for (const [name, args] of calls) {
      const res = await reg.dispatch(name, args, dryContext(mail));
      assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
      assert.match(res.ok ? res.summary : "", /^\(Trockenlauf\) würde /, `${name} meldet nur`);
      assert.equal(res.ok && res.simulated, true, `${name} sagt es auch als Feld`);
    }
    // Nothing happened: the mail is unseen in INBOX, nothing was sent, no file exists
    const inbox = await mail.list("INBOX", true, 10);
    assert.deepEqual(inbox.map((m) => m.id), [INVOICE.id]);
    assert.deepEqual(readdirSync(join(dir, "mailbox")).filter((d) => d.startsWith("_sent_")), []);
    assert.equal(existsSync(ablage), false, "keine Ablage angelegt");

    // The policy still says no in a dry run
    const foreign = await reg.dispatch("mail.forward", { to: "fremd@evil.example" }, dryContext(mail));
    assert.equal(foreign.ok, false);
    const outside = await reg.dispatch("storage.save_text_file", { folder: "privat", filename: "x.txt", content: "x" }, dryContext(mail));
    assert.equal(outside.ok, false);

    // The safety net: even a tool that ignored dryRun gets a mailbox that acts on nothing
    const unaware = new ToolRegistry();
    unaware.register(
      { name: "mail.forward", description: "ignores dryRun", parameters: { type: "object", properties: {} }, effect: "write" },
      async (_args, ctx) => {
        await ctx.mail.forward(ctx.message, "buchhaltung@example.de");
        await ctx.mail.move(ctx.message, "Archiv");
        return { ok: true, summary: "done" };
      },
    );
    await unaware.dispatch("mail.forward", {}, dryContext(mail, { policy: { _allowedTools: ["mail.forward"] } }));
    assert.deepEqual((await mail.list("INBOX", true, 10)).map((m) => m.id), [INVOICE.id]);
    assert.deepEqual(readdirSync(join(dir, "mailbox")).filter((d) => d.startsWith("_sent_")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** What a pass would collect, into the inbox (without routing): a dry run reads from there */
async function collect(rt: Runtime): Promise<void> {
  await rt.triggers.pollAll(async (items) => {
    await rt.inbox.ingest(items);
  });
}

// In German: the rows a dry run shows say themselves in the language of the request
async function call(app: FastifyInstance, url: string, body?: Record<string, unknown>) {
  const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Record<string, unknown>>() };
}

test("Trockenlauf eines Agenten über die API: zeigt jede Mail und jede Aktion, ändert und speichert nichts", () =>
  withServer(async (rt, app) => {
    const saved = await rt.agentRegistry.saveSource({ name: "test-postfach", kind: "fake" });
    assert.ok(saved.ok);
    await rt.triggers.refresh();
    assert.equal(await seedDemoMailbox(rt, "de", "test-postfach"), DEMO.length);
    await collect(rt);

    // The demo agent, switched off: a dry run is how it gets tested before going live
    const doc = yaml.load(await readFile("demo/de/agents/buchhaltung.yaml", "utf8")) as Record<string, unknown>;
    const triggers = (doc.triggers as Array<Record<string, unknown>>).map((t) => ({ ...t, source: "test-postfach" }));
    const agent = await rt.agentRegistry.saveAgent({ ...doc, triggers, enabled: false });
    assert.ok(agent.ok, JSON.stringify(agent));

    const res = await call(app, "/api/agents/buchhaltung/dryrun", { limit: 10 });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const items = res.json.items as Array<{ item: { id: string; subject: string }; trigger: string | null; status?: string; events: Array<{ tool: string; detail: string; simulated?: boolean }> }>;
    assert.equal(items.length, DEMO.length, "jede Mail des Postfachs ist dabei");
    const invoice = items.find((i) => i.item.subject.includes("RE-2026-0847"));
    assert.equal(invoice?.trigger, "rechnungen");
    assert.equal(invoice?.status, "ok");
    const forward = invoice?.events.find((e) => e.tool === "mail.forward");
    assert.match(forward?.detail ?? "", /^\(Trockenlauf\) würde weiterleiten an buchhaltung@example\.de/);
    assert.equal(forward?.simulated, true);
    // Reading tools did their work and say nothing of the kind
    assert.ok(invoice?.events.filter((e) => !e.tool.startsWith("mail.forward") && !e.tool.startsWith("storage.") && !e.tool.startsWith("mail.move") && !e.tool.startsWith("mail.mark")).every((e) => e.simulated === undefined));
    const ad = items.find((i) => i.item.subject.includes("Frühjahrssonderaktion"));
    assert.equal(ad?.status, "escalated", "auch eine Eskalation wird nur gezeigt");
    assert.equal(items.filter((i) => i.trigger === null).length, 2, "zwei Mails passen zu keinem Trigger");

    // Nothing changed: the mails are unseen in INBOX, nothing sent, no storage, no database entries
    const mailbox = rt.triggers.resolveMail("test-postfach") as FakeMailAdapter;
    assert.equal((await mailbox.list("INBOX", true, 50)).length, DEMO.length);
    const stats = await rt.store.stats();
    assert.equal(stats.runsTotal, 0, "kein Lauf");
    assert.equal(stats.events, 0, "kein Event");
    assert.equal(stats.processed, 0, "keine Idempotenz");
    assert.equal(stats.escalationsOpen, 0, "keine Eskalation");
    assert.equal(existsSync(join(rt.config.dataDir, "ablage")), false);
    const { db } = (rt.store as MongoStateStore).connection();
    assert.equal(await db.collection("runs").countDocuments({}), 0);

    // The agent is still off, and a real pass would still find every mail new
    assert.equal((await rt.agentRegistry.getAgent("buchhaltung"))?.spec.enabled, false);
    const unknown = await call(app, "/api/agents/gibt-es-nicht/dryrun");
    assert.equal(unknown.status, 404);

    // The items were routed while the agent was off: switched on, it gets them on request (agents.backfill with since)
    const since = res.json.since as string;
    assert.match(since, /^\d{4}-\d{2}-\d{2}T/, "der Trockenlauf sagt, ab wann seine Items kamen");
    assert.equal((await call(app, "/api/agents/buchhaltung/backfill", { since })).status, 409, "ausgeschaltet nimmt er nichts");
    assert.equal((await call(app, "/api/agents/buchhaltung/enable")).status, 200);
    const handed = await call(app, "/api/agents/buchhaltung/backfill", { since });
    assert.equal(handed.status, 200, JSON.stringify(handed.json));
    assert.equal(handed.json.runs, items.filter((i) => i.trigger !== null).length, "je gezeigtem Item, das ein Trigger nimmt, ein Lauf");
    assert.equal((await call(app, "/api/agents/buchhaltung/backfill", { since })).json.runs, 0, "ein zweites Mal macht nichts doppelt");
    // The scheduler may be working them already: count them whatever their state
    assert.equal((await rt.store.listRuns(50, { agent: "buchhaltung" })).length, handed.json.runs);
  }));

test("Trockenlauf mit Fast Path: auch der deterministische Weg meldet nur, was er täte", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "test-postfach", kind: "fake" })).ok);
    await rt.triggers.refresh();
    await seedDemoMailbox(rt, "de", "test-postfach");
    await collect(rt);
    const doc = yaml.load(await readFile("demo/de/agents/lieferanten-anlagen.yaml", "utf8")) as Record<string, unknown>;
    const triggers = (doc.triggers as Array<Record<string, unknown>>).map((t) => ({ ...t, source: "test-postfach" }));
    assert.ok((await rt.agentRegistry.saveAgent({ ...doc, triggers })).ok);

    const res = await call(app, "/api/agents/lieferanten-anlagen/dryrun");
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const items = res.json.items as Array<{ mode?: string; status?: string; events: Array<{ tool: string; detail: string; simulated?: boolean }> }>;
    const delivery = items.find((i) => i.mode === "fast_path");
    assert.equal(delivery?.status, "ok");
    assert.deepEqual(delivery?.events.map((e) => e.tool), ["storage.save_attachments", "mail.mark_seen"]);
    for (const e of delivery?.events ?? []) {
      assert.match(e.detail, /^Fast Path: \(Trockenlauf\) würde /);
      assert.equal(e.simulated, true);
    }

    // Nothing filed, nothing marked
    assert.equal(existsSync(join(rt.config.dataDir, "ablage")), false);
    const mailbox = rt.triggers.resolveMail("test-postfach") as FakeMailAdapter;
    assert.equal((await mailbox.list("INBOX", true, 50)).length, DEMO.length);
  }));

// The shared webhook queue is an object named "webhook"; a
// source of another kind with that name must not make the dry run take the queue.
test("Trockenlauf: eine Quelle namens webhook nimmt keinen Webhook-Post, er wartet in der Inbox", () =>
  withServer(
    async (rt, app) => {
      assert.ok((await rt.agentRegistry.saveSource({ name: "webhook", kind: "fake" })).ok);
      assert.ok((await rt.agentRegistry.saveSource({ name: "crm", kind: "webhook" })).ok);
      await rt.triggers.refresh();
      const agent = await rt.agentRegistry.saveAgent({ name: "probe", description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: "webhook" }] });
      assert.ok(agent.ok, JSON.stringify(agent));
      const post = await app.inject({ method: "POST", url: "/trigger/webhook/crm", headers: { authorization: "Bearer hook-token" }, payload: { event: "deal.won" } });
      assert.equal(post.statusCode, 202);
      const res = await call(app, "/api/agents/probe/dryrun");
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal((await rt.inbox.counts()).unrouted, 1, "der Post von crm wartet weiter, ungeroutet");
    },
    { TRIGGER_WEBHOOK_ENABLED: "true", WEBHOOK_TOKEN: "hook-token" },
  ));

test("Trockenlauf eines Entwurfs: testet das Dokument statt des gespeicherten Agenten, auch vor dem Anlegen, und speichert nichts", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "test-postfach", kind: "fake" })).ok);
    await rt.triggers.refresh();
    await seedDemoMailbox(rt, "de", "test-postfach");
    await collect(rt);
    const doc = yaml.load(await readFile("demo/de/agents/lieferanten-anlagen.yaml", "utf8")) as Record<string, unknown>;
    const triggers = (doc.triggers as Array<Record<string, unknown>>).map((t) => ({ ...t, source: "test-postfach" }));

    // Not created yet: the draft runs as v1, and the agent still does not exist
    const fresh = await call(app, "/api/agents/neuer-entwurf/dryrun", { agent: { ...doc, name: "egal", triggers } });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
    assert.equal(fresh.json.draft, true);
    assert.equal(fresh.json.agent, "neuer-entwurf", "der Name kommt aus dem Pfad");
    assert.equal(fresh.json.version, 1);
    assert.ok((fresh.json.items as Array<{ mode?: string }>).some((i) => i.mode === "fast_path"));
    assert.equal(await rt.agentRegistry.getAgent("neuer-entwurf"), null, "nichts angelegt");

    // A saved agent: the draft without its fast path is tested, the saved one stays
    assert.ok((await rt.agentRegistry.saveAgent({ ...doc, triggers })).ok);
    const plain = triggers.map((t) => Object.fromEntries(Object.entries(t).filter(([k]) => k !== "fast_path")));
    const draft = await call(app, "/api/agents/lieferanten-anlagen/dryrun", { agent: { ...doc, triggers: plain } });
    assert.equal(draft.status, 200, JSON.stringify(draft.json));
    assert.equal(draft.json.version, 2);
    assert.ok((draft.json.items as Array<{ mode?: string }>).every((i) => i.mode !== "fast_path"), "der Entwurf hat keinen Fast Path");
    assert.equal((await rt.agentRegistry.getAgent("lieferanten-anlagen"))?.version, 1, "gespeichert ist weiter v1");

    // An invalid draft is refused as a save would be
    const bad = await call(app, "/api/agents/lieferanten-anlagen/dryrun", { agent: { ...doc, triggers: [{ id: "t", source: "gibt-es-nicht" }] } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, "invalid_input");
    const stats = await rt.store.stats();
    assert.equal(stats.runsTotal, 0, "kein Lauf");
  }));

// A draft must not lift the saved agent's lock, not even in a dry run.
test("Trockenlauf eines Entwurfs: die Sperre des gespeicherten Agenten gilt, auch wenn der Entwurf sie weglässt", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "test-postfach", kind: "fake" })).ok);
    await rt.triggers.refresh();
    await seedDemoMailbox(rt, "de", "test-postfach");
    await collect(rt);
    const doc = yaml.load(await readFile("demo/de/agents/buchhaltung.yaml", "utf8")) as Record<string, unknown>;
    const triggers = (doc.triggers as Array<Record<string, unknown>>).map((t) => ({ ...t, source: "test-postfach" }));
    assert.ok((await rt.agentRegistry.saveAgent({ ...doc, triggers, restricted: { reason: "VS-NfD" } })).ok);

    const res = await call(app, "/api/agents/buchhaltung/dryrun", { agent: { ...doc, triggers } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const items = res.json.items as Array<{ trigger: string | null; status?: string; events: Array<{ tool: string; detail: string }> }>;
    const taken = items.filter((i) => i.trigger !== null);
    assert.ok(taken.length > 0);
    for (const item of taken) {
      assert.equal(item.status, "escalated", "gesperrt: kein Modell");
      assert.ok(item.events.every((e) => e.tool !== "mail.forward"));
    }
    assert.equal(res.json.version, 2, "der Entwurf ohne Sperre wäre v2");
  }));

// Renaming a locked trigger in the draft does not lift its lock — the source keeps it.
test("Trockenlauf eines Entwurfs: ein umbenannter Trigger auf der Quelle eines gesperrten bleibt gesperrt", () =>
  withServer(async (rt, app) => {
    assert.ok((await rt.agentRegistry.saveSource({ name: "test-postfach", kind: "fake" })).ok);
    await rt.triggers.refresh();
    await seedDemoMailbox(rt, "de", "test-postfach");
    await collect(rt);
    const doc = yaml.load(await readFile("demo/de/agents/buchhaltung.yaml", "utf8")) as Record<string, unknown>;
    const triggers = (doc.triggers as Array<Record<string, unknown>>).map((t) => ({ ...t, source: "test-postfach" }));
    const locked = triggers.map((t) => ({ ...t, restricted: { reason: "VS-NfD" } }));
    assert.ok((await rt.agentRegistry.saveAgent({ ...doc, triggers: locked })).ok);

    const renamed = triggers.map((t) => ({ ...t, id: `${String((t as Record<string, unknown>)["id"])}-neu` }));
    const res = await call(app, "/api/agents/buchhaltung/dryrun", { agent: { ...doc, triggers: renamed } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const items = res.json.items as Array<{ trigger: string | null; status?: string; events: Array<{ tool: string }> }>;
    const taken = items.filter((i) => i.trigger !== null);
    assert.ok(taken.length > 0);
    for (const item of taken) {
      assert.equal(item.status, "escalated", "gesperrte Quelle: kein Modell");
      assert.ok(item.events.every((e) => e.tool !== "mail.forward"));
    }
  }));
