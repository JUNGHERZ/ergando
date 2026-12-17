// Approval by mail: when a run waits for an approval,
// the approvers get a mail with a link to approve and one to deny. Opening a
// link decides nothing (mail scanners open every link); the button on the page
// behind it does, once and only before the link runs out. The decision goes into
// the run's log with the channel "mail". Against an SMTP stub.

import { strict as assert } from "node:assert";
import test from "node:test";
import { simpleParser } from "mailparser";
import type { FastifyInstance } from "fastify";
import { withServer } from "../testing/server.js";
import { smtpStub, type SmtpStub } from "../testing/smtp-stub.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { Runtime } from "./runtime.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(`Zeit abgelaufen: ${what}`);
}

const AGENT = {
  name: "buchhaltung",
  description: "Rechnungen",
  tools: ["storage.save_attachments", "mail.forward", "mail.move"],
  policy: { forward_recipients: ["buchhaltung@example.de"], allowed_paths: ["rechnungen"], approval: ["mail.forward"], approvers: ["chefin@example.de"] },
  triggers: [{ id: "rechnungen", source: "demo-postfach", match: { from_contains: ["@papeterie-mueller.example"] }, task: "Weiterleiten." }],
};

async function setup(rt: Runtime): Promise<FakeMailAdapter> {
  assert.ok((await rt.agentRegistry.saveSource({ name: "demo-postfach", kind: "fake" })).ok);
  const saved = await rt.agentRegistry.saveAgent(AGENT);
  assert.ok(saved.ok, JSON.stringify(saved));
  await rt.triggers.refresh();
  return rt.triggers.resolveMail("demo-postfach") as FakeMailAdapter;
}

/** The approval mail the stub got for a run, and its two links' paths */
async function linksOf(stub: SmtpStub, n: number): Promise<{ to: string; subject: string; approve: string; deny: string }> {
  await waitFor(async () => stub.accepted.length > n, "die Freigabe-Mail kommt");
  const mail = await simpleParser(stub.accepted[n]!);
  const links = [...(mail.text ?? "").matchAll(/http:\/\/ergando\.test(\/approve\/[A-Za-z0-9_-]+)/g)].map((m) => m[1]!);
  assert.equal(links.length, 2, mail.text);
  const to = Array.isArray(mail.to) ? (mail.to[0]?.text ?? "") : (mail.to?.text ?? "");
  return { to, subject: mail.subject ?? "", approve: links[0]!, deny: links[1]! };
}

const get = (app: FastifyInstance, path: string) => app.inject({ method: "GET", url: path, headers: { "accept-language": "de" } });
const click = (app: FastifyInstance, path: string, note = "") =>
  app.inject({ method: "POST", url: path, headers: { "accept-language": "de", "content-type": "application/x-www-form-urlencoded" }, payload: note ? `note=${encodeURIComponent(note)}` : "" });

test("Freigabe per Mail: die Mail kommt, das Öffnen entscheidet nichts, der Klick gibt frei; ein zweiter Klick und ein abgelaufener Link werden abgewiesen", async () => {
  const stub = await smtpStub();
  try {
    await withServer(
      async (rt, app) => {
        const box = await setup(rt);
        await box.seed(structuredClone(DEMO.find((m) => m.id === "m-001")!));
        rt.scheduler.enqueue({ reason: "test" });
        await waitFor(async () => (await rt.store.listRuns(5))[0]?.status === "waiting_approval", "der Lauf wartet");
        const [run] = await rt.store.listRuns(5);
        const mail = await linksOf(stub, 0);
        assert.equal(mail.to, "chefin@example.de");
        assert.match(mail.subject, /Freigabe: mail\.forward für buchhaltung/);

        // Opening the link (as a scanner would) shows the question and decides nothing
        const page = await get(app, mail.approve);
        assert.equal(page.statusCode, 200);
        assert.match(page.body, /Freigeben\?/);
        assert.match(page.body, /buchhaltung@example\.de/);
        assert.match(page.body, /<form method="post"/);
        assert.equal((await rt.store.getRun(run!.run_id))?.status, "waiting_approval", "das Öffnen entscheidet nichts");

        // The button on the page decides
        const done = await click(app, mail.approve, "passt so");
        assert.equal(done.statusCode, 200, done.body);
        assert.match(done.body, /Freigegeben\. Der Lauf geht weiter/);
        await waitFor(async () => (await rt.store.getRun(run!.run_id))?.status === "succeeded", "der Lauf endet");
        const decided = (await rt.store.eventsByRun(run!.run_id)).find((e) => e.type === "approval.decided")?.data as { decision: string; channel: string; note: string };
        assert.deepEqual([decided.decision, decided.channel, decided.note], ["approved", "mail", "passt so"]);

        // A second click on the same link, and the other link after the decision
        const again = await click(app, mail.approve);
        assert.equal(again.statusCode, 409);
        assert.match(again.body, /schon benutzt/);
        const other = await click(app, mail.deny);
        assert.equal(other.statusCode, 409);
        assert.match(other.body, /wartet nicht mehr/);

        // A link that ran out decides nothing, and its run waits on
        await box.seed(structuredClone(DEMO.find((m) => m.id === "m-005")!));
        rt.scheduler.enqueue({ reason: "test" });
        await waitFor(async () => (await rt.store.listRuns(5)).some((r) => r.status === "waiting_approval"), "der zweite Lauf wartet");
        const second = (await rt.store.listRuns(5)).find((r) => r.status === "waiting_approval")!;
        const mail2 = await linksOf(stub, 1);
        const { db } = (rt.store as MongoStateStore).connection();
        await db.collection("approval_links").updateMany({ run_id: second.run_id }, { $set: { expires_at: new Date(Date.now() - 60_000) } });
        const late = await click(app, mail2.deny);
        assert.equal(late.statusCode, 410);
        assert.match(late.body, /abgelaufen/);
        assert.equal((await get(app, mail2.approve)).statusCode, 410);
        assert.equal((await rt.store.getRun(second.run_id))?.status, "waiting_approval", "er wartet weiter");
        assert.equal((await get(app, "/approve/gibt-es-nicht")).statusCode, 404);

        // The tokens stay out of the outbox once the mails went
        const rows = await db.collection("outbox").find({ kind: "approval_mail" }).toArray();
        assert.equal(rows.length, 2);
        for (const row of rows) assert.equal((row.info as { approve?: string }).approve, undefined);
      },
      { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(stub.port), SMTP_TLS: "false", ERGANDO_PUBLIC_URL: "http://ergando.test/", ESCALATION_NOTIFY_TO: "" },
    );
  } finally {
    await stub.close();
  }
});
