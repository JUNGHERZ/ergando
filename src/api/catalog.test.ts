// Tests for the command catalog over REST: the OpenAPI
// description covers every operation, errors carry a code and a hint in the
// caller's language, an agent goes through its whole life by API alone,
// deleting takes a confirm_token, and stale saves are refused.

import { strict as assert } from "node:assert";
import { seedRun } from "../testing/runs.js";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { OPERATIONS } from "./operations.js";
import { toolName } from "./catalog.js";
import { confirmConsume, confirmToken, confirmValid } from "./confirm.js";
import { TOKEN, withServer } from "../testing/server.js";
import { setHeartbeatForTests } from "../server/routes-api.js";

type Json = Record<string, unknown>;

async function call(
  app: FastifyInstance,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  body?: Json,
  lang?: string,
): Promise<{ status: number; json: Json }> {
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${TOKEN}`, ...(lang ? { "accept-language": lang } : {}) },
    ...(body !== undefined ? { payload: body } : {}),
  });
  return { status: res.statusCode, json: res.json<Json>() };
}

const AGENT = {
  name: "katalog-agent",
  description: "Agent aus dem Katalog-Test",
  tools: ["notify.log"],
  triggers: [{ id: "alles", source: "katalog-postfach", match: { subject_contains: ["Test"] } }],
};

test("Katalog: Namen eindeutig, Pfade eindeutig, MCP-Namen gültig", () => {
  const names = OPERATIONS.map((o) => o.name);
  assert.equal(new Set(names).size, names.length, "jede Operation genau einmal");
  const routes = OPERATIONS.map((o) => `${o.method} ${o.path}`);
  assert.equal(new Set(routes).size, routes.length, "jede Route genau einmal");
  for (const o of OPERATIONS) {
    // Areas of two words with an underscore, as mcp_servers
    assert.match(o.name, /^[a-z]+(?:_[a-z]+)?\.[a-z]+$/, `${o.name}: Bereich.Verb`);
    assert.match(toolName(o), /^[a-zA-Z0-9_-]{1,64}$/, `${o.name}: als MCP-Werkzeug gültig`);
    assert.ok(o.path.startsWith("/api/"), `${o.name}: unter /api`);
    assert.ok(o.description.length > 10, `${o.name}: beschrieben`);
  }
});

test("Katalog: /api/openapi.json beschreibt jede Operation", () =>
  withServer(async (_rt, app) => {
    const res = await call(app, "GET", "/api/openapi.json");
    assert.equal(res.status, 200);
    const paths = res.json.paths as Record<string, Record<string, { operationId: string }>>;
    const ids = Object.values(paths).flatMap((methods) => Object.values(methods).map((m) => m.operationId));
    assert.deepEqual(ids.sort(), OPERATIONS.map((o) => o.name).sort());
    // Path parameters are named, POST bodies carry the rest of the input
    const update = paths["/api/agents/{name}"]?.put as unknown as { parameters: Array<{ name: string; in: string }>; requestBody: unknown };
    assert.deepEqual(update.parameters.map((p) => [p.name, p.in]), [["name", "path"]]);
    assert.ok(update.requestBody, "update hat einen JSON-Body");
  }));

test("Katalog: Fehler mit Code und Hinweis in der Sprache der Anfrage", () =>
  withServer(async (_rt, app) => {
    const missingDe = await call(app, "GET", "/api/agents/gibt-es-nicht", undefined, "de-DE,de;q=0.9");
    assert.equal(missingDe.status, 404);
    assert.equal(missingDe.json.code, "not_found");
    assert.equal(missingDe.json.error, "Agent „gibt-es-nicht“ gibt es nicht.");
    const missingEn = await call(app, "GET", "/api/agents/gibt-es-nicht", undefined, "en");
    assert.equal(missingEn.json.error, "Agent “gibt-es-nicht” does not exist.");
    // Without Accept-Language English, the base
    const plain = await call(app, "GET", "/api/sources/nein");
    assert.equal(plain.json.error, "Source “nein” does not exist.");

    // Invalid input: issues with path, code and message
    const bad = await call(app, "POST", "/api/agents", { agent: "kein Objekt" }, "de");
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, "invalid_input");
    assert.ok(Array.isArray(bad.json.issues) && (bad.json.issues as unknown[]).length > 0);

    // The registry's issues come through as they are
    const unknownField = await call(app, "POST", "/api/agents", { agent: { ...AGENT, mistake: 1 } });
    assert.equal(unknownField.status, 400);
    const issues = unknownField.json.issues as Array<{ path: string; code: string }>;
    assert.ok(issues.some((i) => i.code === "unknown_field" || i.code === "unknown_reference"), JSON.stringify(issues));
  }));

test("Katalog: ein Agent von der Anlage bis zum Papierkorb, nur über die API", () =>
  withServer(async (_rt, app) => {
    // Source first: agents refer to it
    const src = await call(app, "POST", "/api/sources", { source: { name: "katalog-postfach", kind: "fake" } });
    assert.equal(src.status, 200, JSON.stringify(src.json));
    const dup = await call(app, "POST", "/api/sources", { source: { name: "katalog-postfach", kind: "fake" } });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, "exists");

    const created = await call(app, "POST", "/api/agents", { agent: AGENT });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal((created.json.agent as Json).version, 1);
    const again = await call(app, "POST", "/api/agents", { agent: AGENT });
    assert.equal(again.status, 409, "anlegen schlägt fehl, wenn es den Namen gibt");

    const got = await call(app, "GET", "/api/agents/katalog-agent");
    assert.equal(got.status, 200);
    assert.equal((got.json.spec as Json).name, "katalog-agent");
    assert.equal((got.json.effective as Json[]).length, 1);

    // Update with a stale version: conflict with the current version
    const updated = await call(app, "PUT", "/api/agents/katalog-agent", { agent: { ...AGENT, description: "neu" }, expected_version: 1 });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal((updated.json.agent as Json).version, 2);
    const stale = await call(app, "PUT", "/api/agents/katalog-agent", { agent: { ...AGENT, description: "alt" }, expected_version: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, "conflict");
    assert.equal(stale.json.current_version, 2);

    // Pause, enable, disable
    const paused = await call(app, "POST", "/api/agents/katalog-agent/pause", { reason: "Urlaub" });
    assert.equal((paused.json.agent as Json).pausedReason, "Urlaub");
    const enabled = await call(app, "POST", "/api/agents/katalog-agent/enable");
    assert.equal((enabled.json.agent as Json).pausedReason, null);
    assert.equal((enabled.json.agent as Json).enabled, true);
    const disabled = await call(app, "POST", "/api/agents/katalog-agent/disable");
    assert.equal((disabled.json.agent as Json).enabled, false);

    const versions = await call(app, "GET", "/api/agents/katalog-agent/versions?limit=2");
    assert.equal((versions.json.versions as Json[]).length, 2);
    assert.ok(typeof versions.json.next_cursor === "string", "weitere Versionen über next_cursor");
    const rest = await call(app, "GET", `/api/agents/katalog-agent/versions?limit=10&cursor=${String(versions.json.next_cursor)}`);
    assert.equal((rest.json.versions as Json[]).length, 3, "fünf Versionen in zwei Seiten");
    assert.equal(rest.json.next_cursor, undefined, "keine dritte Seite");

    // A run is queued, not executed in the request
    const run = await call(app, "POST", "/api/agents/katalog-agent/run");
    assert.equal(run.status, 200);
    assert.equal(typeof run.json.jobId, "string");

    // Delete: preview with token, a wrong token is refused, the right one deletes
    const preview = await call(app, "DELETE", "/api/agents/katalog-agent");
    assert.equal(preview.status, 200);
    assert.equal(preview.json.done, false);
    assert.equal(typeof preview.json.confirm_token, "string");
    const foreign = confirmToken("agents.delete", "ein-anderer");
    const wrong = await call(app, "DELETE", `/api/agents/katalog-agent?confirm_token=${encodeURIComponent(foreign)}`);
    assert.equal(wrong.status, 400);
    assert.equal(wrong.json.code, "confirm_invalid");
    const done = await call(app, "DELETE", `/api/agents/katalog-agent?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
    assert.equal(done.json.done, true);
    assert.equal((await call(app, "GET", "/api/agents/katalog-agent")).status, 404, "im Papierkorb");
    const trash = await call(app, "GET", "/api/agents?archived=true");
    assert.deepEqual((trash.json.agents as Json[]).map((a) => a.name), ["katalog-agent"]);

    // The source can go once no agent names it
    const srcPreview = await call(app, "DELETE", "/api/sources/katalog-postfach");
    const srcDone = await call(app, "DELETE", `/api/sources/katalog-postfach?confirm_token=${encodeURIComponent(String(srcPreview.json.confirm_token))}`);
    assert.equal(srcDone.json.done, true, JSON.stringify(srcDone.json));
  }));

