// Skill bundles over REST and MCP: a version
// as a ZIP (skills.download, and its download address), the narrowing in the
// detail of a bundle (skills.get), and the check before saving
// (skills.validate), which says what an upload would say and do.

import { strict as assert } from "node:assert";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { unzipSync } from "fflate";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { MongoStateStore } from "../core/store-mongo.js";

type Json = Record<string, unknown>;
const auth = { authorization: `Bearer ${TOKEN}` };

const md = (tools: string, body = "Vergleiche Bestellnummer und Menge.") =>
  `---\nname: lieferschein-pruefung\ndescription: Prüft Lieferscheine auf Bestellnummer und Menge.\nallowed-tools: ${tools}\n---\n\n# Lieferscheine\n\n${body}\n`;

async function call(app: FastifyInstance, method: "GET" | "POST", url: string, body?: Json, lang?: string) {
  const res = await app.inject({ method, url, headers: { ...auth, ...(lang ? { "accept-language": lang } : {}) }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>() };
}

/** The files of a ZIP as text, by path */
function unzipped(content: string | Buffer): Record<string, string> {
  const zip = typeof content === "string" ? Buffer.from(content, "base64") : content;
  return Object.fromEntries(Object.entries(unzipSync(new Uint8Array(zip))).map(([path, data]) => [path, Buffer.from(data).toString("utf8")]));
}

async function mcpClient(app: FastifyInstance): Promise<Client> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = new Client({ name: "ergando-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: auth } }));
  return client;
}

test("skills.download: eine Version als ZIP über REST und MCP, ganz über die Download-Adresse, und zurück derselbe Inhalt", () =>
  withServer(async (_rt, app) => {
    const v1 = { "SKILL.md": md("notify.log"), "scripts/vergleich.py": "print('v1')", "assets/logo.bin": { base64: Buffer.from([0xff, 0x00, 0x81]).toString("base64") } };
    assert.equal((await call(app, "POST", "/api/skills", { files: v1 })).status, 200);
    assert.equal((await call(app, "POST", "/api/skills", { files: { ...v1, "scripts/vergleich.py": "print('v2')" } })).status, 200);

    // The current version: the files below a folder named after the bundle, with name, size, hash and address
    const now = await call(app, "GET", "/api/skills/lieferschein-pruefung/download");
    assert.equal(now.status, 200, JSON.stringify(now.json));
    const { content, ...head } = now.json as Json & { content: string };
    const bytes = Buffer.from(content, "base64");
    assert.deepEqual(head, {
      name: "lieferschein-pruefung",
      version: 2,
      filename: "lieferschein-pruefung-v2.zip",
      content_type: "application/zip",
      files: 3,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      download: "/api/skills/lieferschein-pruefung/download/file?version=2",
      encoding: "base64",
    });
    const files = unzipped(content);
    assert.deepEqual(Object.keys(files).sort(), ["lieferschein-pruefung/SKILL.md", "lieferschein-pruefung/assets/logo.bin", "lieferschein-pruefung/scripts/vergleich.py"]);
    assert.equal(files["lieferschein-pruefung/scripts/vergleich.py"], "print('v2')");
    // An older version on request
    const old = await call(app, "GET", "/api/skills/lieferschein-pruefung/download?version=1");
    assert.equal(old.json.version, 1);
    assert.equal(unzipped(String(old.json.content))["lieferschein-pruefung/scripts/vergleich.py"], "print('v1')");

    // The download address: the same bytes as an attachment, never as a page, and only with the bearer
    const file = await app.inject({ method: "GET", url: String(head.download), headers: auth });
    assert.equal(file.statusCode, 200);
    assert.ok(file.rawPayload.equals(bytes), "dieselbe Version packt zu denselben Bytes");
    assert.equal(file.headers["content-type"], "application/zip");
    assert.equal(file.headers["content-disposition"], "attachment; filename*=UTF-8''lieferschein-pruefung-v2.zip");
    assert.equal(file.headers["x-content-type-options"], "nosniff");
    assert.equal(file.headers["content-security-policy"], "sandbox; default-src 'none'");
    assert.equal(file.headers["cache-control"], "private, no-store");
    const current = await app.inject({ method: "GET", url: "/api/skills/lieferschein-pruefung/download/file", headers: auth });
    assert.equal(current.headers["content-disposition"], "attachment; filename*=UTF-8''lieferschein-pruefung-v2.zip", "ohne Version die aktuelle");
    assert.equal((await app.inject({ method: "GET", url: String(head.download) })).statusCode, 401);

    // Unknown bundle, unknown version, a version that is no number
    const none = await call(app, "GET", "/api/skills/gibt-es-nicht/download", undefined, "de");
    assert.equal(none.status, 404);
    assert.equal(none.json.error, "Skill-Bündel „gibt-es-nicht“ gibt es nicht.");
    const v9 = await call(app, "GET", "/api/skills/lieferschein-pruefung/download?version=9", undefined, "de");
    assert.equal(v9.status, 404);
    assert.equal(v9.json.error, "Version „lieferschein-pruefung v9“ gibt es nicht.");
    const raw9 = await app.inject({ method: "GET", url: "/api/skills/lieferschein-pruefung/download/file?version=9", headers: { ...auth, "accept-language": "de" } });
    assert.equal(raw9.statusCode, 404);
    assert.equal(raw9.json().error, "Version „lieferschein-pruefung v9“ gibt es nicht.");
    assert.equal((await app.inject({ method: "GET", url: "/api/skills/gibt-es-nicht/download/file", headers: auth })).statusCode, 404);
    const rawNone = await app.inject({ method: "GET", url: "/api/skills/gibt-es-nicht/download/file?version=2", headers: { ...auth, "accept-language": "de" } });
    assert.equal(rawNone.json().error, "Skill-Bündel „gibt-es-nicht“ gibt es nicht.", "ein unbekanntes Bündel, nicht seine Version");
    assert.equal((await app.inject({ method: "GET", url: "/api/skills/lieferschein-pruefung/download/file?version=x", headers: auth })).statusCode, 400);

    // Uploaded again, the ZIP is the same content: no new version
    const back = await call(app, "POST", "/api/skills", { zip: content });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    assert.equal(back.json.changed, false);
    assert.equal((back.json.skill as Json).version, 2);

    // Over MCP: the same answer
    const client = await mcpClient(app);
    try {
      const res = await client.callTool({ name: "skills_download", arguments: { name: "lieferschein-pruefung", version: 1 } });
      assert.notEqual(res.isError, true, JSON.stringify(res));
      const answer = res.structuredContent as { version: number; content: string; sha256: string };
      assert.equal(answer.version, 1);
      assert.equal(answer.sha256, createHash("sha256").update(Buffer.from(answer.content, "base64")).digest("hex"));
      assert.equal(unzipped(answer.content)["lieferschein-pruefung/scripts/vergleich.py"], "print('v1')");
    } finally {
      await client.close();
    }
  }));

test("skills.download: ein Bündel mit einem Pfad von 239 Zeichen kommt heruntergeladen unverändert wieder an", () =>
  withServer(async (rt, app) => {
    const long = `references/${"a".repeat(225)}.md`;
    assert.equal(long.length, 239);
    const saved = await rt.agentRegistry.saveSkill([
      { path: "SKILL.md", data: Buffer.from(md("notify.log")) },
      { path: long, data: Buffer.from("x") },
    ]);
    assert.ok(saved.ok, JSON.stringify(saved));
    const dl = await call(app, "GET", "/api/skills/lieferschein-pruefung/download");
    assert.equal(dl.status, 200, JSON.stringify(dl.json));
    // In the ZIP the path is longer than 240: the bundle's folder stands before it
    assert.ok(Object.keys(unzipped(String(dl.json.content))).includes(`lieferschein-pruefung/${long}`));
    const check = await call(app, "POST", "/api/skills/validate", { zip: dl.json.content as string });
    assert.equal(check.json.valid, true, JSON.stringify(check.json.issues));
    assert.equal(check.json.changed, false);
    const back = await call(app, "POST", "/api/skills", { zip: dl.json.content as string });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    assert.equal(back.json.changed, false, "derselbe Inhalt, keine neue Version");
    // As files below the same folder, too
    const wrapped = await call(app, "POST", "/api/skills/validate", { files: { "lieferschein-pruefung/SKILL.md": md("notify.log"), [`lieferschein-pruefung/${long}`]: "x" } });
    assert.deepEqual([wrapped.status, wrapped.json.valid, wrapped.json.changed], [200, true, false], JSON.stringify(wrapped.json.issues));
  }));

test("skills.download: liest nur die eine Version, nicht alle mit ihrer SKILL.md", () =>
  withServer(async (rt, app) => {
    for (const n of [1, 2, 3]) {
      assert.equal((await call(app, "POST", "/api/skills", { files: { "SKILL.md": md("notify.log", `Fassung ${n}.`) } })).status, 200);
    }
    const registry = rt.agentRegistry;
    // A registry that refuses to list every version: the download does without
    rt.agentRegistry = Object.assign(Object.create(registry) as typeof registry, {
      skillVersions: () => Promise.reject(new Error("skills.download las jede Version")),
    });
    try {
      const now = await call(app, "GET", "/api/skills/lieferschein-pruefung/download");
      assert.equal(now.status, 200, JSON.stringify(now.json));
      assert.equal(now.json.version, 3);
      assert.match(unzipped(String(now.json.content))["lieferschein-pruefung/SKILL.md"] ?? "", /Fassung 3\./);
      const old = await call(app, "GET", "/api/skills/lieferschein-pruefung/download?version=1");
      assert.equal(old.json.version, 1);
      assert.match(unzipped(String(old.json.content))["lieferschein-pruefung/SKILL.md"] ?? "", /Fassung 1\./);
      const file = await app.inject({ method: "GET", url: "/api/skills/lieferschein-pruefung/download/file?version=2", headers: auth });
      assert.equal(file.statusCode, 200);
      assert.match(unzipped(file.rawPayload)["lieferschein-pruefung/SKILL.md"] ?? "", /Fassung 2\./);
      assert.equal((await call(app, "GET", "/api/skills/lieferschein-pruefung/download?version=9")).status, 404);
    } finally {
      rt.agentRegistry = registry;
    }
  }));

test("skills.download: ein ZIP über 10 MB nur über die Download-Adresse", () =>
  withServer(async (rt, app) => {
    // Noise does not shrink: a bundle at its limit packs to a little more than 10 MB
    const skill = Buffer.from(md("notify.log"));
    const noise = randomBytes(10 * 1024 * 1024 - skill.length);
    const saved = await rt.agentRegistry.saveSkill([{ path: "SKILL.md", data: skill }, { path: "assets/rauschen.bin", data: noise }]);
    assert.ok(saved.ok, JSON.stringify(saved));
    const big = await call(app, "GET", "/api/skills/lieferschein-pruefung/download", undefined, "de");
    assert.equal(big.status, 413);
    assert.equal(big.json.code, "too_large");
    assert.match(String(big.json.error), /lade es über \/api\/skills\/lieferschein-pruefung\/download\/file\?version=1 herunter/);
    const whole = await app.inject({ method: "GET", url: "/api/skills/lieferschein-pruefung/download/file?version=1", headers: auth });
    assert.equal(whole.statusCode, 200);
    assert.ok(whole.rawPayload.length > 10 * 1024 * 1024);
    assert.ok(Buffer.from(unzipSync(new Uint8Array(whole.rawPayload))["lieferschein-pruefung/assets/rauschen.bin"]!).equals(noise));
  }));

test("skills.get nennt die Verengung: allowed-tools in den Werkzeugen jedes Agenten, der das Bündel nutzt", () =>
  withServer(async (rt, app) => {
    await call(app, "POST", "/api/skills", { files: { "SKILL.md": md("notify.log") } });
    const unused = await call(app, "GET", "/api/skills/lieferschein-pruefung");
    assert.deepEqual(unused.json.narrowing, { ok: true, agents: [] });
    assert.deepEqual(unused.json.used_by, []);

    await call(app, "POST", "/api/sources", { source: { name: "postfach", kind: "fake" } });
    for (const name of ["lager", "einkauf"]) {
      const res = await call(app, "POST", "/api/agents", {
        agent: { name, description: name, tools: ["notify.log", "mail.forward"], skills: ["lieferschein-pruefung"], triggers: [{ id: "eingang", source: "postfach" }] },
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
    }
    const used = await call(app, "GET", "/api/skills/lieferschein-pruefung");
    assert.deepEqual(used.json.used_by, ["einkauf", "lager"]);
    assert.deepEqual(used.json.narrowing, {
      ok: true,
      agents: [
        { agent: "einkauf", ok: true, missing: [] },
        { agent: "lager", ok: true, missing: [] },
      ],
    });

    // Saving keeps the rule; an agent stored before it (written here past the registry) shows what it lacks
    const { db } = (rt.store as MongoStateStore).connection();
    await db.collection<{ _id: string }>("agents").updateOne({ _id: "lager" }, { $set: { "spec.tools": ["mail.forward"] } });
    const broken = await call(app, "GET", "/api/skills/lieferschein-pruefung");
    assert.deepEqual(broken.json.narrowing, {
      ok: false,
      agents: [
        { agent: "einkauf", ok: true, missing: [] },
        { agent: "lager", ok: false, missing: ["notify.log"] },
      ],
    });
  }));

test("skills.validate prüft wie skills.upload, ohne zu speichern: Prüfungen in Reihenfolge, Version und Änderungen", () =>
  withServer(async (rt, app) => {
    // A new bundle: every check passes, it would be v1, nothing is stored
    const fresh = await call(app, "POST", "/api/skills/validate", { files: { "SKILL.md": md("notify.log"), "scripts/vergleich.py": "print('x')" } });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
    assert.deepEqual(fresh.json, {
      valid: true,
      issues: [],
      checks: [
        { check: "archive", status: "ok" },
        { check: "manifest", status: "ok" },
        { check: "size", status: "ok" },
        { check: "narrowing", status: "ok" },
      ],
      name: "lieferschein-pruefung",
      description: "Prüft Lieferscheine auf Bestellnummer und Menge.",
      allowed_tools: ["notify.log"],
      files: 2,
      size: Buffer.byteLength(md("notify.log")) + 10,
      max_size: 10 * 1024 * 1024,
      narrowing: { ok: true, agents: [] },
      current_version: null,
      changed: true,
      next_version: 1,
    });
    assert.equal(await rt.agentRegistry.getSkill("lieferschein-pruefung"), null, "nichts gespeichert");

    // v1 in use by an agent with notify.log only
    const v1 = { "SKILL.md": md("notify.log"), "scripts/vergleich.py": "print('x')", "assets/alt.txt": "alt" };
    assert.equal((await call(app, "POST", "/api/skills", { files: v1 })).status, 200);
    await call(app, "POST", "/api/sources", { source: { name: "postfach", kind: "fake" } });
    await call(app, "POST", "/api/agents", {
      agent: { name: "lager", description: "Lager", tools: ["notify.log"], skills: ["lieferschein-pruefung"], triggers: [{ id: "eingang", source: "postfach" }] },
    });

    // A version that asks for a tool the agent lacks: the narrowing fails, with the issue the upload gives
    const wider = { "SKILL.md": md("notify.log sandbox.exec", "Vergleiche auch die Preise."), "scripts/vergleich.py": "print('x')", "scripts/neu.py": "pass" };
    const check = await call(app, "POST", "/api/skills/validate", { files: wider, name: "lieferschein-pruefung" }, "de");
    assert.equal(check.status, 200, JSON.stringify(check.json));
    assert.equal(check.json.valid, false);
    assert.deepEqual(check.json.checks, [
      { check: "archive", status: "ok" },
      { check: "manifest", status: "ok" },
      { check: "size", status: "ok" },
      { check: "narrowing", status: "failed" },
    ]);
    assert.deepEqual(check.json.issues, [
      { path: "agents.lager.allowed-tools", code: "widens", message: "Skill „lieferschein-pruefung“ erlaubt \"sandbox.exec\", was Agent „lager“ nicht hat", check: "narrowing" },
    ]);
    assert.deepEqual(check.json.narrowing, { ok: false, agents: [{ agent: "lager", ok: false, missing: ["sandbox.exec"] }] });
    assert.equal(check.json.current_version, 1);
    assert.equal(check.json.changed, true);
    assert.equal(check.json.next_version, 2);
    assert.deepEqual(check.json.changes, {
      added: [{ path: "scripts/neu.py", size: 4 }],
      removed: [{ path: "assets/alt.txt", size: 3 }],
      changed: [{ path: "SKILL.md", size: Buffer.byteLength(wider["SKILL.md"]), before: Buffer.byteLength(v1["SKILL.md"]) }],
      unchanged: 1,
      allowed_tools: { added: ["sandbox.exec"], removed: [] },
    });
    const upload = await call(app, "POST", "/api/skills", { files: wider, name: "lieferschein-pruefung" }, "de");
    assert.equal(upload.status, 400);
    assert.deepEqual(
      upload.json.issues,
      (check.json.issues as Json[]).map(({ check: _check, ...issue }) => issue),
      "das Hochladen sagt dasselbe",
    );
    assert.equal((await rt.agentRegistry.getSkill("lieferschein-pruefung"))?.version, 1);

    // The same content again: valid, no new version
    const same = await call(app, "POST", "/api/skills/validate", { files: v1 });
    assert.equal(same.json.valid, true);
    assert.equal(same.json.changed, false);
    assert.equal(same.json.next_version, 1);
    assert.deepEqual(same.json.changes, { added: [], removed: [], changed: [], unchanged: 3 });
  }));

test("skills.validate: eine gescheiterte Prüfung lässt die folgenden aus, jeder Befund nennt seine Prüfung", () =>
  withServer(async (_rt, app) => {
    const statuses = (json: Json) => Object.fromEntries((json.checks as Array<{ check: string; status: string }>).map((c) => [c.check, c.status]));

    // Not a ZIP: the archive fails, nothing else is reached; an answer, not an error of the call
    const notZip = await call(app, "POST", "/api/skills/validate", { zip: Buffer.from("kein zip").toString("base64") });
    assert.equal(notZip.status, 200, JSON.stringify(notZip.json));
    assert.deepEqual(statuses(notZip.json), { archive: "failed", manifest: "skipped", size: "skipped", narrowing: "skipped" });
    assert.deepEqual((notZip.json.issues as Json[]).map((i) => [i.path, i.check]), [["zip", "archive"]]);
    assert.equal(notZip.json.files, null);
    assert.equal(notZip.json.name, null);
    assert.equal(notZip.json.next_version, null);

    // An unsafe path: the archive fails before size and SKILL.md
    const unsafe = await call(app, "POST", "/api/skills/validate", { files: { "SKILL.md": md("notify.log"), "../x": "x" } });
    assert.deepEqual(statuses(unsafe.json), { archive: "failed", manifest: "skipped", size: "skipped", narrowing: "skipped" });
    assert.deepEqual((unsafe.json.issues as Json[]).map((i) => [i.path, i.check]), [["../x", "archive"]]);
    assert.equal(unsafe.json.files, 2);

    // Too many files: size fails, SKILL.md is there but its frontmatter is not read any more
    const many = Object.fromEntries([["SKILL.md", md("notify.log")], ...Array.from({ length: 500 }, (_, i) => [`references/r${i}.md`, "x"])]);
    const tooMany = await call(app, "POST", "/api/skills/validate", { files: many });
    assert.deepEqual(statuses(tooMany.json), { archive: "ok", manifest: "skipped", size: "failed", narrowing: "skipped" });
    assert.deepEqual((tooMany.json.issues as Json[]).map((i) => [i.path, i.check]), [["", "size"]]);
    assert.equal(tooMany.json.files, 501);

    // No SKILL.md: the manifest fails, and nothing after it counts as passed
    const noSkill = await call(app, "POST", "/api/skills/validate", { files: { "scripts/a.py": "pass" } });
    assert.deepEqual(statuses(noSkill.json), { archive: "ok", manifest: "failed", size: "skipped", narrowing: "skipped" });
    assert.deepEqual((noSkill.json.issues as Json[]).map((i) => [i.path, i.check]), [["SKILL.md", "manifest"]]);

    // The same path twice (./SKILL.md is SKILL.md): the archive fails, every check after it is skipped
    const twice = await call(app, "POST", "/api/skills/validate", { files: { "SKILL.md": md("notify.log"), "./SKILL.md": md("notify.log") } });
    assert.deepEqual(statuses(twice.json), { archive: "failed", manifest: "skipped", size: "skipped", narrowing: "skipped" });
    assert.deepEqual((twice.json.issues as Json[]).map((i) => [i.path, i.check]), [["SKILL.md", "archive"]]);

    // A path longer than 240 characters inside the bundle: the archive fails with its length
    const long = `references/${"x".repeat(240)}.md`;
    const tooLong = await call(app, "POST", "/api/skills/validate", { files: { "SKILL.md": md("notify.log"), [long]: "x" } }, "de");
    assert.deepEqual(statuses(tooLong.json), { archive: "failed", manifest: "skipped", size: "skipped", narrowing: "skipped" });
    assert.deepEqual(tooLong.json.issues, [{ path: long, code: "invalid", message: "254 Zeichen, länger als die 240 Zeichen, die ein Pfad im Bündel haben darf", check: "archive" }]);

    // Meant for another bundle: the name fails, the version is the one of the bundle it was meant for
    await call(app, "POST", "/api/skills", { files: { "SKILL.md": md("notify.log").replace("lieferschein-pruefung", "protokoll") } });
    const other = await call(app, "POST", "/api/skills/validate", { files: { "SKILL.md": md("notify.log") }, name: "protokoll" }, "de");
    assert.deepEqual(statuses(other.json), { archive: "ok", manifest: "failed", size: "skipped", narrowing: "skipped" });
    assert.deepEqual(other.json.issues, [{ path: "SKILL.md.name", code: "invalid", message: "das Bündel heißt „lieferschein-pruefung“, nicht „protokoll“", check: "manifest" }]);
    assert.equal(other.json.name, "protokoll");
    assert.equal(other.json.current_version, 1);
    assert.equal(other.json.changed, null);
    assert.equal(other.json.next_version, 2);
    assert.equal(other.json.changes, undefined);

    // Neither zip nor files is a wrong call, as with the upload
    assert.equal((await call(app, "POST", "/api/skills/validate", {})).status, 400);
  }));

test("skills.validate über MCP: nur lesend, dieselbe Antwort", () =>
  withServer(async (_rt, app) => {
    const client = await mcpClient(app);
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "skills_validate");
      assert.equal(tool?.annotations?.readOnlyHint, true, "ein Client darf prüfen, ohne zu fragen");
      assert.equal(tools.find((t) => t.name === "skills_download")?.annotations?.readOnlyHint, true);
      const res = await client.callTool({ name: "skills_validate", arguments: { files: { "SKILL.md": md("notify.log") } } });
      assert.notEqual(res.isError, true, JSON.stringify(res));
      const answer = res.structuredContent as { valid: boolean; next_version: number };
      assert.equal(answer.valid, true);
      assert.equal(answer.next_version, 1);
      const list = await client.callTool({ name: "skills_list", arguments: {} });
      assert.deepEqual((list.structuredContent as { skills: unknown[] }).skills, [], "nichts gespeichert");
    } finally {
      await client.close();
    }
  }));
