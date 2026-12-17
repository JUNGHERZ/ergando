// IMAP IDLE and CONDSTORE. A mailbox waits for news on a connection of
// its own: new mail in its folder asks for a pass within seconds (a burst
// once), the wait is renewed with a NOOP well within RFC 2177's 29 minutes, a
// connection that breaks or does not answer is made anew with the session's
// wait, mail that came in the gap still wakes, a server without IDLE gets no
// waiting connection, and closing ends the wait with a LOGOUT; nobody but the
// session's factory makes ImapFlow connections. The session's 200 rounds,
// with the wait in the mix, are in imap-session.test.ts.
// Behind the real trigger code and scheduler: the news wakes a pass for that
// source only, the switch `idle: false` keeps today's way, a source switched
// off, changed or deleted ends or restarts its wait, and the daemon's stop
// ends every wait. With CONDSTORE a pass that finds the folder as the last
// whole pass left it does not search; a page that did not take everything, a
// HIGHESTMODSEQ that went back, a reset and a server without CONDSTORE go
// today's way, and a backfill still reads its pages. sources.test says what
// the server offers, sources.get how the source learns of new mail.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { IDLE_RENEW_MS, ImapSession, type ImapRole } from "./imap-session.js";
import { ImapMailAdapter } from "./mail-imap.js";
import { FakeImapServer, seeded, type FakeImapClient } from "../testing/fake-imap.js";
import { TOKEN, withServer } from "../testing/server.js";
import { buildTriggerRegistry, type TriggerRegistry } from "../triggers/index.js";
import { Scheduler } from "../engine/scheduler.js";
import type { PollEndEvent, PollStartEvent } from "../engine/bus.js";
import type { Runtime } from "../engine/runtime.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { MailMessage } from "../core/types.js";
import { say } from "../i18n/said.js";
import { OPERATIONS } from "../api/operations.js";

type Json = Record<string, unknown>;

const CONFIG = { host: "imap.test", port: 993, user: "postfach@example.de", password: "x", tls: true };
const LABEL = "imap.test:993";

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

function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  return Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);
}

const watchers = (server: FakeImapServer): FakeImapClient[] => server.clients.filter((c) => c.role === "watch");

function asMessage(server: FakeImapServer, folder: string, index: number): MailMessage {
  const f = server.folder(folder);
  const m = f.mails[index]!;
  return { id: `<${m.messageId}>`, uid: m.uid, uidvalidity: f.uidValidity, folder, from: "", to: [], subject: m.messageId, date: "", bodyText: "", seen: false, attachments: [] };
}

// ---------- The session's wait for news ----------

test("IDLE: neue Post im Ordner weckt binnen Sekunden einen Durchlauf, ein Schwall nur einmal; die wartende Verbindung öffnet nur lesend und sammelt nichts", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.folder("Archiv");
  const session = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, settleMs: 50 });
  let news = 0;
  session.watch("INBOX", () => news++);
  try {
    assert.ok(await until(() => session.watchState()?.mode === "idle"), "waits in IDLE");
    const [watcher] = watchers(server);
    assert.ok(watcher?.idling, "the watch connection is in IDLE");
    const started = Date.now();
    server.deliver("INBOX", "neu-1@example.de", "Neu 1");
    assert.ok(await until(() => news === 1), "new mail asks for a pass");
    assert.ok(Date.now() - started < 1_000, `within seconds (${Date.now() - started} ms)`);
    // A burst asks once
    for (let i = 2; i <= 6; i++) server.deliver("INBOX", `neu-${i}@example.de`, `Neu ${i}`);
    assert.ok(await until(() => news === 2));
    // Mail elsewhere, a mail taken out: no news
    server.deliver("Archiv", "anderswo@example.de", "Anderswo");
    server.folder("INBOX").mails.pop();
    server.changed("INBOX", 1);
    await sleep(200);
    assert.equal(news, 2, "a burst asks once, another folder and a mail gone ask not at all");
    assert.deepEqual([...new Set(watcher!.commands)], ["examine", "idle"], "opened read-only, then waited");
    assert.equal(server.clients.filter((c) => c.role === "command").length, 0, "the queues' connection is not touched");
    assert.equal(server.maxPerConnection, 1);
  } finally {
    await session.close();
  }
  assert.ok(server.clients.every((c) => !c.usable), "no connection left open");
});

