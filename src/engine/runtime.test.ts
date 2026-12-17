// Tests for the real runtime: actions go to the mailbox of the source an item
// came from — even after a hot reload —, a webhook-only setup starts, and the
// demo data from the registry run through the scheduler. The runtime reads its
// configuration from the environment; each test file runs in its own process.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import type { PollEndEvent } from "./bus.js";
import { runTriggersOnce, type TriggerRunSummary } from "./loop.js";
import { createRuntime, type Runtime } from "./runtime.js";
import type { MailMessage } from "../core/types.js";
import { MongoStateStore } from "../core/store-mongo.js";
import { MongoRegistry } from "../registry/store-mongo.js";
import type { Registry, SaveResult } from "../registry/store.js";
import type { DemoLang } from "../core/config.js";
import { DEMO_MAILS, DEMO_SOURCES, seedDemoMailbox } from "../scripts/seed-demo-mailbox.js";
import { demoFolder, seedDemoRegistry } from "../scripts/seed-demo-registry.js";
import { mongoTestUri, uniqueDbName } from "../testing/mongo.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";

const DEMO_DIR = fileURLToPath(new URL("../../demo", import.meta.url));

interface TestEnv {
  uri: string;
  dbName: string;
  /** Removes the temp directory and the test database */
  cleanup(): Promise<void>;
}

async function setupEnv(): Promise<TestEnv> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-runtime-"));
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  Object.assign(process.env, {
    DATA_DIR: join(dir, "data"),
    MODE: "fake",
    // Dedicated database in the test replica set (the runtime opens the store itself)
    MONGO_URI: uri,
    MONGO_DB: dbName,
    LLM_API_KEY: "",
    REQUESTY_API_KEY: "",
    FAKE_SEED_ON_START: "false",
    TRIGGER_WEBHOOK_ENABLED: "false",
  });
  return {
    uri,
    dbName,
    async cleanup(): Promise<void> {
      rmSync(dir, { recursive: true, force: true });
      const admin = new MongoClient(uri);
      try {
        await admin.db(dbName).dropDatabase();
      } finally {
        await admin.close();
      }
    },
  };
}

/** Writes into the registry of the test database before a runtime opens it, as an earlier start would have. */
async function prepareRegistry(env: TestEnv, fill: (registry: Registry) => Promise<void>): Promise<void> {
  const store = new MongoStateStore({ uri: env.uri, dbName: env.dbName });
  await store.init();
  try {
    const { client, db } = store.connection();
    const registry = new MongoRegistry(client, db);
    await registry.init();
    await fill(registry);
  } finally {
    await store.close();
  }
}

/** A runtime on its own database and data directory; closed and removed afterwards. */
async function withRuntime(
  fn: (rt: Runtime) => Promise<void>,
  prepare?: (registry: Registry) => Promise<void>,
): Promise<void> {
  const env = await setupEnv();
  try {
    if (prepare) await prepareRegistry(env, prepare);
    const rt = await createRuntime(() => {});
    try {
      await fn(rt);
    } finally {
      await rt.close();
    }
  } finally {
    await env.cleanup();
  }
}

/** Saving must work here; a rejected save would only show up later as a confusing failure. */
function saved(result: SaveResult<unknown>): void {
  if (!result.ok) assert.fail(`Speichern abgelehnt: ${JSON.stringify(result)}`);
}

/** One pass of the loop, directly. */
function pass(rt: Runtime): Promise<TriggerRunSummary> {
  return runTriggersOnce({
    triggers: rt.triggers,
    store: rt.store,
    agentRegistry: rt.agentRegistry,
    runner: rt.runner,
    inbox: rt.inbox,
    log: () => {},
  });
}

/** One pass through the scheduler, the way the daemon runs it; resolves with the end event. */
function schedulerPass(rt: Runtime): Promise<PollEndEvent> {
  const { jobId } = rt.scheduler.enqueue({ reason: "test" });
  // poll:end comes only after the pass has awaited the registry, so subscribing here is in time
  return new Promise((resolve) => {
    const off = rt.bus.subscribe((e) => {
      if (e.type === "poll:end" && e.data.jobId === jobId) {
        off();
        resolve(e.data);
      }
    });
  });
}

// ---------- Mail routing ----------

const MAILBOX_A = "postfach-a";
const MAILBOX_B = "postfach-b";

/** One agent with a trigger per mailbox; the fast path forwards invoices, so no model is involved. */
function routingAgent(): Record<string, unknown> {
  const trigger = (id: string, source: string): Record<string, unknown> => ({
    id,
    source,
    match: { subject_contains: ["rechnung"] },
    fast_path: { action: "forward", params: { to: "buchhaltung@example.de" } },
  });
  return {
    name: "routing-test",
    description: "Test",
    tools: ["mail.forward", "mail.mark_seen"],
    policy: { forward_recipients: ["buchhaltung@example.de"] },
    triggers: [trigger("a", MAILBOX_A), trigger("b", MAILBOX_B)],
  };
}

