// Mailverse's Mail-to-API: a signed post of an endpoint lands
// once as an item and a repeat is answered 2xx and dropped; the item carries
// Mailverse's sender check, which decides a trigger's `sender_auth`; a bad or
// old signature is refused and stores nothing; a test send, a body without the
// raw mail, one with only a link, one over the size, a switched-off source, an
// unknown name and a database that does not answer each get the answer
// Mailverse reads (never 410). And sources.* for both kinds of mail that comes
// in by itself, over REST and MCP: the address to copy, the test, the newest
// items with their sender check, triggers.kinds with the params' schemas.

import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { noDns, TOKEN, withServer } from "../testing/server.js";
import { runTriggersOnce } from "../engine/loop.js";
import type { Runtime } from "../engine/runtime.js";
import { MailInbound } from "../triggers/inbound.js";
import { signMailverseBody } from "../triggers/mailverse.js";

type Json = Record<string, unknown>;

const KEY = randomBytes(32).toString("base64");
const SECRET = `whsec_${randomBytes(24).toString("base64url")}`;
const ENV = { ERGANDO_MASTER_KEY: KEY, ERGANDO_PUBLIC_URL: "https://ergando.example.test", ERGANDO_INBOUND_DOMAIN: "in.example.test", ERGANDO_INBOUND_MAX_SIZE: "64k" };

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT", url: string, payload?: unknown): Promise<{ status: number; body: Json }> {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, ...(payload !== undefined ? { payload: payload as Json } : {}) });
  return { status: res.statusCode, body: res.json<Json>() };
}

