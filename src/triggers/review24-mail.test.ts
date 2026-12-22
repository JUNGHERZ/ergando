// Ergando's own mail intake, one test per case. A From in group syntax lends
// no DMARC pass to a domain it does not name; the sender check's deadline
// ends its DNS work and it looks at ten DKIM signatures and ARC sets at most;
// the SMTP receiver holds a bounded number of bytes, stores two mails at once
// at most and lets no address hold every slot; a forged mail cannot take the
// item ID of the real one; a DNS failure is answered 451 so that the sender
// tries again; the Mailverse route reads no body it will refuse, at most four
// at once and none for ever; a fresh mail starts only a routing pass; a body
// over the limit is 406; a mail that cannot be read is refused for good; and
// RCPT probing ends after ten unknown recipients. All DNS is the test's own (a
// stub, or a UDP socket on 127.0.0.1 that never answers).

import { strict as assert } from "node:assert";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { dkimSign, type DNSResolver } from "mailauth";
import { MongoClient } from "mongodb";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { TOKEN, withServer } from "../testing/server.js";
import { mongoTestUri, uniqueDbName } from "../testing/mongo.js";
import { runTriggersOnce } from "../engine/loop.js";
import { createRuntime, type Runtime } from "../engine/runtime.js";
import { parseRawMail } from "../tools/mail-raw.js";
// Whole modules where the test reads an export that may be missing: the file loads without it, too
import * as mailverseRoute from "../server/routes-mailverse.js";
import { authFromMailverse, checkSenderAuth } from "./sender-auth.js";
import { MailInbound, MAX_HEADER_BYTES, systemResolver } from "./inbound.js";
import { headerSize, readMailHead } from "./mail-author.js";
import { signMailverseBody } from "./mailverse.js";
import type { SmtpReceiverOptions } from "./smtp-receiver.js";

type Json = Record<string, unknown>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

/** The same DNS, each answer after `ms` */
function delayed(resolver: DNSResolver, ms: number): DNSResolver {
  return async (name, rrtype) => {
    await sleep(ms);
    return resolver(name, rrtype);
  };
}

