// A forward whose SMTP connection breaks after the server got
// the whole message must never go out a second time. The send is unclear: its
// effect stays "unknown" and keeps its lock, the fast path hands over to the
// agent rail, the model's own forward finds the lock, and the run escalates.
// Through the real runner, effect executor and IMAP adapter, against an SMTP stub.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "./runner.js";
import { jobFromAgent } from "./jobs.js";
import type { ModelTurn } from "../model/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { registerMailTools } from "../tools/mail.js";
import { registerNotifyTools } from "../tools/notify.js";
import { ImapMailAdapter } from "../tools/mail-imap.js";
import { smtpSender } from "../tools/smtp-send.js";
import { FakeImapServer, rawMail } from "../testing/fake-imap.js";
import { smtpStub } from "../testing/smtp-stub.js";
import { makeTestRegistry } from "../testing/registry.js";
import type { MongoStateStore } from "../core/store-mongo.js";

test("Weiterleiten: bricht SMTP nach der ganzen Mail ab, geht sie kein zweites Mal hinaus, und der Lauf eskaliert", async () => {
  const stub = await smtpStub(["drop-after-dot"]);
  const reg = await makeTestRegistry();
  const dir = mkdtempSync(join(tmpdir(), "ergando-unclear-"));
  const imap = new FakeImapServer();
  imap.folder("INBOX");
  const adapter = new ImapMailAdapter(
    { host: "imap.test", port: 993, user: "u", password: "p", tls: true, smtp: { host: "127.0.0.1", port: stub.port, user: "", password: "", tls: false, from: "ergando@example.de" } },
    { client: () => imap.client(), send: smtpSender({ host: "127.0.0.1", port: stub.port, tls: false, timeouts: { socket: 2_000 } }) },
  );
  try {
    const tools = new ToolRegistry();
    registerMailTools(tools);
    registerNotifyTools(tools);
    const job = jobFromAgent({
      name: "buchhaltung",
      description: "x",
      tools: ["mail.forward", "notify.escalate"],
      policy: { forward_recipients: ["buchhaltung@example.de"] },
      triggers: [{ id: "t", source: "box", match: { unseen_only: false }, task: "Weiterleiten.", fast_path: { action: "forward", params: { to: "buchhaltung@example.de", then_mark_seen: false } } }],
    });
    // Should the run reach the model, it forwards once more, then ends
    const turns: ModelTurn[] = [
      { stopReason: "tool_use", text: "", toolCalls: [{ id: "tu_1", name: "mail.forward", args: { to: "buchhaltung@example.de" } }], content: [{ type: "tool_use", id: "tu_1", name: "mail__forward", input: { to: "buchhaltung@example.de" } }], usage: { in: 10, out: 5 } },
      { stopReason: "end_turn", text: "Weitergeleitet.", toolCalls: [], content: [{ type: "text", text: "Weitergeleitet." }], usage: { in: 10, out: 5 } },
    ];
    let n = 0;
    const runner = new Runner({ mail: adapter, store: reg.store, ablageRoot: join(dir, "ablage"), model: "m", callModel: async () => turns[n++]!, log: () => {} }, tools);
    const raw = rawMail("m1@example.de", "Rechnung");
    const res = await runner.processMail(job, {
      id: "<m1@example.de>", folder: "INBOX", uid: 1, uidvalidity: 1, from: "lieferant@example.de", to: ["eingang@example.de"], subject: "Rechnung",
      date: "2026-12-08T08:00:00.000Z", bodyText: "Rechnung", seen: false, attachments: [], raw: raw.toString("base64"),
    });
    assert.equal(stub.received.length, 1, "der Server bekam die Mail genau einmal");
    assert.equal(res.status, "escalated", res.events.map((e) => `${e.tool}:${e.status}:${e.detail}`).join(" | "));
    const effects = await (reg.store as MongoStateStore).connection().db.collection<{ state: string; lock?: string }>("effects").find({}).toArray();
    const forward = effects.find((e) => e.lock === "forward:<m1@example.de>:buchhaltung@example.de");
    assert.equal(forward?.state, "unknown", "die Sperre bleibt, der Ausgang ist unklar");
  } finally {
    await adapter.dispose();
    await stub.close();
    await reg.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