let counter = 0;
function rawMail(subject: string, opts: { id?: string; from?: string; body?: string } = {}): string {
  return [
    `From: Lieferant <${opts.from ?? "rechnung@lieferant.example"}>`,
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

/** The From Mailverse reads from a mail and sends beside its verdict (headers.from): the mailbox of `Name <address>` */
function fromOf(raw: string | null): { name: string; address: string } | null {
  const found = raw ? /^From: (.*) <([^>]+)>$/m.exec(raw) : null;
  return found ? { name: found[1]!, address: found[2]!.toLowerCase() } : null;
}

/** An inbound.message as Mailverse posts it (format json+raw), with the From it read and checked the sender for */
function inbound(raw: string | null, extra: Json = {}): string {
  return JSON.stringify({
    type: "inbound.message",
    version: 1,
    id: `msg_${++counter}`,
    envelope: { mailFrom: "rechnung@lieferant.example", rcptTo: ["eingang@kunde.example"], remoteIp: "192.0.2.10", helo: "mail.lieferant.example", tls: true },
    recipient: { address: "Eingang@Kunde.example" },
    headers: { from: fromOf(raw) },
    auth: { spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" },
    ...(raw !== null ? { raw: { content: Buffer.from(raw).toString("base64") } } : {}),
    ...extra,
  });
}

/** A post to the source's address, signed with the secret (or a header given) at a time (default now) */
async function post(app: FastifyInstance, name: string, body: string, opts: { secret?: string; now?: number; header?: string | null } = {}): Promise<{ status: number; body: Json }> {
  const header = opts.header === undefined ? signMailverseBody(body, opts.secret ?? SECRET, opts.now) : opts.header;
  const res = await app.inject({
    method: "POST",
    url: `/trigger/mailverse/${name}`,
    headers: { "content-type": "application/json", "accept-language": "de", ...(header !== null ? { "mailverse-signature": header } : {}) },
    payload: body,
  });
  return { status: res.statusCode, body: res.json<Json>() };
}

/** The signing secret in the vault, as the form puts it there, and the source with the reference */
async function mailverseSource(app: FastifyInstance, name = "eingang"): Promise<void> {
  const vault = await call(app, "POST", "/api/vaults", { name: "quellen" });
  assert.ok(vault.status === 200 || vault.status === 409, JSON.stringify(vault.body));
  assert.equal((await call(app, "PUT", `/api/credentials/quellen/${name}-secret`, { type: "secret", value: SECRET })).status, 200);
  const created = await call(app, "POST", "/api/sources", { source: { name, kind: "mailverse", params: { signing_secret: `\${vault:quellen/${name}-secret}` } } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
}

const pass = (rt: Runtime) => runTriggersOnce({ triggers: rt.triggers, store: rt.store, agentRegistry: rt.agentRegistry, runner: rt.runner, inbox: rt.inbox, log: () => {} });

test("Mailverse: ein signierter Post landet einmal als Item; derselbe noch einmal bekommt 200 als Duplikat; das Item trägt Mailverses Prüfung", () =>
  withServer(async (rt, app) => {
    await mailverseSource(app);
    const raw = rawMail("Rechnung 4711", { id: "<rechnung-4711@lieferant.example>" });
    const first = await post(app, "eingang", inbound(raw));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.ok, true);
    assert.equal(first.body.duplicate, false);
    // Mailverse delivers again (its retry, a second endpoint run): same mail, same item, answered 2xx
    const again = await post(app, "eingang", inbound(raw));
    assert.equal(again.status, 200);
    assert.deepEqual([again.body.duplicate, again.body.id], [true, first.body.id]);

    const items = await rt.inbox.latest(["eingang"], 10);
    assert.equal(items.length, 1);
    const item = items[0]!.item;
    assert.equal(item.id, first.body.id);
    assert.equal(item.mailId, "<rechnung-4711@lieferant.example>");
    assert.equal(item.payload.subject, "Rechnung 4711");
    assert.ok(item.raw, "die Rohfassung bleibt beim Item");
    assert.deepEqual(item.auth, { result: "pass", spf: "pass", dkim: "pass", dmarc: "pass", arc: "none", by: "mailverse" });
    const meta = item.payload.meta;
    assert.deepEqual(
      [meta.transport, meta.envelope_from, meta.envelope_to, meta.client_ip, meta.helo, meta.sender_auth, meta.sender_auth_by],
      ["mailverse", "rechnung@lieferant.example", "eingang@kunde.example", "192.0.2.10", "mail.lieferant.example", "pass", "mailverse"],
    );
    assert.deepEqual(await rt.inbox.countSince("eingang", new Date(0).toISOString()), { items: 1, duplicates: 1 });
  }, ENV));

test("Mailverse: falsche, alte oder fehlende Signatur 401 ohne Speichern; Testsendung, ohne Rohmail, nur Link, zu groß, ausgeschaltet, unbekannt, ohne Datenbank — nie 410", () =>
  withServer(async (rt, app) => {
    await mailverseSource(app);
    const body = inbound(rawMail("Hallo"));
    const wrong = await post(app, "eingang", body, { secret: `whsec_${randomBytes(24).toString("base64url")}` });
    assert.equal(wrong.status, 401);
    assert.match(String(wrong.body.error), /Signatur/);
    assert.equal((await post(app, "eingang", body, { now: Date.now() - 301_000 })).status, 401, "älter als 300 s");
    assert.equal((await post(app, "eingang", body, { now: Date.now() + 301_000 })).status, 401, "zu weit in der Zukunft");
    assert.equal((await post(app, "eingang", body, { header: null })).status, 401);
    // Signed over other bytes: the body was changed on the way
    assert.equal((await post(app, "eingang", body.replace("192.0.2.10", "192.0.2.11"), { header: signMailverseBody(body, SECRET) })).status, 401);
    assert.equal((await rt.inbox.latest(["eingang"], 10)).length, 0, "nichts gespeichert");

    // Two v1 values while Mailverse rolls the secret: one of them holds
    const rolled = `${signMailverseBody(body, `whsec_${"x".repeat(32)}`)},v1=${signMailverseBody(body, SECRET).split("v1=")[1]}`;
    assert.equal((await post(app, "eingang", body, { header: rolled })).status, 200);

    const testSend = await post(app, "eingang", inbound(rawMail("Test"), { test: true }));
    assert.deepEqual([testSend.status, testSend.body.test], [200, true]);
    assert.equal((await post(app, "eingang", inbound(null))).status, 422, "ohne Rohmail versucht Mailverse es wieder, bis das Format stimmt");
    const linked = await post(app, "eingang", inbound(null, { raw: { url: "https://mailverse.example/raw/1", size: 20_000_000 } }));
    assert.equal(linked.status, 406, "nur ein Link: endgültig abgelehnt, Ergando holt nichts von außen");
    const large = await post(app, "eingang", inbound(rawMail("Groß", { body: "x".repeat(100 * 1024) })));
    assert.equal(large.status, 406);
    assert.match(String(large.body.error), /größer als 64 KB/);
    const other = await post(app, "eingang", JSON.stringify({ type: "endpoint.paused", version: 1 }));
    assert.deepEqual([other.status, other.body.ignored], [200, "type"]);
    const unreadable = await post(app, "eingang", "{kein json");
    assert.deepEqual([unreadable.status, unreadable.body.ignored], [200, "unreadable"], "signiert, aber kein JSON: angenommen und übergangen, nicht wiederholt");
    assert.equal((await rt.inbox.latest(["eingang"], 10)).length, 1, "nur die eine echte Mail");

    // A database that does not answer: 503, Mailverse tries again
    const down = new MailInbound({ inbox: rt.inbox, resolver: noDns, ready: async () => false, targets: () => [], smtp: null, log: () => {} });
    const kept = rt.inbound;
    rt.inbound = down;
    assert.equal((await post(app, "eingang", inbound(rawMail("Später")))).status, 503);
    rt.inbound = kept;

    const unknown = await post(app, "gibt-es-nicht", body);
    assert.equal(unknown.status, 404);
    const off = await call(app, "PUT", "/api/sources/eingang", { source: { kind: "mailverse", enabled: false, params: { signing_secret: "${vault:quellen/eingang-secret}" } } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal((await post(app, "eingang", inbound(rawMail("Aus")))).status, 406, "ausgeschaltet: endgültig, wie 550");
    for (const status of [wrong.status, linked.status, large.status, unknown.status]) assert.notEqual(status, 410, "410 hielte den Endpoint in Mailverse an");
  }, ENV));

test("Mailverse: DMARC fail in Mailverses Prüfung startet keinen Lauf bei sender_auth pass (Vorgabe), wohl aber bei any", () =>
  withServer(async (rt, app) => {
    await mailverseSource(app);
    assert.ok((await rt.agentRegistry.saveAgent({ name: "streng", description: "Nur bestätigte Absender", tools: ["notify.log"], triggers: [{ id: "eingang", source: "eingang" }] })).ok);
    assert.ok((await rt.agentRegistry.saveAgent({ name: "offen", description: "Jeder", tools: ["notify.log"], triggers: [{ id: "eingang", source: "eingang", match: { sender_auth: "any" } }] })).ok);
    const forged = inbound(rawMail("Konto gesperrt", { from: "service@bank.example" }), { auth: { spf: "fail", dkim: "none", dmarc: "fail", arc: "none" } });
    assert.equal((await post(app, "eingang", forged)).status, 200);
    assert.equal((await post(app, "eingang", inbound(rawMail("Rechnung echt")))).status, 200);
    await pass(rt);
    const runs = async (agent: string) => ((await call(app, "GET", `/api/runs?agent=${agent}`)).body.runs as Json[]).length;
    assert.equal(await runs("streng"), 1);
    assert.equal(await runs("offen"), 2);
    const rows = (await call(app, "GET", "/api/sources/eingang/items")).body.items as Json[];
    const forgedRow = rows.find((r) => r.subject === "Konto gesperrt")!;
    assert.deepEqual(forgedRow.sender_auth, { result: "fail", spf: "fail", dkim: "none", dmarc: "fail", arc: "none", by: "mailverse" });
    assert.deepEqual((forgedRow.runs as Json[]).map((r) => r.agent), ["offen"]);
  }, ENV));

test("sources.* für smtp und mailverse über REST: anlegen, Adresse zum Kopieren, Liste, Test, ändern, Fehler in Worten; triggers.kinds mit Schemas", () =>
  withServer(async (rt, app) => {
    const smtp = await call(app, "POST", "/api/sources", { source: { name: "rechnungen", kind: "smtp" } });
    assert.equal(smtp.status, 200, JSON.stringify(smtp.body));
    await mailverseSource(app);

    const list = await call(app, "GET", "/api/sources");
    assert.deepEqual(list.body.inbound, { domain: "in.example.test", listening: false });
    const rows = new Map((list.body.sources as Json[]).map((s) => [s.name, s]));
    assert.equal(rows.get("rechnungen")!.address, "rechnungen@in.example.test");
    assert.match(String(rows.get("rechnungen")!.description), /rechnungen@in\.example\.test/);
    assert.deepEqual(rows.get("eingang")!.endpoint, { path: "/trigger/mailverse/eingang", url: "https://ergando.example.test/trigger/mailverse/eingang" });
    assert.deepEqual((rows.get("eingang")!.params as Json).signing_secret, "${vault:quellen/eingang-secret}", "das Secret nur als Verweis");
    assert.equal(rows.get("eingang")!.fetch, null);

    const got = await call(app, "GET", "/api/sources/eingang");
    assert.equal(((got.body.source as Json).endpoint as Json).path, "/trigger/mailverse/eingang");
    const tested = await call(app, "POST", "/api/sources/eingang/test", {});
    assert.equal(tested.body.ok, true, JSON.stringify(tested.body));
    assert.deepEqual(((tested.body.steps as Json[])[0] as Json).url, "https://ergando.example.test/trigger/mailverse/eingang");
    const smtpTest = await call(app, "POST", "/api/sources/rechnungen/test", {});
    assert.equal(smtpTest.body.ok, false, "der Empfang hört in diesem Test nicht");
    assert.equal(((smtpTest.body.steps as Json[])[0] as Json).step, "listen");

    // A local part of its own: the address follows
    const changed = await call(app, "PUT", "/api/sources/rechnungen", { source: { kind: "smtp", params: { local_part: "Invoices", domain: "MX.Firma.example" } } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(((await call(app, "GET", "/api/sources/rechnungen")).body.source as Json).address, "invoices@mx.firma.example");

    // Wrong values in words of the caller's language
    const badDomain = await call(app, "POST", "/api/sources", { source: { name: "falsch", kind: "smtp", params: { domain: "kein domain" } } });
    assert.equal(badDomain.status, 400);
    assert.match(JSON.stringify(badDomain.body), /params\.domain/);
    const badLocal = await call(app, "POST", "/api/sources", { source: { name: "falsch", kind: "smtp", params: { local_part: "a+b" } } });
    assert.equal(badLocal.status, 400);
    const literal = await call(app, "POST", "/api/sources", { source: { name: "falsch", kind: "mailverse", params: { signing_secret: SECRET } } });
    assert.equal(literal.status, 400, "nie das Secret selbst");
    // A reference to a value that is no signing secret: the source says so
    process.env.ERGANDO_TEST_MAILVERSE_SECRET = "kein-secret";
    try {
      const odd = await call(app, "POST", "/api/sources", { source: { name: "seltsam", kind: "mailverse", params: { signing_secret: "${env:ERGANDO_TEST_MAILVERSE_SECRET}" } } });
      assert.equal(odd.status, 200);
      const row = ((await call(app, "GET", "/api/sources")).body.sources as Json[]).find((s) => s.name === "seltsam")!;
      assert.match(String(row.error), /whsec_/);
      const broken = await post(app, "seltsam", inbound(rawMail("x")));
      assert.equal(broken.status, 503, "eine Quelle, die sich nicht bauen lässt: Mailverse versucht es wieder");
      assert.match(String(broken.body.error), /nicht bereit.*whsec_/);
    } finally {
      delete process.env.ERGANDO_TEST_MAILVERSE_SECRET;
    }

    const kinds = (await call(app, "GET", "/api/triggers/kinds")).body.kinds as Json[];
    const byKind = new Map(kinds.map((k) => [k.kind, k]));
    assert.deepEqual(Object.keys((byKind.get("smtp")!.params as { properties: Json }).properties).sort(), ["domain", "local_part"]);
    assert.deepEqual(Object.keys((byKind.get("mailverse")!.params as { properties: Json }).properties), ["signing_secret"]);
    assert.match(String(byKind.get("mailverse")!.description), /json\+raw/);
    void rt;
  }, ENV));

test("sources.* für smtp und mailverse über MCP: Liste, Quelle, Test und neueste Items mit Absenderprüfung", () =>
  withServer(async (_rt, app) => {
    await mailverseSource(app);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = new Client({ name: "ergando-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    const result = async (name: string, args: Json): Promise<Json> => {
      const res = await client.callTool({ name, arguments: args });
      assert.notEqual(res.isError, true, JSON.stringify(res));
      return JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? "{}") as Json;
    };
    try {
      const created = await result("sources_create", { source: { name: "rechnungen", kind: "smtp", params: { domain: "in.example.test" } } });
      assert.equal(created.created, true);
      assert.equal((await post(app, "eingang", inbound(rawMail("Über MCP"), { auth: { spf: "pass", dkim: "fail", dmarc: "none" } }))).status, 200);
      const list = await result("sources_list", {});
      assert.deepEqual(list.inbound, { domain: "in.example.test", listening: false });
      const rows = new Map((list.sources as Json[]).map((s) => [s.name, s]));
      assert.equal(rows.get("rechnungen")!.address, "rechnungen@in.example.test");
      assert.equal((rows.get("eingang")!.endpoint as Json).path, "/trigger/mailverse/eingang");
      const got = await result("sources_get", { name: "rechnungen" });
      assert.equal((got.source as Json).address, "rechnungen@in.example.test");
      const tested = await result("sources_test", { name: "eingang" });
      assert.equal(tested.ok, true);
      assert.equal((tested.steps as Json[])[0]!.step, "ready");
      const items = await result("sources_items", { name: "eingang", limit: 10 });
      const row = (items.items as Json[])[0]!;
      assert.equal(row.subject, "Über MCP");
      assert.deepEqual(row.sender_auth, { result: "none", spf: "pass", dkim: "fail", dmarc: "none", arc: "none", by: "mailverse" });
      const kinds = await result("triggers_kinds", {});
      assert.ok((kinds.kinds as Json[]).some((k) => k.kind === "smtp"));
      assert.ok((kinds.kinds as Json[]).some((k) => k.kind === "mailverse"));
    } finally {
      await client.close();
    }
  }, ENV));