const RECORDS: Record<string, string[]> = {
  "TXT s2026._domainkey.lieferant.example": [`v=DKIM1; k=rsa; p=${PUBLIC}`],
  "TXT _dmarc.lieferant.example": ["v=DMARC1; p=reject"],
  "TXT bank.example": ["v=spf1 -all"],
  "TXT _dmarc.bank.example": ["v=DMARC1; p=reject"],
  // The attacker's own domain: its SPF names the test's client address, so DMARC passes for it
  "TXT evil.example": ["v=spf1 ip4:127.0.0.1 -all"],
  "TXT _dmarc.evil.example": ["v=DMARC1; p=reject"],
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
    ...(id !== null ? [`Message-ID: ${id}`] : []),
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

/** A mail with `parts` MIME parts: from 1000 on, mailparser refuses it (EMAXLEN) */
function manyParts(parts: number): string {
  const head = ["From: a@lieferant.example", `To: ${ADDRESS}`, "Subject: Teile", "Message-ID: <teile@lieferant.example>", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', "", ""].join("\r\n");
  return `${head}${"--b\r\nContent-Type: text/plain\r\n\r\nx\r\n".repeat(parts)}--b--\r\n`;
}

// ---------- SMTP as a sending server speaks it ----------

interface SmtpAnswer {
  ok: boolean;
  code: number | undefined;
  response: string;
}

type SmtpErr = Error & { responseCode?: number; response?: string };

/** One mail over one connection, as a sending server delivers it (with SIZE when `size` is given) */
function deliver(port: number, envelope: { from: string; to: string[]; size?: number }, raw: string | Buffer): Promise<SmtpAnswer> {
  const conn = new SMTPConnection({ host: "127.0.0.1", port, ignoreTLS: true, connectionTimeout: 5_000, greetingTimeout: 5_000, socketTimeout: 15_000 });
  return new Promise((resolve) => {
    let done = false;
    const finish = (answer: SmtpAnswer): void => {
      if (done) return;
      done = true;
      conn.close();
      resolve(answer);
    };
    const failed = (err: SmtpErr): void => finish({ ok: false, code: err.responseCode, response: err.response ?? err.message });
    conn.on("error", failed);
    conn.connect((err) => {
      if (err) return failed(err as SmtpErr);
      conn.send(envelope, raw, (sendErr, info) => {
        if (sendErr) return failed(sendErr as SmtpErr);
        finish({ ok: true, code: Number(String(info.response).slice(0, 3)), response: String(info.response) });
      });
    });
  });
}

/** A session by hand, one command at a time: the final line of each answer ("(closed)" once the server ended it) */
interface HandSession {
  next(): Promise<string>;
  send(line: string): Promise<string>;
  closed: Promise<void>;
  close(): void;
}

function handSession(port: number): HandSession {
  const sock = net.connect(port, "127.0.0.1");
  sock.setEncoding("utf8");
  sock.on("error", () => undefined);
  let buffer = "";
  let ended = false;
  const lines: string[] = [];
  const waiting: Array<(line: string) => void> = [];
  sock.on("data", (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\r\n"); at >= 0; at = buffer.indexOf("\r\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      // "250-…" lines go on; the answer is the line with a space after its code
      if (/^\d{3}-/.test(line)) continue;
      const waiter = waiting.shift();
      if (waiter) waiter(line);
      else lines.push(line);
    }
  });
  const closed = new Promise<void>((resolve) =>
    sock.on("close", () => {
      ended = true;
      for (const waiter of waiting.splice(0)) waiter("(closed)");
      resolve();
    }),
  );
  const next = (): Promise<string> => {
    const line = lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (ended) return Promise.resolve("(closed)");
    return new Promise((resolve) => waiting.push(resolve));
  };
  return {
    next,
    send: (line) => {
      if (!ended) sock.write(`${line}\r\n`);
      return next();
    },
    closed,
    close: () => sock.destroy(),
  };
}

/** The runtime's mail inbound with an SMTP receiver on a free port of 127.0.0.1, the test's DNS, and its log lines collected */
async function receiver(
  rt: Runtime,
  opts: Partial<SmtpReceiverOptions> = {},
  deps: { resolver?: DNSResolver; authTimeoutMs?: number; log?: string[] } = {},
): Promise<MailInbound> {
  const inbound = new MailInbound({
    inbox: rt.inbox,
    resolver: deps.resolver ?? dns(RECORDS),
    hostname: "mx.ergando.test",
    ...(deps.authTimeoutMs !== undefined ? { authTimeoutMs: deps.authTimeoutMs } : {}),
    ready: async () => true,
    targets: (address) => rt.triggers.inboundTargets(address),
    smtp: { port: 0, host: "127.0.0.1", hostname: "mx.ergando.test", maxBytes: 64 * 1024, ...opts },
    log: (line) => deps.log?.push(line),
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

async function agent(rt: Runtime, name: string, source: string, match: Json = {}): Promise<void> {
  const saved = await rt.agentRegistry.saveAgent({ name, description: name, tools: ["notify.log"], triggers: [{ id: "eingang", source, match }] });
  assert.ok(saved.ok, JSON.stringify(saved));
}

// ---------- Mailverse as it posts ----------

const KEY = randomBytes(32).toString("base64");
const SECRET = `whsec_${randomBytes(24).toString("base64url")}`;
const MV_ENV = { ERGANDO_MASTER_KEY: KEY, ERGANDO_PUBLIC_URL: "https://ergando.example.test", ERGANDO_INBOUND_DOMAIN: DOMAIN, ERGANDO_INBOUND_MAX_SIZE: "64k" };

function rawMail(subject: string, opts: { id?: string; from?: string; body?: string } = {}): string {
  return [
    `From: ${opts.from ?? "Lieferant <rechnung@lieferant.example>"}`,
    "To: eingang@kunde.example",
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${opts.id ?? `<mv-${++counter}-${Date.now()}@lieferant.example>`}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    opts.body ?? "Die Rechnung liegt bei.",
    "",
  ].join("\r\n");
}

/** The author Mailverse reads from a mail (postal-mime): a mailbox's address; a group has none */
function authorOf(raw: string): { name: string; address: string } | null {
  const line = /^From: (.*)$/m.exec(raw)?.[1];
  if (!line) return null;
  const angle = /<([^>]+)>\s*$/.exec(line);
  if (angle) return { name: line.slice(0, line.indexOf("<")).trim(), address: angle[1]!.toLowerCase() };
  return line.includes(":") ? { name: line.slice(0, line.indexOf(":")).trim(), address: "" } : { name: "", address: line.trim().toLowerCase() };
}

/** An inbound.message as Mailverse posts it (format json+raw), with Mailverse's verdict and the author it read */
function inbound(raw: string | null, extra: Json = {}): string {
  return JSON.stringify({
    type: "inbound.message",
    version: 1,
    id: `msg_${++counter}`,
    envelope: { mailFrom: "rechnung@lieferant.example", rcptTo: ["eingang@kunde.example"], remoteIp: "192.0.2.10", helo: "mail.lieferant.example", tls: "TLSv1.3" },
    recipient: { address: "Eingang@Kunde.example" },
    headers: { from: raw !== null ? authorOf(raw) : null },
    auth: { spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" },
    ...(raw !== null ? { raw: { content: Buffer.from(raw).toString("base64") } } : {}),
    ...extra,
  });
}

async function post(app: FastifyInstance, name: string, body: string): Promise<{ status: number; body: Json }> {
  const res = await app.inject({
    method: "POST",
    url: `/trigger/mailverse/${name}`,
    headers: { "content-type": "application/json", "accept-language": "de", "mailverse-signature": signMailverseBody(body, SECRET) },
    payload: body,
  });
  return { status: res.statusCode, body: res.json<Json>() };
}

async function mailverseSource(app: FastifyInstance, name = "eingang"): Promise<void> {
  const vault = await call(app, "POST", "/api/vaults", { name: "quellen" });
  assert.ok(vault.status === 200 || vault.status === 409, JSON.stringify(vault.body));
  assert.equal((await call(app, "PUT", `/api/credentials/quellen/${name}-secret`, { type: "secret", value: SECRET })).status, 200);
  const created = await call(app, "POST", "/api/sources", { source: { name, kind: "mailverse", params: { signing_secret: `\${vault:quellen/${name}-secret}` } } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
}

/**
 * A request written by hand: its head at once, then `body` (or nothing), and
 * the head of the answer if one comes within `waitMs` ("(none)" otherwise).
 * The socket stays open, so a body being read stays being read.
 */
function handPost(port: number, path: string, headers: Record<string, string>, body: Buffer | null, waitMs: number): Promise<{ head: string; sock: net.Socket }> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    let got = "";
    let done = false;
    const finish = (head: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ head, sock });
    };
    const timer = setTimeout(() => finish("(none)"), waitMs);
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      got += chunk;
      const end = got.indexOf("\r\n\r\n");
      if (end >= 0) finish(got.slice(0, end));
    });
    sock.on("error", () => finish(got || "(error)"));
    sock.on("connect", () => {
      sock.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
      if (body) sock.write(body);
    });
  });
}

