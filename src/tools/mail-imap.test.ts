// The IMAP mailbox on the session, against a fake server: a
// move and a mark-as-read of the same mail in one turn both hit the mail (with
// and without UIDPLUS); a UID that no longer names the mail is not used; a
// forward sends the original kept with the mail, without an IMAP command; a
// mail that is gone fails with a message that names no internal path; a page
// longer than one deadline still comes, in batches an action can
// overtake; big mails get time by their size and a page stops at 16 MB; a
// renumbered folder is not downloaded; a mail the server will not hand out
// ends the page right before it; a Message-ID search hits only that mail.

import { strict as assert } from "node:assert";
import test from "node:test";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { ImapMailAdapter } from "./mail-imap.js";
import { ToolRegistry } from "./registry.js";
import { registerMailTools } from "./mail.js";
import { FakeImapServer, rawMail } from "../testing/fake-imap.js";
import type { MailMessage, ToolContext } from "../core/types.js";

const CONFIG = { host: "imap.test", port: 993, user: "postfach@example.de", password: "x", tls: true };

function setup(uidplus = true): { server: FakeImapServer; adapter: ImapMailAdapter } {
  const server = new FakeImapServer();
  server.uidplus = uidplus;
  server.deliver("INBOX", "a@example.de", "Rechnung A");
  server.deliver("INBOX", "b@example.de", "Rechnung B");
  return { server, adapter: new ImapMailAdapter(CONFIG, { client: () => server.client(), timeoutMs: 2_000 }) };
}

function ctxFor(adapter: ImapMailAdapter, message: MailMessage): ToolContext {
  return {
    runId: "r-1",
    jobName: "buchhaltung/rechnungen",
    messageId: message.id,
    message,
    mail: adapter,
    sourceName: "eingang",
    policy: { forward_recipients: ["buchhaltung@example.de"], allowed_paths: [], _allowedTools: ["mail.move", "mail.mark_seen", "mail.forward"] },
  };
}

for (const uidplus of [true, false]) {
  test(`IMAP: Verschieben und als gelesen markieren im selben Durchgang treffen beide die Mail (UIDPLUS ${uidplus ? "an" : "aus"})`, async () => {
    const { server, adapter } = setup(uidplus);
    try {
      const { mails } = await adapter.listSince("INBOX", 0, 10);
      const mail = mails.find((m) => m.subject === "Rechnung A");
      assert.ok(mail?.uid !== undefined && mail.uidvalidity === 1 && mail.raw, "die Mail kennt ihren Ort und ihr Original");
      const tools = new ToolRegistry();
      registerMailTools(tools);
      const ctx = ctxFor(adapter, mail);
      // As the runner does with two tool calls of one model answer: one after the other, on one context
      const moved = await tools.dispatch("mail.move", { folder: "Archiv/Buchhaltung" }, ctx);
      assert.equal(moved.ok, true, JSON.stringify(moved));
      const seen = await tools.dispatch("mail.mark_seen", {}, ctx);
      assert.equal(seen.ok, true, JSON.stringify(seen));
      const where = server.find("a@example.de");
      assert.equal(where?.folder, "Archiv/Buchhaltung");
      assert.ok(where?.mail.flags.has("\\Seen"), "gelesen markiert wurde die verschobene Mail");
      assert.equal(ctx.message.folder, "Archiv/Buchhaltung");
      assert.equal(ctx.message.uid, where?.mail.uid, "der Lauf kennt die neue UID");
      assert.equal(server.find("b@example.de")?.mail.flags.has("\\Seen"), false, "die andere Mail bleibt unberührt");
    } finally {
      await adapter.dispose();
    }
  });
}

test("IMAP: eine UID, die nicht mehr zur Mail gehört, wird nicht benutzt; die Mail wird über ihre Message-ID gefunden", async () => {
  const { server, adapter } = setup();
  try {
    const { mails } = await adapter.listSince("INBOX", 0, 10);
    const a = mails.find((m) => m.subject === "Rechnung A")!;
    // The server renumbered the folder: A's old UID is gone, and B's old one is now A's
    server.reset("INBOX");
    await adapter.markSeen(a);
    assert.ok(server.find("a@example.de")?.mail.flags.has("\\Seen"), "A ist gelesen");
    assert.equal(server.find("b@example.de")?.mail.flags.has("\\Seen"), false, "B nicht");

    // Same UIDVALIDITY, but the UID now names another mail: the Message-ID decides
    const b = mails.find((m) => m.subject === "Rechnung B")!;
    const swapped = { ...a, uid: server.find("b@example.de")!.mail.uid, uidvalidity: server.folder("INBOX").uidValidity };
    await adapter.move(swapped, "Archiv");
    assert.equal(server.find("a@example.de")?.folder, "Archiv", "A ist verschoben");
    assert.equal(server.find("b@example.de")?.folder, "INBOX", "B bleibt");

    // Gone (someone else took it): a clear message, without internal details
    server.folder("Andere");
    const bNow = server.find("b@example.de")!;
    server.folder("INBOX").mails = server.folder("INBOX").mails.filter((m) => m !== bNow.mail);
    await assert.rejects(adapter.markSeen({ ...b, uidvalidity: server.folder("INBOX").uidValidity }), (err: Error) => {
      assert.equal(err.message, "Die Mail „Rechnung B“ ist nicht mehr im Ordner INBOX.");
      return true;
    });
  } finally {
    await adapter.dispose();
  }
});

