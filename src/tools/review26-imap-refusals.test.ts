// Beyond review26-imap-limit.test.ts: a refused sign-in is told apart by its
// code and, without one, by its words. Too many connections at once, "try again
// later" and a mailbox the provider has not reached yet are refusals for now
// (the short waits of a connection that failed); words about the password or
// the account are refusals. A refusal that says neither ("NO LOGIN failed.",
// as Microsoft 365 answers a wrong password and at times a hiccup of its own)
// stays a refusal, but a run's action may sign in once more in its wait: only
// the second refusal in a row holds the actions too. The clock of the waits is
// the test's.

import { strict as assert } from "node:assert";
import test from "node:test";
import { ImapSession, isAuthFailure, refusalOf } from "./imap-session.js";
import { FakeImapServer, loginRefused } from "../testing/fake-imap.js";
import { say, SaidError } from "../i18n/said.js";

const LABEL = "imap.test:993";

const saidAs = (key: string) => (err: unknown) => err instanceof SaidError && err.said.key === key;

test("Ablehnungen nach Code und Wortlaut, wie Gmail, Microsoft 365 und Dovecot sie geben", () => {
  const cases: Array<[string, string, ReturnType<typeof refusalOf>]> = [
    ["Too many simultaneous connections. (Failure)", "ALERT", "for_now"],
    ["Too many simultaneous connections. (Failure)", "", "for_now"],
    ["Maximum number of connections from user+IP exceeded", "", "for_now"],
    ["User is authenticated but not connected.", "", "for_now"],
    ["Server busy, try again later", "", "for_now"],
    ["Temporary authentication failure", "UNAVAILABLE", "for_now"],
    ["Too many connections", "LIMIT", "for_now"],
    ["Invalid credentials (Failure)", "AUTHENTICATIONFAILED", "refused"],
    ["Invalid credentials (Failure)", "ALERT", "refused"],
    ["Authentication failed.", "AUTHENTICATIONFAILED", "refused"],
    ["Account is temporarily locked, try again later", "", "refused"],
    ["Too many login failures, try again later", "", "refused"],
    ["Web login required: https://support.example/78754", "ALERT", "unclear"],
    ["LOGIN failed.", "", "unclear"],
  ];
  for (const [text, code, kind] of cases) {
    const err = loginRefused(text, code);
    assert.equal(refusalOf(err), kind, `${code ? `[${code}] ` : ""}${text}`);
    assert.equal(isAuthFailure(err), kind !== "for_now", text);
  }
  assert.equal(refusalOf(new Error("ECONNREFUSED 127.0.0.1:993")), null, "no refusal at all");
});

test("„zu viele Verbindungen“ wartet kurz, in den Worten des Servers, und zählt nicht als abgelehnte Anmeldung", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.refuseLogin = () => loginRefused("Too many simultaneous connections. (Failure)", "ALERT");
  let now = 1_000_000;
  const s = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, settleMs: 20, now: () => now });
  try {
    await assert.rejects(s.run("collect", async () => 1), (err: unknown) => {
      assert.ok(err instanceof SaidError && err.said.key === "imap.connect_failed", String(err));
      assert.equal(say("de", err.said), `IMAP-Verbindung zu ${LABEL} fehlgeschlagen: [ALERT] Too many simultaneous connections. (Failure)`);
      return true;
    });
    assert.equal(s.signInWait(), null, "no refused sign-in");
    await assert.rejects(s.run("action", async () => 1), saidAs("imap.retry_in"));
    now += 1_001;
    server.refuseLogin = undefined;
    assert.equal(await s.run("action", async () => 2), 2, "a second later it signs in");
  } finally {
    await s.close();
  }
});

test("Nach einer Ablehnung ohne Code („LOGIN failed.“) warten die Durchläufe, eine Aktion meldet sich noch einmal an; erst die zweite Ablehnung in Folge hält auch die Aktionen an", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.refuseLogin = () => loginRefused("LOGIN failed.", "");
  let now = 1_000_000;
  const s = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, settleMs: 20, now: () => now });
  const logins = (): number => server.logins.get("command") ?? 0;
  try {
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_failed"));
    assert.equal(s.signInWait()?.refused, 1);
    // A pass in the wait: at once, without a sign-in
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_wait"));
    assert.equal(logins(), 1);
    // A run's action tries once more: refused again, now the actions wait as well
    await assert.rejects(s.run("action", async () => 1), saidAs("imap.auth_failed"));
    assert.equal(logins(), 2);
    assert.equal(s.signInWait()?.refused, 2);
    assert.equal(Date.parse(s.signInWait()!.retry_at!) - now, 2 * 60_000, "two minutes");
    await assert.rejects(s.run("action", async () => 1), saidAs("imap.auth_wait"));
    assert.equal(logins(), 2, "no third sign-in in the wait");

    // The server takes the sign-in again: after the wait an action signs in, and the count begins anew
    now += 2 * 60_000;
    server.refuseLogin = undefined;
    assert.equal(await s.run("action", async () => 3), 3);
    assert.equal(logins(), 3);
    assert.equal(s.signInWait(), null);

    // A refusal that names the credential holds the actions at once
    server.newest("command")!.break();
    server.refuseLogin = () => true;
    await assert.rejects(s.run("collect", async () => 1), saidAs("imap.auth_failed"));
    assert.equal(s.signInWait()?.refused, 1);
    await assert.rejects(s.run("action", async () => 1), saidAs("imap.auth_wait"));
    assert.equal(logins(), 4, "no sign-in of the action");
  } finally {
    await s.close();
  }
});
