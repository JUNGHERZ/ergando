// Tests for the tool registry with central policy enforcement: foreign
// forward recipients, path traversal, tool allowlist, allowed_paths per job
// (an agent's trigger with its effective rights).

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "./registry.js";
import { registerMailTools } from "./mail.js";
import { registerStorageTools } from "./storage.js";
import { registerNotifyTools } from "./notify.js";
import { FakeMailAdapter } from "./mail-fake.js";
import type { MailMessage, ToolContext } from "../core/types.js";

function baseMsg(): MailMessage {
  return {
    id: "m-test-1",
    folder: "INBOX",
    from: "sender@example.de",
    to: ["postfach@example.de"],
    subject: "Testmail",
    date: new Date().toISOString(),
    bodyText: "Inhalt",
    seen: false,
    attachments: [
      { filename: "datei.pdf", contentType: "application/pdf", size: 10, content: Buffer.from("pdf-inhalt").toString("base64") },
    ],
  };
}

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  const mail = new FakeMailAdapter(join(tmpdir(), `ergando-mailbox-${Date.now()}`));
  return {
    runId: "test-run",
    // The label of a job: agent and trigger
    jobName: "test-agent/test-trigger",
    messageId: "m-test-1",
    message: baseMsg(),
    policy: { _allowedTools: [] },
    mail,
    sourceName: "test",
    ...overrides,
  };
}

function makeRegistry(ablageRoot: string): ToolRegistry {
  const reg = new ToolRegistry();
  registerMailTools(reg);
  registerStorageTools(reg, ablageRoot);
  registerNotifyTools(reg);
  return reg;
}

