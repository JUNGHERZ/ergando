// The IMAP session: one command at a time, none on an old
// connection, every one comes to an end — also when the connection breaks in
// the middle, over 200 seeded rounds; actions go before collecting; a command
// out of time closes its connection; a failed connect makes the next attempt
// wait; an invalid TLS certificate fails with a clear message; a
// session closed while it connects leaves no connection open, and without TLS
// from the start no password goes out unless STARTTLS protects it. The
// 200 rounds have the wait for news in the mix (IMAP IDLE on a connection
// of its own, renewed, hearing of new mail, broken in half the rounds): still
// never two commands at once on a connection, none on an old one, every one
// ends, and no connection stays open (the rest in imap-idle.test.ts).

import { strict as assert } from "node:assert";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:tls";
import { createServer as createPlainServer, type AddressInfo, type Socket } from "node:net";
import { ImapSession, ImapTimeout, ImapUnavailable } from "./imap-session.js";
import { ImapMailAdapter, imapFlowOptions } from "./mail-imap.js";
import { FakeImapServer, seeded } from "../testing/fake-imap.js";
import type { MailMessage } from "../core/types.js";

const CONFIG = { host: "imap.test", port: 993, user: "postfach@example.de", password: "x", tls: true };

function asMessage(server: FakeImapServer, folder: string, index: number): MailMessage {
  const f = server.folder(folder);
  const m = f.mails[index]!;
  return { id: `<${m.messageId}>`, uid: m.uid, uidvalidity: f.uidValidity, folder, from: "", to: [], subject: m.messageId, date: "", bodyText: "", seen: false, attachments: [] };
}

function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  return Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);
}

test("IMAP-Sitzung: ein Einsammeln, 50 Aktionen und das Warten auf Neues, Abbruch mittendrin, 200 Durchgänge: nie zwei Befehle zugleich, keiner auf alter Verbindung, jeder kommt zu Ende", async () => {
  let broke = 0;
  let watchBroke = 0;
  let woke = 0;
  for (let round = 0; round < 200; round++) {
    const rand = seeded(round + 1);
    const server = new FakeImapServer();
    server.folder("Archiv");
    for (let i = 1; i <= 60; i++) server.deliver("INBOX", `m-${i}@example.de`, `Mail ${i}`);
    server.delay = () => Math.floor(rand() * 3);
    let commands = 0;
    const breakAt = 1 + Math.floor(rand() * 150);
    // The waiting connection breaks in half the rounds, at its own count
    let watchCommands = 0;
    const watchBreakAt = rand() < 0.5 ? 1 + Math.floor(rand() * 30) : 0;
    server.breakAt = (_command, client) => {
      if (client.role !== "watch") return ++commands === breakAt;
      if (++watchCommands !== watchBreakAt) return false;
      watchBroke++;
      return true;
    };
    const adapter = new ImapMailAdapter(CONFIG, { client: (role) => server.client(role), timeoutMs: 2_000, renewMs: 1 + Math.floor(rand() * 6), settleMs: 1 });
    let heard = 0;
    adapter.watch("INBOX", () => heard++);
    const messages = Array.from({ length: 50 }, (_, i) => asMessage(server, "INBOX", i));
    const work: Array<Promise<unknown>> = [adapter.listSince("INBOX", 0, 25)];
    for (const m of messages) work.push(rand() < 0.5 ? adapter.markSeen(m) : adapter.move(m, "Archiv"));
    // New mail while all this runs: the waiting connection hears of it
    work.push(
      (async () => {
        for (let i = 0; i < 3; i++) {
          await new Promise((r) => setTimeout(r, Math.floor(rand() * 6)));
          server.deliver("INBOX", `neu-${round}-${i}@example.de`, "Neu");
        }
      })(),
    );
    const settled = await within(Promise.allSettled(work), 15_000);
    assert.notEqual(settled, "timeout", `Durchgang ${round}: jeder Befehl kommt zu Ende`);
    assert.equal(server.maxByRole.get("command"), 1, `Durchgang ${round}: nie zwei Befehle zugleich auf den Verbindungen der Warteschlangen`);
    assert.equal(server.maxPerConnection, 1, `Durchgang ${round}: nie zwei Befehle zugleich auf einer Verbindung, IDLE eingeschlossen`);
    assert.equal(server.stale, 0, `Durchgang ${round}: kein Befehl auf einer alten Verbindung`);
    if (settled !== "timeout" && settled.some((s) => s.status === "rejected")) broke++;
    await new Promise((r) => setTimeout(r, 3));
    if (heard > 0) woke++;
    await adapter.dispose();
    assert.ok(server.clients.every((c) => !c.usable), `Durchgang ${round}: keine Verbindung bleibt offen`);
    assert.equal(adapter.watchState(), null, `Durchgang ${round}: das Warten ist beendet`);
  }
  assert.ok(broke > 100, `der Abbruch traf die meisten Durchgänge (${broke} von 200)`);
  assert.ok(watchBroke > 50, `auch die wartende Verbindung brach ab (${watchBroke}-mal)`);
  assert.ok(woke > 100, `neue Post weckte in den meisten Durchgängen (${woke} von 200)`);
});

