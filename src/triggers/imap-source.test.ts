// A mailbox source over IMAP behind the real trigger code, against a fake
// server: a mail the server will not hand out holds
// back neither new mail nor the backfill for good. It is tried again for three
// passes (a server that only stumbles hands it out then), after that the
// source goes on without it and says so; nothing behind it is lost. A server
// that refuses every mail makes the passes fail, and no mail is passed over.

import { strict as assert } from "node:assert";
import test from "node:test";
import { withServer } from "../testing/server.js";
import { buildTriggerRegistry, type TriggerRegistry } from "./index.js";
import { FakeImapServer } from "../testing/fake-imap.js";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";

const NAME = "postfach";

async function imapSource(rt: Runtime, server: FakeImapServer): Promise<{ triggers: TriggerRegistry; poll: () => Promise<string[]> }> {
  process.env.ERGANDO_TEST_IMAP_PASSWORD = "geheim";
  const { db } = (rt.store as MongoStateStore).connection();
  const triggers = buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, { db, inbox: rt.inbox, imapClient: () => () => server.client() });
  const saved = await rt.agentRegistry.saveSource({ name: NAME, kind: "imap", params: { host: "imap.test", user: "postfach@example.de", password: "${env:ERGANDO_TEST_IMAP_PASSWORD}" } });
  assert.ok(saved.ok, JSON.stringify(saved));
  const loaded = await triggers.refresh();
  assert.deepEqual(loaded.errors, []);
  const poll = async (): Promise<string[]> => {
    const got: string[] = [];
    const res = await triggers.pollAll(async (items) => {
      got.push(...items.map((i) => i.payload.subject));
      await rt.inbox.ingest(items);
    });
    assert.deepEqual(res.errors, []);
    return got;
  };
  return { triggers, poll };
}

async function warnings(fn: () => Promise<void>): Promise<string[]> {
  const caught: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    caught.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return caught;
}

test("IMAP-Quelle: eine neue Mail, die der Server nicht herausgibt, wird dreimal versucht, dann geht es ohne sie weiter", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const { triggers, poll } = await imapSource(rt, server);
    try {
      assert.deepEqual(await poll(), [], "neu angebunden: die Marke steht oben");
      server.deliver("INBOX", "neu-1@example.de", "Neu 1");
      server.deliver("INBOX", "kaputt@example.de", "Kaputt");
      server.deliver("INBOX", "neu-3@example.de", "Neu 3");
      server.refuse = (id) => id === "kaputt@example.de";
      const passes: string[][] = [];
      const said = await warnings(async () => {
        for (let i = 0; i < 4; i++) passes.push(await poll());
      });
      assert.deepEqual(passes, [["Neu 1"], [], [], ["Neu 3"]], "bis vor die Mail, zweimal wieder versucht, dann weiter");
      assert.equal(said.filter((w) => /UID 2 in INBOX gibt der Server nicht heraus \(Some messages could not be FETCHed \(Failure\)\); nach 3 Durchläufen/.test(w)).length, 1, said.join("\n"));
    } finally {
      await triggers.disposeAll();
    }
  }));

test("IMAP-Quelle: gibt der Server eine Mail nur kurz nicht heraus, kommt sie beim nächsten Versuch", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const { triggers, poll } = await imapSource(rt, server);
    try {
      await poll();
      server.deliver("INBOX", "zickig@example.de", "Zickig");
      server.deliver("INBOX", "neu-2@example.de", "Neu 2");
      let refusals = 2;
      server.refuse = (id) => id === "zickig@example.de" && refusals-- > 0;
      // The batch fails, the mail alone fails: one pass, one refusal of the source fetch each
      const passes = [await poll(), await poll()];
      assert.deepEqual(passes, [[], ["Zickig", "Neu 2"]]);
    } finally {
      await triggers.disposeAll();
    }
  }));

