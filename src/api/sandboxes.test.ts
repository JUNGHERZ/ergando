// The sandboxes.* operations over REST, with a sandbox provider
// that keeps its sandboxes in memory; the engine itself has its tests against
// Docker (src/sandbox/engine.test.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { TOKEN, withServer } from "../testing/server.js";
import { FakeSandboxes } from "../testing/sandbox.js";
import { said } from "../i18n/said.js";

const auth = { authorization: `Bearer ${TOKEN}` };
const spec = { id: "agent-buchhaltung", agent: "buchhaltung", scope: "agent" as const, cpus: 1, memory_bytes: 1024 ** 3, pids: 256, network: "none" as const, idle_stop_ms: 600_000 };

test("Ohne Docker sagt die Liste, warum keine Sandbox läuft, die anderen antworten 503", () =>
  withServer(async (rt, app) => {
    rt.sandboxReason = said("sandbox.no_docker");
    const list = await app.inject({ method: "GET", url: "/api/sandboxes", headers: auth });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().available, false);
    // The reason speaks the caller's language: English without Accept-Language
    assert.equal(list.json().reason, "no Docker found (set DOCKER_HOST or start Docker)");
    const listDe = await app.inject({ method: "GET", url: "/api/sandboxes", headers: { ...auth, "accept-language": "de" } });
    assert.equal(listDe.json().reason, "kein Docker gefunden (DOCKER_HOST setzen oder Docker starten)");
    const getEn = await app.inject({ method: "GET", url: "/api/sandboxes/agent-buchhaltung", headers: auth });
    assert.equal(getEn.json().error, "No sandbox can run here: no Docker found (set DOCKER_HOST or start Docker)");
    assert.deepEqual(list.json().sandboxes, []);
    const get = await app.inject({ method: "GET", url: "/api/sandboxes/agent-buchhaltung", headers: { ...auth, "accept-language": "de" } });
    assert.equal(get.statusCode, 503);
    assert.equal(get.json().code, "sandbox_unavailable");
    assert.match(get.json().error, /Hier kann keine Sandbox laufen: kein Docker gefunden/);
  }));

test("Liste, Zustand, Stoppen und Löschen mit Bestätigung", () =>
  withServer(async (rt, app) => {
    const fake = new FakeSandboxes();
    rt.sandboxes = fake;
    await fake.ensure(spec);
    await fake.ensure({ ...spec, id: "agent-andere", agent: "andere" });
    const list = await app.inject({ method: "GET", url: "/api/sandboxes?agent=buchhaltung", headers: auth });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().available, true);
    assert.equal(list.json().mode, "dev");
    assert.deepEqual(list.json().sandboxes.map((s: { id: string }) => s.id), ["agent-buchhaltung"]);
    const get = await app.inject({ method: "GET", url: "/api/sandboxes/agent-buchhaltung", headers: auth });
    assert.equal(get.json().sandbox.memory_bytes, 1024 ** 3);
    assert.equal((await app.inject({ method: "GET", url: "/api/sandboxes/agent-fehlt", headers: auth })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: "/api/sandboxes/nicht-gueltig", headers: auth })).statusCode, 400);
    const stop = await app.inject({ method: "POST", url: "/api/sandboxes/agent-buchhaltung/stop", headers: auth });
    assert.equal(stop.statusCode, 200);
    assert.equal(stop.json().sandbox.state, "stopped");
    const preview = await app.inject({ method: "DELETE", url: "/api/sandboxes/agent-buchhaltung", headers: auth });
    assert.equal(preview.json().done, false);
    assert.equal(preview.json().preview.sandbox.id, "agent-buchhaltung");
    assert.ok(fake.boxes.has("agent-buchhaltung"), "die Vorschau löscht nichts");
    const done = await app.inject({ method: "DELETE", url: `/api/sandboxes/agent-buchhaltung?confirm_token=${encodeURIComponent(preview.json().confirm_token)}`, headers: auth });
    assert.equal(done.json().done, true);
    assert.ok(!fake.boxes.has("agent-buchhaltung"));
    const again = await app.inject({ method: "DELETE", url: `/api/sandboxes/agent-buchhaltung?confirm_token=${encodeURIComponent(preview.json().confirm_token)}`, headers: auth });
    assert.equal(again.statusCode, 404);
  }));

test("In eine Sandbox hineinsehen: Ordner, Text, Binäres, nichts außerhalb", () =>
  withServer(async (rt, app) => {
    const fake = new FakeSandboxes();
    rt.sandboxes = fake;
    await fake.ensure(spec);
    await fake.writeFiles("agent-buchhaltung", "/home/agent/work/r1/output", [
      { path: "bericht.md", content: Buffer.from("# Bericht\nÄrger gibt es keinen.\n") },
      { path: "tabelle.xlsx", content: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]) },
    ]);
    const listed = await app.inject({ method: "GET", url: "/api/sandboxes/agent-buchhaltung/files?path=work&depth=3", headers: auth });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json().path, "/home/agent/work");
    assert.deepEqual(listed.json().entries.map((e: { path: string }) => e.path), ["r1", "r1/output", "r1/output/bericht.md", "r1/output/tabelle.xlsx"]);
    const text = await app.inject({ method: "GET", url: "/api/sandboxes/agent-buchhaltung/files?path=work/r1/output/bericht.md&read=true", headers: auth });
    assert.equal(text.json().encoding, "utf8");
    assert.equal(text.json().content, "# Bericht\nÄrger gibt es keinen.\n");
    const bin = await app.inject({ method: "GET", url: "/api/sandboxes/agent-buchhaltung/files?path=/home/agent/work/r1/output/tabelle.xlsx&read=1", headers: auth });
    assert.equal(bin.json().encoding, "base64");
    assert.deepEqual([...Buffer.from(bin.json().content, "base64")], [0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
    const outside = await app.inject({ method: "GET", url: "/api/sandboxes/agent-buchhaltung/files?path=/etc/passwd&read=true", headers: auth });
    assert.equal(outside.statusCode, 400);
    assert.equal(outside.json().code, "sandbox_refused");
    const missing = await app.inject({ method: "GET", url: "/api/sandboxes/agent-buchhaltung/files?path=fehlt.txt&read=true", headers: auth });
    assert.equal(missing.statusCode, 404);
  }));

test("Ein Anbieter, der nicht antwortet, hält die Liste höchstens drei Sekunden auf, danach sagt sie, dass sie unvollständig ist", () =>
  withServer(async (rt, app) => {
    const fake = new FakeSandboxes();
    // Health and list never answer, as a runner or a Docker that hangs (before: the answer, and the agent form that
    // waited for it, hung with them)
    fake.health = () => new Promise(() => undefined);
    fake.list = () => new Promise(() => undefined);
    rt.sandboxes = fake;
    const started = Date.now();
    const res = await app.inject({ method: "GET", url: "/api/sandboxes", headers: { ...auth, "accept-language": "de" } });
    const took = Date.now() - started;
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(took < 6_000, `${took} ms`);
    const body = res.json();
    assert.equal(body.available, false);
    assert.equal(body.incomplete, true);
    assert.deepEqual(body.sandboxes, []);
    assert.equal(body.health.docker, "unreachable");
    assert.equal(body.health.detail, "die Sandboxen antworteten nicht binnen 3 s");
    // A provider that answers gives the whole list, without the mark
    const quick = new FakeSandboxes();
    await quick.ensure(spec);
    rt.sandboxes = quick;
    const ok = await app.inject({ method: "GET", url: "/api/sandboxes", headers: auth });
    assert.equal(ok.json().incomplete, undefined);
    assert.equal(ok.json().sandboxes.length, 1);
  }));
