// The wait for news of a mailbox and a sign-in the server refuses: a waiting
// connection that signs in every 30 s beside the passes with a wrong password
// can lock an account at a provider that counts failed sign-ins. So a
// refused sign-in makes it wait a minute, then two, and after the third in a
// row it signs in no more; the passes go on and say why, in the server's words
// instead of "Command failed". A pass that signs in again lets it try once
// more, its waits doubling on; a changed source or credential begins anew.
// sources.get names the state and the reason. A refusal for now (RFC 5530:
// UNAVAILABLE) and a connection that breaks keep the short waits. The units
// here are 100 ms instead of a minute; the classification is checked against
// the real ImapFlow and a server on a socket.

import { strict as assert } from "node:assert";
import test from "node:test";
import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { AUTH_STOP_AFTER, ImapSession, isAuthFailure, type ImapRole } from "./imap-session.js";
import { ImapMailAdapter } from "./mail-imap.js";
import { FakeImapServer, loginRefused } from "../testing/fake-imap.js";
import { TOKEN, withServer } from "../testing/server.js";
import { buildTriggerRegistry } from "../triggers/index.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import { say, SaidError } from "../i18n/said.js";

type Json = Record<string, unknown>;

const LABEL = "imap.test:993";
/** The first wait after a refused sign-in, instead of a minute */
const UNIT = 100;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until `cond` holds, at most `ms`; whether it did */
async function until(cond: () => boolean, ms = 2_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(5);
  }
  return cond();
}

/** A session on a fake server whose sign-ins of the watch are timed */
function timedSession(server: FakeImapServer): { session: ImapSession; tries: number[] } {
  const tries: number[] = [];
  const session = new ImapSession(
    (role: ImapRole) => {
      if (role === "watch") tries.push(Date.now());
      return server.client(role);
    },
    { label: LABEL, timeoutMs: 500, settleMs: 20, authRetryMs: UNIT },
  );
  return { session, tries };
}

const gaps = (tries: number[]): number[] => tries.slice(1).map((t, i) => t - tries[i]!);

test("Wächter: eine abgelehnte Anmeldung wartet eine Einheit, dann zwei, nach der dritten meldet er sich nicht mehr an; das Abholen scheitert weiter und sagt, warum", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.refuseLogin = () => true;
  const { session, tries } = timedSession(server);
  session.watch("INBOX", () => {});
  try {
    assert.ok(await until(() => session.watchState()?.reason === "failed"));
    const first = session.watchState()!;
    assert.equal(first.error?.key, "imap.auth_failed");
    const wait = Date.parse(first.retry_at!) - Date.now();
    assert.ok(wait > UNIT / 2 && wait <= UNIT, `the first wait is one unit, not the second of a broken connection (${wait} ms)`);
    assert.ok(await until(() => session.watchState()?.reason === "auth_failed", 30 * UNIT));
    assert.equal(tries.length, AUTH_STOP_AFTER, "three sign-ins");
    const [one, two] = gaps(tries);
    assert.ok(one! >= UNIT - 5 && two! >= 2 * UNIT - 5, `the waits double: ${JSON.stringify(gaps(tries))}`);
    const stopped = session.watchState()!;
    assert.equal(stopped.mode, "polling");
    assert.equal(stopped.retry_at, undefined, "no attempt of its own ahead");
    assert.equal(say("de", stopped.error!), `IMAP ${LABEL}: der Server hat die Anmeldung abgelehnt: [AUTHENTICATIONFAILED] Invalid credentials (Failure)`);
    assert.equal(say("en", stopped.error!), `IMAP ${LABEL}: the server refused the sign-in: [AUTHENTICATIONFAILED] Invalid credentials (Failure)`);

    // A pass goes on and says why, in the server's words; its refused sign-in wakes nothing
    await assert.rejects(session.run("collect", async () => 1), (err: unknown) => err instanceof SaidError && err.said.key === "imap.auth_failed");
    await sleep(10 * UNIT);
    assert.equal(tries.length, AUTH_STOP_AFTER, "no sign-in of its own, also long after");
    assert.equal(session.watchState()?.reason, "auth_failed");
  } finally {
    await session.close();
  }
});