test("IMAP-Quelle: eine ältere Mail, die der Server nicht herausgibt, hält weder neue Post noch das Nachholen auf", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    for (const n of [1, 2, 3]) server.deliver("INBOX", `alt-${n}@example.de`, `Alt ${n}`, `2026-11-1${n}T08:00:00.000Z`);
    server.refuse = (id) => id === "alt-2@example.de";
    const { triggers, poll } = await imapSource(rt, server);
    try {
      assert.deepEqual(await poll(), [], "neu angebunden");
      await triggers.backfill(NAME, "2026-11-01T00:00:00.000Z");
      server.deliver("INBOX", "neu-1@example.de", "Neu 1");
      const passes: string[][] = [];
      const said = await warnings(async () => {
        for (let i = 0; i < 4; i++) passes.push(await poll());
      });
      assert.deepEqual(passes, [["Neu 1", "Alt 1"], [], [], ["Alt 3"]], "neue Post sofort, das Nachholen bis vor die Mail, dann ohne sie");
      assert.ok(said.some((w) => /ältere Mail mit UID 2 in INBOX gibt der Server nicht heraus/.test(w)), said.join("\n"));
      assert.deepEqual(await poll(), [], "fertig");
    } finally {
      await triggers.disposeAll();
    }
  }));

// The last unknown mail of a backfill has no mail after it on its page to show that
// the server serves others; its neighbours in the folder show it, so its tries count and the backfill ends.
test("IMAP-Quelle: verweigert der Server die letzte Mail eines Nachholens, geht es nach drei Durchläufen ohne sie zu Ende", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    for (const n of [1, 2, 3]) server.deliver("INBOX", `alt-${n}@example.de`, `Alt ${n}`, `2026-11-1${n}T08:00:00.000Z`);
    server.refuse = (id) => id === "alt-3@example.de";
    const { triggers, poll } = await imapSource(rt, server);
    try {
      assert.deepEqual(await poll(), [], "neu angebunden");
      await triggers.backfill(NAME, "2026-11-01T00:00:00.000Z");
      const passes: string[][] = [];
      const said = await warnings(async () => {
        for (let i = 0; i < 4; i++) passes.push(await poll());
      });
      assert.deepEqual(passes, [["Alt 1", "Alt 2"], [], [], []]);
      assert.equal(said.filter((w) => /ältere Mail mit UID 3 in INBOX gibt der Server nicht heraus/.test(w)).length, 1, said.join("\n"));
      assert.deepEqual(said.filter((w) => /Nachholen in INBOX fehlgeschlagen/.test(w)), [], "kein Durchlauf scheitert daran");
      const { db } = (rt.store as MongoStateStore).connection();
      const mark = await db.collection<{ _id: string; value: string }>("cursors").findOne({ _id: { $regex: `^mail:${NAME}:` } } as never);
      assert.equal((JSON.parse(mark?.value ?? "{}") as { rescan?: unknown }).rescan, undefined, "das Nachholen ist fertig");
    } finally {
      await triggers.disposeAll();
    }
  }));

test("IMAP-Quelle: verweigert der Server eine Weile jede Mail, scheitern die Durchläufe, und keine Mail geht verloren", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const { triggers, poll } = await imapSource(rt, server);
    try {
      await poll();
      for (const n of [1, 2, 3]) server.deliver("INBOX", `neu-${n}@example.de`, `Neu ${n}`);
      // Over its download quota: the server answers every fetch of a whole mail with NO
      server.refuse = () => true;
      const said = await warnings(async () => {
        for (let i = 0; i < 4; i++) {
          const res = await triggers.pollAll(async (items) => {
            await rt.inbox.ingest(items);
          });
          assert.equal(res.errors.length, 1, "der Durchlauf meldet den Fehler");
          assert.equal(res.items, 0);
        }
      });
      assert.deepEqual(said.filter((w) => /geht es ohne sie weiter/.test(w)), [], "keine Mail übersprungen");
      server.refuse = undefined;
      assert.deepEqual(await poll(), ["Neu 1", "Neu 2", "Neu 3"]);
    } finally {
      await triggers.disposeAll();
    }
  }));