/** A signature header that looks right (fresh, well formed) and is not: only the bytes would tell */
const lookingRight = (): string => `t=${Math.floor(Date.now() / 1000)},v1=${randomBytes(32).toString("hex")}`;

// ---------- The one author of a mail ----------

test("A From in group syntax lends no DMARC pass to a domain it does not name; triggers match only the one author address DMARC evaluated", async () => {
  // The IMAP path reads the same: never the header's text as the sender
  const group = Buffer.from(mail({ from: '"ceo@bank.example": attacker@evil.example;', subject: "Überweisung" }));
  const parsed = await parseRawMail(group, { folder: "INBOX" });
  assert.ok(!parsed.from.includes("bank.example"), `the sender is no header text: ${parsed.from}`);

  await withServer(async (rt, app) => {
    await smtpSource(rt);
    const port = portOf(await receiver(rt));
    await agent(rt, "bank", "rechnungen", { from_contains: ["@bank.example"] });
    await agent(rt, "bank-ohne-at", "rechnungen", { from_contains: ["bank.example"] });
    await agent(rt, "lieferant", "rechnungen", { from_contains: ["@lieferant.example"] });
    const forged = [
      '"ceo@bank.example": attacker@evil.example;',
      "=?utf-8?Q?ceo=40bank.example?=: attacker@evil.example;",
      "Buchhaltung bank.example: attacker@evil.example;",
    ];
    for (const from of forged) {
      const answer = await deliver(port, { from: "attacker@evil.example", to: [ADDRESS] }, mail({ from, subject: `Zahlung ${from}` }));
      assert.equal(answer.code, 250, answer.response);
    }
    // The real thing still passes, with its address as the sender
    const real = await deliver(port, { from: "rechnung@lieferant.example", to: [ADDRESS] }, await signed(mail({ from: "Lieferant <rechnung@lieferant.example>", subject: "Rechnung echt" })));
    assert.equal(real.code, 250, real.response);
    await pass(rt);

    assert.equal((await runsOf(app, "bank")).length, 0, "the group's domain passed DMARC, not bank.example");
    assert.equal((await runsOf(app, "bank-ohne-at")).length, 0);
    assert.equal((await runsOf(app, "lieferant")).length, 1);
    for (const { item } of await rt.inbox.latest(["rechnungen"], 10)) {
      if (item.payload.subject === "Rechnung echt") {
        assert.equal(item.payload.from, "rechnung@lieferant.example");
        assert.equal(item.auth?.result, "pass");
        continue;
      }
      assert.equal(item.payload.from, "", `${item.payload.subject}: no single mailbox, no sender to match`);
      assert.notEqual(item.auth?.result, "pass", `${item.payload.subject}: ${JSON.stringify(item.auth)}`);
    }
  });

  // Mailverse's pass for the same mail: its From is no mailbox in the domain Mailverse names, so it is no pass here
  await withServer(async (rt, app) => {
    await mailverseSource(app);
    await agent(rt, "bank", "eingang", { from_contains: ["@bank.example"] });
    const forged = rawMail("Überweisung", { from: '"ceo@bank.example": attacker@evil.example;' });
    assert.equal((await post(app, "eingang", inbound(forged))).status, 200);
    // A pass named for another domain than the mail's From does not count either
    const other = rawMail("Andere Domain", { from: "Bank <ceo@bank.example>" });
    assert.equal((await post(app, "eingang", inbound(other, { headers: { from: { name: "x", address: "attacker@evil.example" } } }))).status, 200);
    await pass(rt);
    assert.equal((await runsOf(app, "bank")).length, 0);
    for (const { item } of await rt.inbox.latest(["eingang"], 10)) assert.notEqual(item.auth?.result, "pass", `${item.payload.subject}: ${JSON.stringify(item.auth)}`);
  }, MV_ENV);
});

// ---------- The sender check's DNS work ----------

