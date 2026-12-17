// What the server says of the network allowlist, in the caller's language:
// the reasons of /health sandbox.egress, of sandboxes.list
// health.egress and of the note egress_unavailable of agents.validate are
// codes of the server's catalog until an answer goes out; the log stays
// German. And a run's accesses through the egress proxy carry their fields as
// the row's arguments, so the web UI can say them in its own language.

import { strict as assert } from "node:assert";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { FakeSandboxes } from "../testing/sandbox.js";
import { randomBytes } from "node:crypto";
import { EgressService, sayEgress } from "./service.js";
import { VaultStore } from "../core/vault.js";
import { SecretBox, parseMasterKey } from "../core/secret-box.js";
import { said } from "../i18n/said.js";
import { EGRESS_UNAVAILABLE_CODES, rowsOf } from "../core/run-log.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { Runtime } from "../engine/runtime.js";

const inject = (app: FastifyInstance, method: "GET" | "POST", url: string, lang: string, payload?: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": lang }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });

/** A runtime with fake sandboxes and an egress service that listens (port 0), whose engine reports the given state */
async function withEgress(rt: Runtime, health: FakeSandboxes["egressHealth"], fn: (egress: EgressService, lines: string[]) => Promise<void>): Promise<void> {
  const fake = new FakeSandboxes();
  fake.egressHealth = health;
  rt.sandboxes = fake;
  const lines: string[] = [];
  const egress = new EgressService({ db: (rt.store as MongoStateStore).connection().db, box: null, vault: null, log: (l) => lines.push(l), listen: { port: 0, host: "127.0.0.1" } });
  rt.egress = egress;
  try {
    await fn(egress, lines);
  } finally {
    await egress.close();
  }
}

test("Der Zustand des Netzes allowlist in beiden Sprachen: Codes, bis eine Antwort hinausgeht", async () => {
  await withServer(async (rt) => {
    await withEgress(rt, { state: "off", reason: said("egress.no_upstream") }, async (egress) => {
      // Not started yet: the proxy's own reason; no master key: no values go in
      const before = egress.state({ state: "enforced" });
      assert.deepEqual(before, { state: "off", reason: said("egress.not_started"), mitm: false, mitm_reason: said("egress.no_master_key") });
      assert.deepEqual(sayEgress("en", before), { state: "off", reason: "the egress proxy was not started", mitm: false, mitm_reason: "ERGANDO_MASTER_KEY is missing" });
      assert.deepEqual(sayEgress("de", before), { state: "off", reason: "der Egress-Proxy wurde nicht gestartet", mitm: false, mitm_reason: "ERGANDO_MASTER_KEY fehlt" });
      assert.equal(egress.unavailable, "der Egress-Proxy wurde nicht gestartet", "für das Protokoll eines Laufs deutsch");
      await egress.start();
      assert.equal(egress.unavailable, null);
      // Listening: the engine's state and reason; a runner before 0.7.3 sends German words, which pass as they came
      assert.equal(sayEgress("en", egress.state({ state: "cooperative", reason: said("egress.cooperative") })).reason, "development: a program that ignores the proxy reaches the internet");
      assert.equal(sayEgress("de", egress.state({ state: "cooperative", reason: said("egress.cooperative") })).reason, "Entwicklung: ein Programm, das den Proxy übergeht, erreicht das Internet");
      assert.equal(sayEgress("en", egress.state({ state: "off", reason: "alte Worte" })).reason, "alte Worte");
      assert.equal(sayEgress("en", egress.state(undefined)).reason, "the sandbox provider reports no network allowlist");
      assert.equal(sayEgress("en", egress.state({ state: "off", reason: said("egress.relay_failed", { at: "172.30.0.1:3129", error: "EADDRINUSE" }) })).reason, "the relay on 172.30.0.1:3129 could not start (EADDRINUSE)");
    });
  });
});

test("/health, sandboxes.list und agents.validate sagen den Grund in der Sprache des Aufrufers", async () => {
  await withServer(async (rt, app) => {
    await rt.agentRegistry.saveSource({ name: "postfach", kind: "fake" });
    await withEgress(rt, { state: "off", reason: said("egress.no_upstream") }, async (egress, lines) => {
      await egress.start();
      assert.ok(lines.some((l) => l.includes("Egress-Proxy hört auf")), "das Log bleibt deutsch");
      // /health looks at the sandboxes in the background: the second answer has what the first asked
      await inject(app, "GET", "/health", "en");
      let health: { sandbox: { egress?: { state: string; reason?: string; mitm_reason?: string } } } = { sandbox: {} };
      for (let i = 0; i < 50 && !health.sandbox.egress; i++) {
        await new Promise((r) => setTimeout(r, 20));
        health = JSON.parse((await inject(app, "GET", "/health", "en")).body) as typeof health;
      }
      assert.deepEqual(health.sandbox.egress, { state: "off", reason: "no way to the egress proxy is set up (SANDBOX_EGRESS_UPSTREAM)", mitm: false, mitm_reason: "ERGANDO_MASTER_KEY is missing" });
      const de = JSON.parse((await inject(app, "GET", "/health", "de")).body) as typeof health;
      assert.equal(de.sandbox.egress?.reason, "kein Weg zum Egress-Proxy eingerichtet (SANDBOX_EGRESS_UPSTREAM)");
      assert.equal(de.sandbox.egress?.mitm_reason, "ERGANDO_MASTER_KEY fehlt");
      // ?lang= wins over the header, as everywhere
      const lang = JSON.parse((await inject(app, "GET", "/health?lang=de", "en")).body) as typeof health;
      assert.equal(lang.sandbox.egress?.reason, "kein Weg zum Egress-Proxy eingerichtet (SANDBOX_EGRESS_UPSTREAM)");

      // sandboxes.list: health.egress as /health says it, in words
      type List = { health: { egress?: { state: string; reason?: string; mitm?: boolean; mitm_reason?: string } } };
      const listEn = JSON.parse((await inject(app, "GET", "/api/sandboxes", "en")).body) as List;
      assert.deepEqual(listEn.health.egress, { state: "off", reason: "no way to the egress proxy is set up (SANDBOX_EGRESS_UPSTREAM)", mitm: false, mitm_reason: "ERGANDO_MASTER_KEY is missing" });
      const listDe = JSON.parse((await inject(app, "GET", "/api/sandboxes", "de")).body) as List;
      assert.deepEqual(listDe.health.egress, { state: "off", reason: "kein Weg zum Egress-Proxy eingerichtet (SANDBOX_EGRESS_UPSTREAM)", mitm: false, mitm_reason: "ERGANDO_MASTER_KEY fehlt" });

      // agents.validate: the note egress_unavailable with the reason in the same language
      const agent = { name: "abrufer", description: "Test", tools: ["sandbox.exec"], policy: { network: "allowlist", allow_hosts: ["api.example.com"] }, triggers: [{ id: "t", source: "postfach", match: {} }] };
      type Checked = { valid: boolean; notes?: Array<{ code: string; path: string; message: string }> };
      const en = JSON.parse((await inject(app, "POST", "/api/agents/validate", "en", { agent })).body) as Checked;
      assert.equal(en.valid, true);
      assert.deepEqual(en.notes, [
        { code: "egress_unavailable", path: "policy.network", message: "sandboxes of this installation have no allowlist network: no way to the egress proxy is set up (SANDBOX_EGRESS_UPSTREAM)" },
      ]);
      const deChecked = JSON.parse((await inject(app, "POST", "/api/agents/validate", "de", { agent })).body) as Checked;
      assert.deepEqual(deChecked.notes, [
        { code: "egress_unavailable", path: "policy.network", message: "Sandboxen dieser Installation haben kein Netz allowlist: kein Weg zum Egress-Proxy eingerichtet (SANDBOX_EGRESS_UPSTREAM)" },
      ]);
    });
    // No egress proxy in the process: its own code
    rt.egress = undefined;
    rt.sandboxes = new FakeSandboxes();
    const agent = { name: "abrufer", description: "Test", tools: ["sandbox.exec"], policy: { network: "allowlist", allow_hosts: ["api.example.com"] }, triggers: [{ id: "t", source: "postfach", match: {} }] };
    const en = JSON.parse((await inject(app, "POST", "/api/agents/validate", "en", { agent })).body) as { notes?: Array<{ message: string }> };
    assert.equal(en.notes?.[0]?.message, "sandboxes of this installation have no allowlist network: no egress proxy");
    const de = JSON.parse((await inject(app, "POST", "/api/agents/validate", "de", { agent })).body) as { notes?: Array<{ message: string }> };
    assert.equal(de.notes?.[0]?.message, "Sandboxen dieser Installation haben kein Netz allowlist: kein Egress-Proxy");
    // sandboxes.list says the same: an engine with the allowlist, but no proxy in the core
    const fake = new FakeSandboxes();
    fake.egressHealth = { state: "enforced" };
    rt.sandboxes = fake;
    const list = JSON.parse((await inject(app, "GET", "/api/sandboxes", "de")).body) as { health: { egress?: unknown } };
    assert.deepEqual(list.health.egress, { state: "off", reason: "kein Egress-Proxy" });
    rt.sandboxes = new FakeSandboxes();
    const none = JSON.parse((await inject(app, "GET", "/api/sandboxes", "en")).body) as { health: { egress?: unknown } };
    assert.equal(none.health.egress, undefined, "without either nothing is said");
  });
});

test("Zugriffe durch den Egress-Proxy als Zeilen: die Felder als Argumente, nie ein Wert, die deutsche Zeile bleibt", () => {
  const [row] = rowsOf({
    seq: 4,
    ts: "2026-12-10T10:00:00.000Z",
    thread_id: "t1",
    type: "sandbox.egress",
    data: { kind: "https", host: "api.notion.com", port: 443, method: "PATCH", path: "/v1/pages/abc?token=…", status: 200, bytes_out: 312, bytes_in: 2048, duration_ms: 180, substituted: ["NOTION_API_KEY"], kept: ["body_busy"] },
  });
  assert.equal(row?.detail, "PATCH api.notion.com/v1/pages/abc?token=… → 200 · NOTION_API_KEY eingesetzt · Platzhalter im Body nicht ersetzt (zu viele Bodys zugleich)");
  assert.deepEqual(row?.args, {
    kind: "https",
    host: "api.notion.com",
    port: 443,
    method: "PATCH",
    path: "/v1/pages/abc?token=…",
    status: 200,
    bytes_out: 312,
    bytes_in: 2048,
    duration_ms: 180,
    substituted: ["NOTION_API_KEY"],
    kept: ["body_busy"],
  });
  assert.equal(row?.policy, undefined);
  const [blocked] = rowsOf({ seq: 5, ts: "2026-12-10T10:00:01.000Z", thread_id: "t1", type: "sandbox.egress", data: { kind: "tunnel", host: "evil.example.com", port: 443, status: 403, blocked: "not_allowed" } });
  assert.deepEqual(blocked?.args, { kind: "tunnel", host: "evil.example.com", port: 443, status: 403, blocked: "not_allowed" });
  assert.equal(blocked?.policy, true);
  // Long texts are cut: a row's arguments stay small
  const [long] = rowsOf({ seq: 6, ts: "2026-12-10T10:00:02.000Z", thread_id: "t1", type: "sandbox.egress", data: { kind: "https", host: "api.example.com", method: "GET", path: `/${"x".repeat(1000)}`, error: "e".repeat(1000) } });
  assert.ok(JSON.stringify(long?.args).length < 800);
});

test("Warum ein Wert nicht eingesetzt wurde, sagt der Tresor als Code neben den deutschen Worten des Laufs", async () => {
  await withServer(async (rt) => {
    const { db } = (rt.store as MongoStateStore).connection();
    const box = new SecretBox(parseMasterKey(randomBytes(32).toString("base64"))!);
    const other = new SecretBox(parseMasterKey(randomBytes(32).toString("base64"))!);
    const vault = new VaultStore(db, box);
    await vault.createVault({ name: "kunde", by: "test" });
    const env = (name: string, v: VaultStore = vault, rekey = false) =>
      v.setCredential({ vault: "kunde", name, type: "environment_variable", value: `wert-${randomBytes(8).toString("hex")}`, secret_name: name.toUpperCase().replace(/-/g, "_"), allowed_hosts: ["api.example.com"], by: "test", rekey });
    await env("da");
    await env("weg");
    await vault.archiveCredential("kunde", "weg", "test");
    await env("leer");
    await db.collection("credentials").updateOne({ _id: "kunde/leer" as never }, { $unset: { sealed: "" } });
    await env("kaputt");
    await db.collection("credentials").updateOne({ _id: "kunde/kaputt" as never }, { $set: { "sealed.tag": randomBytes(16).toString("base64") } });
    // Sealed on purpose under another master key, as after a key changed without its values (last: after it, the
    // store asks for rekey before it seals anything under its own key again)
    await env("fremd", new VaultStore(db, other), true);
    const refs = ["da", "weg", "leer", "fremd", "kaputt", "nie"].map((name) => ({ vault: "kunde", name }));
    const opened = await vault.openEnvValues(refs);
    assert.deepEqual([...opened.values.keys()], ["kunde/da"]);
    assert.deepEqual(opened.failed, [
      { ref: "kunde/weg", reason: "archiviert oder nicht mehr da", code: "gone" },
      { ref: "kunde/leer", reason: "kein Wert gesetzt", code: "no_value" },
      { ref: "kunde/fremd", reason: "mit einem anderen Hauptschlüssel versiegelt", code: "wrong_key" },
      { ref: "kunde/kaputt", reason: "lässt sich nicht öffnen", code: "unreadable" },
      { ref: "kunde/nie", reason: "archiviert oder nicht mehr da", code: "gone" },
    ]);
    // Without a master key nothing opens; without a vault in the process the service says so
    const bare = await new VaultStore(db, null).openEnvValues([{ vault: "kunde", name: "da" }]);
    assert.deepEqual(bare.failed, [{ ref: "kunde/da", reason: "ERGANDO_MASTER_KEY fehlt", code: "no_master_key" }]);
    for (const f of [...opened.failed, ...bare.failed]) assert.ok((EGRESS_UNAVAILABLE_CODES as readonly string[]).includes(f.code), f.code);
  });
});

test("Die Zeile eines Zugriffs trägt Codes und Parameter für die Oberfläche, gekürzt, die deutsche Zeile bleibt", () => {
  const [row] = rowsOf({
    seq: 7,
    ts: "2026-12-10T10:00:03.000Z",
    thread_id: "t1",
    type: "sandbox.egress",
    data: {
      kind: "https",
      host: "api.example.org",
      port: 443,
      method: "GET",
      path: "/v1/items",
      status: 502,
      error: "keine Verbindung nach 10 s",
      error_code: "connect_timeout",
      error_params: { seconds: 10 },
      unavailable: [{ secret_name: "ORG_TOKEN", reason: "kein Wert gesetzt", code: "no_value" }, { secret_name: "ALT", reason: "kein Wert gesetzt" }],
    },
  });
  assert.equal(row?.detail, "GET api.example.org/v1/items → Fehler: keine Verbindung nach 10 s · ORG_TOKEN nicht eingesetzt (kein Wert gesetzt) · ALT nicht eingesetzt (kein Wert gesetzt)");
  assert.deepEqual(row?.args, {
    kind: "https",
    host: "api.example.org",
    port: 443,
    method: "GET",
    path: "/v1/items",
    status: 502,
    unavailable: [
      { secret_name: "ORG_TOKEN", reason: "kein Wert gesetzt", code: "no_value" },
      { secret_name: "ALT", reason: "kein Wert gesetzt" },
    ],
    error: "keine Verbindung nach 10 s",
    error_code: "connect_timeout",
    error_params: { seconds: 10 },
  });
  // A long detail is cut like the error, at most eight parameters
  const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, i]));
  const [long] = rowsOf({ seq: 8, ts: "2026-12-10T10:00:04.000Z", thread_id: "t1", type: "sandbox.egress", data: { kind: "tunnel", host: "x.example.org", port: 443, status: 502, error: "e", error_code: "upstream", error_params: { detail: "d".repeat(1000), ...many } } });
  const params = (long?.args as { error_params?: Record<string, unknown> }).error_params ?? {};
  assert.ok(Object.keys(params).length <= 8);
  assert.ok(String(params["detail"]).length <= 201);
});