test("IDLE: die Sitzung erneuert das Warten mit einem NOOP auf derselben Verbindung, weit unter den 29 Minuten von RFC 2177", async () => {
  // In the daemon every 4 minutes: below RFC 2177's 29 minutes, and below ImapFlow's own 5-minute watchdog
  assert.ok(IDLE_RENEW_MS <= 5 * 60_000 - 30_000, `renewed every ${IDLE_RENEW_MS} ms`);
  const server = new FakeImapServer();
  server.folder("INBOX");
  const session = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, renewMs: 60, settleMs: 20 });
  let news = 0;
  session.watch("INBOX", () => news++);
  try {
    assert.ok(await until(() => session.watchState()?.mode === "idle"));
    const since = session.watchState()!.since;
    await sleep(450);
    const all = watchers(server);
    assert.equal(all.length, 1, "the same connection all along");
    const w = all[0]!;
    const renewals = w.commands.filter((c) => c === "noop").length;
    assert.ok(renewals >= 4, `renewed ${renewals} times`);
    assert.ok(w.commands.filter((c) => c === "idle").length >= renewals, "after each NOOP it waits again");
    assert.equal(server.idleBreaks.get("noop"), renewals, "each NOOP ended an IDLE first");
    assert.equal(server.maxPerConnection, 1, "never the NOOP beside the IDLE");
    assert.equal(session.watchState()!.since, since, "renewing keeps `since`");
    // A mail during the NOOP comes with its answer and still wakes
    server.delay = (command) => (command === "noop" ? 40 : 0);
    assert.ok(await until(() => w.commands.at(-1) === "noop" && w.running > 0, 1_000));
    server.deliver("INBOX", "waehrend@example.de", "Während des NOOP");
    assert.ok(await until(() => news === 1, 1_000), "news from the NOOP's answer");
  } finally {
    await session.close();
  }
});

test("IDLE: bricht die wartende Verbindung ab, macht die Sitzung sie nach der Wartezeit neu, und Post aus der Lücke weckt", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.deliver("INBOX", "alt@example.de", "Alt");
  const session = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, settleMs: 20 });
  let news = 0;
  session.watch("INBOX", () => news++);
  try {
    assert.ok(await until(() => session.watchState()?.mode === "idle"));
    const first = watchers(server)[0]!;
    first.break();
    assert.ok(await until(() => session.watchState()?.reason === "failed"), JSON.stringify(session.watchState()));
    const failed = session.watchState()!;
    assert.equal(failed.mode, "polling");
    assert.match(say("de", failed.error!), /Verbindung, die auf neue Post wartet, ist abgebrochen/);
    const wait = Date.parse(failed.retry_at!) - Date.now();
    assert.ok(wait > 500 && wait <= 1_000, `next attempt after the session's wait (${wait} ms)`);
    // Mail in the gap: no connection hears of it, the next one sees UIDNEXT grown
    server.deliver("INBOX", "luecke@example.de", "Lücke");
    assert.ok(await until(() => session.watchState()?.mode === "idle", 3_000), "waits again");
    const second = watchers(server).at(-1)!;
    assert.notEqual(second, first);
    assert.equal(first.usable, false);
    assert.ok(await until(() => news === 1, 1_000), "the mail from the gap wakes a pass");
    assert.equal(server.stale, 0, "nothing on the broken connection");
    assert.equal(server.clients.filter((c) => c.role === "command").length, 0, "the queues' connection is not touched");
  } finally {
    await session.close();
  }
});

test("IDLE: kommt das Erneuern nicht binnen der Frist zurück, schließt die Sitzung die Verbindung und verbindet neu", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  const session = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 150, renewMs: 40, settleMs: 20 });
  let silent: FakeImapClient | undefined;
  // The first watch connection goes silent at its first NOOP, as a connection a NAT dropped
  server.hangAt = (command, c) => command === "noop" && c === (silent ??= c);
  session.watch("INBOX", () => {});
  try {
    assert.ok(await until(() => session.watchState()?.reason === "failed", 1_000), JSON.stringify(session.watchState()));
    assert.match(say("de", session.watchState()!.error!), /keine Antwort binnen/);
    assert.equal(silent?.usable, false, "the silent connection is closed");
    assert.ok(await until(() => session.watchState()?.mode === "idle", 3_000));
    assert.notEqual(watchers(server).at(-1), silent, "a new one waits");
  } finally {
    await session.close();
  }
});

