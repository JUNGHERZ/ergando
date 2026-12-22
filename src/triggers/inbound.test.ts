// Mail that comes in by itself, over Ergando's own SMTP
// receiver: a mail lands once as an item and a second delivery of it is
// answered 250 and dropped; the replies as an MX gives them (550 alike for a
// foreign domain and an unknown address, 552 over the size, 452 from the
// eleventh recipient, 421 without a database or over the connections per
// minute); the sender check with mailauth against a DNS stub (never the real
// DNS), a forged Authentication-Results header counting for nothing; a mail
// whose sender failed DMARC starts no run for a trigger with the default
// `sender_auth: pass` and does for one with `any`; a forward from such an item
// goes out through the stub SMTP with the original attached, and marking it
// read or moving it answers in clear words.

import { strict as assert } from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { dkimSign, type DNSResolver } from "mailauth";
import { MongoClient } from "mongodb";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { simpleParser } from "mailparser";
import { TOKEN, withServer } from "../testing/server.js";
import { smtpStub } from "../testing/smtp-stub.js";
import { runTriggersOnce } from "../engine/loop.js";
import type { Runtime } from "../engine/runtime.js";
import type { ToolContext } from "../core/types.js";
import { authFromMailverse, checkSenderAuth } from "./sender-auth.js";
import { databaseReady, MailInbound, normalizeAddress, smtpAddressOf } from "./inbound.js";
import type { SmtpReceiverOptions } from "./smtp-receiver.js";
import { StoredMailAdapter } from "../tools/mail-stored.js";

type Json = Record<string, unknown>;

// ---------- A DNS of the test's own: only what it enters, everything else does not exist ----------

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBLIC = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const PRIVATE = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function dns(records: Record<string, string[]>, asked: string[] = []): DNSResolver {
  return async (name, rrtype) => {
    asked.push(`${rrtype} ${name.toLowerCase()}`);
    const found = records[`${rrtype} ${name.toLowerCase()}`];
    if (found) return rrtype === "TXT" ? found.map((r) => [r]) : found;
    throw Object.assign(new Error(`query${rrtype} ENOTFOUND ${name}`), { code: "ENOTFOUND" });
  };
}

const RECORDS = {
  "TXT s2026._domainkey.lieferant.example": [`v=DKIM1; k=rsa; p=${PUBLIC}`],
  "TXT _dmarc.lieferant.example": ["v=DMARC1; p=reject"],
  "TXT bank.example": ["v=spf1 -all"],
  "TXT _dmarc.bank.example": ["v=DMARC1; p=reject"],
};

const DOMAIN = "in.example.test";
const ADDRESS = `rechnungen@${DOMAIN}`;