test("Wächter: meldet sich das Abholen neu an, versucht er es noch einmal, frühestens 4 und dann 8 Einheiten nach der letzten Ablehnung, und wartet danach wieder per IDLE; eine stehende Verbindung des Abholens weckt ihn nicht", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.refuseLogin = (c) => c.role === "watch";
  const { session, tries } = timedSession(server);
  const passes = (): number => server.logins.get("command") ?? 0;
  try {
    // A pass before the watch: its connection stands
    assert.equal(await session.run("collect", async (c) => c.usable), true);
    session.watch("INBOX", () => {});
    assert.ok(await until(() => session.watchState()?.reason === "auth_failed", 30 * UNIT));
    assert.equal(tries.length, 3);

    // Passes on the standing connection sign in nowhere: the watch stays as it is
    await session.run("collect", async () => 1);
    await sleep(6 * UNIT);
    assert.deepEqual([tries.length, passes()], [3, 1]);

    // The pass's connection breaks and signs in anew: the watch tries again, its wait of 4 units long over; refused
    server.newest("command")!.break();
    await session.run("collect", async () => 1);
    assert.equal(passes(), 2);
    assert.ok(await until(() => tries.length === 4, 10 * UNIT));
    assert.ok(await until(() => session.watchState()?.reason === "auth_failed"));
    assert.ok(tries[3]! - tries[2]! >= 4 * UNIT - 5, JSON.stringify(gaps(tries)));

    // At once again, the server now takes the watch's sign-in: not before 8 units after the last refusal, then IDLE
    server.refuseLogin = undefined;
    server.newest("command")!.break();
    await session.run("collect", async () => 1);
    assert.ok(await until(() => session.watchState()?.mode === "idle", 30 * UNIT));
    assert.equal(tries.length, 5);
    assert.ok(tries[4]! - tries[3]! >= 8 * UNIT - 5, `the wait doubled on: ${JSON.stringify(gaps(tries))}`);

    // Signed in, the count starts over: a later refusal waits one unit again
    server.refuseLogin = (c) => c.role === "watch";
    server.newest("watch")!.break();
    assert.ok(await until(() => tries.length === 6, 30 * UNIT));
    assert.ok(await until(() => session.watchState()?.reason === "failed" && session.watchState()?.error?.key === "imap.auth_failed"));
    const wait = Date.parse(session.watchState()!.retry_at!) - Date.now();
    assert.ok(wait <= UNIT, `one unit again (${wait} ms)`);
  } finally {
    await session.close();
  }
});

test("Wächter: eine Ablehnung für jetzt (UNAVAILABLE), eine Verbindung, die beim Anmelden bricht, und ein anderer Fehler sind keine abgelehnte Anmeldung", () => {
  assert.equal(isAuthFailure(loginRefused()), true);
  assert.equal(isAuthFailure(loginRefused("Login is disabled", "PRIVACYREQUIRED")), true);
  assert.equal(isAuthFailure(Object.assign(new Error("No password configured"), { authenticationFailed: true })), true, "ImapFlow's own refusal before a LOGIN");
  assert.equal(isAuthFailure(loginRefused("Temporary authentication failure", "UNAVAILABLE")), false);
  assert.equal(isAuthFailure(Object.assign(new Error("Connection not available"), { authenticationFailed: true, code: "NoConnection" })), false);
  assert.equal(isAuthFailure(Object.assign(new Error("Already logged out"), { authenticationFailed: true })), false);
  assert.equal(isAuthFailure(new Error("ECONNREFUSED 127.0.0.1:993")), false);
  assert.equal(isAuthFailure(Object.assign(new Error("Command failed"), { responseStatus: "NO", responseText: "Some messages could not be FETCHed (Failure)" })), false);
});