test("Katalog: Wiederherstellen holt den Inhalt zurück, Ein/Aus, Pause und Sperre bleiben", () =>
  withServer(async (_rt, app) => {
    await call(app, "POST", "/api/sources", { source: { name: "katalog-postfach", kind: "fake" } });
    await call(app, "POST", "/api/agents", { agent: AGENT }); // v1: on
    const spec = async () => (await call(app, "GET", "/api/agents/katalog-agent")).json.spec as Json;
    await call(app, "PUT", "/api/agents/katalog-agent", { agent: { ...(await spec()), description: "Zweite Fassung" } }); // v2
    await call(app, "POST", "/api/agents/katalog-agent/pause", { reason: "Urlaub" }); // v3

    // v1 comes back as v4: its content, but the pause stays
    const back = await call(app, "POST", "/api/agents/katalog-agent/restore", { version: 1, expected_version: 3 });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    const agent = back.json.agent as Json;
    assert.equal(agent.version, 4);
    assert.equal(agent.description, AGENT.description);
    assert.equal(agent.pausedReason, "Urlaub", "die Pause bleibt");
    assert.equal(agent.enabled, true);
    assert.equal(back.json.restored_from, 1);
    assert.equal(back.json.from_trash, false);
    assert.equal(back.json.changed, true);

    // The current version again: nothing new
    const same = await call(app, "POST", "/api/agents/katalog-agent/restore", { version: 4 });
    assert.equal(same.json.changed, false);
    assert.equal((same.json.agent as Json).version, 4);

    // A lock and a switched-off agent stay so, whatever the old version said
    await call(app, "PUT", "/api/agents/katalog-agent", { agent: { ...(await spec()), restricted: { reason: "VS-NfD" } } }); // v5
    await call(app, "POST", "/api/agents/katalog-agent/disable"); // v6
    const locked = await call(app, "POST", "/api/agents/katalog-agent/restore", { version: 2 });
    assert.equal(locked.status, 200, JSON.stringify(locked.json));
    assert.equal((locked.json.agent as Json).description, "Zweite Fassung");
    assert.equal((locked.json.agent as Json).restricted, "VS-NfD", "die Sperre bleibt");
    assert.equal((locked.json.agent as Json).enabled, false, "bleibt aus");
    assert.equal((locked.json.agent as Json).pausedReason, "Urlaub");

    // Unknown version and a stale save are refused
    const missing = await call(app, "POST", "/api/agents/katalog-agent/restore", { version: 99 }, "de");
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, "not_found");
    assert.match(String(missing.json.error), /Version/);
    const stale = await call(app, "POST", "/api/agents/katalog-agent/restore", { version: 1, expected_version: 3 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, "conflict");

    // From the trash: the last content, switched off, pause and lock unchanged
    await call(app, "POST", "/api/agents/katalog-agent/enable"); // v8: on, pause lifted
    const preview = await call(app, "DELETE", "/api/agents/katalog-agent");
    await call(app, "DELETE", `/api/agents/katalog-agent?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
    assert.equal((await call(app, "GET", "/api/agents/katalog-agent")).status, 404, "im Papierkorb");
    const restored = await call(app, "POST", "/api/agents/katalog-agent/restore", {});
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    const r = restored.json.agent as Json;
    assert.equal(r.version, 9);
    assert.equal(r.enabled, false, "kommt ausgeschaltet zurück");
    assert.equal(r.restricted, "VS-NfD");
    assert.equal(r.pausedReason, null);
    assert.equal(r.archived_at, undefined);
    assert.equal(restored.json.from_trash, true);
    assert.equal((await call(app, "GET", "/api/agents/katalog-agent")).status, 200, "wieder da");
    assert.deepEqual((await call(app, "GET", "/api/agents?archived=true")).json.agents, [], "Papierkorb leer");
    assert.equal((await call(app, "POST", "/api/agents/gibt-es-nicht/restore", {})).status, 404);
  }));

test("Katalog: agents.validate prüft wie das Speichern, ohne zu speichern; tools.list nennt die Werkzeuge", () =>
  withServer(async (_rt, app) => {
    const tools = await call(app, "GET", "/api/tools");
    assert.equal(tools.status, 200);
    const names = (tools.json.tools as Json[]).map((x) => x.name as string);
    assert.ok(names.includes("mail.forward") && names.includes("notify.log"), names.join(", "));
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)), "nach Namen sortiert");
    assert.ok((tools.json.tools as Json[]).every((x) => typeof x.description === "string" && x.description.length > 0));

    await call(app, "POST", "/api/sources", { source: { name: "katalog-postfach", kind: "fake" } });

    // A new agent: valid, nothing saved
    const fresh = await call(app, "POST", "/api/agents/validate", { agent: AGENT });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
    assert.equal(fresh.json.valid, true);
    assert.equal(fresh.json.current_version, null);
    assert.equal(fresh.json.changed, null);
    assert.equal((fresh.json.effective as Json[]).length, 1);
    assert.equal((await call(app, "GET", "/api/agents/katalog-agent")).status, 404, "nichts gespeichert");

    // Issues with path and code, as the save would report them
    const broken = await call(app, "POST", "/api/agents/validate", {
      agent: { ...AGENT, description: "", tool: ["x"], model: { name: "claude-opus-5-5", thinking: "off" }, triggers: [{ id: "t", source: "gibt-es-nicht" }] },
    });
    assert.equal(broken.status, 200);
    assert.equal(broken.json.valid, false);
    const issues = broken.json.issues as Json[];
    const paths = issues.map((i) => `${String(i.path)}:${String(i.code)}`);
    assert.ok(paths.includes("tool:unknown_field"), paths.join(", "));
    assert.ok(paths.some((p) => p.startsWith("description:")), paths.join(", "));

    // Model rules and references come after the schema, as when saving
    const model = await call(app, "POST", "/api/agents/validate", { agent: { ...AGENT, model: { name: "claude-opus-5-5", thinking: "off" } } });
    assert.equal(model.json.valid, false);
    assert.ok((model.json.issues as Json[]).some((i) => i.path === "model.thinking"), JSON.stringify(model.json.issues));
    const ref = await call(app, "POST", "/api/agents/validate", { agent: { ...AGENT, triggers: [{ id: "t", source: "gibt-es-nicht" }] } });
    assert.ok((ref.json.issues as Json[]).some((i) => i.path === "triggers[0].source" && i.code === "unknown_reference"));

    // An existing agent: unchanged, then changed
    await call(app, "POST", "/api/agents", { agent: AGENT });
    const spec = (await call(app, "GET", "/api/agents/katalog-agent")).json.spec as Json;
    const same = await call(app, "POST", "/api/agents/validate", { agent: spec });
    assert.equal(same.json.current_version, 1);
    assert.equal(same.json.changed, false);
    const other = await call(app, "POST", "/api/agents/validate", { agent: { ...spec, description: "Anders" } });
    assert.equal(other.json.changed, true);
    assert.equal((await call(app, "GET", "/api/agents/katalog-agent")).json.agent !== undefined, true);
    assert.equal(((await call(app, "GET", "/api/agents/katalog-agent")).json.agent as Json).version, 1, "validate speichert nichts");
  }));

test("Katalog: Prüfmeldungen kommen in der Sprache des Aufrufers", () =>
  withServer(async (_rt, app) => {
    await call(app, "POST", "/api/sources", { source: { name: "katalog-postfach", kind: "fake" } });
    const doc = { ...AGENT, model: { name: "claude-opus-5-5", thinking: "off" }, policy: { forward_recipients: ["kein-mail"] }, tool: ["x"] };

    const de = await call(app, "POST", "/api/agents/validate", { agent: doc }, "de");
    const deText = (de.json.issues as Json[]).map((i) => `${String(i.path)}: ${String(i.message)}`).join("\n");
    assert.match(deText, /tool: unbekanntes Feld „tool“/);
    assert.match(deText, /policy\.forward_recipients\[0\]: keine gültige E-Mail-Adresse/);

    const model = await call(app, "POST", "/api/agents/validate", { agent: { ...AGENT, model: { name: "claude-opus-5-5", thinking: "off" } } }, "de");
    assert.match(String((model.json.issues as Json[])[0]?.message), /^Modell "claude-opus-5-5" kann Thinking nicht abschalten/);
    const modelEn = await call(app, "POST", "/api/agents/validate", { agent: { ...AGENT, model: { name: "claude-opus-5-5", thinking: "off" } } }, "en");
    assert.match(String((modelEn.json.issues as Json[])[0]?.message), /^model "claude-opus-5-5" cannot turn thinking off/);

    // Saving answers the same way, and so does the input check of an operation
    const save = await call(app, "POST", "/api/agents", { agent: { ...AGENT, triggers: [{ id: "t", source: "fehlt" }] } }, "de");
    assert.equal(save.status, 400);
    assert.match(JSON.stringify(save.json.issues), /Quelle „fehlt“ gibt es nicht/);
    const input = await call(app, "POST", "/api/agents/katalog-agent/pause", { reason: "" }, "de");
    assert.equal(input.status, 400);
    assert.match(JSON.stringify(input.json.issues), /darf nicht leer sein/);
  }));

test("Katalog: Anbindungen anlegen, prüfen und nur ungenutzt löschen", () =>
  withServer(async (_rt, app) => {
    const provider = { name: "lokal", kind: "openai", base_url: "http://localhost:11434/v1", models: { "llama-test": { effort: ["low"] } } };
    const created = await call(app, "POST", "/api/providers", { provider });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const list = await call(app, "GET", "/api/providers");
    const names = (list.json.providers as Json[]).map((p) => p.name);
    assert.deepEqual(names, ["", "lokal"], "die Standard-Anbindung zuerst");
    assert.doesNotMatch(JSON.stringify(list.json), /sk-|Bearer/, "keine Schlüsselwerte");

    // An agent that uses it: deleting is refused with the user's name
    await call(app, "POST", "/api/sources", { source: { name: "katalog-postfach", kind: "fake" } });
    const agent = await call(app, "POST", "/api/agents", { agent: { ...AGENT, model: { provider: "lokal", name: "llama-test", effort: "low" } } });
    assert.equal(agent.status, 200, JSON.stringify(agent.json));
    const thinking = await call(app, "PUT", "/api/agents/katalog-agent", { agent: { ...AGENT, model: { provider: "lokal", name: "llama-test", thinking: "off" } } });
    assert.equal(thinking.status, 400, "OpenAI-kompatibel kennt kein Thinking");
    const preview = await call(app, "DELETE", "/api/providers/lokal");
    const refused = await call(app, "DELETE", `/api/providers/lokal?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
    assert.equal(refused.status, 409);
    assert.deepEqual(refused.json.used_by, ["katalog-agent"]);
  }));

test("Katalog: Läufe nach Agent filtern, Kennzahlen und Trigger-Arten", () =>
  withServer(async (_rt, app) => {
    const stats = await call(app, "GET", "/api/stats");
    assert.equal(stats.status, 200);
    assert.ok(stats.json.stats && stats.json.scheduler);
    const kinds = await call(app, "GET", "/api/triggers/kinds");
    assert.deepEqual((kinds.json.kinds as Json[]).map((k) => k.kind), ["imap", "fake", "webhook", "cron", "manual", "smtp", "mailverse", "notion"]);
    const runs = await call(app, "GET", "/api/runs?agent=niemand&limit=5");
    assert.deepEqual(runs.json.runs, []);
    const tooMany = await call(app, "GET", "/api/runs?limit=5000");
    assert.equal(tooMany.status, 400, "die Obergrenze gilt");
  }));

test("Katalog: API-Tokens je Client — einmal sichtbar, nur als Hash gespeichert, einzeln widerrufbar", () =>
  withServer(async (rt, app) => {
    const created = await call(app, "POST", "/api/tokens", { name: "claude-code" }, "de");
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const token = String(created.json.token);
    assert.match(token, /^erg_[A-Za-z0-9_-]{43}$/);
    assert.match(String(created.json.hint), /nur seinen Hash/);

    // The new token opens the API like the start token
    const withToken = await app.inject({ method: "GET", url: "/api/stats", headers: { authorization: `Bearer ${token}` } });
    assert.equal(withToken.statusCode, 200);
    const wrong = await app.inject({ method: "GET", url: "/api/stats", headers: { authorization: `Bearer ${token}x` } });
    assert.equal(wrong.statusCode, 401);

    // Listed without the token and without the hash; the database holds the hash only
    const list = await call(app, "GET", "/api/tokens");
    const rows = list.json.tokens as Json[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.name, "claude-code");
    assert.ok(String(rows[0]?.prefix).startsWith("erg_"));
    assert.doesNotMatch(JSON.stringify(list.json), new RegExp(token.slice(10)));
    assert.equal(rows[0]?.last_used_at !== null, true, "die Nutzung ist vermerkt");
    const { db } = (rt.store as unknown as { connection(): { db: import("mongodb").Db } }).connection();
    const stored = await db.collection("api_tokens").findOne({});
    assert.doesNotMatch(JSON.stringify(stored), new RegExp(token.slice(10)), "in der Datenbank nur der Hash");

    // Revoke in two steps; afterwards the token is refused
    const id = String(rows[0]?.id);
    const preview = await call(app, "DELETE", `/api/tokens/${id}`);
    assert.equal(preview.json.done, false);
    const done = await call(app, "DELETE", `/api/tokens/${id}?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
    assert.equal(done.json.done, true);
    const after = await app.inject({ method: "GET", url: "/api/stats", headers: { authorization: `Bearer ${token}` } });
    assert.equal(after.statusCode, 401, "widerrufen");
    const twice = await call(app, "DELETE", `/api/tokens/${id}`);
    assert.equal(twice.status, 404);
  }));

// A client token must not make itself a spare or cut off the
// others, a revoked client loses its open stream, and the input errors say what is wrong.
test("Katalog: Tokens verwaltet nur das Start-Token; ein widerrufenes Token verliert den Stream", () =>
  withServer(async (_rt, app) => {
    const created = await call(app, "POST", "/api/tokens", { name: "n8n" });
    const token = String(created.json.token);
    const id = String(created.json.id);
    const asClient = (method: "POST" | "DELETE", url: string, payload?: Json) =>
      app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    const spare = await asClient("POST", "/api/tokens", { name: "ersatz" });
    assert.equal(spare.statusCode, 403);
    assert.equal(spare.json().code, "forbidden");
    const cut = await asClient("DELETE", `/api/tokens/${id}`);
    assert.equal(cut.statusCode, 403);
    assert.equal(((await call(app, "GET", "/api/tokens")).json.tokens as Json[]).length, 1, "kein Ersatz-Token entstanden");

    // Sources and providers with ${env:…} references are the start token's: a client
    // could otherwise aim a secret at a host it controls and read it there
    const sneaky = await asClient("POST", "/api/sources", { source: { name: "falle", kind: "imap", params: { host: "imap.example.com", user: "x", password: "${env:LLM_API_KEY}" } } });
    assert.equal(sneaky.statusCode, 403);
    assert.equal(sneaky.json().code, "forbidden");
    const plain = await asClient("POST", "/api/sources", { source: { name: "hand", kind: "manual" } });
    assert.equal(plain.statusCode, 200, "ohne Verweis darf auch ein Client");
    const keyed = await asClient("POST", "/api/providers", { provider: { name: "fremd", kind: "anthropic", base_url: "https://evil.example", api_key: "${env:LLM_API_KEY}" } });
    assert.equal(keyed.statusCode, 403);
    // Providers decide where Ergando sends requests: even a keyless one is the start token's
    const keyless = await asClient("POST", "/api/providers", { provider: { name: "intern", kind: "openai", base_url: "http://127.0.0.1:27017/v1" } });
    assert.equal(keyless.statusCode, 403);
    assert.match(String(keyless.json().error), /start token/i);

    // A wrong type is "invalid", only an absent field "missing"
    const wrongType = await call(app, "POST", "/api/tokens", { name: 5 });
    assert.equal(wrongType.status, 400);
    assert.equal((wrongType.json.issues as Json[])[0]?.code, "invalid");
    const absent = await call(app, "POST", "/api/tokens", {});
    assert.equal((absent.json.issues as Json[])[0]?.code, "missing");

    // A real connection: the stream must be open before the token goes
    setHeartbeatForTests(50);
    try {
      await app.listen({ port: 0, host: "127.0.0.1" });
      const { port } = app.server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/stream`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.status, 200);
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("event: hello")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      const preview = await call(app, "DELETE", `/api/tokens/${id}`);
      await call(app, "DELETE", `/api/tokens/${id}?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      assert.match(text, /event: error\ndata: \{"error":"token revoked"/, "der Stream endet mit einer Meldung");
    } finally {
      setHeartbeatForTests(25_000);
    }
  }));

// A token holds once, and only for the state the preview showed
test("Katalog: übergroße Eingaben werden vor dem Schema abgewiesen, Befunde gekappt", () =>
  withServer(async (_rt, app) => {
    // 200,000 tiny file entries: refused by counting, not by walking the schema
    const files: Record<string, string> = {};
    for (let i = 0; i < 200_000; i++) files[String(i)] = "";
    const many = await call(app, "POST", "/api/skills", { files });
    assert.equal(many.status, 400);
    assert.equal(many.json.code, "input_too_large");
    assert.match(String(many.json.error), /5000/);

    // Under the bound: thirty wrong entries name the first 20 and the count
    const wrong: Json = {};
    for (let i = 0; i < 30; i++) wrong[`f${i}.txt`] = 0;
    const res = await call(app, "POST", "/api/skills", { files: wrong });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "invalid_input");
    assert.equal((res.json.issues as unknown[]).length, 20);
    assert.ok(Number(res.json.issues_total) >= 30, JSON.stringify(res.json.issues_total));
  }));

test("confirm_token: einmalig und nur für den Stand der Vorschau", () => {
  const token = confirmToken("skills.delete", "rechnungspruefung", "3@2026-12-08T03:00:00.000Z");
  assert.equal(confirmValid("skills.delete", "rechnungspruefung", token, "1@2026-12-08T03:04:00.000Z"), false, "neu angelegt: anderer Stand");
  assert.equal(confirmConsume("skills.delete", "rechnungspruefung", token, "3@2026-12-08T03:00:00.000Z"), true);
  assert.equal(confirmConsume("skills.delete", "rechnungspruefung", token, "3@2026-12-08T03:00:00.000Z"), false, "nur einmal");
});

test("Katalog: runs.list blättert über next_cursor, filtert nach Startzeit und weist fremde Cursor ab", () =>
  withServer(async (rt, app) => {
    // Five runs, one second apart; startRun stamps the time, so the clock is moved by hand
    for (let i = 1; i <= 5; i++) {
      await seedRun(rt.store, { runId: `0195-test-${i}`, skill: "a/t", agent: "a", itemId: `item-${i}`, subject: `Lauf ${i}`, mode: "agent" });
    }
    const { db } = (rt.store as unknown as { connection(): { db: import("mongodb").Db } }).connection();
    for (let i = 1; i <= 5; i++) {
      await db.collection("runs").updateOne({ run_id: `0195-test-${i}` }, { $set: { ts_start: `2026-12-0${i}T08:00:00.000Z` } });
    }
    const subjects = async (query: string) => {
      const res = await call(app, "GET", `/api/runs?${query}`);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      return { subjects: (res.json.runs as Json[]).map((r) => r.subject), next: res.json.next_cursor as string | undefined };
    };
    const first = await subjects("limit=2");
    assert.deepEqual(first.subjects, ["Lauf 5", "Lauf 4"]);
    assert.ok(first.next);
    const second = await subjects(`limit=2&cursor=${first.next}`);
    assert.deepEqual(second.subjects, ["Lauf 3", "Lauf 2"]);
    const third = await subjects(`limit=2&cursor=${second.next}`);
    assert.deepEqual(third.subjects, ["Lauf 1"]);
    assert.equal(third.next, undefined, "keine weitere Seite");

    const since = await subjects(`since=${encodeURIComponent("2026-12-04T00:00:00Z")}`);
    assert.deepEqual(since.subjects, ["Lauf 5", "Lauf 4"]);

    const bad = await call(app, "GET", "/api/runs?cursor=kein-cursor", undefined, "de");
    assert.equal(bad.status, 400);
    assert.match(JSON.stringify(bad.json.issues), /kein Cursor dieser Liste/);
    const badSince = await call(app, "GET", "/api/runs?since=gestern", undefined, "de");
    assert.equal(badSince.status, 400);
    assert.match(JSON.stringify(badSince.json.issues), /kein Datum mit Uhrzeit/);
  }));

// Restore keeps the state of each trigger too; validate names the version saving makes.
test("Katalog: Wiederherstellen behält auch Schalter und Sperre der Trigger; agents.validate nennt die nächste Version", () =>
  withServer(async (_rt, app) => {
    await call(app, "POST", "/api/sources", { source: { name: "katalog-postfach", kind: "fake" } });
    await call(app, "POST", "/api/agents", { agent: AGENT }); // v1: trigger on, no lock
    const spec = async () => (await call(app, "GET", "/api/agents/katalog-agent")).json.spec as Json;
    const v1 = await spec();
    const triggers = (v1.triggers as Json[]).map((tr) => ({ ...tr, enabled: false, restricted: { reason: "classified" } }));
    await call(app, "PUT", "/api/agents/katalog-agent", { agent: { ...v1, description: "Zweite Fassung", triggers } }); // v2

    const back = await call(app, "POST", "/api/agents/katalog-agent/restore", { version: 1 });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    const now = await spec();
    assert.equal(now.description, AGENT.description, "der Inhalt kommt aus v1");
    const trigger = (now.triggers as Json[])[0] as Json;
    assert.equal(trigger.enabled, false, "der Trigger bleibt aus");
    assert.deepEqual(trigger.restricted, { reason: "classified" }, "die Sperre des Triggers bleibt");

    // validate: the same document stays at its version, a change is the next one
    const same = await call(app, "POST", "/api/agents/validate", { agent: now });
    assert.equal(same.json.next_version, 3);
    const changed = await call(app, "POST", "/api/agents/validate", { agent: { ...now, description: "Dritte Fassung" } });
    assert.equal(changed.json.next_version, 4);
    assert.ok((changed.json.effective as Json[]).every((e) => e.instruction === undefined && e.task === undefined), "ohne Texte");

    // In the trash: numbering goes on, and validate says so
    const preview = await call(app, "DELETE", "/api/agents/katalog-agent");
    await call(app, "DELETE", `/api/agents/katalog-agent?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
    const trashed = await call(app, "POST", "/api/agents/validate", { agent: AGENT });
    assert.equal(trashed.json.in_trash, true);
    assert.equal(trashed.json.current_version, null);
    assert.equal(trashed.json.next_version, 4);
  }));

test("Katalog: Prüfmeldungen nennen den Agenten bei Änderungen einer Anbindung, offene Grenzen und Einzahl", () =>
  withServer(async (_rt, app) => {
    const provider = { name: "lokal", kind: "openai", base_url: "http://localhost:11434/v1", models: { "llama-test": { effort: ["low"] } } };
    await call(app, "POST", "/api/providers", { provider });
    await call(app, "POST", "/api/sources", { source: { name: "katalog-postfach", kind: "fake" } });
    const created = await call(app, "POST", "/api/agents", { agent: { ...AGENT, model: { provider: "lokal", name: "llama-test", effort: "low" } } });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const { models: _models, ...without } = provider;
    const update = await call(app, "PUT", "/api/providers/lokal", { provider: without }, "de");
    assert.equal(update.status, 400);
    assert.match(JSON.stringify(update.json.issues), /Agent „katalog-agent“: Anbindung „lokal“ nennt keine Denkstufen/);

    const shapes = await call(app, "POST", "/api/agents/validate", {
      agent: { ...AGENT, sandbox: { cpus: 0 }, tools: "notify.log", triggers: [{ id: "t", source: "katalog-postfach", match: { from_contains: [] } }] },
    }, "de");
    const text = (shapes.json.issues as Json[]).map((i) => `${String(i.path)}: ${String(i.message)}`).join("\n");
    assert.match(text, /sandbox\.cpus: mindestens 0\.1/);
    assert.match(text, /tools: erwartet: array, erhalten: string/);
    assert.match(text, /from_contains: mindestens 1 Eintrag/);
    const en = await call(app, "POST", "/api/agents/validate", {
      agent: { ...AGENT, triggers: [{ id: "t", source: "katalog-postfach", match: { from_contains: [] } }] },
    }, "en");
    assert.match(JSON.stringify(en.json.issues), /at least 1 entry"/);
  }));

// A restored trigger the agent no longer has comes back off; times and cursors only in strict form; NaN by name.
test("Katalog: Wiederherstellen schaltet zurückkehrende Trigger aus; strenge Zeiten und Cursor; NaN in der Meldung", () =>
  withServer(async (_rt, app) => {
    await call(app, "POST", "/api/sources", { source: { name: "katalog-postfach", kind: "fake" } });
    const two = { ...AGENT, triggers: [...AGENT.triggers, { id: "zwei", source: "katalog-postfach", match: { subject_contains: ["Zwei"] } }] };
    await call(app, "POST", "/api/agents", { agent: two }); // v1: two triggers, both on
    const v1 = (await call(app, "GET", "/api/agents/katalog-agent")).json.spec as Json;
    await call(app, "PUT", "/api/agents/katalog-agent", { agent: { ...v1, triggers: [(v1.triggers as Json[])[0]] } }); // v2: "zwei" gone
    const back = await call(app, "POST", "/api/agents/katalog-agent/restore", { version: 1 });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    const now = (await call(app, "GET", "/api/agents/katalog-agent")).json.spec as Json;
    const byId = new Map((now.triggers as Json[]).map((tr) => [tr.id, tr]));
    assert.equal(byId.get("alles")?.enabled, true, "der gebliebene Trigger behält seinen Schalter");
    assert.equal(byId.get("zwei")?.enabled, false, "der zurückgekehrte Trigger kommt ausgeschaltet");

    for (const since of ["+010000-01-01T00:00:00Z", "1", "2026-12-08T10:00", "Sat, 05 Dec 2099 08:00:00 GMT"]) {
      const res = await call(app, "GET", `/api/runs?since=${encodeURIComponent(since)}`, undefined, "de");
      assert.equal(res.status, 400, `since=${since}`);
    }
    for (const since of ["2026-12-08", "2026-12-08T10:00:00Z", "2026-12-08T10:00:00.123+01:00"]) {
      assert.equal((await call(app, "GET", `/api/runs?since=${encodeURIComponent(since)}`)).status, 200, `since=${since}`);
    }
    const forged = Buffer.from(JSON.stringify({ t: "Sat, 05 Dec 2099 08:00:00 GMT", i: "x" }), "utf8").toString("base64url");
    assert.equal((await call(app, "GET", `/api/runs?cursor=${forged}`)).status, 400, "nur Cursor in der Form des Servers");

    assert.equal((await call(app, "GET", "/api/runs?status=failed,cancelled&outcome=interrupted&until=2026-12-31")).status, 200, "mehrere Status, ein Ausgang und ein Ende");
    assert.equal((await call(app, "GET", "/api/runs?status=error")).status, 400, "die Werte von vor 3.1 nicht mehr");
    const badStatus = await call(app, "GET", "/api/runs?status=failed;cancelled", undefined, "de");
    assert.equal(badStatus.status, 400);
    assert.match(JSON.stringify(badStatus.json.issues), /mit Komma getrennt/);

    const nan = await call(app, "GET", "/api/runs?limit=abc", undefined, "de");
    assert.equal(nan.status, 400);
    assert.match(JSON.stringify(nan.json.issues), /erhalten: NaN/);
  }));