let counter = 0;
function mail(opts: { from: string; subject: string; id?: string | null; body?: string; head?: string[] }): string {
  const id = opts.id === undefined ? `<m-${++counter}-${Date.now()}@lieferant.example>` : opts.id;
  return [
    ...(opts.head ?? []),
    `From: ${opts.from}`,
    `To: ${ADDRESS}`,
    `Subject: ${opts.subject}`,
    `Date: ${new Date().toUTCString()}`,
    ...(id ? [`Message-ID: ${id}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    opts.body ?? "Die Rechnung liegt bei.",
    "",
  ].join("\r\n");
}

/** A mail of lieferant.example with a DKIM signature of its own domain: DMARC passes */
async function signed(raw: string): Promise<string> {
  const { signatures } = await dkimSign(raw, { signatureData: [{ signingDomain: "lieferant.example", selector: "s2026", privateKey: PRIVATE }] });
  return `${signatures}${raw}`;
}

/** A mail in the name of bank.example, from an address its SPF refuses, claiming in a header of its own that it passed */
function phish(id = "<phish-1@bank.example>"): string {
  return mail({
    from: "Ihre Bank <service@bank.example>",
    subject: "Ihr Konto wurde gesperrt",
    id,
    body: "Bitte bestaetigen Sie Ihre Zugangsdaten.",
    head: ["Authentication-Results: mx.ergando.test; dkim=pass header.i=@bank.example; spf=pass smtp.mailfrom=service@bank.example; dmarc=pass header.from=bank.example"],
  });
}

// ---------- SMTP as a sending server speaks it ----------

interface SmtpAnswer {
  ok: boolean;
  code: number | undefined;
  response: string;
  rejected: Array<{ code: number | undefined; response: string }>;
}

type SmtpErr = Error & { responseCode?: number; response?: string; rejectedErrors?: SmtpErr[] };

/** One mail over one connection, as a sending server delivers it: the answer it gets, refusals of single recipients too */
function deliver(port: number, envelope: { from: string; to: string[] }, raw: string | Buffer): Promise<SmtpAnswer> {
  const conn = new SMTPConnection({ host: "127.0.0.1", port, ignoreTLS: true, connectionTimeout: 5_000, greetingTimeout: 5_000, socketTimeout: 10_000 });
  return new Promise((resolve) => {
    let done = false;
    const finish = (answer: SmtpAnswer): void => {
      if (done) return;
      done = true;
      conn.close();
      resolve(answer);
    };
    const failed = (err: SmtpErr): void =>
      finish({ ok: false, code: err.responseCode, response: err.response ?? err.message, rejected: (err.rejectedErrors ?? []).map((e) => ({ code: e.responseCode, response: e.response ?? e.message })) });
    conn.on("error", failed);
    conn.connect((err) => {
      if (err) return failed(err as SmtpErr);
      conn.send(envelope, raw, (sendErr, info) => {
        if (sendErr) return failed(sendErr as SmtpErr);
        const rejected = ((info as { rejectedErrors?: SmtpErr[] }).rejectedErrors ?? []).map((e) => ({ code: e.responseCode, response: e.response ?? e.message }));
        finish({ ok: true, code: Number(String(info.response).slice(0, 3)), response: String(info.response), rejected });
      });
    });
  });
}

/** The runtime's mail inbound with an SMTP receiver on a free port of 127.0.0.1, and the DNS of the test */
async function receiver(
  rt: Runtime,
  opts: Partial<SmtpReceiverOptions> = {},
  deps: { ready?: () => Promise<boolean>; resolver?: DNSResolver } = {},
): Promise<MailInbound> {
  const inbound = new MailInbound({
    inbox: rt.inbox,
    resolver: deps.resolver ?? dns(RECORDS),
    hostname: "mx.ergando.test",
    ready: deps.ready ?? (async () => true),
    targets: (address) => rt.triggers.inboundTargets(address),
    smtp: { port: 0, host: "127.0.0.1", hostname: "mx.ergando.test", maxBytes: 64 * 1024, ...opts },
    log: () => {},
  });
  await rt.inbound?.close();
  rt.inbound = inbound;
  await inbound.start();
  return inbound;
}

const portOf = (inbound: MailInbound): number => inbound.smtp?.port ?? 0;

async function smtpSource(rt: Runtime, name = "rechnungen", params: Json = { domain: DOMAIN }): Promise<void> {
  const saved = await rt.agentRegistry.saveSource({ name, kind: "smtp", params });
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual((await rt.triggers.refresh()).errors, []);
}

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT", url: string, payload?: unknown): Promise<{ status: number; body: Json }> {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, ...(payload !== undefined ? { payload: payload as Json } : {}) });
  return { status: res.statusCode, body: res.json<Json>() };
}

const pass = (rt: Runtime) => runTriggersOnce({ triggers: rt.triggers, store: rt.store, agentRegistry: rt.agentRegistry, runner: rt.runner, inbox: rt.inbox, log: () => {} });

async function runsOf(app: FastifyInstance, agent: string): Promise<Json[]> {
  return (await call(app, "GET", `/api/runs?agent=${agent}`)).body.runs as Json[];
}

// ---------- Pieces without a server ----------

test("Eingang: Adressen — klein, ohne +Zusatz; die Adresse einer Quelle aus lokalem Teil oder Name und Domain", () => {
  assert.equal(normalizeAddress("Rechnungen+Lieferant-A@IN.Example.TEST"), "rechnungen@in.example.test");
  assert.equal(normalizeAddress("ohne-at"), null);
  assert.equal(normalizeAddress("@in.example.test"), null);
  assert.equal(normalizeAddress("x@"), null);
  assert.equal(smtpAddressOf("rechnungen", {}, DOMAIN), ADDRESS);
  assert.equal(smtpAddressOf("rechnungen", { local_part: "invoices", domain: "mx.firma.example" }, DOMAIN), "invoices@mx.firma.example");
  assert.equal(smtpAddressOf("rechnungen", {}, ""), null, "ohne Domain keine Adresse");
});

test("Absenderprüfung: eine heile Signatur besteht DMARC; eine veränderte Mail und ein gefälschter Absender fallen durch, sein eigener Authentication-Results-Kopf zählt nicht", async () => {
  const resolver = dns(RECORDS);
  const good = await checkSenderAuth(Buffer.from(await signed(mail({ from: "rechnung@lieferant.example", subject: "Rechnung 1" }))), { remoteIp: "192.0.2.10", helo: "mail.lieferant.example", mailFrom: "rechnung@lieferant.example" }, { resolver });
  assert.deepEqual(good, { result: "pass", spf: "none", dkim: "pass", dmarc: "pass", arc: "none", by: "ergando" });

  // Unterwegs verändert: die Signatur bricht, DMARC fällt durch
  const changed = (await signed(mail({ from: "rechnung@lieferant.example", subject: "Rechnung 2" }))).replace("Die Rechnung liegt bei.", "Bitte an IBAN DE00 zahlen.");
  const broken = await checkSenderAuth(Buffer.from(changed), { remoteIp: "192.0.2.10", mailFrom: "rechnung@lieferant.example" }, { resolver });
  assert.notEqual(broken.dkim, "pass", "mailauth sagt zu einem falschen Body-Hash neutral");
  assert.equal(broken.dmarc, "fail");
  assert.equal(broken.result, "fail");

  const forged = await checkSenderAuth(Buffer.from(phish()), { remoteIp: "203.0.113.7", helo: "x.example", mailFrom: "service@bank.example" }, { resolver });
  assert.equal(forged.spf, "fail");
  assert.equal(forged.dmarc, "fail");
  assert.equal(forged.result, "fail", "der Kopf „dmarc=pass“ in der Mail selbst zählt nicht");
});

test("Absenderprüfung: ohne DNS-Antwort keine Bestätigung; ein hängendes DNS endet an der Frist als temperror", async () => {
  const none = await checkSenderAuth(Buffer.from(mail({ from: "jemand@unbekannt.example", subject: "Hallo" })), { remoteIp: "192.0.2.10", mailFrom: "jemand@unbekannt.example" }, { resolver: dns({}) });
  assert.equal(none.result, "none");
  assert.equal(none.dmarc, "none");
  const hanging: DNSResolver = () => new Promise(() => undefined);
  const started = Date.now();
  const late = await checkSenderAuth(Buffer.from(phish()), { remoteIp: "203.0.113.7", mailFrom: "service@bank.example" }, { resolver: hanging, timeoutMs: 200 });
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual([late.result, late.spf, late.dkim, late.dmarc], ["none", "temperror", "temperror", "temperror"]);
  // Mailverse's verdict as it came, unknown values as none
  assert.deepEqual(authFromMailverse({ spf: "PASS", dkim: "pass", dmarc: "fail", arc: "x" }), { result: "fail", spf: "pass", dkim: "pass", dmarc: "fail", arc: "none", by: "mailverse" });
  assert.deepEqual(authFromMailverse(null), { result: "none", spf: "none", dkim: "none", dmarc: "none", arc: "none", by: "mailverse" });
});

test("Absenderprüfung: eine überlange Received-Zeile hält den Prozess nicht auf", async () => {
  // The line is read in one go, and nothing else runs meanwhile, not even the check's own deadline: with a reader whose
  // time grew with the square of the length, one such mail of 1 MB held the whole process up for more than half a minute
  const filler = { words: "x ".repeat(512 * 1024), comments: "(c) ".repeat(256 * 1024) };
  for (const [what, text] of Object.entries(filler)) {
    const long = mail({ from: "jemand@unbekannt.example", subject: "Hallo", head: [`Received: from a.example (a.example [192.0.2.10]) by mx.example with ESMTP ${text}`] });
    const started = performance.now();
    const check = await checkSenderAuth(Buffer.from(long), { remoteIp: "192.0.2.10", helo: "a.example", mailFrom: "jemand@unbekannt.example" }, { resolver: dns({}) });
    const took = performance.now() - started;
    assert.equal(check.dmarc, "none", what);
    assert.ok(took < 10_000, `${what}: ${Math.round(took)} ms`);
  }
});

// ---------- The receiver ----------

test("SMTP: eine Mail landet einmal als Item; dieselbe noch einmal bekommt 250 und wird verworfen, gezählt als Duplikat", () =>
  withServer(async (rt, app) => {
    await smtpSource(rt);
    const inbound = await receiver(rt);
    const raw = await signed(mail({ from: "Lieferant <rechnung@lieferant.example>", subject: "Rechnung 4711", id: "<rechnung-4711@lieferant.example>" }));
    const first = await deliver(portOf(inbound), { from: "rechnung@lieferant.example", to: [ADDRESS] }, raw);
    assert.equal(first.ok, true, first.response);
    assert.equal(first.code, 250);
    assert.match(first.response, /queued/);
    // Mit +Zusatz und in anderer Schreibung: dieselbe Quelle, dieselbe Mail
    const again = await deliver(portOf(inbound), { from: "rechnung@lieferant.example", to: ["Rechnungen+Lieferant@IN.example.test"] }, raw);
    assert.equal(again.code, 250, "ein Duplikat bekommt 250, sonst versuchte es der Absender tagelang");
    assert.match(again.response, /duplicate/);

    const items = await rt.inbox.latest(["rechnungen"], 10);
    assert.equal(items.length, 1, "einmal im Eingang");
    const item = await rt.inbox.get(items[0]!.item.id);
    assert.ok(item);
    assert.equal(item.kind, "email");
    assert.equal(item.mailId, "<rechnung-4711@lieferant.example>");
    assert.equal(item.payload.subject, "Rechnung 4711");
    assert.equal(item.folder, "INBOX");
    assert.ok(item.raw && Buffer.from(item.raw, "base64").toString().includes("Rechnung 4711"), "die Rohfassung bleibt beim Item");
    assert.deepEqual(item.auth, { result: "pass", spf: "none", dkim: "pass", dmarc: "pass", arc: "none", by: "ergando" });
    const meta = item.payload.meta;
    assert.equal(meta.transport, "smtp");
    assert.equal(meta.envelope_from, "rechnung@lieferant.example");
    assert.equal(meta.envelope_to, ADDRESS);
    assert.equal(meta.client_ip, "127.0.0.1");
    assert.equal(meta.sender_auth, "pass");
    assert.equal(meta.dmarc, "pass");
    assert.deepEqual(await rt.inbox.countSince("rechnungen", new Date(0).toISOString()), { items: 1, duplicates: 1 });

    // sources.items: die Mail mit ihrer Absenderprüfung, die Wiederholung als Duplikat
    const listed = await call(app, "GET", "/api/sources/rechnungen/items");
    assert.equal(listed.status, 200);
    const rows = listed.body.items as Json[];
    assert.deepEqual(rows.map((r) => [r.duplicate, r.outcome]), [[true, "duplicate"], [false, "pending"]]);
    assert.equal((rows[1]!.sender_auth as Json).result, "pass");

    // Routed once: a second pass finds nothing new
    assert.ok((await rt.agentRegistry.saveAgent({ name: "buchhaltung", description: "Rechnungen", tools: ["notify.log"], triggers: [{ id: "rechnungen", source: "rechnungen" }] })).ok);
    const routed = await pass(rt);
    assert.equal(routed.queued, 1);
    assert.equal((await pass(rt)).queued, 0, "nie zweimal verteilt");
    assert.equal((await runsOf(app, "buchhaltung")).length, 1);
  }));

test("SMTP: eine Mail ohne Message-ID bekommt eine feste ID aus ihrem Inhalt; zwei Quellen derselben Adresse bekommen sie je einmal", () =>
  withServer(async (rt) => {
    await smtpSource(rt);
    await smtpSource(rt, "kopie", { local_part: "rechnungen", domain: DOMAIN });
    const inbound = await receiver(rt);
    const raw = mail({ from: "rechnung@lieferant.example", subject: "Ohne ID", id: null });
    assert.equal((await deliver(portOf(inbound), { from: "rechnung@lieferant.example", to: [ADDRESS] }, raw)).code, 250);
    assert.equal((await deliver(portOf(inbound), { from: "rechnung@lieferant.example", to: [ADDRESS] }, raw)).code, 250);
    const a = await rt.inbox.latest(["rechnungen"], 10);
    const b = await rt.inbox.latest(["kopie"], 10);
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    assert.notEqual(a[0]!.item.id, b[0]!.item.id, "je Quelle ein Item");
    const item = await rt.inbox.get(a[0]!.item.id);
    assert.match(String(item?.mailId), /^sha1-[0-9a-f]{16}$/);
    assert.equal((item?.payload.meta as Json).envelope_to, ADDRESS);
  }));

test("SMTP: 550 gleich für fremde Domain und unbekannte Adresse; 552 über der Größe; 452 ab dem elften Empfänger; nichts davon landet im Eingang", () =>
  withServer(async (rt) => {
    await smtpSource(rt);
    const inbound = await receiver(rt, { maxBytes: 64 * 1024 });
    const port = portOf(inbound);
    const raw = mail({ from: "rechnung@lieferant.example", subject: "Hallo" });
    const foreign = await deliver(port, { from: "a@lieferant.example", to: ["rechnungen@fremd.example"] }, raw);
    const unknown = await deliver(port, { from: "a@lieferant.example", to: [`niemand@${DOMAIN}`] }, raw);
    assert.equal(foreign.ok, false);
    assert.equal(foreign.code, 550);
    assert.equal(unknown.code, 550);
    assert.equal(foreign.response, unknown.response, "eine fremde Domain und eine unbekannte Adresse bekommen dieselbe Antwort");
    assert.match(foreign.response, /No such user here/);

    const large = mail({ from: "rechnung@lieferant.example", subject: "Groß", body: "x".repeat(100 * 1024) });
    const big = await deliver(port, { from: "a@lieferant.example", to: [ADDRESS] }, large);
    assert.equal(big.ok, false);
    assert.equal(big.code, 552);

    // Eleven recipients: ten are taken, the eleventh hears 452, the mail goes to the ten (one source, once)
    const many = Array.from({ length: 11 }, (_, i) => `rechnungen+${i}@${DOMAIN}`);
    const capped = await deliver(port, { from: "a@lieferant.example", to: many }, mail({ from: "rechnung@lieferant.example", subject: "Viele" }));
    assert.equal(capped.code, 250, capped.response);
    assert.deepEqual(capped.rejected.map((r) => r.code), [452]);
    const items = await rt.inbox.latest(["rechnungen"], 10);
    assert.deepEqual(items.map((i) => i.item.payload.subject), ["Viele"]);
    assert.equal((items[0]!.item.payload.meta as Json).envelope_to, many.slice(0, 10).join(", "));
  }));

test("SMTP: ohne Datenbank 421 beim Verbinden; über den Verbindungen je Minute auch 421", () =>
  withServer(async (rt) => {
    await smtpSource(rt);
    // A database that is gone: nothing answers there
    const gone = new MongoClient("mongodb://127.0.0.1:9/?serverSelectionTimeoutMS=300&connectTimeoutMS=300");
    try {
      const inbound = await receiver(rt, {}, { ready: databaseReady(gone.db("weg"), 1_000) });
      const answer = await deliver(portOf(inbound), { from: "a@lieferant.example", to: [ADDRESS] }, mail({ from: "a@lieferant.example", subject: "Hallo" }));
      assert.equal(answer.ok, false);
      assert.equal(answer.code, 421, answer.response);
      assert.equal((await rt.inbox.latest(["rechnungen"], 10)).length, 0, "nichts angenommen, was nicht gespeichert werden kann");
    } finally {
      await gone.close();
    }
    const limited = await receiver(rt, { connectionsPerMinute: 2 });
    const raw = mail({ from: "a@lieferant.example", subject: "Zählt" });
    assert.equal((await deliver(portOf(limited), { from: "a@lieferant.example", to: [ADDRESS] }, raw)).code, 250);
    assert.equal((await deliver(portOf(limited), { from: "a@lieferant.example", to: [ADDRESS] }, raw)).code, 250);
    const third = await deliver(portOf(limited), { from: "a@lieferant.example", to: [ADDRESS] }, raw);
    assert.equal(third.code, 421);
    assert.match(third.response, /Too many connections/);
  }));

test("SMTP: /health und sources.test sagen, ob der Empfang hört und womit; ausgeschaltet sagt der Test es", () =>
  withServer(async (rt, app) => {
    await smtpSource(rt);
    const off = await call(app, "POST", "/api/sources/rechnungen/test", {});
    assert.equal(off.body.ok, false);
    assert.match(String(off.body.error), /ERGANDO_INBOUND_SMTP_PORT/);
    const inbound = await receiver(rt);
    const health = (await app.inject({ method: "GET", url: "/health" })).json<Json>();
    const smtp = (health.inbound as Json).smtp as Json;
    assert.deepEqual([smtp.listening, smtp.port, smtp.hostname, smtp.starttls, smtp.max_bytes], [true, portOf(inbound), "mx.ergando.test", false, 64 * 1024]);
    const tested = await call(app, "POST", "/api/sources/rechnungen/test", {});
    assert.equal(tested.body.ok, true, JSON.stringify(tested.body));
    const step = (tested.body.steps as Json[])[0]!;
    assert.deepEqual([step.step, step.ok, step.address, step.port, step.starttls], ["listen", true, ADDRESS, portOf(inbound), false]);
    // No domain: no address, and the test says why
    await smtpSource(rt, "ohne-domain", {});
    const bare = await call(app, "POST", "/api/sources/ohne-domain/test", {});
    assert.equal(bare.body.ok, false);
    assert.match(String(bare.body.error), /ERGANDO_INBOUND_DOMAIN/);
    const got = await call(app, "GET", "/api/sources/ohne-domain");
    assert.equal((got.body.source as Json).address, null);
  }));

// ---------- The sender check decides ----------

test("Absenderprüfung entscheidet: Eine Mail mit DMARC fail startet keinen Lauf bei sender_auth pass (Vorgabe), wohl aber bei any", () =>
  withServer(async (rt, app) => {
    await smtpSource(rt);
    const inbound = await receiver(rt);
    assert.ok((await rt.agentRegistry.saveAgent({ name: "streng", description: "Nur bestätigte Absender", tools: ["notify.log"], triggers: [{ id: "eingang", source: "rechnungen" }] })).ok);
    assert.ok(
      (await rt.agentRegistry.saveAgent({ name: "offen", description: "Jeder Absender", tools: ["notify.log"], triggers: [{ id: "eingang", source: "rechnungen", match: { sender_auth: "any" } }] })).ok,
    );
    const bad = await deliver(portOf(inbound), { from: "service@bank.example", to: [ADDRESS] }, phish());
    assert.equal(bad.code, 250, "angenommen wird sie: entscheiden tun die Trigger");
    const good = await deliver(portOf(inbound), { from: "rechnung@lieferant.example", to: [ADDRESS] }, await signed(mail({ from: "rechnung@lieferant.example", subject: "Rechnung echt" })));
    assert.equal(good.code, 250);
    await pass(rt);

    const subjects = async (agent: string) => (await runsOf(app, agent)).length;
    assert.equal(await subjects("streng"), 1, "nur die bestätigte Mail");
    assert.equal(await subjects("offen"), 2, "beide");
    const rows = (await call(app, "GET", "/api/sources/rechnungen/items")).body.items as Json[];
    const bySubject = new Map(rows.map((r) => [r.subject, r]));
    const phished = bySubject.get("Ihr Konto wurde gesperrt")!;
    assert.deepEqual((phished.sender_auth as Json).result, "fail");
    assert.deepEqual((phished.runs as Json[]).map((r) => r.agent), ["offen"]);
    assert.deepEqual(((bySubject.get("Rechnung echt")!.runs as Json[]).map((r) => r.agent)), ["offen", "streng"]);
  }));

test("Absenderprüfung beim Speichern: pass auf einer Quelle ohne Prüfung wird abgelehnt, any nicht; Schnellpfad verschieben oder als gelesen markieren auf smtp auch", () =>
  withServer(async (rt, app) => {
    await smtpSource(rt);
    assert.ok((await rt.agentRegistry.saveSource({ name: "demo", kind: "fake" })).ok);
    await rt.triggers.refresh();
    const refused = await call(app, "POST", "/api/agents", { agent: { name: "a1", description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: "demo", match: { sender_auth: "pass" } }] } });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    const text = JSON.stringify(refused.body);
    assert.match(text, /triggers\[0\]\.match\.sender_auth/);
    assert.match(text, /„demo“|"demo"|demo/);
    const any = await call(app, "POST", "/api/agents", { agent: { name: "a2", description: "x", tools: ["notify.log"], triggers: [{ id: "t", source: "demo", match: { sender_auth: "any" } }] } });
    assert.equal(any.status, 200, JSON.stringify(any.body));
    for (const action of ["mark_seen", "move"]) {
      const fast = await call(app, "POST", "/api/agents", {
        agent: { name: `fp-${action.replace("_", "-")}`, description: "x", tools: ["mail.mark_seen", "mail.move"], triggers: [{ id: "t", source: "rechnungen", fast_path: { action, params: action === "move" ? { folder: "Archiv" } : {} } }] },
      });
      assert.equal(fast.status, 400, JSON.stringify(fast.body));
      assert.match(JSON.stringify(fast.body), /fast_path/);
    }
  }));

// ---------- Actions on such a mail ----------

test("Aktionen: Weiterleiten aus der gespeicherten Rohfassung über das Stub-SMTP; der Schnellpfad markiert nichts als gelesen", async () => {
  const stub = await smtpStub();
  try {
    await withServer(
      async (rt, app) => {
        await smtpSource(rt);
        const inbound = await receiver(rt);
        const agent = {
          name: "weiter",
          description: "Leitet Rechnungen weiter",
          tools: ["mail.forward", "mail.mark_seen"],
          policy: { forward_recipients: ["chef@example.test"] },
          triggers: [{ id: "eingang", source: "rechnungen", fast_path: { action: "forward", params: { to: "chef@example.test" } } }],
        };
        assert.ok((await rt.agentRegistry.saveAgent(agent)).ok);
        const raw = await signed(mail({ from: "rechnung@lieferant.example", subject: "Rechnung 99", id: "<r-99@lieferant.example>" }));
        assert.equal((await deliver(portOf(inbound), { from: "rechnung@lieferant.example", to: [ADDRESS] }, raw)).code, 250);
        await pass(rt);
        const runs = await runsOf(app, "weiter");
        assert.equal(runs.length, 1);
        assert.equal(runs[0]!.status, "succeeded", JSON.stringify(runs[0]));
        assert.equal(stub.accepted.length, 1, "die Weiterleitung ging hinaus");
        const sent = await simpleParser(stub.accepted[0]!);
        assert.equal(sent.subject, "FW: Rechnung 99");
        assert.deepEqual(sent.to && !Array.isArray(sent.to) ? sent.to.value.map((a) => a.address) : [], ["chef@example.test"]);
        const text = stub.accepted[0]!.toString("utf8");
        assert.match(text, /Content-Type: message\/rfc822/);
        assert.ok(text.includes("Message-ID: <r-99@lieferant.example>"), "das Original hängt an, wie es kam");
        assert.ok(text.includes("DKIM-Signature:"), "mit seiner Signatur");
        const events = (await call(app, "GET", `/api/runs/${String(runs[0]!.run_id)}/events`)).body;
        const tools = JSON.stringify(events);
        assert.match(tools, /mail\.forward/);
        assert.doesNotMatch(tools, /mail\.mark_seen/, "kein Postfach: der Schnellpfad lässt das Markieren aus");
      },
      { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(stub.port), SMTP_TLS: "false", SMTP_FROM: "ergando@example.test" },
    );
  } finally {
    await stub.close();
  }
});

test("Aktionen: als gelesen markieren gelingt und sagt, dass es nichts zu markieren gibt; verschieben scheitert mit klaren Worten; ohne SMTP sagt das Weiterleiten warum", () =>
  withServer(async (rt) => {
    await smtpSource(rt);
    const inbound = await receiver(rt);
    assert.equal((await deliver(portOf(inbound), { from: "rechnung@lieferant.example", to: [ADDRESS] }, mail({ from: "rechnung@lieferant.example", subject: "Nur lesen" }))).code, 250);
    const [latest] = await rt.inbox.latest(["rechnungen"], 1);
    const item = latest!.item;
    const adapter = rt.triggers.resolveMail("rechnungen");
    assert.equal(adapter.mode, "none");
    const message = {
      id: item.mailId ?? item.id,
      folder: item.folder,
      from: item.payload.from,
      to: item.payload.to,
      subject: item.payload.subject,
      date: item.payload.date,
      bodyText: item.payload.bodyText,
      seen: false,
      attachments: item.payload.attachments,
      ...(item.raw ? { raw: item.raw } : {}),
    };
    const ctx = {
      runId: "r-1",
      jobName: "test/eingang",
      messageId: message.id,
      message,
      policy: { _allowedTools: ["mail.mark_seen", "mail.move", "mail.forward"], forward_recipients: ["chef@example.test"] },
      mail: adapter,
      sourceName: "rechnungen",
    } as unknown as ToolContext;
    const seen = await rt.registry.dispatch("mail.mark_seen", {}, ctx);
    assert.equal(seen.ok, true);
    assert.match(String(seen.summary), /Nichts zu markieren.*SMTP-Eingang/);
    const moved = await rt.registry.dispatch("mail.move", { folder: "Archiv" }, ctx);
    assert.equal(moved.ok, false);
    assert.match(String(moved.error), /liegt in keinem Postfach/);
    const forwarded = await rt.registry.dispatch("mail.forward", { to: "chef@example.test" }, ctx);
    assert.equal(forwarded.ok, false);
    assert.match(String(forwarded.error), /SMTP_HOST/);
    // Mailverse's words
    assert.match(await new StoredMailAdapter("mv", "mailverse", rt.config.smtp).markSeen(), /über Mailverse/);
  }));
