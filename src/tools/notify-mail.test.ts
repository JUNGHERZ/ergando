// The escalation mail names the remote CLI's command and, with ERGANDO_PUBLIC_URL, the inbox of the web UI
// (not escalations:resolve: the local CLI has no such command).

import { strict as assert } from "node:assert";
import test from "node:test";
import { simpleParser } from "mailparser";
import { loadConfig } from "../core/config.js";
import { smtpStub } from "../testing/smtp-stub.js";
import { createEscalationNotifier } from "./notify-mail.js";

test("die Eskalationsmail nennt ergando resolve und mit öffentlicher Adresse den Eingang der Oberfläche", async () => {
  const stub = await smtpStub();
  try {
    for (const publicUrl of ["https://ergando.test/", ""]) {
      const cfg = loadConfig({
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(stub.port),
        SMTP_TLS: "false",
        SMTP_FROM: "ergando@example.de",
        ESCALATION_NOTIFY_TO: "mensch@example.de",
        ERGANDO_PUBLIC_URL: publicUrl,
      });
      const notify = createEscalationNotifier(cfg);
      assert.ok(notify, "mit SMTP und Empfänger gibt es die Mail");
      const before = stub.accepted.length;
      await notify({ skill: "buchhaltung/rechnungen", messageId: "<m-1@example.de>", subject: "Rechnung März", reason: "Betrag unklar", escalationId: 7 });
      assert.equal(stub.accepted.length, before + 1, "genau eine Mail");
      const mail = await simpleParser(stub.accepted[before]!);
      const text = mail.text ?? "";
      assert.match(text, /ergando resolve 7\b/, "der Befehl der Remote-CLI");
      assert.doesNotMatch(text, /escalations:resolve/, "nicht mehr der alte Befehl");
      if (publicUrl) assert.ok(text.includes("https://ergando.test/ui/?place=runs&tab=waiting"), `der Eingang der Oberfläche:\n${text}`);
      else assert.doesNotMatch(text, /place=runs/, "ohne öffentliche Adresse kein Link");
    }
  } finally {
    await stub.close();
  }
});
