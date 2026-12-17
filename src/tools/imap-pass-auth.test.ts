// The passes of a mailbox and a sign-in the server refuses: signing in with a
// wrong password with every pass, every minute, can lock an account at a
// provider that counts failed sign-ins. So a refusal makes the connection of
// the queues wait a minute, then two, four … at most thirty, and
// commands in between fail at once and say why and when it signs in again. A
// refusal for now (RFC 5530: UNAVAILABLE) and a connection that breaks keep the
// short waits; a test of the source that signs in begins anew at once, as a
// changed source or credential does (a new session). sources.get and
// sources.list name the wait. The units here are 100 ms instead of a minute,
// and the waits of the queues go by the test's clock (on a loaded machine the
// bounds of real waits would fail now and then).

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { ImapSession, authWaitMs } from "./imap-session.js";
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

const saidAs = (key: string) => (err: unknown) => err instanceof SaidError && err.said.key === key;

function session(server: FakeImapServer, now?: () => number): ImapSession {
  return new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, settleMs: 20, authRetryMs: UNIT, ...(now ? { now } : {}) });
}

/** How long the wait after the last refusal is, by the session's clock */
const waitOf = (wait: { last_at: string; retry_at: string | null }): number => Date.parse(wait.retry_at!) - Date.parse(wait.last_at);

test("authWaitMs: 1, 2, 4, 8, 16 Minuten, dann höchstens 30", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 40].map((n) => authWaitMs(n) / 60_000),
    [1, 2, 4, 8, 16, 30, 30, 30],
  );
  assert.equal(authWaitMs(3, UNIT), 4 * UNIT);
});

test("Abholen: nach einer abgelehnten Anmeldung wartet die Verbindung der Durchläufe eine Einheit, dann zwei, vier; Befehle dazwischen scheitern sofort, ohne Anmeldung, und sagen warum und wann; angenommen beginnt die Zählung neu", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.refuseLogin = (c) => c.role === "command";
  let now = Date.parse("2026-12-17T08:00:00.000Z");
  const s = session(server, () => now);
  const logins = (): number => server.logins.get("command") ?? 0;
  try {
    assert.equal(s.signInWait(), null);
    // The first pass signs in and is refused: the server's words
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_failed"));
    assert.equal(logins(), 1);
    let wait = s.signInWait()!;
    assert.equal(wait.refused, 1);
    assert.equal(wait.since, wait.last_at);
    assert.equal(wait.last_at, new Date(now).toISOString());
    assert.equal(waitOf(wait), authWaitMs(1, UNIT), "one unit");
    assert.equal(say("de", wait.error), `IMAP ${LABEL}: der Server hat die Anmeldung abgelehnt: [AUTHENTICATIONFAILED] Invalid credentials (Failure)`);
    assert.equal(say("en", wait.error), `IMAP ${LABEL}: the server refused the sign-in: [AUTHENTICATIONFAILED] Invalid credentials (Failure)`);

    // A pass and a run's action in the wait: at once, without a sign-in, saying why and when
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_wait"));
    await assert.rejects(s.run("action", async () => 1), (err: unknown) => {
      assert.ok(err instanceof SaidError);
      assert.equal(say("de", err.said), `IMAP ${LABEL}: der Server hat die Anmeldung abgelehnt ([AUTHENTICATIONFAILED] Invalid credentials (Failure)); Ergando meldet sich in 1 min wieder an`);
      assert.equal(say("en", err.said), `IMAP ${LABEL}: the server refused the sign-in ([AUTHENTICATIONFAILED] Invalid credentials (Failure)); Ergando signs in again in 1 min`);
      return true;
    });
    assert.equal(logins(), 1, "no sign-in during the wait");

    // One moment before its end the wait holds; after it: one sign-in, refused again, two units
    now += UNIT - 1;
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_wait"));
    assert.equal(logins(), 1);
    now += 1;
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_failed"));
    assert.equal(logins(), 2);
    wait = s.signInWait()!;
    assert.equal(wait.refused, 2);
    assert.equal(Date.parse(wait.last_at) - Date.parse(wait.since), UNIT);
    assert.equal(waitOf(wait), authWaitMs(2, UNIT), "two units");
    await assert.rejects(s.run("collect", async () => 1), (err: unknown) => err instanceof SaidError && say("de", err.said).includes("2-mal in Folge abgelehnt"));
    now += 2 * UNIT;
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_failed"));
    assert.equal(logins(), 3);
    assert.equal(waitOf(s.signInWait()!), authWaitMs(3, UNIT), "four units");

    // The server takes the sign-in again: after the wait it signs in, and the count begins anew
    server.refuseLogin = undefined;
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_wait"));
    now += 4 * UNIT;
    assert.equal(await s.run("collect", async () => 2), 2);
    assert.equal(logins(), 4);
    assert.equal(s.signInWait(), null);
    server.refuseLogin = (c) => c.role === "command";
    server.newest("command")!.break();
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_failed"));
    assert.equal(s.signInWait()?.refused, 1, "one again, not four");
  } finally {
    await s.close();
  }
});