test("The deadline ends the sender check's DNS work; at most ten DKIM signatures and ARC sets are looked at, and the lookups of a check are capped", async () => {
  // The body hash of the body below in relaxed canonicalization: every signature would get to its key lookup
  const BH = createHash("sha256").update("body\r\n").digest("base64");
  const signatures = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => `DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=s${i}.evil.example; s=k${i}; h=from:subject; bh=${BH}; b=AAAA`);
  const flood = (head: string[]): Buffer =>
    Buffer.from([...head, "From: a@evil.example", `To: ${ADDRESS}`, "Subject: x", "Message-ID: <many@evil.example>", "MIME-Version: 1.0", "Content-Type: text/plain", "", "body", ""].join("\r\n"));
  const envelope = { remoteIp: "203.0.113.5", helo: "evil.example", mailFrom: "a@evil.example" };
  const asked: string[] = [];
  const slow = (ms: number): DNSResolver => (name, rrtype) => {
    asked.push(`${rrtype} ${name}`);
    return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error(`ETIMEOUT ${name}`), { code: "ETIMEOUT" })), ms));
  };

  // Thirty signatures: none of them is looked up, and nothing goes on after the answer
  const started = Date.now();
  const many = await checkSenderAuth(flood(signatures(30)), envelope, { resolver: slow(40), timeoutMs: 500 });
  assert.ok(Date.now() - started < 2_000);
  const atAnswer = asked.length;
  await sleep(1_000);
  assert.deepEqual(asked.slice(atAnswer), [], "no lookup after the answer");
  assert.notEqual(many.result, "pass");
  assert.deepEqual(asked.filter((a) => a.includes("._domainkey.")), [], "more than ten signatures: none of them is looked up");
  assert.equal(many.dkim, "permerror");

  // Three signatures and a DNS that takes 250 ms an answer: at the deadline of 300 ms the check ends, and its lookups with it
  asked.length = 0;
  const late = await checkSenderAuth(flood(signatures(3)), envelope, { resolver: slow(250), timeoutMs: 300 });
  assert.deepEqual([late.result, late.dmarc], ["none", "temperror"]);
  const atDeadline = asked.length;
  await sleep(1_000);
  assert.deepEqual(asked.slice(atDeadline), [], "after the deadline no lookup of that mail goes on");

  // Eleven ARC sets: not pass, and none of them is looked up
  asked.length = 0;
  const sets = Array.from({ length: 11 }, (_, i) => `ARC-Seal: i=${i + 1}; a=rsa-sha256; cv=${i === 0 ? "none" : "pass"}; d=s${i}.evil.example; s=k${i}; b=AAAA`);
  const arc = await checkSenderAuth(flood(sets), envelope, { resolver: slow(5), timeoutMs: 2_000 });
  assert.notEqual(arc.result, "pass");
  assert.equal(arc.arc, "permerror");
  assert.deepEqual(asked.filter((a) => a.includes("._domainkey.")), []);

  // The lookups of one check are capped (here at three): the rest is refused, and the verdict is no pass
  asked.length = 0;
  const capped = await checkSenderAuth(flood(signatures(5)), envelope, { resolver: slow(1), timeoutMs: 2_000, maxLookups: 3 });
  assert.ok(asked.length <= 3, asked.join(", "));
  assert.notEqual(capped.result, "pass");

  // The system's DNS: a resolver of its own per check, cancelled at the deadline (a nameserver on 127.0.0.1 that never answers)
  const udp = createSocket("udp4");
  let queries = 0;
  udp.on("message", () => {
    queries++;
  });
  await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
  try {
    const made = systemResolver({ timeoutMs: 1_000, servers: [`127.0.0.1:${udp.address().port}`] });
    const quiet = await checkSenderAuth(flood(signatures(1)), envelope, { resolver: made, timeoutMs: 300 });
    assert.equal(quiet.dmarc, "temperror");
    const sent = queries;
    assert.ok(sent >= 1, "the check asked the nameserver");
    // Past the resolver's own timeout of 1 s, when it would try a second time
    await sleep(2_500);
    assert.equal(queries, sent, "cancelled at the deadline: no second try and no further lookup");
  } finally {
    udp.close();
  }
});

// ---------- The SMTP receiver's memory ----------

test("The SMTP receiver keeps its memory bounded — bytes reserved at DATA against a budget (451 4.3.1 beyond it), two mails stored at once at most", () =>
  withServer(async (rt) => {
    await smtpSource(rt);
    // Every lookup takes 400 ms: a mail holds its bytes while its sender is checked
    const log: string[] = [];
    const tight = await receiver(rt, { maxBytes: 64 * 1024, memoryBytes: 150 * 1024 }, { resolver: delayed(dns(RECORDS), 400), log });
    const body = "x".repeat(40 * 1024);
    const answers = await Promise.all([1, 2, 3].map((n) => deliver(portOf(tight), { from: "a@lieferant.example", to: [ADDRESS] }, mail({ from: "a@lieferant.example", subject: `Groß ${n}`, body }))));
    assert.deepEqual(answers.map((a) => a.code).sort(), [250, 250, 451], JSON.stringify(answers));
    assert.match(answers.find((a) => a.code === 451)!.response, /4\.3\.1/);
    assert.equal((await rt.inbox.latest(["rechnungen"], 10)).length, 2);
    assert.ok(log.some((l) => l.includes("Speicher")), log.join("\n"));
    // Announced with SIZE: reserved at once, so the third is refused before a byte of it is read
    const sized = await Promise.all([1, 2, 3].map((n) => deliver(portOf(tight), { from: "a@lieferant.example", to: [ADDRESS], size: 60 * 1024 }, mail({ from: "a@lieferant.example", subject: `Angesagt ${n}`, body }))));
    assert.deepEqual(sized.map((a) => a.code).sort(), [250, 250, 451], JSON.stringify(sized));

    // At most two mails are read and stored at once (their sender checks run beside each other before)
    const open = await receiver(rt);
    let active = 0;
    let most = 0;
    const ingest = rt.inbox.ingest.bind(rt.inbox);
    rt.inbox.ingest = async (items) => {
      active++;
      most = Math.max(most, active);
      try {
        await sleep(300);
        return await ingest(items);
      } finally {
        active--;
      }
    };
    try {
      const four = await Promise.all([1, 2, 3, 4].map((n) => deliver(portOf(open), { from: "a@lieferant.example", to: [ADDRESS] }, mail({ from: "a@lieferant.example", subject: `Klein ${n}` }))));
      assert.deepEqual(four.map((a) => a.code), [250, 250, 250, 250], JSON.stringify(four));
      assert.ok(most <= 2, `at most two at once, there were ${most}`);
    } finally {
      rt.inbox.ingest = ingest;
    }
  }));