test("mail.forward lehnt fremden Empfänger ab (Empfänger-Pinning)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  try {
    const reg = makeRegistry(join(dir, "ablage"));
    const ctx = makeCtx({
      policy: { _allowedTools: ["mail.forward"], forward_recipients: ["buchhaltung@example.de"] },
    });
    const out = await reg.dispatch("mail.forward", { to: "fremd@evil.example" }, ctx);
    assert.equal(out.ok, false);
    if (out.ok) throw new Error("sollte fehlschlagen");
    assert.ok(out.error.includes("nicht erlaubt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mail.forward erlaubt Policy-Empfänger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  try {
    const reg = makeRegistry(join(dir, "ablage"));
    const ctx = makeCtx({
      policy: { _allowedTools: ["mail.forward"], forward_recipients: ["buchhaltung@example.de"] },
    });
    const out = await reg.dispatch("mail.forward", { to: "buchhaltung@example.de" }, ctx);
    assert.equal(out.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("storage.save_attachments verhindert Pfad-Traversal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  try {
    const ablage = join(dir, "ablage");
    const reg = makeRegistry(ablage);
    // An allowed folder is given on purpose: without one, every write would fail
    // anyway, and the traversal check would not be what this test looks at.
    const ctx = makeCtx({ policy: { _allowedTools: ["storage.save_attachments"], allowed_paths: ["rechnungen"] } });
    const out = await reg.dispatch("storage.save_attachments", { folder: "../evil" }, ctx);
    assert.equal(out.ok, false);
    if (out.ok) throw new Error("sollte fehlschlagen");
    assert.ok(out.error.includes("außerhalb der Ablage-Wurzel") || out.error.includes("nicht unter den erlaubten Wurzeln"));
    assert.ok(!existsSync(join(dir, "evil")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allowed_paths pro Job schränkt ein (Traversal über die Wurzel hinaus)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  try {
    const ablage = join(dir, "ablage");
    const reg = makeRegistry(ablage);
    const ctx = makeCtx({
      policy: { _allowedTools: ["storage.save_attachments"], allowed_paths: [join(ablage, "nur-hier")] },
    });
    // Traversal out of the job's root → rejected
    const out = await reg.dispatch("storage.save_attachments", { folder: "../anderswo" }, ctx);
    assert.equal(out.ok, false);
    // inside the job's root → ok
    const ok = await reg.dispatch("storage.save_attachments", { folder: "nur-hier/sub" }, ctx);
    assert.equal(ok.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// There is no default root (the whole storage without allowed_paths): an
// allowed folder has to be named.
test("Speichern unter einer erlaubten Wurzel legt die Datei in der Ablage ab", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  try {
    const ablage = join(dir, "ablage");
    const reg = makeRegistry(ablage);
    const ctx = makeCtx({ policy: { _allowedTools: ["storage.save_attachments"], allowed_paths: ["rechnungen"] } });
    const out = await reg.dispatch("storage.save_attachments", { folder: "rechnungen/2026-08" }, ctx);
    assert.equal(out.ok, true);
    const saved = join(ablage, "rechnungen", "2026-08", "datei.pdf");
    assert.ok(existsSync(saved));
    assert.ok(readFileSync(saved).length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The prefix and the attachment's name come from the model and the mail: neither
// may lead out of the checked folder.
test("filename_prefix und Anhangnamen führen nicht aus dem Zielordner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  try {
    const ablage = join(dir, "ablage");
    const reg = makeRegistry(ablage);
    const msg = baseMsg();
    msg.attachments = [
      { filename: "rechnung.pdf", contentType: "application/pdf", size: 3, content: Buffer.from("pdf").toString("base64") },
      { filename: "..", contentType: "application/octet-stream", size: 3, content: Buffer.from("bin").toString("base64") },
    ];
    const ctx = makeCtx({ message: msg, policy: { _allowedTools: ["storage.save_attachments"], allowed_paths: ["rechnungen"] } });
    const out = await reg.dispatch(
      "storage.save_attachments",
      { folder: "rechnungen", filename_prefix: "../../../outside/x" },
      ctx,
    );
    assert.equal(out.ok, true);
    assert.ok(!existsSync(join(dir, "outside")), "nichts außerhalb der Ablage");
    assert.ok(!existsSync(join(ablage, "outside")), "nichts außerhalb des Zielordners");
    const saved = readdirSync(join(ablage, "rechnungen")).sort();
    // Slashes become underscores; a name of dots alone would have become anhang.bin
    assert.deepEqual(saved, [".._.._.._outside_x_..", ".._.._.._outside_x_rechnung.pdf"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Ohne allowed_paths wird nichts gespeichert (leere Liste erlaubt keinen Ordner)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  try {
    const ablage = join(dir, "ablage");
    const reg = makeRegistry(ablage);
    const tools = ["storage.save_attachments", "storage.save_text_file"];
    // Not set at all and set but empty: both mean "no folder", never "the whole storage"
    for (const policy of [{ _allowedTools: tools }, { _allowedTools: tools, allowed_paths: [] }]) {
      const ctx = makeCtx({ policy });
      const attachments = await reg.dispatch("storage.save_attachments", { folder: "rechnungen" }, ctx);
      assert.equal(attachments.ok, false);
      if (attachments.ok) throw new Error("sollte fehlschlagen");
      assert.match(attachments.error, /Keine Ablage-Ordner erlaubt/);
      const text = await reg.dispatch(
        "storage.save_text_file",
        { folder: "rechnungen", filename: "notiz.txt", content: "Inhalt" },
        ctx,
      );
      assert.equal(text.ok, false);
      if (text.ok) throw new Error("sollte fehlschlagen");
      assert.match(text.error, /Keine Ablage-Ordner erlaubt/);
    }
    assert.ok(!existsSync(join(ablage, "rechnungen")), "es wurde nichts angelegt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Tool außerhalb der Allowlist wird abgelehnt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  try {
    const reg = makeRegistry(join(dir, "ablage"));
    const ctx = makeCtx({ policy: { _allowedTools: ["notify.log"] } });
    const out = await reg.dispatch("mail.move", { folder: "Archiv" }, ctx);
    assert.equal(out.ok, false);
    if (out.ok) throw new Error("sollte fehlschlagen");
    assert.ok(out.error.includes("nicht erlaubt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notify.escalate meldet need_human mit Grund und Vorschlag (anlegen tut der Runner)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  try {
    const reg = makeRegistry(join(dir, "ablage"));
    const ctx = makeCtx({ policy: { _allowedTools: ["notify.escalate"] } });
    const out = await reg.dispatch("notify.escalate", { reason: "Unklar", suggestion: "Bitte prüfen" }, ctx);
    assert.equal(out.ok, true);
    if (!out.ok) throw new Error("sollte ok sein");
    assert.equal(out.need_human, true);
    assert.equal(out.summary, "Unklar — Vorschlag: Bitte prüfen");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