test("Abholen: eine Ablehnung für jetzt (UNAVAILABLE) und ein anderer Fehler beim Verbinden behalten die kurzen Wartezeiten; retrySignIn beginnt nach Ablehnungen sofort neu", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.refuseLogin = () => loginRefused("Temporary authentication failure", "UNAVAILABLE");
  let now = Date.parse("2026-12-17T08:00:00.000Z");
  const s = session(server, () => now);
  const logins = (): number => server.logins.get("command") ?? 0;
  try {
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.connect_failed"));
    assert.equal(s.signInWait(), null, "a refusal for now is no refused sign-in");
    await assert.rejects(s.run("collect", async () => 1), (err: unknown) => err instanceof SaidError && err.said.key === "imap.retry_in" && say("en", err.said).endsWith("next attempt in 1 s"));
    now += 1_000;
    server.refuseLogin = () => new Error("ECONNREFUSED 127.0.0.1:993");
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.connect_failed"));
    assert.equal(s.signInWait(), null);
    assert.equal(logins(), 2);
    await assert.rejects(s.run("collect", async () => 1), (err: unknown) => err instanceof SaidError && say("en", err.said).endsWith("next attempt in 2 s"));

    // Refused for real, then a test of the source signed in elsewhere: the next pass signs in at once
    now += 2_000;
    server.refuseLogin = () => true;
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_failed"));
    assert.equal(logins(), 3);
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_wait"));
    server.refuseLogin = undefined;
    s.retrySignIn();
    assert.equal(s.signInWait(), null);
    assert.equal(await s.run("collect", async () => 3), 3);
    assert.equal(logins(), 4);
  } finally {
    await s.close();
  }
});

test("Abholen: retrySignIn holt auch einen Wächter aus seiner Ruhe nach drei Ablehnungen", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.refuseLogin = (c) => c.role === "watch";
  // The real first wait (a minute); the test's clock jumps an hour with every look while the refusals come, so the
  // watch signs in again at once; then it stands still: a watch that still counted its refusals would wait 4 minutes
  let step = 3_600_000;
  let now = Date.parse("2026-12-17T08:00:00.000Z");
  const s = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, settleMs: 20, now: () => (now += step) });
  const watchLogins = (): number => server.logins.get("watch") ?? 0;
  try {
    s.watch("INBOX", () => {});
    const end = Date.now() + 30_000;
    while (s.watchState()?.reason !== "auth_failed" && Date.now() < end) await sleep(5);
    assert.equal(s.watchState()?.reason, "auth_failed");
    assert.equal(watchLogins(), 3);
    step = 0;
    server.refuseLogin = undefined;
    s.retrySignIn();
    const idle = Date.now() + 30_000;
    while (s.watchState()?.mode !== "idle" && Date.now() < idle) await sleep(5);
    assert.equal(s.watchState()?.mode, "idle", "at once, not 4 minutes after the last refusal");
    assert.equal(watchLogins(), 4);
  } finally {
    await s.close();
  }
});

// ---------- Behind the trigger code, and what the API says ----------