test("IDLE: beendet der Server IDLE jedes Mal sofort, wartet die Sitzung, statt ihn in einer Schleife zu fragen", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  server.endIdleAfter = 0;
  const session = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, settleMs: 20 });
  session.watch("INBOX", () => {});
  try {
    assert.ok(await until(() => session.watchState()?.reason === "failed", 4_000), JSON.stringify(session.watchState()));
    assert.match(say("de", session.watchState()!.error!), /beendet IDLE jedes Mal sofort/);
    const first = watchers(server)[0]!;
    assert.equal(first.commands.filter((c) => c === "idle").length, 3, "three tries, a second apart, then the session's wait");
  } finally {
    await session.close();
  }
});

test("IDLE: ohne IDLE beim Server keine wartende Verbindung; Abholen und Aktionen gehen wie bisher", async () => {
  const server = new FakeImapServer();
  server.idle = false;
  server.folder("INBOX");
  server.deliver("INBOX", "eins@example.de", "Eins");
  const adapter = new ImapMailAdapter(CONFIG, { client: (role) => server.client(role), timeoutMs: 500, settleMs: 20 });
  let news = 0;
  adapter.watch("INBOX", () => news++);
  try {
    assert.ok(await until(() => adapter.watchState()?.reason === "unsupported"), JSON.stringify(adapter.watchState()));
    assert.equal(adapter.watchState()!.mode, "polling");
    const [probe] = watchers(server);
    assert.equal(probe?.usable, false, "the connection that found no IDLE logged out");
    assert.deepEqual(probe?.commands, [], "it opened no folder and waited for nothing");
    server.deliver("INBOX", "zwei@example.de", "Zwei");
    const page = await adapter.listSince("INBOX", 0, 10);
    assert.deepEqual(page.mails.map((m) => m.subject), ["Eins", "Zwei"], "collecting as before");
    await adapter.markSeen(page.mails[0]!);
    assert.equal(news, 0);
    assert.equal(watchers(server).length, 1, "no second try");
  } finally {
    await adapter.dispose();
  }
});

test("IDLE: kommt die wartende Verbindung nicht zustande, wartet nur sie (1 s, 2 s …); die Befehle der Warteschlangen verbinden wie bisher", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  let refused = 0;
  const session = new ImapSession(
    (role: ImapRole) => {
      const c = server.client(role);
      if (role === "watch") {
        c.connect = async () => {
          refused++;
          throw new Error("ECONNREFUSED 127.0.0.1:993");
        };
      }
      return c;
    },
    { label: LABEL, timeoutMs: 500, settleMs: 20 },
  );
  session.watch("INBOX", () => {});
  try {
    assert.ok(await until(() => session.watchState()?.reason === "failed"));
    const st = session.watchState()!;
    assert.match(say("de", st.error!), /IMAP-Verbindung zu imap\.test:993 fehlgeschlagen: ECONNREFUSED/);
    assert.equal(await session.run("collect", async (c) => c.usable), true, "the queues connect at once, no wait from the watch");
    assert.ok(await until(() => refused === 2, 2_000));
    assert.ok(await until(() => session.watchState()?.reason === "failed"));
    const wait = Date.parse(session.watchState()!.retry_at!) - Date.now();
    assert.ok(wait > 1_500 && wait <= 2_000, `the second wait is 2 s (${wait} ms)`);
  } finally {
    await session.close();
  }
});

test("IDLE: Schließen beendet das Warten mit LOGOUT; ein neues Warten danach verbindet neu", async () => {
  const server = new FakeImapServer();
  server.folder("INBOX");
  const session = new ImapSession((role) => server.client(role), { label: LABEL, timeoutMs: 500, settleMs: 20 });
  session.watch("INBOX", () => {});
  session.watch("INBOX", () => {});
  assert.ok(await until(() => session.watchState()?.mode === "idle"));
  assert.equal(watchers(server).length, 1, "at most one waiting connection");
  const first = watchers(server)[0]!;
  const started = Date.now();
  await session.unwatch();
  assert.ok(Date.now() - started < 500, "the IDLE ends at once");
  assert.equal(first.usable, false);
  assert.equal(server.idleBreaks.get("logout"), 1, "LOGOUT ended the IDLE");
  assert.equal(session.watchState(), null);
  // The daemon starts again: a new wait on a new connection
  session.watch("INBOX", () => {});
  assert.ok(await until(() => session.watchState()?.mode === "idle"));
  assert.equal(watchers(server).length, 2);
  await session.close();
  assert.ok(server.clients.every((c) => !c.usable));
  assert.equal(session.watchState(), null);
  session.watch("INBOX", () => {});
  assert.equal(session.watchState(), null, "a closed session waits for nothing");
});