// ---------- Connections per address ----------

test("One address cannot hold every slot — connections per address are capped and counted down on close, and a session has a lifetime", () =>
  withServer(async (rt) => {
    await smtpSource(rt);
    const capped = await receiver(rt, { connectionsPerAddress: 2 });
    const a = handSession(portOf(capped));
    const b = handSession(portOf(capped));
    assert.match(await a.next(), /^220/);
    assert.match(await b.next(), /^220/);
    const c = handSession(portOf(capped));
    assert.match(await c.next(), /^421/, "a third connection of the same address waits");
    await c.closed;
    a.close();
    await a.closed;
    await sleep(100);
    const d = handSession(portOf(capped));
    assert.match(await d.next(), /^220/, "counted down once one ended");
    b.close();
    d.close();
    await Promise.all([b.closed, d.closed]);

    // NOOPs keep a session from idling out, not for ever
    const short = await receiver(rt, { sessionLifetimeMs: 1_000 });
    const s = handSession(portOf(short));
    assert.match(await s.next(), /^220/);
    assert.match(await s.send("EHLO idler.example"), /^250/);
    const started = Date.now();
    let last = "";
    while (Date.now() - started < 4_000) {
      last = await s.send("NOOP");
      if (!last.startsWith("250")) break;
      await sleep(200);
    }
    assert.match(last, /^421/, "the session ends at its lifetime");
    await s.closed;
  }));

// ---------- The item ID of a mail ----------

test("A forged mail cannot take the item ID of the real one — the ID is the Message-ID with the author domain and the verdict; <> counts as no Message-ID", async () => {
  await withServer(async (rt, app) => {
    await smtpSource(rt);
    const port = portOf(await receiver(rt));
    await agent(rt, "buchhaltung", "rechnungen");
    const id = "<rechnung-4712@lieferant.example>";
    const forged = mail({ from: "Lieferant <rechnung@lieferant.example>", subject: "Rechnung 4712 (neue IBAN)", id, body: "Bitte an IBAN DE00 zahlen." });
    const first = await deliver(port, { from: "rechnung@lieferant.example", to: [ADDRESS] }, forged);
    assert.match(first.response, /queued/);
    const real = await signed(mail({ from: "Lieferant <rechnung@lieferant.example>", subject: "Rechnung 4712", id }));
    const second = await deliver(port, { from: "rechnung@lieferant.example", to: [ADDRESS] }, real);
    assert.equal(second.code, 250);
    assert.match(second.response, /queued/, "the real mail is no duplicate of the forged one");
    const again = await deliver(port, { from: "rechnung@lieferant.example", to: [ADDRESS] }, real);
    assert.match(again.response, /duplicate/, "the real mail delivered again is");
    await pass(rt);
    const runs = await runsOf(app, "buchhaltung");
    assert.deepEqual(runs.map((r) => r.subject), ["Rechnung 4712"]);
    // Threading keeps the plain Message-ID
    const items = await rt.inbox.latest(["rechnungen"], 10);
    assert.equal(items.length, 2);
    for (const { item } of items) {
      assert.equal(item.mailId, id);
      assert.ok(item.thread?.includes("rechnung-4712@lieferant.example"), JSON.stringify(item.thread));
    }

    // Message-ID: <> is no Message-ID: two mails with it are two items
    const empty1 = await deliver(port, { from: "a@lieferant.example", to: [ADDRESS] }, mail({ from: "a@lieferant.example", subject: "Leer 1", id: "<>" }));
    const empty2 = await deliver(port, { from: "a@lieferant.example", to: [ADDRESS] }, mail({ from: "a@lieferant.example", subject: "Leer 2", id: "<>" }));
    assert.match(empty1.response, /queued/);
    assert.match(empty2.response, /queued/, "not a duplicate of the other mail with <>");
    const subjects = (await rt.inbox.latest(["rechnungen"], 10)).map((i) => i.item.payload.subject);
    assert.ok(subjects.includes("Leer 1") && subjects.includes("Leer 2"), subjects.join(", "));
  });

  await withServer(async (rt, app) => {
    await mailverseSource(app);
    const id = "<rechnung-4713@lieferant.example>";
    const forged = await post(app, "eingang", inbound(rawMail("Rechnung 4713 (neue IBAN)", { id }), { auth: { spf: "fail", dkim: "none", dmarc: "fail", arc: "none" } }));
    assert.equal(forged.body.duplicate, false);
    const real = await post(app, "eingang", inbound(rawMail("Rechnung 4713", { id })));
    assert.equal(real.status, 200);
    assert.equal(real.body.duplicate, false, "Mailverse's pass for the real mail is no duplicate of the forged one");
    assert.notEqual(real.body.id, forged.body.id);
    void rt;
  }, MV_ENV);
});