async function source(app: FastifyInstance, lang: string): Promise<Json> {
  const res = await app.inject({ method: "GET", url: "/api/sources/postfach", headers: { authorization: `Bearer ${TOKEN}`, "accept-language": lang } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ source: Json }>().source;
}

async function listed(app: FastifyInstance, lang: string): Promise<Json | undefined> {
  const res = await app.inject({ method: "GET", url: "/api/sources", headers: { authorization: `Bearer ${TOKEN}`, "accept-language": lang } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ sources: Json[] }>().sources.find((x) => x.name === "postfach");
}

test("Abholen im Daemon: abgelehnte Anmeldungen der Durchläufe nennen sources.get und sources.list auf Deutsch und Englisch; ein Durchlauf in der Wartezeit meldet sich nicht an; ein Test, der sich anmeldet, und eine geänderte Quelle beginnen sofort neu", () =>
  withServer(async (rt, app) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    server.refuseLogin = (c) => c.role === "command";
    const { db } = (rt.store as MongoStateStore).connection();
    const triggers = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, {
      db,
      inbox: rt.inbox,
      imapClient: () => (role) => server.client(role),
      imapWatch: { settleMs: 20, authRetryMs: 60_000 },
      testTimeoutMs: 2_000,
    });
    await rt.triggers.disposeAll();
    rt.triggers = triggers;
    process.env.ERGANDO_TEST_IMAP_PASS = "falsch";
    const save = async (params: Json = {}) => {
      const saved = await rt.agentRegistry.saveSource({ name: "postfach", kind: "imap", params: { host: "postfach.imap.test", user: "postfach@example.de", password: "${env:ERGANDO_TEST_IMAP_PASS}", idle: false, ...params } });
      assert.ok(saved.ok, JSON.stringify(saved));
    };
    const logins = (): number => server.logins.get("command") ?? 0;
    await save();
    await triggers.refresh();
    try {
      assert.equal((await source(app, "de")).sign_in, undefined, "nothing refused yet");
      // A pass is refused: its error in the server's words, the wait in sources.get and sources.list
      let pass = await triggers.pollAll(async () => {});
      assert.equal(pass.errors.length, 1, JSON.stringify(pass.errors));
      assert.equal(logins(), 1);
      const de = (await source(app, "de")).sign_in as Json;
      assert.equal(de.refused, 1);
      assert.equal(de.error, "IMAP postfach.imap.test:993: der Server hat die Anmeldung abgelehnt: [AUTHENTICATIONFAILED] Invalid credentials (Failure)");
      assert.equal(Date.parse(String(de.retry_at)) - Date.parse(String(de.last_at)), 60_000, "a minute");
      assert.ok(Date.parse(String(de.retry_at)) > Date.now(), "still to come");
      assert.equal(((await source(app, "en")).sign_in as Json).error, "IMAP postfach.imap.test:993: the server refused the sign-in: [AUTHENTICATIONFAILED] Invalid credentials (Failure)");
      assert.deepEqual(((await listed(app, "en"))?.sign_in as Json | undefined)?.refused, 1);

      // A pass in the wait signs in nowhere; its failure says why and when
      pass = await triggers.pollAll(async () => {});
      assert.equal(logins(), 1, "no sign-in during the wait");
      assert.match(pass.errors[0] ?? "", /der Server hat die Anmeldung abgelehnt \(\[AUTHENTICATIONFAILED\] Invalid credentials \(Failure\)\); Ergando meldet sich in 1 min wieder an$/);
      const fetch = (await source(app, "de")).fetch as Json;
      assert.equal(fetch.ok, false);
      assert.match(String(fetch.error), /Ergando meldet sich in 1 min wieder an$/);

      // A test whose sign-in the server refuses too: the wait stays
      const refused = await app.inject({ method: "POST", url: "/api/sources/postfach/test", headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" } });
      assert.equal(refused.statusCode, 200, refused.body);
      assert.equal(refused.json<{ ok: boolean }>().ok, false);
      assert.equal(((await source(app, "de")).sign_in as Json | undefined)?.refused, 1);

      // The password is right again at the server: a test signs in, and the passes begin anew at once
      server.refuseLogin = undefined;
      const tested = await app.inject({ method: "POST", url: "/api/sources/postfach/test", headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" } });
      assert.equal(tested.statusCode, 200, tested.body);
      assert.equal(tested.json<{ ok: boolean }>().ok, true, tested.body);
      assert.equal((await source(app, "de")).sign_in, undefined);
      const before = logins();
      pass = await triggers.pollAll(async () => {});
      assert.deepEqual(pass.errors, []);
      assert.equal(logins(), before + 1, "the pass signed in at once");
      assert.equal((await listed(app, "de"))?.sign_in, undefined);

      // Refused again, then the source changes: built anew, the next pass signs in at once
      server.refuseLogin = (c) => c.role === "command";
      server.newest("command")!.break();
      await triggers.pollAll(async () => {});
      assert.equal(((await source(app, "de")).sign_in as Json | undefined)?.refused, 1);
      const refusedAt = logins();
      await save({ max_emails: 5 });
      await triggers.refresh();
      assert.equal((await source(app, "de")).sign_in, undefined, "a new session");
      await triggers.pollAll(async () => {});
      assert.equal(logins(), refusedAt + 1, "signed in at once");
    } finally {
      await triggers.disposeAll();
      delete process.env.ERGANDO_TEST_IMAP_PASS;
    }
  }));