test("Außer der Sitzung benutzt niemand ImapFlow: nur src/tools/mail-imap.ts lädt es, und nur für die Sitzung", () => {
  const root = join(process.cwd(), "src");
  const users: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && /from "imapflow"|require\("imapflow"\)|import\("imapflow"\)/.test(readFileSync(path, "utf8"))) users.push(path.slice(root.length + 1));
    }
  };
  walk(root);
  assert.deepEqual(users, ["tools/mail-imap.ts"]);
  const adapter = readFileSync(join(root, "tools/mail-imap.ts"), "utf8");
  assert.equal(adapter.match(/new ImapFlow\(/g)?.length, 1, "one place makes connections: the factory the session calls");
});

// ---------- Behind the trigger code and the scheduler ----------

/** A trigger registry whose IMAP sources talk to fake servers (one per source), with short waits */
function registry(rt: Runtime, servers: Record<string, FakeImapServer>, watch = { settleMs: 50 }): TriggerRegistry {
  const { db } = (rt.store as MongoStateStore).connection();
  return buildTriggerRegistry(rt.config, rt.store, rt.agentRegistry, {
    db,
    inbox: rt.inbox,
    imapClient: (source) => (role) => servers[source]!.client(role),
    imapWatch: watch,
    testTimeoutMs: 2_000,
  });
}

async function saveImap(rt: Runtime, name: string, params: Json = {}): Promise<void> {
  process.env.ERGANDO_TEST_IMAP_PASSWORD = "geheim";
  const saved = await rt.agentRegistry.saveSource({ name, kind: "imap", params: { host: `${name}.imap.test`, user: "postfach@example.de", password: "${env:ERGANDO_TEST_IMAP_PASSWORD}", ...params } });
  assert.ok(saved.ok, JSON.stringify(saved));
}

/** A scheduler over the registry, as the daemon has it, that counts its passes */
function scheduler(rt: Runtime, triggers: TriggerRegistry) {
  const starts: PollStartEvent[] = [];
  const ends: PollEndEvent[] = [];
  const off = rt.bus.subscribe((e) => {
    if (e.type === "poll:start") starts.push(e.data);
    if (e.type === "poll:end") ends.push(e.data);
  });
  const s = new Scheduler({ triggers, store: rt.store, runner: rt.runner, bus: rt.bus, agentRegistry: rt.agentRegistry, inbox: rt.inbox, pollIntervalMs: 3_600_000, log: () => {} });
  return { s, starts, ends, off };
}

async function inboxSubjects(rt: Runtime): Promise<string[]> {
  const { db } = (rt.store as MongoStateStore).connection();
  const docs = await db.collection("inbox").find({}).toArray();
  return docs.map((d) => String((JSON.parse(String(d.item)) as { payload: { subject?: unknown } }).payload.subject ?? "")).sort();
}

test("IDLE im Daemon: neue Post weckt binnen Sekunden einen Durchlauf nur dieser Quelle; der Stopp beendet jedes Warten", () =>
  withServer(async (rt) => {
    const servers = { postfach: new FakeImapServer(), zweites: new FakeImapServer() };
    servers.postfach.folder("INBOX");
    servers.zweites.folder("INBOX");
    const triggers = registry(rt, servers);
    await saveImap(rt, "postfach");
    await saveImap(rt, "zweites");
    assert.deepEqual((await triggers.refresh()).errors, []);
    const d = scheduler(rt, triggers);
    try {
      // Before the daemon starts nobody waits (the CLI never does)
      assert.equal(watchers(servers.postfach).length, 0);
      assert.deepEqual(triggers.watching!("postfach"), { mode: "polling", reason: "stopped", since: triggers.watching!("postfach")!.since });
      d.s.start();
      assert.ok(await until(() => d.ends.length === 1, 30_000), "the first pass");
      assert.ok(await until(() => triggers.watching!("postfach")?.mode === "idle" && triggers.watching!("zweites")?.mode === "idle"), "both wait for news");
      const searchesElsewhere = servers.zweites.counts.get("search") ?? 0;
      const selectsElsewhere = servers.zweites.counts.get("select") ?? 0;
      const started = Date.now();
      servers.postfach.deliver("INBOX", "rechnung@example.de", "Rechnung 1");
      // Measured to the start of the pass the news wakes (the poll interval is an hour), which a loaded database does
      // not hold up as it may the pass itself
      assert.ok(await until(() => d.starts.length === 2, 30_000), "news wakes a pass");
      const latency = Date.now() - started;
      assert.ok(latency < 10_000, `within seconds, not with the poll (${latency} ms)`);
      assert.ok(await until(() => d.ends.length === 2, 30_000), "the pass ends");
      const woken = d.starts[1]!;
      assert.equal(woken.reason, "idle");
      assert.deepEqual(woken.sources, ["postfach"], "it collects from that source only");
      assert.deepEqual(await inboxSubjects(rt), ["Rechnung 1"]);
      assert.equal(servers.zweites.counts.get("search") ?? 0, searchesElsewhere, "the other mailbox was not searched");
      assert.equal(servers.zweites.counts.get("select") ?? 0, selectsElsewhere + 0, "nor opened by a pass");
      // The daemon stops: every wait ends with its connection, news wakes nothing
      await d.s.stop();
      assert.ok([...watchers(servers.postfach), ...watchers(servers.zweites)].every((c) => !c.usable), "the waiting connections logged out");
      assert.equal(triggers.watching!("postfach")?.reason, "stopped");
      servers.postfach.deliver("INBOX", "spaet@example.de", "Spät");
      await sleep(300);
      assert.equal(d.starts.length, 2, "no pass after the stop");
    } finally {
      await d.s.stop();
      d.off();
      await triggers.disposeAll();
    }
  }));