test("IMAP-Sitzung: Aktionen vor dem Einsammeln, und ein Befehl ohne Antwort schließt seine Verbindung", async () => {
  const server = new FakeImapServer();
  const session = new ImapSession(() => server.client(), { label: "imap.test:993", timeoutMs: 100 });
  const order: string[] = [];
  let release: () => void = () => {};
  const first = session.run("collect", async () => {
    order.push("collect-1");
    await new Promise<void>((r) => {
      release = r;
    });
  });
  const second = session.run("collect", async () => {
    order.push("collect-2");
  });
  const action = session.run("action", async () => {
    order.push("action");
  });
  await new Promise((r) => setTimeout(r, 10));
  release();
  await Promise.all([first, second, action]);
  assert.deepEqual(order, ["collect-1", "action", "collect-2"], "die Aktion überholt das wartende Einsammeln");

  // A command that never answers: out of time, its connection is closed, the next one gets a new one
  const hung = session.run("action", (client) => new Promise((resolve) => setTimeout(() => resolve(client), 1_000)));
  await assert.rejects(hung, ImapTimeout);
  const before = server.clients.length;
  await session.run("action", async (client) => assert.ok(client.usable));
  assert.equal(server.clients.length, before + 1, "eine neue Verbindung");
  assert.equal(server.clients[before - 1]?.usable, false, "die alte ist zu");
  await session.close();
  await assert.rejects(session.run("collect", async () => undefined), ImapUnavailable);
});

test("IMAP-Sitzung: scheitert das Verbinden, wartet der nächste Versuch, statt Befehle aufzustauen", async () => {
  let attempts = 0;
  const session = new ImapSession(
    () => {
      attempts++;
      const server = new FakeImapServer();
      const c = server.client();
      c.connect = async () => {
        throw new Error("ECONNREFUSED 127.0.0.1:993");
      };
      return c;
    },
    { label: "imap.test:993", timeoutMs: 1_000 },
  );
  await assert.rejects(session.run("collect", async () => undefined), /IMAP-Verbindung zu imap\.test:993 fehlgeschlagen: ECONNREFUSED/);
  await assert.rejects(session.run("action", async () => undefined), /nächster Versuch in 1 s/);
  assert.equal(attempts, 1, "kein zweiter Versuch vor der Frist");
  await session.close();
});

/** A self-signed certificate for localhost, made with openssl; null when there is no openssl */
function selfSigned(dir: string): { key: Buffer; cert: Buffer } | null {
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost"], {
      stdio: "ignore",
    });
    return { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) };
  } catch {
    return null;
  }
}