/** A plain IMAP server that offers IDLE, writes down each LOGIN and refuses it with `answer`; nothing else works there */
async function refusingServer(answer: string): Promise<{ port: number; logins: number; close: () => void }> {
  const sockets = new Set<Socket>();
  const state = { port: 0, logins: 0, close: () => {} };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.write("* OK [CAPABILITY IMAP4rev1 IDLE] ready\r\n");
    let buffered = "";
    socket.on("data", (data) => {
      buffered += data.toString("utf8");
      let at: number;
      while ((at = buffered.indexOf("\r\n")) >= 0) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 2);
        const [tag, command] = line.split(" ");
        const verb = (command ?? "").toUpperCase();
        if (verb === "CAPABILITY") socket.write(`* CAPABILITY IMAP4rev1 IDLE\r\n${tag} OK done\r\n`);
        else if (verb === "LOGIN") {
          state.logins++;
          socket.write(`${tag} ${answer}\r\n`);
        } else if (verb === "LOGOUT") {
          socket.write(`* BYE\r\n${tag} OK bye\r\n`);
          socket.end();
        } else socket.write(`${tag} BAD nicht hier\r\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  state.port = (server.address() as AddressInfo).port;
  state.close = () => {
    for (const s of sockets) s.destroy();
    server.close();
  };
  return state;
}

test("Wächter mit ImapFlow: NO [AUTHENTICATIONFAILED] gilt als abgelehnte Anmeldung, nach drei ruht er; NO [UNAVAILABLE] wartet wie ein Verbindungsfehler", async () => {
  const refusing = await refusingServer("NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)");
  const adapter = new ImapMailAdapter({ host: "127.0.0.1", port: refusing.port, user: "postfach@example.de", password: "falsch", tls: false, starttls: false }, { timeoutMs: 2_000, settleMs: 20, authRetryMs: UNIT });
  try {
    adapter.watch("INBOX", () => {});
    assert.ok(await until(() => adapter.watchState()?.reason === "auth_failed", 50 * UNIT), JSON.stringify(adapter.watchState()));
    assert.equal(refusing.logins, AUTH_STOP_AFTER);
    const label = `127.0.0.1:${refusing.port}`;
    assert.equal(say("en", adapter.watchState()!.error!), `IMAP ${label}: the server refused the sign-in: [AUTHENTICATIONFAILED] Invalid credentials (Failure)`);
    await sleep(8 * UNIT);
    assert.equal(refusing.logins, AUTH_STOP_AFTER, "no more sign-ins");
  } finally {
    await adapter.dispose();
    refusing.close();
  }

  const unavailable = await refusingServer("NO [UNAVAILABLE] Temporary authentication failure");
  const other = new ImapMailAdapter({ host: "127.0.0.1", port: unavailable.port, user: "postfach@example.de", password: "x", tls: false, starttls: false }, { timeoutMs: 2_000, settleMs: 20, authRetryMs: UNIT });
  try {
    other.watch("INBOX", () => {});
    assert.ok(await until(() => other.watchState()?.reason === "failed", 20 * UNIT), JSON.stringify(other.watchState()));
    const st = other.watchState()!;
    assert.equal(st.error?.key, "imap.connect_failed");
    const wait = Date.parse(st.retry_at!) - Date.now();
    assert.ok(wait > 500 && wait <= 1_000, `the short wait of a connection that failed (${wait} ms)`);
  } finally {
    await other.dispose();
    unavailable.close();
  }
});

// ---------- Behind the trigger code, and what the API says ----------

async function watchOf(app: FastifyInstance, lang: string): Promise<Json> {
  const res = await app.inject({ method: "GET", url: "/api/sources/postfach", headers: { authorization: `Bearer ${TOKEN}`, "accept-language": lang } });
  assert.equal(res.statusCode, 200, res.body);
  return (res.json<{ source: Json }>().source.watch ?? {}) as Json;
}

test("Wächter im Daemon: nach drei abgelehnten Anmeldungen ruht er, bis sich die Quelle oder ihr Passwort ändert; die Durchläufe melden ihren Fehler weiter; sources.get nennt Zustand und Grund auf Deutsch und Englisch", () =>
  withServer(async (rt, app) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    server.refuseLogin = () => true;
    const { db } = (rt.store as MongoStateStore).connection();
    const triggers = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, {
      db,
      inbox: rt.inbox,
      imapClient: () => (role) => server.client(role),
      imapWatch: { settleMs: 20, authRetryMs: UNIT },
      testTimeoutMs: 2_000,
    });
    await rt.triggers.disposeAll();
    rt.triggers = triggers;
    process.env.ERGANDO_TEST_IMAP_AUTH = "falsch";
    const save = async (params: Json = {}) => {
      const saved = await rt.agentRegistry.saveSource({ name: "postfach", kind: "imap", params: { host: "postfach.imap.test", user: "postfach@example.de", password: "${env:ERGANDO_TEST_IMAP_AUTH}", ...params } });
      assert.ok(saved.ok, JSON.stringify(saved));
    };
    const watchLogins = (): number => server.logins.get("watch") ?? 0;
    await save();
    await triggers.refresh();
    await triggers.watch!(() => {});
    try {
      assert.ok(await until(() => triggers.watching!("postfach")?.reason === "auth_failed", 30 * UNIT));
      let got = await watchOf(app, "de");
      assert.deepEqual([got.mode, got.reason, got.retry_at], ["polling", "auth_failed", undefined]);
      assert.equal(got.error, "IMAP postfach.imap.test:993: der Server hat die Anmeldung abgelehnt: [AUTHENTICATIONFAILED] Invalid credentials (Failure)");
      got = await watchOf(app, "en");
      assert.equal(got.error, "IMAP postfach.imap.test:993: the server refused the sign-in: [AUTHENTICATIONFAILED] Invalid credentials (Failure)");

      // A pass goes on and reports its failure, in the server's words now
      const pass = await triggers.pollAll(async () => {});
      assert.equal(pass.errors.length, 1, JSON.stringify(pass.errors));
      assert.match(say("de", pass.errors[0]!), /der Server hat die Anmeldung abgelehnt: \[AUTHENTICATIONFAILED\]/);
      // Nothing changed: the source stays as built, its watch signs in no more
      await triggers.refresh();
      await sleep(8 * UNIT);
      assert.equal(watchLogins(), 3);
      assert.equal(triggers.watching!("postfach")?.reason, "auth_failed");

      // The source changes: built anew, its watch begins anew (and is refused anew)
      await save({ max_emails: 5 });
      await triggers.refresh();
      assert.ok(await until(() => watchLogins() === 4));
      assert.ok(await until(() => triggers.watching!("postfach")?.reason === "auth_failed", 30 * UNIT));
      assert.equal(watchLogins(), 6);

      // The password the reference names changes, and the server takes it: built anew, waiting with IDLE
      process.env.ERGANDO_TEST_IMAP_AUTH = "richtig";
      server.refuseLogin = undefined;
      await triggers.refresh();
      assert.ok(await until(() => triggers.watching!("postfach")?.mode === "idle"));
      assert.equal(watchLogins(), 7);
      assert.equal((await watchOf(app, "de")).mode, "idle");
    } finally {
      await triggers.watch!(null);
      await triggers.disposeAll();
      delete process.env.ERGANDO_TEST_IMAP_AUTH;
    }
  }));
