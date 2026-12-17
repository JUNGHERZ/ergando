// Sending over SMTP: a failure says whether the server may
// have the message. Only a message handed over in full without an answer is
// unclear; a failure before or during the handover, and a refusal of the final
// dot, mean not sent.

import { strict as assert } from "node:assert";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { sendSmtp } from "./smtp-send.js";
import { UncertainSend } from "./send-errors.js";
import { smtpStub } from "../testing/smtp-stub.js";

const MAIL = { from: "ergando@example.de", to: "buchhaltung@example.de", subject: "Rechnung 4711", text: "Im Anhang." };
const target = (port: number) => ({ host: "127.0.0.1", port, tls: false, timeouts: { connection: 2_000, greeting: 2_000, socket: 1_500 } });
const notSent = (err: unknown): boolean => err instanceof Error && !(err instanceof UncertainSend);

test("SMTP: eine angenommene Mail", async () => {
  const stub = await smtpStub();
  try {
    assert.match(await sendSmtp(target(stub.port), MAIL), /^250/);
    assert.equal(stub.accepted.length, 1);
    assert.match(stub.accepted[0]!.toString("latin1"), /Subject: Rechnung 4711/);
  } finally {
    await stub.close();
  }
});

test("SMTP: ganz übergeben, dann keine Antwort: unklar, nie „nicht gesendet“", async () => {
  for (const mode of ["drop-after-dot", "silent-after-dot"] as const) {
    const stub = await smtpStub([mode]);
    try {
      await assert.rejects(sendSmtp(target(stub.port), MAIL), (err) => err instanceof UncertainSend, mode);
      assert.equal(stub.received.length, 1, `${mode}: der Server hatte die ganze Mail`);
    } finally {
      await stub.close();
    }
  }
});

test("SMTP: vor und während der Übergabe und bei einer Ablehnung: nicht gesendet", async () => {
  const gone = await smtpStub();
  const port = gone.port;
  await gone.close();
  await assert.rejects(sendSmtp(target(port), MAIL), notSent, "niemand hört zu");
  for (const mode of ["reject-rcpt", "reject-dot", "drop-in-data"] as const) {
    const stub = await smtpStub([mode]);
    try {
      // Abgebrochen mitten in der Nachricht: groß genug, dass sie nicht in die Puffer passt
      const mail = mode === "drop-in-data" ? { ...MAIL, attachments: [{ filename: "gross.bin", content: randomBytes(8 * 1024 * 1024) }] } : MAIL;
      await assert.rejects(sendSmtp(target(stub.port), mail), notSent, mode);
      assert.equal(stub.accepted.length, 0, mode);
    } finally {
      await stub.close();
    }
  }
});
