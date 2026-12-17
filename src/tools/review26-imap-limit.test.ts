// A sign-in refused for now, but not with one of the codes of RFC 5530, is no
// refused sign-in. Gmail answers a LOGIN beyond its connections per account
// with "NO [ALERT] Too many simultaneous connections. (Failure)" (the wording
// as reported publicly; not tried against a live server here). Taken as a
// refused sign-in, it would make the connection of the passes wait a minute
// (2, 4 … 30 after more), fail a run's actions on the mailbox at once in
// between, and stop the watch after three. With several core processes each
// mailbox has more connections, so the limit is nearer.

import { strict as assert } from "node:assert";
import test from "node:test";
import { ImapSession, isAuthFailure } from "./imap-session.js";
import { FakeImapServer, loginRefused } from "../testing/fake-imap.js";

const LABEL = "imap.test:993";
const tooMany = (): Error => loginRefused("Too many simultaneous connections. (Failure)", "ALERT");

test("„[ALERT] Too many simultaneous connections“ ist keine abgelehnte Anmeldung (wie UNAVAILABLE)", () => {
  assert.equal(isAuthFailure(tooMany()), false);
});

test("Nach „zu viele Verbindungen“ meldet sich die Aktion eines Laufs an, sobald der Server wieder annimmt (kurze Wartezeit, nicht eine Minute)", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.refuseLogin = (c) => (c.role === "command" ? tooMany() : false);
  // The real first wait of a refused sign-in: one minute
  const s = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, settleMs: 20 });
  try {
    await assert.rejects(s.run("collect", async () => 1));
    // The user's phone logs out: the server takes sign-ins again
    server.refuseLogin = undefined;
    // Past the short wait after a connection error (1 s)
    await new Promise((r) => setTimeout(r, 1_100));
    const got = await s.run("action", async () => 2).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    assert.equal(got, 2, `a run's action a second later signs in (got: ${String(got)}; sign_in: ${JSON.stringify(s.signInWait())})`);
  } finally {
    await s.close();
  }
});
