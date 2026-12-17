// Outgoing webhooks. A test receiver checks the signature and gets
// every event, also after a passing 500, and tells doubles apart by the
// delivery id; an internal address is refused; over MCP a subscription is
// created and tested and its deliveries read; only the start token manages
// subscriptions; the secret shows once and is sealed under the master key.

import { strict as assert } from "node:assert";
import test from "node:test";
import { createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import { WebhookSender, signature } from "./webhooks.js";
import { SecretBox, WrongMasterKey, parseMasterKey } from "../core/secret-box.js";
import { MongoStateStore } from "../core/store-mongo.js";
import type { Runtime } from "./runtime.js";
import type { DeliveryRow, WebhookRow } from "../core/store.js";

const KEY = randomBytes(32).toString("base64");
const WEBHOOK_ENV = { ERGANDO_MASTER_KEY: KEY, ERGANDO_WEBHOOK_ALLOW_LOCAL: "true" };

interface Received {
  id: string;
  event: string;
  body: Record<string, unknown>;
  signatureOk: boolean;
  status: number;
}

/** A receiver on localhost that checks each signature; `answer` says the status for the n-th request */
async function receiver(secret: () => string, answer: (n: number) => number = () => 200) {
  const got: Received[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const header = String(req.headers["x-ergando-signature"] ?? "");
      const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
      const expected = m ? createHmac("sha256", secret()).update(`${m[1]}.${raw}`).digest("hex") : "";
      const body = JSON.parse(raw) as Record<string, unknown>;
      const status = answer(got.length + 1);
      got.push({ id: String(req.headers["x-ergando-delivery"] ?? ""), event: String(req.headers["x-ergando-event"] ?? ""), body, signatureOk: Boolean(m) && expected === m![2] && body.id === req.headers["x-ergando-delivery"], status });
      res.writeHead(status, { "content-type": "text/plain" });
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}/hook`, got, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const inject = (app: FastifyInstance, method: "GET" | "POST" | "DELETE", url: string, payload?: unknown, token = TOKEN) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de" }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });

/** A sender like the runtime's, retrying at once (the test does not wait out 30 s) */
const sender = (rt: Runtime) => new WebhookSender({ store: rt.store, box: rt.secretBox ?? null, owner: "test", log: () => {}, allowLocal: true, firstRetryMs: 0 });

test("Webhooks: ein Test-Empfänger prüft die Signatur, bekommt jedes Ereignis auch nach einem 500 und erkennt Doppel an der delivery_id", () =>
  withServer(async (rt, app) => {
    let secret = "";
    // The first request fails with 500; every other one is taken
    const box = await receiver(() => secret, (n) => (n === 1 ? 500 : 200));
    try {
      const made = await inject(app, "POST", "/api/webhooks", { url: box.url, events: ["run.finished", "run.failed", "run.escalated", "run.waiting_approval"], description: "n8n" });
      assert.equal(made.statusCode, 200, made.body);
      const created = made.json<{ webhook: WebhookRow; secret: string }>();
      secret = created.secret;
      assert.match(secret, /^whsec_/);
      assert.equal(created.webhook.secret_prefix, secret.slice(0, 12));
      // The secret shows once: the list has its first characters only, the store keeps it sealed
      const list = await inject(app, "GET", "/api/webhooks");
      assert.ok(!list.body.includes(secret), "das Geheimnis kommt nicht wieder");
      const raw = await (rt.store as MongoStateStore).connection().db.collection("webhooks").findOne({});
      assert.ok(!JSON.stringify(raw).includes(secret), "versiegelt gespeichert");

      // Four changes of runs: an end, an escalation, a failure, a wait for an approval
      const base = { skill: "buchhaltung/rechnungen", agent: "buchhaltung", trigger: "rechnungen", mode: "agent" as const };
      await seedRun(rt.store, { ...base, runId: "w-ok", itemId: "w-ok", subject: "Rechnung 1" });
      await seedRun(rt.store, { ...base, runId: "w-esc", itemId: "w-esc", status: "escalated" });
      await seedRun(rt.store, { ...base, runId: "w-fail", itemId: "w-fail", status: "failed" });
      await seedRun(rt.store, { ...base, runId: "w-wait", itemId: "w-wait", status: "waiting_approval" });
      const s = sender(rt);
      for (let i = 0; i < 5; i++) await s.round();

      const events = box.got.map((g) => `${g.event}:${(g.body.run as { run_id: string }).run_id}`);
      assert.deepEqual(
        [...new Set(events)].sort(),
        ["run.escalated:w-esc", "run.failed:w-fail", "run.finished:w-esc", "run.finished:w-fail", "run.finished:w-ok", "run.waiting_approval:w-wait"],
      );
      assert.ok(box.got.every((g) => g.signatureOk), "jede Signatur stimmt");
      assert.equal(box.got.length, 7, "sechs Zustellungen, eine davon zweimal (nach dem 500)");
      const twice = box.got.filter((g) => g.id === box.got[0]!.id);
      assert.equal(twice.length, 2, "der zweite Versuch hat dieselbe delivery_id");
      assert.deepEqual(twice.map((g) => g.status), [500, 200]);
      // A run's snapshot, nothing from inside the item
      const ok = box.got.find((g) => g.event === "run.finished" && (g.body.run as { run_id: string }).run_id === "w-ok")!;
      assert.deepEqual(Object.keys(ok.body).sort(), ["created_at", "event", "id", "run"]);
      assert.equal((ok.body.run as { status: string; subject: string }).status, "succeeded");

      const read = await inject(app, "GET", `/api/webhooks/deliveries?webhook=${created.webhook.id}`);
      const deliveries = read.json<{ deliveries: DeliveryRow[] }>().deliveries;
      assert.equal(deliveries.length, 6);
      assert.ok(deliveries.every((d) => d.state === "delivered"));
      const retried = deliveries.find((d) => d.id === box.got[0]!.id)!;
      assert.deepEqual(retried.attempts.map((a) => a.status), [500, 200]);
    } finally {
      await box.close();
    }
  }, WEBHOOK_ENV));

test("Webhooks: nur für die genannten Agenten; Löschen bricht wartende Zustellungen ab; 410 und 24 Stunden geben auf", () =>
  withServer(async (rt, app) => {
    const box = await receiver(() => "", () => 410);
    try {
      const made = await inject(app, "POST", "/api/webhooks", { url: box.url, events: ["run.finished"], agents: ["anna"] });
      assert.equal(made.statusCode, 200, made.body);
      const id = made.json<{ webhook: WebhookRow }>().webhook.id;
      await seedRun(rt.store, { runId: "a-1", skill: "anna/t", agent: "anna", trigger: "t", itemId: "a-1", mode: "agent" });
      await seedRun(rt.store, { runId: "b-1", skill: "bert/t", agent: "bert", trigger: "t", itemId: "b-1", mode: "agent" });
      let rows = (await inject(app, "GET", `/api/webhooks/deliveries?webhook=${id}`)).json<{ deliveries: DeliveryRow[] }>().deliveries;
      assert.deepEqual(rows.map((d) => d.run_id), ["a-1"], "nur Annas Lauf");
      // The receiver answers 410 Gone: given up at once
      await sender(rt).round();
      rows = (await inject(app, "GET", `/api/webhooks/deliveries?webhook=${id}`)).json<{ deliveries: DeliveryRow[] }>().deliveries;
      assert.equal(rows[0]!.state, "failed");

      // A delivery older than a day that fails again is given up
      await seedRun(rt.store, { runId: "a-2", skill: "anna/t", agent: "anna", trigger: "t", itemId: "a-2", mode: "agent" });
      const db = (rt.store as MongoStateStore).connection().db;
      await db.collection("webhook_deliveries").updateOne({ run_id: "a-2" }, { $set: { created_at: new Date(Date.now() - 25 * 3_600_000).toISOString() } });
      const failing = new WebhookSender({ store: rt.store, box: rt.secretBox ?? null, owner: "test", log: () => {}, allowLocal: true, firstRetryMs: 0, post: async () => ({ status: 503 }) });
      await failing.round();
      rows = (await inject(app, "GET", `/api/webhooks/deliveries?webhook=${id}&state=failed`)).json<{ deliveries: DeliveryRow[] }>().deliveries;
      assert.ok(rows.some((d) => d.run_id === "a-2"), "nach 24 Stunden aufgegeben");

      // Deleting: two steps, then the waiting deliveries are cancelled
      await seedRun(rt.store, { runId: "a-3", skill: "anna/t", agent: "anna", trigger: "t", itemId: "a-3", mode: "agent" });
      const preview = (await inject(app, "DELETE", `/api/webhooks/${id}`)).json<{ confirm_token: string }>();
      const gone = await inject(app, "DELETE", `/api/webhooks/${id}?confirm_token=${encodeURIComponent(preview.confirm_token)}`);
      assert.equal(gone.statusCode, 200, gone.body);
      rows = (await inject(app, "GET", `/api/webhooks/deliveries?webhook=${id}&state=cancelled`)).json<{ deliveries: DeliveryRow[] }>().deliveries;
      assert.deepEqual(rows.map((d) => d.run_id), ["a-3"]);
      assert.equal((await inject(app, "GET", "/api/webhooks")).json<{ webhooks: unknown[] }>().webhooks.length, 0);
    } finally {
      await box.close();
    }
  }, WEBHOOK_ENV));

test("Webhooks: interne Adressen, http, IP-Adressen und Zugangsdaten werden abgelehnt; nur das Start-Token legt an", () =>
  withServer(
    async (rt, app) => {
      for (const [url, says] of [
        ["https://localhost/hook", /interne Adresse/],
        ["https://127.0.0.1/hook", /interne Adresse/],
        ["http://example.com/hook", /nur https-Adressen/],
        ["https://203.0.113.9/hook", /nur Hostnamen/],
        ["https://user:pw@example.com/hook", /Zugangsdaten/],
        ["ftp://example.com/x", /nur https-Adressen/],
      ] as const) {
        const res = await inject(app, "POST", "/api/webhooks", { url, events: ["run.finished"] });
        assert.equal(res.statusCode, 400, `${url}: ${res.body}`);
        assert.match(res.body, says, url);
      }
      // A client token may read, not create
      const client = await rt.tokens!.create("n8n");
      const refused = await inject(app, "POST", "/api/webhooks", { url: "https://example.com/hook", events: ["run.finished"] }, client.token);
      assert.equal(refused.statusCode, 403);
      assert.equal((await inject(app, "GET", "/api/webhooks", undefined, client.token)).statusCode, 200);
    },
    { ERGANDO_MASTER_KEY: KEY },
  ));

test("Webhooks: ohne Hauptschlüssel lässt sich keiner anlegen; ein falscher Schlüssel wird erkannt", () =>
  withServer(async (_rt, app) => {
    const res = await inject(app, "POST", "/api/webhooks", { url: "https://example.com/hook", events: ["run.finished"] });
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /ERGANDO_MASTER_KEY/);
    const box = new SecretBox(parseMasterKey(KEY)!);
    const sealed = box.seal("whsec_geheim", "webhook:1");
    assert.equal(box.open(sealed, "webhook:1"), "whsec_geheim");
    assert.throws(() => box.open(sealed, "webhook:2"), "an ein anderes Abo gebunden: lässt sich nicht öffnen");
    const other = new SecretBox(randomBytes(32));
    assert.throws(() => other.open(sealed, "webhook:1"), (err: unknown) => err instanceof WrongMasterKey && /passt nicht/.test(err.message));
    assert.throws(() => parseMasterKey("zu-kurz"), /32 Bytes/);
    assert.equal(parseMasterKey(""), null);
    assert.equal(parseMasterKey(randomBytes(32).toString("hex"))?.length, 32);
    // The signature header in its documented form
    assert.equal(signature("s", '{"a":1}', 1_765_000_000), `t=1765000000,v1=${createHmac("sha256", "s").update('1765000000.{"a":1}').digest("hex")}`);
  }));

test("Webhooks über MCP: anlegen, testen, Zustellungen lesen", () =>
  withServer(async (_rt, app) => {
    let secret = "";
    const box = await receiver(() => secret);
    try {
      await app.listen({ port: 0, host: "127.0.0.1" });
      const address = app.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const client = new Client({ name: "ergando-test", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
      try {
        const body = (r: unknown) => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
        const made = body(await client.callTool({ name: "webhooks_create", arguments: { url: box.url, events: ["run.finished"] } }));
        secret = made.secret as string;
        const id = (made.webhook as WebhookRow).id;
        const pinged = body(await client.callTool({ name: "webhooks_test", arguments: { id } }));
        assert.deepEqual([pinged.ok, pinged.status], [true, 200]);
        assert.equal(box.got[0]?.event, "ping");
        assert.ok(box.got[0]?.signatureOk, "auch der Ping ist signiert");
        const read = body(await client.callTool({ name: "webhooks_deliveries", arguments: { webhook: id } }));
        const deliveries = read.deliveries as DeliveryRow[];
        assert.equal(deliveries.length, 1);
        assert.deepEqual([deliveries[0]!.event, deliveries[0]!.state], ["ping", "delivered"]);
      } finally {
        await client.close();
      }
    } finally {
      await box.close();
    }
  }, WEBHOOK_ENV));

test("Webhooks: ändern behält das Geheimnis, prüft eine neue Adresse und braucht das Start-Token", () =>
  withServer(async (rt, app) => {
    let secret = "";
    const box = await receiver(() => secret);
    try {
      const made = (await inject(app, "POST", "/api/webhooks", { url: box.url, events: ["run.finished"] })).json<{ webhook: WebhookRow; secret: string }>();
      secret = made.secret;
      const id = made.webhook.id;
      const put = (body: Record<string, unknown>, token = TOKEN) =>
        app.inject({ method: "PUT", url: `/api/webhooks/${id}`, headers: { authorization: `Bearer ${token}`, "accept-language": "de" }, payload: body });
      const changed = await put({ events: ["run.failed", "run.escalated"], agents: ["anna"], description: "n8n" });
      assert.equal(changed.statusCode, 200, changed.body);
      assert.deepEqual(changed.json<{ webhook: WebhookRow }>().webhook, { ...made.webhook, events: ["run.failed", "run.escalated"], agents: ["anna"], description: "n8n" });
      // The secret stays: a ping is still signed with it
      await sender(rt).test((await rt.store.getWebhook(id))!);
      assert.ok(box.got[0]?.signatureOk);
      // Checked like a new one (this server allows localhost, so an http address elsewhere)
      const bad = await put({ url: "http://example.com/x" });
      assert.equal(bad.statusCode, 400);
      assert.match(bad.body, /nur https-Adressen/);
      const client = await rt.tokens!.create("n8n");
      assert.equal((await put({ description: "x" }, client.token)).statusCode, 403);
      assert.equal((await app.inject({ method: "PUT", url: "/api/webhooks/gibts-nicht", headers: { authorization: `Bearer ${TOKEN}` }, payload: { description: "x" } })).statusCode, 404);
    } finally {
      await box.close();
    }
  }, WEBHOOK_ENV));