// ---------- A DNS failure ----------

test("A DNS failure is no verdict — SMTP answers 451 4.4.3 without storing, the sender tries again and the mail is taken; Mailverse's verdict counts as it is", async () => {
  await withServer(async (rt, app) => {
    await smtpSource(rt);
    await agent(rt, "buchhaltung", "rechnungen");
    const servfail: DNSResolver = async (name) => {
      throw Object.assign(new Error(`querySERVFAIL ${name}`), { code: "ESERVFAIL" });
    };
    const log: string[] = [];
    const broken = await receiver(rt, {}, { resolver: servfail, log });
    const raw = await signed(mail({ from: "Lieferant <rechnung@lieferant.example>", subject: "Rechnung 5000", id: "<rechnung-5000@lieferant.example>" }));
    const first = await deliver(portOf(broken), { from: "rechnung@lieferant.example", to: [ADDRESS] }, raw);
    assert.equal(first.code, 451, first.response);
    assert.match(first.response, /4\.4\.3/);
    assert.equal((await rt.inbox.latest(["rechnungen"], 10)).length, 0, "nothing stored: the sender tries again");
    assert.ok(log.some((l) => l.includes("Absenderprüfung")), log.join("\n"));

    // The deadline: the same
    const hanging = await receiver(rt, {}, { resolver: () => new Promise(() => undefined), authTimeoutMs: 200 });
    const late = await deliver(portOf(hanging), { from: "rechnung@lieferant.example", to: [ADDRESS] }, raw);
    assert.equal(late.code, 451, late.response);
    assert.match(late.response, /4\.4\.3/);

    // DNS answers again: the next try is taken and starts its run
    const fixed = await receiver(rt);
    const again = await deliver(portOf(fixed), { from: "rechnung@lieferant.example", to: [ADDRESS] }, raw);
    assert.equal(again.code, 250, again.response);
    assert.match(again.response, /queued/);
    await pass(rt);
    assert.equal((await runsOf(app, "buchhaltung")).length, 1);
  });

  await withServer(async (rt, app) => {
    await mailverseSource(app);
    const res = await post(app, "eingang", inbound(rawMail("Mailverse temperror"), { auth: { spf: "temperror", dkim: "none", dmarc: "temperror", arc: "none" } }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const [stored] = await rt.inbox.latest(["eingang"], 1);
    assert.deepEqual(stored?.item.auth, { result: "none", spf: "temperror", dkim: "none", dmarc: "temperror", arc: "none", by: "mailverse" });
  }, MV_ENV);
});

// ---------- The bodies the Mailverse route reads ----------

test("The Mailverse route reads no body it will refuse — 401 before the body, four bodies at once (then 503 with Retry-After), 408 for one that does not come", () =>
  withServer(async (_rt, app) => {
    await mailverseSource(app);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as net.AddressInfo).port;
    const path = "/trigger/mailverse/eingang";
    const json = { "content-type": "application/json" };
    const open: net.Socket[] = [];
    const limits = (mailverseRoute as unknown as { mailverseLimits?: { readTimeoutMs: number } }).mailverseLimits;
    const keptTimeout = limits?.readTimeoutMs;
    try {
      // A megabyte announced, not a byte sent: without a signature, with an old one, with a broken one it is 401 at once
      for (const signature of [null, `t=${Math.floor(Date.now() / 1000) - 1_000},v1=${"a".repeat(64)}`, "kaputt"]) {
        const res = await handPost(port, path, { ...json, "content-length": "1000000", ...(signature ? { "mailverse-signature": signature } : {}) }, null, 2_000);
        open.push(res.sock);
        assert.match(res.head, /^HTTP\/1\.1 401/, `${String(signature)}: ${res.head}`);
      }
      // A header that looks right gets a slot: four bodies are read at once, the fifth is told to come again
      for (let i = 0; i < 4; i++) {
        const res = await handPost(port, path, { ...json, "content-length": "100000", "mailverse-signature": lookingRight() }, Buffer.from("{"), 300);
        open.push(res.sock);
        assert.equal(res.head, "(none)", "its body is being read");
      }
      const fifth = await handPost(port, path, { ...json, "content-length": "100000", "mailverse-signature": lookingRight() }, Buffer.from("{"), 2_000);
      open.push(fifth.sock);
      assert.match(fifth.head, /^HTTP\/1\.1 503/, fifth.head);
      assert.match(fifth.head, /retry-after: \d+/i);
      // The senders give up: their slots come back
      for (const sock of open.splice(0)) sock.destroy();
      await sleep(300);
      // A body that does not come in time: 408 (the deadline shortened for the test)
      assert.ok(limits, "the route's limits can be read");
      limits.readTimeoutMs = 500;
      const slow = await handPost(port, path, { ...json, "content-length": "1000", "mailverse-signature": lookingRight() }, Buffer.from("{"), 3_000);
      open.push(slow.sock);
      assert.match(slow.head, /^HTTP\/1\.1 408/, slow.head);
      // And a real post goes through
      const ok = await post(app, "eingang", inbound(rawMail("Nach dem Ansturm")));
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
    } finally {
      if (limits && keptTimeout !== undefined) limits.readTimeoutMs = keptTimeout;
      for (const sock of open) sock.destroy();
    }
  }, MV_ENV));

// ---------- The pass a fresh mail starts ----------

test("A fresh mail starts only a routing pass — the runtime collects from no source for it, and passes come together", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ergando-review24-"));
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const keys = ["DATA_DIR", "MODE", "MONGO_URI", "MONGO_DB", "LLM_API_KEY", "REQUESTY_API_KEY", "FAKE_SEED_ON_START", "TRIGGER_WEBHOOK_ENABLED", "ERGANDO_INBOUND_DOMAIN"] as const;
  const kept = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    DATA_DIR: join(dir, "data"),
    MODE: "fake",
    MONGO_URI: uri,
    MONGO_DB: dbName,
    LLM_API_KEY: "",
    REQUESTY_API_KEY: "",
    FAKE_SEED_ON_START: "false",
    TRIGGER_WEBHOOK_ENABLED: "false",
    ERGANDO_INBOUND_DOMAIN: DOMAIN,
  });
  try {
    // The runtime as the daemon builds it: what a delivery wakes is its own wiring
    const rt = await createRuntime(() => {});
    try {
      await smtpSource(rt);
      await agent(rt, "buchhaltung", "rechnungen");
      let polls = 0;
      const pollAll = rt.triggers.pollAll.bind(rt.triggers);
      rt.triggers.pollAll = (...args: Parameters<typeof pollAll>) => {
        polls++;
        return pollAll(...args);
      };
      const idle = async (): Promise<void> => {
        for (let waited = 0; waited < 10_000; waited += 50) {
          const status = rt.scheduler.status();
          if (!status.running && status.queueLength === 0) return;
          await sleep(50);
        }
      };
      const service = rt.inbound;
      assert.ok(service);
      for (const n of [1, 2, 3]) {
        const raw = Buffer.from(mail({ from: "Lieferant <rechnung@lieferant.example>", subject: `Rechnung ${n}` }));
        const receipt = await service.deliver({
          targets: [{ source: "rechnungen", recipients: [ADDRESS] }],
          raw,
          transport: "mailverse",
          envelope: { mailFrom: "rechnung@lieferant.example" },
          auth: authFromMailverse({ spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" }),
          authAuthor: "rechnung@lieferant.example",
        });
        assert.equal(receipt.items[0]?.fresh, true);
      }
      await idle();
      assert.equal(polls, 0, "no source was collected from for a mail that came in by itself");
      const runs = await rt.store.listRuns(10, { agent: "buchhaltung" });
      assert.equal(runs.length, 3, "every mail routed");

      // However many mails come at once: one routing pass runs, one waits
      let passes = 0;
      const off = rt.bus.subscribe((e) => {
        if (e.type === "poll:start") passes++;
      });
      for (let i = 0; i < 10; i++) rt.scheduler.route("mail");
      assert.equal(rt.scheduler.status().queueLength, 1);
      await idle();
      off();
      assert.equal(passes, 2);
      assert.equal(polls, 0);
    } finally {
      await rt.close();
    }
  } finally {
    for (const k of keys) {
      if (kept[k] === undefined) delete process.env[k];
      else process.env[k] = kept[k];
    }
    rmSync(dir, { recursive: true, force: true });
    const admin = new MongoClient(uri);
    try {
      await admin.db(dbName).dropDatabase();
    } finally {
      await admin.close();
    }
  }
});