test("IMAP-Sitzung: ein Server mit ungültigem Zertifikat scheitert mit klarer Meldung, außer tls_verify ist aus", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-tls-"));
  const pair = selfSigned(dir);
  if (!pair) {
    rmSync(dir, { recursive: true, force: true });
    t.skip("openssl fehlt");
    return;
  }
  // Greets like an IMAP server, then hangs up: enough to see whether the handshake went through
  const server: Server = createServer(pair, (socket) => {
    socket.end("* OK IMAP4rev1 ready\r\n");
  });
  // A handshake the client broke off leaves the server waiting: its sockets are closed by hand at the end
  const sockets = new Set<Socket>();
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("error", () => undefined);
  });
  server.on("tlsClientError", () => undefined);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const strict = new ImapMailAdapter({ host: "localhost", port, user: "u", password: "p", tls: true }, { timeoutMs: 5_000 });
    await assert.rejects(strict.folderState("INBOX"), (err: Error) => {
      assert.match(err.message, /TLS-Zertifikat des Servers ist nicht gültig/);
      assert.match(err.message, /tls_verify: false/);
      return true;
    });
    await strict.dispose();
    const trusting = new ImapMailAdapter({ host: "localhost", port, user: "u", password: "p", tls: true, tlsVerify: false }, { timeoutMs: 5_000 });
    await assert.rejects(trusting.folderState("INBOX"), (err: Error) => {
      assert.doesNotMatch(err.message, /Zertifikat/, "ohne Prüfung kommt die Verbindung durch den Handshake");
      return true;
    });
    await trusting.dispose();
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Closing while connecting, and no password without TLS ----------

test("IMAP-Sitzung: wird sie geschlossen, während sie verbindet, bleibt keine Verbindung offen", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  const session = new ImapSession(
    () => {
      const c = server.client();
      const connect = c.connect.bind(c);
      // A TLS connect takes a moment
      c.connect = async () => {
        await new Promise((r) => setTimeout(r, 50));
        await connect();
      };
      return c;
    },
    { label: "imap.test:993", timeoutMs: 2_000 },
  );
  let ran = false;
  const command = session.run("collect", async (client) => {
    ran = true;
    await client.mailboxOpen("INBOX");
  });
  await new Promise((r) => setTimeout(r, 10));
  // The source is rebuilt (sources.update) while its session connects
  await session.close();
  await assert.rejects(command, /Sitzung ist beendet/);
  assert.equal(ran, false, "der Befehl lief nicht mehr");
  assert.equal(server.clients.length, 1);
  assert.equal(server.clients[0]?.usable, false, "die eben gemachte Verbindung ist wieder zu");
});

test("IMAP ohne TLS: ohne STARTTLS-Angebot meldet sich Ergando nicht an, außer starttls ist ausdrücklich aus", async () => {
  // The options: STARTTLS is required without TLS from the start, never mixed with it
  assert.equal(imapFlowOptions({ ...CONFIG, tls: false }).doSTARTTLS, true);
  assert.equal(imapFlowOptions({ ...CONFIG, tls: false, starttls: false }).doSTARTTLS, false);
  assert.equal("doSTARTTLS" in imapFlowOptions(CONFIG), false);
  // A server on the plain port that does not offer STARTTLS (or a man in the middle that removed the offer)
  const lines: string[] = [];
  const sockets = new Set<Socket>();
  const server = createPlainServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.write("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN LOGIN] ready\r\n");
    socket.on("data", (data) => {
      for (const line of data.toString("utf8").split("\r\n").filter((l) => l.length > 0)) {
        lines.push(line);
        const [tag, command] = line.split(" ");
        if (command?.toUpperCase() === "CAPABILITY") socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN LOGIN\r\n${tag} OK done\r\n`);
        else socket.write(`${tag} NO nicht hier\r\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const strict = new ImapMailAdapter({ host: "127.0.0.1", port, user: "u", password: "geheim", tls: false }, { timeoutMs: 5_000 });
    await assert.rejects(strict.folderState("INBOX"), (err: Error) => {
      assert.match(err.message, /bietet kein STARTTLS an/);
      assert.match(err.message, /starttls: false/);
      return true;
    });
    await strict.dispose();
    assert.ok(!lines.some((l) => /geheim/.test(l) || /LOGIN|AUTHENTICATE/i.test(l.split(" ")[1] ?? "")), `kein Passwort im Klartext: ${lines.join(" | ")}`);
    // Plain text only on purpose: then the login goes out (and this server refuses it)
    const plain = new ImapMailAdapter({ host: "127.0.0.1", port, user: "u", password: "geheim", tls: false, starttls: false }, { timeoutMs: 5_000 });
    await assert.rejects(plain.folderState("INBOX"));
    await plain.dispose();
    assert.ok(lines.some((l) => /LOGIN|AUTHENTICATE/i.test(l.split(" ")[1] ?? "")), "mit starttls: false meldet es sich an");
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
  }
});