test("IDLE im Daemon: idle: false oder ein Server ohne IDLE holen nur mit dem Takt ab, mit einer Verbindung", () =>
  withServer(async (rt) => {
    const servers = { aus: new FakeImapServer(), alt: new FakeImapServer() };
    servers.aus.folder("INBOX");
    servers.alt.folder("INBOX");
    servers.alt.idle = false;
    const triggers = registry(rt, servers);
    await saveImap(rt, "aus", { idle: false });
    await saveImap(rt, "alt");
    assert.deepEqual((await triggers.refresh()).errors, []);
    const d = scheduler(rt, triggers);
    try {
      d.s.start();
      assert.ok(await until(() => d.ends.length === 1, 30_000));
      assert.ok(await until(() => triggers.watching!("alt")?.reason === "unsupported"));
      assert.equal(triggers.watching!("aus")?.reason, "off");
      assert.equal(triggers.watching!("aus")?.mode, "polling");
      assert.equal(watchers(servers.aus).length, 0, "switched off: no second connection");
      assert.ok(watchers(servers.alt).every((c) => !c.usable), "no IDLE: the connection that found it out logged out");
      servers.aus.deliver("INBOX", "a@example.de", "A");
      servers.alt.deliver("INBOX", "b@example.de", "B");
      await sleep(300);
      assert.equal(d.starts.length, 1, "no pass without the poll");
      d.s.enqueue({ reason: "poll" });
      assert.ok(await until(() => d.ends.length === 2, 30_000));
      assert.deepEqual(await inboxSubjects(rt), ["A", "B"], "the poll collects as before");
    } finally {
      await d.s.stop();
      d.off();
      await triggers.disposeAll();
    }
  }));