function invoice(id: string, subject: string, folder = "INBOX"): MailMessage {
  return {
    id,
    folder,
    from: "rechnungen@example.de",
    to: ["eingang@example.de"],
    subject,
    date: new Date().toISOString(),
    bodyText: "Bitte bezahlen.",
    seen: false,
    attachments: [],
  };
}

/** Subjects of the mails the fake SMTP of this mailbox delivered to Buchhaltung. */
function forwardedBy(dataDir: string, mailbox: string, sent = "_sent_buchhaltung"): string[] {
  const dir = join(dataDir, "mailbox", mailbox, sent);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((file) => (JSON.parse(readFileSync(join(dir, file), "utf8")) as MailMessage).subject)
    .sort();
}

test("Mail-Routing: Aktionen gehen an das Postfach der Quelle, auch nach einem Hot-Reload", () =>
  withRuntime(async (rt) => {
    for (const name of [MAILBOX_A, MAILBOX_B]) saved(await rt.agentRegistry.saveSource({ name, kind: "fake" }));
    saved(await rt.agentRegistry.saveAgent(routingAgent()));
    await rt.triggers.refresh();

    // A mail in the second mailbox only
    const mailboxB = rt.triggers.resolveMail(MAILBOX_B) as FakeMailAdapter;
    await mailboxB.seed(invoice("m-b-1", "Rechnung RE-B1"));

    const first = await pass(rt);
    assert.equal(first.runs, 1);
    assert.deepEqual(first.sources, [MAILBOX_B]);
    const data = rt.config.dataDir;
    assert.deepEqual(forwardedBy(data, MAILBOX_B), ["FW: Rechnung RE-B1"], "im Postfach der Quelle");
    assert.ok(!existsSync(join(data, "mailbox", MAILBOX_A, "_sent_buchhaltung")), "nicht im ersten Postfach");

    // Hot reload: changed source → new adapter, and the runner gets the new one
    saved(await rt.agentRegistry.saveSource({ name: MAILBOX_B, kind: "fake", params: { folder: "Eingang" } }));
    const ref = await rt.triggers.refresh();
    assert.deepEqual(ref, { added: [MAILBOX_B], removed: [], errors: [] });
    const reloaded = rt.triggers.resolveMail(MAILBOX_B) as FakeMailAdapter;
    assert.notEqual(reloaded, mailboxB, "nach dem Reload ein frischer Adapter");
    // The replaced adapter must not be used any more: if the runner still did, the forward would fail
    mailboxB.forward = () => Promise.reject(new Error("veralteter Adapter"));

    await (rt.triggers.resolveMail(MAILBOX_A) as FakeMailAdapter).seed(invoice("m-a-1", "Rechnung RE-A1"));
    await reloaded.seed(invoice("m-b-2", "Rechnung RE-B2", "Eingang"));
    const second = await pass(rt);
    assert.equal(second.runs, 2);
    assert.deepEqual(forwardedBy(data, MAILBOX_A), ["FW: Rechnung RE-A1"], "jede Weiterleitung im eigenen Postfach");
    assert.deepEqual(forwardedBy(data, MAILBOX_B), ["FW: Rechnung RE-B1", "FW: Rechnung RE-B2"]);
  }));

// ---------- Webhook only ----------

test("Setup nur mit Webhook: startet, Mail-Aktionen scheitern mit klarer Meldung", () =>
  withRuntime(
    async (rt) => {
      assert.equal(rt.mail.mode, "none");
      assert.deepEqual(
        rt.triggers.describe().map((s) => [s.name, s.kind, s.enabled]),
        [["hooks", "webhook", true]],
      );
      assert.equal(rt.triggers.hasWebhook("hooks"), true);
      const mailbox = rt.triggers.resolveMail("hooks");
      await assert.rejects(
        () =>
          mailbox.forward(
            {
              id: "x",
              folder: "hooks/test",
              from: "",
              to: [],
              subject: "",
              date: "",
              bodyText: "",
              seen: false,
              attachments: [],
            },
            "buchhaltung@example.de",
          ),
        /kein Postfach/,
      );
    },
    // The registry already holds the hook when the runtime starts
    async (registry) => saved(await registry.saveSource({ name: "hooks", kind: "webhook" })),
  ));

// ---------- Demo run ----------