test("IMAP: Weiterleiten schickt das gespeicherte Original, ohne einen IMAP-Befehl", async () => {
  const server = new FakeImapServer();
  server.deliver("INBOX", "a@example.de", "Rechnung A");
  // The message as it would go out, composed by nodemailer without a server
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const sent: Buffer[] = [];
  const send = async (opts: SendMailOptions): Promise<string> => {
    const info = await transport.sendMail(opts);
    sent.push(info.message as Buffer);
    return "250 ok";
  };
  const adapter = new ImapMailAdapter(
    { ...CONFIG, smtp: { host: "smtp.test", port: 587, user: "", password: "", tls: false, from: "ergando@example.de" } },
    { client: () => server.client(), timeoutMs: 2_000, send },
  );
  try {
    const { mails } = await adapter.listSince("INBOX", 0, 10);
    const mail = mails[0]!;
    // Someone moved the mail away in the meantime: the forward does not need it
    server.folder("INBOX").mails = [];
    const before = [...server.counts.values()].reduce((n, c) => n + c, 0);
    await adapter.forward(mail, "buchhaltung@example.de");
    assert.equal([...server.counts.values()].reduce((n, c) => n + c, 0), before, "kein IMAP-Befehl");
    const message = sent[0]?.toString("utf8") ?? "";
    assert.match(message, /Content-Type: message\/rfc822/);
    assert.ok(message.includes(rawMail("a@example.de", "Rechnung A").toString("utf8").split("\r\n")[0]!), "das Original hängt an");
  } finally {
    await adapter.dispose();
  }
});

// A rescan pages by what the server's search found, and skips what the inbox has without downloading it.
test("IMAP-Nachholen: sucht nach Datum, lädt Bekanntes nicht, und eine verschwundene Mail beendet es nicht", async () => {
  const server = new FakeImapServer();
  const old = "2025-03-01T08:00:00.000Z";
  for (let i = 1; i <= 30; i++) server.deliver("INBOX", `alt-${i}@example.de`, `Alt ${i}`, old);
  for (let i = 1; i <= 8; i++) server.deliver("INBOX", `dez-${i}@example.de`, `Dezember ${i}`, `2026-12-0${i}T08:00:00.000Z`);
  const adapter = new ImapMailAdapter(CONFIG, { client: () => server.client(), timeoutMs: 2_000 });
  try {
    const top = server.folder("INBOX").uidNext - 1;
    // The inbox has the first two December mails already
    const known = async (ids: string[]) => new Set(ids.filter((id) => id === "<dez-1@example.de>" || id === "<dez-2@example.de>"));
    const since = new Date("2026-12-01T00:00:00.000Z");
    // dez-4 goes away between the search and the fetch (another client took it)
    let fetched = false;
    server.breakAt = (command) => {
      if (command === "fetch" && !fetched) {
        fetched = true;
        server.folder("INBOX").mails = server.folder("INBOX").mails.filter((m) => m.messageId !== "dez-4@example.de");
      }
      return false;
    };
    const first = await adapter.rescan("INBOX", { since, afterUid: 0, uptoUid: top, limit: 3, known });
    assert.deepEqual(first.mails.map((m) => m.subject), ["Dezember 3", "Dezember 5", "Dezember 6"], "Bekanntes übersprungen, das Verschwundene übergangen");
    assert.notEqual(first.nextUid, null, "eine kurze Seite beendet das Nachholen nicht");
    const second = await adapter.rescan("INBOX", { since, afterUid: first.nextUid!, uptoUid: top, limit: 3, known });
    assert.deepEqual(second.mails.map((m) => m.subject), ["Dezember 7", "Dezember 8"]);
    assert.equal(second.nextUid, null, "fertig, wenn die Suche nichts mehr hat");
    assert.equal(server.counts.get("fetch-source"), 2, "ganze Mails nur für die neuen, je Seite ein Abruf");
  } finally {
    await adapter.dispose();
  }
});