test("IDLE im Daemon: eine abgeschaltete, geänderte oder gelöschte Quelle beendet ihr Warten oder beginnt es neu", () =>
  withServer(async (rt) => {
    const servers = { postfach: new FakeImapServer() };
    servers.postfach.folder("INBOX");
    const triggers = registry(rt, servers);
    await saveImap(rt, "postfach");
    await triggers.refresh();
    let news: string[] = [];
    await triggers.watch!((source) => news.push(source));
    try {
      assert.ok(await until(() => triggers.watching!("postfach")?.mode === "idle"));
      const first = watchers(servers.postfach)[0]!;
      // Changed: the old wait ends, a new one begins
      await saveImap(rt, "postfach", { max_emails: 5 });
      await triggers.refresh();
      assert.equal(first.usable, false, "the old wait logged out");
      assert.ok(await until(() => triggers.watching!("postfach")?.mode === "idle"));
      const second = watchers(servers.postfach).at(-1)!;
      assert.notEqual(second, first);
      assert.equal(watchers(servers.postfach).filter((c) => c.usable).length, 1, "at most one waiting connection");
      servers.postfach.deliver("INBOX", "neu@example.de", "Neu");
      assert.ok(await until(() => news.length === 1));
      assert.deepEqual(news, ["postfach"]);
      // Switched off: the wait ends
      await saveImap(rt, "postfach", { max_emails: 5, idle: true });
      const off = await rt.agentRegistry.saveSource({ name: "postfach", kind: "imap", enabled: false, params: { host: "postfach.imap.test", user: "postfach@example.de", password: "${env:ERGANDO_TEST_IMAP_PASSWORD}" } });
      assert.ok(off.ok);
      await triggers.refresh();
      assert.ok(watchers(servers.postfach).every((c) => !c.usable), "switched off: no waiting connection");
      assert.equal(triggers.watching!("postfach"), null);
      news = [];
      servers.postfach.deliver("INBOX", "aus@example.de", "Aus");
      await sleep(200);
      assert.deepEqual(news, []);
      // On again, then deleted
      await saveImap(rt, "postfach");
      await triggers.refresh();
      assert.ok(await until(() => triggers.watching!("postfach")?.mode === "idle"));
      const deleted = await rt.agentRegistry.deleteSource("postfach");
      assert.ok(deleted.ok);
      await triggers.refresh();
      assert.ok(watchers(servers.postfach).every((c) => !c.usable), "deleted: no waiting connection");
      assert.equal(triggers.watching!("postfach"), null);
    } finally {
      await triggers.watch!(null);
      await triggers.disposeAll();
    }
  }));

test("Scheduler: Neues in einem Postfach wartet als ein Durchlauf; ein voller Durchlauf nimmt es mit; beim Anhalten startet nichts mehr", () =>
  withServer(async (rt) => {
    const triggers = registry(rt, {});
    const d = scheduler(rt, triggers);
    // A pass under way holds the queue, so what follows waits in it
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const refresh = triggers.refresh.bind(triggers);
    let first = true;
    triggers.refresh = async () => {
      if (first) {
        first = false;
        await held;
      }
      return refresh();
    };
    try {
      d.s.start();
      assert.ok(await until(() => d.starts.length === 1));
      const a = d.s.wake("a")!;
      const b = d.s.wake("b")!;
      assert.equal(b.jobId, a.jobId, "news in two mailboxes: one pass");
      assert.equal(d.s.wake("a")!.jobId, a.jobId);
      // A full pass asked for meanwhile takes it over
      const full = d.s.enqueue({ reason: "poll" });
      assert.equal(full.jobId, a.jobId);
      assert.equal(d.s.wake("c")!.jobId, a.jobId, "a waiting full pass collects every source anyway");
      release();
      assert.ok(await until(() => d.ends.length === 2, 30_000));
      assert.equal(d.starts[1]!.reason, "poll");
      assert.equal(d.starts[1]!.sources, undefined, "the full pass collected from every source");
      // A waiting routing pass collects the mailbox too
      const news = d.s.wake("a")!;
      assert.equal(news.deduped, false);
      assert.ok(await until(() => d.ends.length === 3, 30_000));
      assert.deepEqual(d.starts[2]!.sources, ["a"]);
      await d.s.stop();
      assert.equal(d.s.wake("a"), null, "a stopping daemon starts nothing more");
    } finally {
      release();
      await d.s.stop();
      d.off();
      await triggers.disposeAll();
    }
  }));

// ---------- CONDSTORE ----------

/** A pass of one registry's sources into the inbox, with the subjects it brought */
async function pass(rt: Runtime, triggers: TriggerRegistry): Promise<string[]> {
  const got: string[] = [];
  const res = await triggers.pollAll(async (items) => {
    got.push(...items.map((i) => i.payload.subject));
    return rt.inbox.ingest(items);
  });
  assert.deepEqual(res.errors, []);
  return got;
}