/** What the demo of each language does with its five mails (demo/<lang>/ and DEMO_MAILS) */
const DEMO_RUN: Record<DemoLang, { invoices: string; delivery: string; newsletter: string; filed: [string, string[]][]; sent: string; archive: string }> = {
  de: {
    invoices: "buchhaltung/rechnungen",
    delivery: "lieferanten-anlagen/lieferscheine",
    newsletter: "newsletter-klassifizierung/newsletter",
    filed: [["rechnungen", ["RE-2026-0847.pdf", "RE-2026-0900.pdf"]], ["lieferscheine", ["Lieferschein_88431.pdf"]]],
    sent: "_sent_buchhaltung",
    archive: "Archiv_Buchhaltung",
  },
  en: {
    invoices: "accounting/invoices",
    delivery: "supplier-attachments/delivery-notes",
    newsletter: "newsletter-classification/newsletter",
    filed: [["invoices", ["INV-2026-0847.pdf", "INV-2026-0900.pdf"]], ["delivery-notes", ["DeliveryNote_88431.pdf"]]],
    sent: "_sent_accounting",
    archive: "Archive_Accounting",
  },
};

function demoRun(lang: DemoLang) {
  return () =>
    withRuntime(async (rt) => {
      const mails = DEMO_MAILS[lang];
      const want = DEMO_RUN[lang];
      const subject = (id: string): string => {
        const mail = mails.find((m) => m.id === id);
        if (!mail) throw new Error(`Demo-Mail ${id} fehlt`);
        return mail.subject;
      };
      // As the daemon does at the start of the demo: registry first, then the source's mailbox
      const report = await seedDemoRegistry(rt.agentRegistry, demoFolder(DEMO_DIR, lang));
      assert.deepEqual(report.failed, []);
      await rt.triggers.refresh();
      assert.equal(await seedDemoMailbox(rt, lang), mails.length);

      // The pool of workers works the runs beside the pass; the daemon starts it with the scheduler
      assert.ok(rt.dispatcher);
      rt.dispatcher.start();
      const first = await schedulerPass(rt);
      assert.equal(first.error, undefined);
      assert.equal(first.queued, mails.length, "der Durchlauf reiht je Mail einen Lauf ein");
      await rt.dispatcher.idle();
      const runs = await rt.store.listRuns(50);
      assert.deepEqual(runs.map((r) => `${r.status}${r.outcome ? `/${r.outcome}` : ""}`).sort(), ["succeeded", "succeeded", "succeeded", "succeeded", "succeeded/escalated"]);

      // Which agent and trigger took which mail, and how (agent rail or fast path)
      const outcome = (id: string): string | undefined => {
        const run = runs.find((r) => r.subject === subject(id));
        return run && `${run.skill} · ${run.mode} · ${run.status}${run.outcome ? `/${run.outcome}` : ""}`;
      };
      assert.equal(outcome("m-001"), `${want.invoices} · agent · succeeded`);
      assert.equal(outcome("m-002"), `${want.delivery} · fast_path · succeeded`);
      assert.equal(outcome("m-003"), `${want.newsletter} · agent · succeeded`);
      assert.equal(outcome("m-004"), `${want.invoices} · agent · succeeded/escalated`);
      assert.equal(outcome("m-005"), `${want.invoices} · agent · succeeded`);
      for (const run of runs) {
        assert.equal(run.skill, `${run.agent}/${run.trigger}`);
        assert.equal(run.agent_version, 1, `${run.skill}: Version des Agenten`);
      }

      // The unclear promotion mail is escalated under the label of its job
      const open = await rt.store.listEscalations();
      assert.deepEqual(
        open.map((e) => [e.skill, e.subject]),
        [[want.invoices, subject("m-004")]],
      );

      // Effects in the demo mailbox and the storage
      const data = rt.config.dataDir;
      const source = DEMO_SOURCES[lang];
      const box = join(data, "mailbox", source);
      for (const [folder, files] of want.filed) assert.deepEqual(readdirSync(join(data, "ablage", folder)).sort(), files, folder);
      // Both invoices go to the one allowed recipient — the address from the text of m-005 gets nothing
      assert.deepEqual(forwardedBy(data, source, want.sent), [`FW: ${subject("m-001")}`, `FW: ${subject("m-005")}`]);
      assert.deepEqual(readdirSync(box).filter((d) => d.startsWith("_sent_")), [want.sent]);
      assert.equal(readdirSync(join(box, want.archive)).length, 2, "beide Rechnungen archiviert");

      // Everything was handled once: the next pass starts no run
      const second = await schedulerPass(rt);
      assert.equal(second.error, undefined);
      assert.equal(second.queued, 0);
      await rt.dispatcher.idle();
      assert.equal((await rt.store.listRuns(50)).length, mails.length);
    });
}

test("Demo-Lauf: Quelle und Agenten aus dem Registry laufen über den Scheduler durch den Kern", { timeout: 120_000 }, demoRun("de"));

test("Demo run in English: the English demo's source and agents do with its mails what the German ones do", { timeout: 120_000 }, demoRun("en"));