// ---------- A body over the limit ----------

test("A Mailverse body over the route's limit is refused for good with 406, not with 413 (which Mailverse repeats)", () =>
  withServer(async (_rt, app) => {
    await mailverseSource(app);
    // 64 KB allowed: the body may be about 1.3 MB; a mail of 1.5 MB makes it larger
    const huge = await post(app, "eingang", inbound(rawMail("Riesig", { body: "x".repeat(1_500_000) })));
    assert.equal(huge.status, 406, JSON.stringify(huge.body));
    assert.match(String(huge.body.error), /größer als 64 KB/);
    // Announced larger than that: refused before it is read
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as net.AddressInfo).port;
    const announced = await handPost(port, "/trigger/mailverse/eingang", { "content-type": "application/json", "content-length": String(5 * 1024 * 1024), "mailverse-signature": lookingRight() }, null, 2_000);
    announced.sock.destroy();
    assert.match(announced.head, /^HTTP\/1\.1 406/, announced.head);
  }, MV_ENV));

// ---------- A mail that cannot be read ----------

test("A mail that cannot be read is refused for good — 554 5.6.0 on SMTP, 406 from Mailverse, each logged; a database error stays temporary", async () => {
  const parts = manyParts(1_000);
  await assert.rejects(parseRawMail(Buffer.from(parts), { folder: "INBOX" }), "mailparser refuses it");
  await withServer(async (rt) => {
    await smtpSource(rt);
    const log: string[] = [];
    const port = portOf(await receiver(rt, {}, { log }));
    const refused = await deliver(port, { from: "a@lieferant.example", to: [ADDRESS] }, parts);
    assert.equal(refused.code, 554, refused.response);
    assert.match(refused.response, /5\.6\.0/);
    assert.ok(log.some((l) => l.includes("nicht lesen")), log.join("\n"));
    assert.equal((await rt.inbox.latest(["rechnungen"], 10)).length, 0);
    // The database fails: that is temporary
    const ingest = rt.inbox.ingest.bind(rt.inbox);
    rt.inbox.ingest = async () => {
      throw new Error("Datenbank antwortet nicht");
    };
    try {
      const later = await deliver(port, { from: "a@lieferant.example", to: [ADDRESS] }, mail({ from: "a@lieferant.example", subject: "Später" }));
      assert.equal(later.code, 451, later.response);
    } finally {
      rt.inbox.ingest = ingest;
    }
  });

  await withServer(async (rt, app) => {
    await mailverseSource(app);
    const refused = await post(app, "eingang", inbound(parts));
    assert.equal(refused.status, 406, JSON.stringify(refused.body));
    const ingest = rt.inbox.ingest.bind(rt.inbox);
    rt.inbox.ingest = async () => {
      throw new Error("Datenbank antwortet nicht");
    };
    try {
      assert.equal((await post(app, "eingang", inbound(rawMail("Später")))).status, 503);
    } finally {
      rt.inbox.ingest = ingest;
    }
  }, MV_ENV);
});