async function cursorOf(rt: Runtime, source: string): Promise<Json> {
  const { db } = (rt.store as MongoStateStore).connection();
  const doc = (await db.collection("cursors").find({}).toArray()).find((c) => String(c._id).startsWith(`mail:${source}:`));
  return JSON.parse(String((doc as { value?: unknown } | undefined)?.value ?? "{}")) as Json;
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

test("CONDSTORE: findet ein Durchlauf den Ordner, wie der letzte ganze ihn ließ, sucht er nicht; neue Post, Flags und ein Verschieben suchen wieder", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const triggers = registry(rt, { postfach: server });
    await saveImap(rt, "postfach");
    await triggers.refresh();
    try {
      assert.deepEqual(await pass(rt, triggers), [], "newly connected: the mark stands at the top");
      server.deliver("INBOX", "eins@example.de", "Eins");
      assert.deepEqual(await pass(rt, triggers), ["Eins"]);
      const mark = await cursorOf(rt, "postfach");
      assert.equal(mark.uidnext, 2);
      assert.equal(mark.modseq, String(server.folder("INBOX").modseq), "HIGHESTMODSEQ kept with the mark");
      const searches = () => server.counts.get("search") ?? 0;
      const before = searches();
      assert.deepEqual(await pass(rt, triggers), []);
      assert.deepEqual(await pass(rt, triggers), []);
      assert.equal(searches(), before, "unchanged: opened, not searched");
      // New mail: searched and collected
      server.deliver("INBOX", "zwei@example.de", "Zwei");
      assert.deepEqual(await pass(rt, triggers), ["Zwei"]);
      assert.equal(searches(), before + 1);
      // A flag changed (another client read a mail): searched once, nothing new
      server.folder("INBOX").mails[0]!.flags.add("\\Seen");
      server.changed("INBOX");
      assert.deepEqual(await pass(rt, triggers), []);
      assert.equal(searches(), before + 2);
      assert.deepEqual(await pass(rt, triggers), []);
      assert.equal(searches(), before + 2, "and unchanged again after it");
      // sources.get shows the folder's state with the mark
      const shown = await triggers.mark("postfach");
      assert.equal(shown?.kind === "mailbox" ? shown.modseq : undefined, String(server.folder("INBOX").modseq));
    } finally {
      await triggers.disposeAll();
    }
  }));

test("CONDSTORE: eine Seite, die nicht alles nahm, merkt sich den Ordner nicht; der nächste Durchlauf sucht und holt den Rest", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const triggers = registry(rt, { postfach: server });
    await saveImap(rt, "postfach", { max_emails: 2 });
    await triggers.refresh();
    try {
      await pass(rt, triggers);
      for (let i = 1; i <= 5; i++) server.deliver("INBOX", `m-${i}@example.de`, `Mail ${i}`);
      assert.deepEqual(await pass(rt, triggers), ["Mail 1", "Mail 2"]);
      assert.equal((await cursorOf(rt, "postfach")).modseq, undefined, "not everything taken: no folder state");
      // The folder did not change since: still searched, nothing passed over
      assert.deepEqual(await pass(rt, triggers), ["Mail 3", "Mail 4"]);
      assert.deepEqual(await pass(rt, triggers), ["Mail 5"]);
      assert.ok((await cursorOf(rt, "postfach")).modseq, "everything taken: the folder's state is kept");
      const before = server.counts.get("search") ?? 0;
      assert.deepEqual(await pass(rt, triggers), []);
      assert.equal(server.counts.get("search") ?? 0, before);
    } finally {
      await triggers.disposeAll();
    }
  }));

test("CONDSTORE: geht HIGHESTMODSEQ zurück, ein Reset oder ein Server ohne CONDSTORE: der Weg von heute", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const triggers = registry(rt, { postfach: server });
    await saveImap(rt, "postfach");
    await triggers.refresh();
    const searches = () => server.counts.get("search") ?? 0;
    try {
      await pass(rt, triggers);
      server.deliver("INBOX", "eins@example.de", "Eins");
      assert.deepEqual(await pass(rt, triggers), ["Eins"]);
      // HIGHESTMODSEQ goes back without a new UIDVALIDITY: searched as without CONDSTORE, and said so
      server.rewindModseq("INBOX", 1n);
      let before = searches();
      const said = await warnings(async () => {
        assert.deepEqual(await pass(rt, triggers), []);
      });
      assert.equal(searches(), before + 1, "searched");
      assert.ok(said.some((w) => /HIGHESTMODSEQ von INBOX ging zurück/.test(w)), said.join("\n"));
      assert.equal((await cursorOf(rt, "postfach")).modseq, String(server.folder("INBOX").modseq), "the new value is kept");
      // A reset: a new UIDVALIDITY, the reset's way (by date), nothing skipped
      server.deliver("INBOX", "zwei@example.de", "Zwei");
      server.reset("INBOX");
      const afterReset = await pass(rt, triggers);
      assert.deepEqual(afterReset, ["Zwei"], "the reset looks by date; the inbox has Eins already");
      assert.equal((await cursorOf(rt, "postfach")).uidvalidity, 2);
      // No CONDSTORE: every pass searches, the mark keeps no HIGHESTMODSEQ
      server.condstore = false;
      await pass(rt, triggers);
      before = searches();
      assert.deepEqual(await pass(rt, triggers), []);
      assert.deepEqual(await pass(rt, triggers), []);
      assert.equal(searches(), before + 2, "searched each time");
      assert.equal((await cursorOf(rt, "postfach")).modseq, undefined);
    } finally {
      await triggers.disposeAll();
    }
  }));

