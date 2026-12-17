// Skill bundles over the API: upload as a list of files or
// as a ZIP over REST and MCP, read, versions, binding to an agent and the
// two-step delete.

import { strict as assert } from "node:assert";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOKEN, withServer } from "../testing/server.js";

type Json = Record<string, unknown>;

const SKILL_MD = `---
name: lieferschein-pruefung
description: Prüft Lieferscheine auf Bestellnummer und Menge.
allowed-tools: notify.log
---

# Lieferscheine

Vergleiche Bestellnummer und Menge.
`;

async function call(app: FastifyInstance, method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: Json) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${TOKEN}` }, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, json: res.json<Json>() };
}

test("Skill-Bündel über REST: hochladen als Dateien und als ZIP, lesen, Versionen, an einen Agenten binden, löschen", () =>
  withServer(async (_rt, app) => {
    const up = await call(app, "POST", "/api/skills", { files: { "SKILL.md": SKILL_MD, "references/hinweis.md": "Mengen exakt vergleichen." } });
    assert.equal(up.status, 200, JSON.stringify(up.json));
    assert.equal((up.json.skill as Json).version, 1);
    assert.equal(up.json.created, true);

    // Same content again: no new version; as a ZIP with a top folder: a new version only if the content differs
    const same = await call(app, "POST", "/api/skills", { files: { "SKILL.md": SKILL_MD, "references/hinweis.md": "Mengen exakt vergleichen." } });
    assert.equal(same.json.changed, false);
    const zip = Buffer.from(
      zipSync({ "paket/SKILL.md": strToU8(SKILL_MD), "paket/scripts/vergleich.py": strToU8("print('x')") }),
    ).toString("base64");
    const zipped = await call(app, "POST", "/api/skills", { zip, name: "lieferschein-pruefung" });
    assert.equal(zipped.status, 200, JSON.stringify(zipped.json));
    assert.equal((zipped.json.skill as Json).version, 2);

    const both = await call(app, "POST", "/api/skills", { zip, files: { "SKILL.md": SKILL_MD } });
    assert.equal(both.status, 400, "entweder zip oder files");
    const notZip = await call(app, "POST", "/api/skills", { zip: Buffer.from("kein zip").toString("base64") });
    assert.equal(notZip.status, 400);
    const unsafe = await call(app, "POST", "/api/skills", { files: { "SKILL.md": SKILL_MD, "../x": "x" } });
    assert.equal(unsafe.status, 400);

    const got = await call(app, "GET", "/api/skills/lieferschein-pruefung");
    const skill = got.json.skill as { body: string; files: Array<{ path: string }>; manifest: Json };
    assert.match(skill.body, /^# Lieferscheine/);
    assert.deepEqual(skill.files.map((f) => f.path), ["SKILL.md", "scripts/vergleich.py"]);
    const versions = await call(app, "GET", "/api/skills/lieferschein-pruefung/versions");
    assert.deepEqual((versions.json.versions as Json[]).map((v) => v.version), [2, 1]);

    // Bound to an agent: listed with its user, and deleting is refused while it is used
    await call(app, "POST", "/api/sources", { source: { name: "postfach", kind: "fake" } });
    const agent = await call(app, "POST", "/api/agents", {
      agent: { name: "lager", description: "Lager", tools: ["notify.log"], skills: ["lieferschein-pruefung"], triggers: [{ id: "eingang", source: "postfach" }] },
    });
    assert.equal(agent.status, 200, JSON.stringify(agent.json));
    // The agent row names the bundles it binds under skills, its triggers under triggers
    const row = await call(app, "GET", "/api/agents/lager");
    assert.deepEqual((row.json.agent as Json).skills, ["lieferschein-pruefung"]);
    assert.deepEqual(((row.json.agent as Json).triggers as Json[]).map((t) => t.id), ["eingang"]);
    const list = await call(app, "GET", "/api/skills");
    assert.deepEqual((list.json.skills as Json[])[0]?.used_by, ["lager"]);
    const preview = await call(app, "DELETE", "/api/skills/lieferschein-pruefung");
    assert.equal(preview.json.done, false);
    const refused = await call(app, "DELETE", `/api/skills/lieferschein-pruefung?confirm_token=${encodeURIComponent(String(preview.json.confirm_token))}`);
    assert.equal(refused.status, 409);
    assert.deepEqual(refused.json.used_by, ["lager"]);

    // The trigger view of the current web UI moved to /api/triggers
    const triggers = await call(app, "GET", "/api/triggers");
    assert.deepEqual((triggers.json.skills as Json[]).map((s) => s.name), ["lager/eingang"]);
  }));

test("Skill-Bündel über MCP: hochladen mit files, Fehler mit Feld und Grund", () =>
  withServer(async (_rt, app) => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = new Client({ name: "ergando-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      }),
    );
    try {
      const up = await client.callTool({ name: "skills_upload", arguments: { files: { "SKILL.md": SKILL_MD } } });
      assert.notEqual(up.isError, true, JSON.stringify(up));
      assert.equal(((up.structuredContent as Json).skill as Json).version, 1);

      const legacy = await client.callTool({
        name: "skills_upload",
        arguments: { files: { "SKILL.md": "---\nname: alt\ndescription: x\nagent: buchhaltung\n---\nText" } },
      });
      assert.equal(legacy.isError, true);
      const text = (legacy.content as Array<{ text: string }>)[0]?.text ?? "";
      assert.match(text, /SKILL\.md\.agent/);
      assert.match(text, /skills list/, "der Hinweis sagt, wo das Feld jetzt hingehört");
    } finally {
      await client.close();
    }
  }));

test("Skill-Bündel: skills.file liest eine Datei als Text, ältere Versionen gezielt, Binäres nur mit Größe", () =>
  withServer(async (_rt, app) => {
    const up = await call(app, "POST", "/api/skills", {
      files: { "SKILL.md": SKILL_MD, "scripts/vergleich.py": "print('v1')", "assets/logo.bin": { base64: Buffer.from([0xff, 0xfe, 0x00, 0x81]).toString("base64") } },
    });
    assert.equal(up.status, 200, JSON.stringify(up.json));
    await call(app, "POST", "/api/skills", { files: { "SKILL.md": SKILL_MD, "scripts/vergleich.py": "print('v2')" } });

    const md = await call(app, "GET", "/api/skills/lieferschein-pruefung/file?path=SKILL.md");
    assert.equal(md.status, 200, JSON.stringify(md.json));
    assert.equal(md.json.version, 2);
    assert.match(String(md.json.text), /^---\nname: lieferschein-pruefung/);
    const now = await call(app, "GET", "/api/skills/lieferschein-pruefung/file?path=scripts/vergleich.py");
    assert.equal(now.json.text, "print('v2')");
    const old = await call(app, "GET", "/api/skills/lieferschein-pruefung/file?path=scripts/vergleich.py&version=1");
    assert.equal(old.json.text, "print('v1')");
    const bin = await call(app, "GET", "/api/skills/lieferschein-pruefung/file?path=assets/logo.bin&version=1");
    assert.equal(bin.json.binary, true);
    assert.equal(bin.json.size, 4);
    assert.equal(bin.json.text, undefined);
    assert.equal((await call(app, "GET", "/api/skills/lieferschein-pruefung/file?path=assets/logo.bin")).status, 404, "in v2 nicht mehr da");
    assert.equal((await call(app, "GET", "/api/skills/gibt-es-nicht/file?path=SKILL.md")).status, 404);
  }));