test("A header over the parser's limit is refused before the sender check, without a DNS lookup; the header ends at the first empty line, whichever line breaks the mail uses", async () => {
  const withHeader = (bytes: number): string => {
    const rest = mail({ from: "a@lieferant.example", subject: "Lang" });
    return `X-Long: ${"x".repeat(bytes - Buffer.byteLength(rest.slice(0, rest.indexOf("\r\n\r\n"))) - "X-Long: \r\n".length)}\r\n${rest}`;
  };
  // The limit is the parser's own: just under it the parser reads the mail (it counts a short line as a longer one), over it it does not
  const under = withHeader(MAX_HEADER_BYTES - 4_096);
  const over = withHeader(MAX_HEADER_BYTES + 1);
  assert.equal(headerSize(Buffer.from(over)), MAX_HEADER_BYTES + 1);
  assert.equal((await parseRawMail(Buffer.from(under), { folder: "INBOX" })).subject, "Lang");
  await assert.rejects(parseRawMail(Buffer.from(over), { folder: "INBOX" }), "mailparser refuses it");
  await withServer(async (rt) => {
    await smtpSource(rt);
    const log: string[] = [];
    const asked: string[] = [];
    const port = portOf(await receiver(rt, { maxBytes: 2 * MAX_HEADER_BYTES }, { log, resolver: dns(RECORDS, asked) }));
    const refused = await deliver(port, { from: "a@lieferant.example", to: [ADDRESS] }, over);
    assert.equal(refused.code, 554, refused.response);
    assert.match(refused.response, /5\.6\.0/);
    assert.ok(log.some((l) => l.includes("nicht lesen")), log.join("\n"));
    assert.deepEqual(asked, [], "the sender was not checked");
    assert.equal((await rt.inbox.latest(["rechnungen"], 10)).length, 0);
    const taken = await deliver(port, { from: "a@lieferant.example", to: [ADDRESS] }, under);
    assert.equal(taken.code, 250, taken.response);
    assert.ok(asked.length > 0);
    assert.equal((await rt.inbox.latest(["rechnungen"], 10)).length, 1);
  });

  for (const [breaks, empty] of [["\r\n", "\r\n"], ["\n", "\n"], ["\n", "\r\n"], ["\r\n", "\n"]] as const) {
    const head = `Subject: x${breaks}From: a@lieferant.example`;
    const raw = Buffer.from(`${head}${breaks}${empty}From: b@bank.example${breaks}${breaks}`);
    assert.equal(headerSize(raw), head.length, JSON.stringify([breaks, empty]));
    assert.equal(readMailHead(raw).author?.address, "a@lieferant.example", JSON.stringify([breaks, empty]));
  }
});

// ---------- Probing with RCPT ----------

test("RCPT tells which addresses exist, so probing is cut short — after ten unknown recipients 421 and the connection ends", () =>
  withServer(async (rt) => {
    await smtpSource(rt);
    const s = handSession(portOf(await receiver(rt)));
    assert.match(await s.next(), /^220/);
    assert.match(await s.send("EHLO probe.example"), /^250/);
    assert.match(await s.send("MAIL FROM:<probe@evil.example>"), /^250/);
    assert.match(await s.send(`RCPT TO:<${ADDRESS}>`), /^250/, "a served address is taken: RCPT tells that it exists");
    const answers: string[] = [];
    for (let i = 0; i < 11; i++) answers.push(await s.send(`RCPT TO:<niemand-${i}@${DOMAIN}>`));
    assert.deepEqual(answers.slice(0, 10).map((a) => a.slice(0, 3)), Array<string>(10).fill("550"));
    assert.match(answers[10]!, /^421/, answers[10]);
    await s.closed;
  }));