test("CONDSTORE: ein Nachholen liest seine Seiten auch bei unverändertem Ordner", () =>
  withServer(async (rt) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    server.deliver("INBOX", "alt-1@example.de", "Alt 1", old);
    server.deliver("INBOX", "alt-2@example.de", "Alt 2", old);
    const triggers = registry(rt, { postfach: server });
    await saveImap(rt, "postfach");
    await triggers.refresh();
    try {
      assert.deepEqual(await pass(rt, triggers), [], "start now: the old mails stay");
      await pass(rt, triggers);
      assert.ok((await cursorOf(rt, "postfach")).modseq, "the folder's state is kept");
      await triggers.backfill("postfach", new Date(Date.now() - 5 * 86_400_000).toISOString());
      const searches = server.counts.get("search") ?? 0;
      assert.deepEqual(await pass(rt, triggers), ["Alt 1", "Alt 2"], "the backfill page comes although nothing changed");
      assert.equal(server.counts.get("search") ?? 0, searches + 1, "only the backfill searched (by date)");
      assert.equal((await cursorOf(rt, "postfach")).rescan, undefined, "the backfill is done");
    } finally {
      await triggers.disposeAll();
    }
  }));

// ---------- What the API says ----------

async function call(app: FastifyInstance, method: "GET" | "POST", url: string, lang = "de"): Promise<{ status: number; body: Json }> {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": lang }, ...(method === "POST" ? { payload: {} } : {}) });
  return { status: res.statusCode, body: res.json<Json>() };
}

test("sources.test sagt, ob der Server IDLE und CONDSTORE anbietet; sources.get, ob die Quelle auf Neues wartet oder abholt, und seit wann", () =>
  withServer(async (rt, app) => {
    const server = new FakeImapServer();
    server.folder("INBOX");
    const triggers = registry(rt, { postfach: server });
    await rt.triggers.disposeAll();
    rt.triggers = triggers;
    await saveImap(rt, "postfach");
    await triggers.refresh();
    try {
      const tested = (await call(app, "POST", "/api/sources/postfach/test")).body;
      assert.equal(tested.ok, true, JSON.stringify(tested));
      assert.deepEqual([tested.idle, tested.condstore], [true, true]);
      const connect = (tested.steps as Json[])[0]!;
      assert.deepEqual([connect.step, connect.idle, connect.condstore], ["connect", true, true]);
      server.idle = false;
      server.condstore = false;
      const older = (await call(app, "POST", "/api/sources/postfach/test")).body;
      assert.deepEqual([older.idle, older.condstore], [false, false]);
      server.idle = true;
      server.condstore = true;

      // No daemon waits yet: polling, stopped
      let got = ((await call(app, "GET", "/api/sources/postfach")).body.source as Json).watch as Json;
      assert.deepEqual([got.mode, got.reason], ["polling", "stopped"]);
      await triggers.watch!(() => {});
      assert.ok(await until(() => triggers.watching!("postfach")?.mode === "idle"));
      got = ((await call(app, "GET", "/api/sources/postfach")).body.source as Json).watch as Json;
      assert.equal(got.mode, "idle");
      assert.ok(Date.now() - Date.parse(String(got.since)) < 5_000, "since when it waits");
      // A broken wait: polling, failed, the reason in the caller's language
      watchers(server).at(-1)!.break();
      assert.ok(await until(() => triggers.watching!("postfach")?.reason === "failed"));
      got = ((await call(app, "GET", "/api/sources/postfach", "en")).body.source as Json).watch as Json;
      assert.deepEqual([got.mode, got.reason], ["polling", "failed"]);
      assert.match(String(got.error), /the connection that waits for new mail broke/);
      assert.ok(got.retry_at);
      // REST, MCP and the remote CLI come from the one catalog: its descriptions name the fields
      const op = (name: string) => OPERATIONS.find((o) => o.name === name)!;
      assert.match(op("sources.get").description, /`watch`/);
      assert.match(op("sources.test").description, /`idle`.*`condstore`/s);
    } finally {
      await triggers.watch!(null);
      await triggers.disposeAll();
    }
  }));