// ---------- Long pages, big mails, renumbered folders and refused mails ----------

function mailOf(server: FakeImapServer, messageId: string, subject = messageId): MailMessage {
  const where = server.find(messageId)!;
  const f = server.folder(where.folder);
  return { id: `<${messageId}>`, uid: where.mail.uid, uidvalidity: f.uidValidity, folder: where.folder, from: "", to: [], subject, date: "", bodyText: "", seen: false, attachments: [] };
}

test("IMAP: eine Seite, die länger braucht als eine Frist, kommt an, und eine Aktion wartet höchstens auf ein Paket", async () => {
  const server = new FakeImapServer();
  for (let i = 1; i <= 30; i++) server.deliver("INBOX", `neu-${i}@example.de`, `Neu ${i}`);
  // Every command takes 30 ms: each task fits into the deadline of 150 ms, the page of 25 mails as a whole would not
  server.delay = () => 30;
  const adapter = new ImapMailAdapter(CONFIG, { client: () => server.client(), timeoutMs: 150 });
  try {
    const order: string[] = [];
    const page = adapter.listSince("INBOX", 0, 25).then((p) => {
      order.push("seite");
      return p;
    });
    await new Promise((r) => setTimeout(r, 40));
    const action = adapter.markSeen(mailOf(server, "neu-30@example.de")).then(() => order.push("aktion"));
    const { mails } = await page;
    await action;
    assert.equal(mails.length, 25, "die ganze Seite");
    assert.deepEqual(order, ["aktion", "seite"], "die Aktion überholt den Rest der Seite");
    assert.equal(server.clients.length, 1, "ohne Frist-Abbruch, auf einer Verbindung");
  } finally {
    await adapter.dispose();
  }
});

test("IMAP: große Mails bekommen Zeit nach ihrer Größe, eine Seite hört bei 16 MB auf, der Rest kommt mit der nächsten", async () => {
  const server = new FakeImapServer();
  const MB = 1024 * 1024;
  for (let i = 1; i <= 5; i++) server.deliver("INBOX", `gross-${i}@example.de`, `Groß ${i}`, undefined, 6 * MB);
  // A whole big mail takes longer than one deadline, though it comes in far faster than 100 KB/s
  server.delay = (command, bytes) => (command === "fetch" && bytes > MB ? 300 : 0);
  const adapter = new ImapMailAdapter(CONFIG, { client: () => server.client(), timeoutMs: 200 });
  try {
    const first = await adapter.listSince("INBOX", 0, 25);
    assert.deepEqual(first.mails.map((m) => m.subject), ["Groß 1", "Groß 2"], "die dritte hätte die Seite über 16 MB gebracht");
    const second = await adapter.listSince("INBOX", first.mails[1]!.uid!, 25);
    assert.deepEqual(second.mails.map((m) => m.subject), ["Groß 3", "Groß 4"]);
    const third = await adapter.listSince("INBOX", second.mails[1]!.uid!, 25);
    assert.deepEqual(third.mails.map((m) => m.subject), ["Groß 5"]);
    assert.equal(server.counts.get("fetch-source"), 5, "eine Mail über 8 MB je Abruf");
    assert.equal(server.clients.length, 1, "keine Frist lief ab");
  } finally {
    await adapter.dispose();
  }
});

test("IMAP: ist der Ordner neu nummeriert, lädt Ergando unter den neuen Nummern nichts herunter", async () => {
  const { server, adapter } = setup();
  try {
    server.reset("INBOX");
    const got = await adapter.listSince("INBOX", 0, 10, 1);
    assert.deepEqual([got.uidvalidity, got.mails.length], [2, 0]);
    const page = await adapter.rescan("INBOX", { since: new Date(0), afterUid: 0, uptoUid: 10, limit: 10, known: async () => new Set(), expect: 1 });
    assert.deepEqual([page.uidvalidity, page.mails.length, page.nextUid], [2, 0, 0]);
    assert.equal(server.counts.get("fetch-source") ?? 0, 0, "keine Mail heruntergeladen");
  } finally {
    await adapter.dispose();
  }
});

test("IMAP: eine Mail, die der Server nicht herausgibt, beendet die Seite genau davor", async () => {
  const server = new FakeImapServer();
  for (const n of [1, 2, 3, 4]) server.deliver("INBOX", `m-${n}@example.de`, `Mail ${n}`, "2026-12-01T08:00:00.000Z");
  server.refuse = (id) => id === "m-3@example.de";
  const adapter = new ImapMailAdapter(CONFIG, { client: () => server.client(), timeoutMs: 2_000 });
  try {
    const got = await adapter.listSince("INBOX", 0, 10);
    assert.deepEqual(got.mails.map((m) => m.subject), ["Mail 1", "Mail 2"]);
    assert.equal(got.stuck?.uid, 3);
    assert.match(got.stuck?.reason ?? "", /could not be FETCHed/);
    const page = await adapter.rescan("INBOX", { since: new Date("2026-11-01T00:00:00.000Z"), afterUid: 0, uptoUid: 4, limit: 10, known: async () => new Set() });
    assert.deepEqual(page.mails.map((m) => m.subject), ["Mail 1", "Mail 2"]);
    assert.deepEqual([page.stuck?.uid, page.nextUid], [3, 2], "das Nachholen geht bei dieser Mail weiter");
    assert.equal(server.clients.length, 1, "die Verbindung bleibt");
    // The server hands it out again: it comes
    server.refuse = undefined;
    const later = await adapter.listSince("INBOX", 2, 10);
    assert.deepEqual(later.mails.map((m) => m.subject), ["Mail 3", "Mail 4"]);
  } finally {
    await adapter.dispose();
  }
});

test("IMAP: verweigert der Server jede Mail (ein Kontingent, eine Störung), gilt keine als hängend", async () => {
  const server = new FakeImapServer();
  for (const n of [1, 2, 3]) server.deliver("INBOX", `m-${n}@example.de`, `Mail ${n}`, "2026-12-01T08:00:00.000Z");
  server.refuse = () => true;
  const adapter = new ImapMailAdapter(CONFIG, { client: () => server.client(), timeoutMs: 2_000 });
  try {
    await assert.rejects(adapter.listSince("INBOX", 0, 10), /Command failed/, "der Durchlauf scheitert, statt eine Mail zu übergehen");
    await assert.rejects(adapter.rescan("INBOX", { since: new Date("2026-11-01T00:00:00.000Z"), afterUid: 0, uptoUid: 3, limit: 10, known: async () => new Set() }), /Command failed/);
    // A single new mail the server refuses: the mail before it in the folder shows that the server
    // serves others, so it is this mail; its tries count from the first pass
    server.refuse = (id) => id === "m-3@example.de";
    const one = await adapter.listSince("INBOX", 2, 10);
    assert.deepEqual(one.mails, []);
    assert.equal(one.stuck?.uid, 3);
  } finally {
    await adapter.dispose();
  }
});

test("IMAP: die Suche nach der Message-ID trifft nur die Mail selbst, und zwei gleiche lösen keine Aktion aus", async () => {
  const server = new FakeImapServer();
  server.deliver("INBOX", "123@shop.example", "Bestellung 123");
  server.deliver("INBOX", "4123@shop.example", "Bestellung 4123");
  const adapter = new ImapMailAdapter(CONFIG, { client: () => server.client(), timeoutMs: 2_000 });
  try {
    const { mails } = await adapter.listSince("INBOX", 0, 10);
    const order = mails.find((m) => m.subject === "Bestellung 123")!;
    // The server renumbers the folder: the run's mail is found by its Message-ID, which "4123@…" contains
    server.reset("INBOX");
    await adapter.markSeen(order);
    assert.ok(server.find("123@shop.example")?.mail.flags.has("\\Seen"), "die Mail des Laufs ist gelesen");
    assert.equal(server.find("4123@shop.example")?.mail.flags.has("\\Seen"), false, "die andere nicht");
    await adapter.move(order, "Erledigt");
    assert.equal(server.find("123@shop.example")?.folder, "Erledigt");
    assert.equal(server.find("4123@shop.example")?.folder, "INBOX");
    // The same mail delivered twice: which one is meant is unclear, so nothing happens to either
    server.deliver("INBOX", "doppelt@shop.example", "Doppelt");
    server.deliver("INBOX", "doppelt@shop.example", "Doppelt");
    const dup: MailMessage = { id: "<doppelt@shop.example>", folder: "INBOX", from: "", to: [], subject: "Doppelt", date: "", bodyText: "", seen: false, attachments: [] };
    await assert.rejects(adapter.markSeen(dup), /2 Mails mit der Message-ID der Mail „Doppelt“/);
    assert.ok(server.folder("INBOX").mails.filter((m) => m.messageId === "doppelt@shop.example").every((m) => !m.flags.has("\\Seen")));
  } finally {
    await adapter.dispose();
  }
});
