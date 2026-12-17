// The handbook over REST and MCP: handbook.list, handbook.get and handbook.search in the caller's
// language, and the chapters as MCP resources ergando://handbook/<lang>/<chapter>.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOKEN, withServer } from "../testing/server.js";
import { useHandbookDir } from "../core/handbook.js";

type Json = Record<string, unknown>;
const auth = { authorization: `Bearer ${TOKEN}` };

async function get(app: FastifyInstance, url: string, lang?: string) {
  const res = await app.inject({ method: "GET", url, headers: { ...auth, ...(lang ? { "accept-language": lang } : {}) } });
  return { status: res.statusCode, json: res.json<Json>() };
}

function withHandbook(fn: () => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-handbook-api-"));
  const files: Record<string, string> = {
    "de/runs.md": "# Läufe\n\nWie du Läufe verfolgst und freigibst.\n\n## Wartet auf dich {#waiting}\n\nFreigeben mit `runs_approve`.\n",
    "en/runs.md": "# Runs\n\nHow to follow and approve runs.\n\n## Waiting for you {#waiting}\n\nApprove with `runs_approve`.\n",
    "en/remote-cli.md": "# Remote CLI\n\nErgando on the command line.\n\n## Installing {#install}\n\nOne command.\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  useHandbookDir(dir);
  return fn().finally(() => {
    useHandbookDir();
    rmSync(dir, { recursive: true, force: true });
  });
}

test("handbook.* über REST: Kapitel in der Sprache des Aufrufers, eins nur auf Englisch, ein Kapitel ganz, 404 mit den Kennungen, die Suche", () =>
  withHandbook(() =>
    withServer(async (_rt, app) => {
      const list = await get(app, "/api/handbook", "de-DE,de;q=0.9");
      assert.equal(list.status, 200);
      assert.equal(list.json["lang"], "de");
      const chapters = list.json["chapters"] as Array<{ id: string; lang: string; title: string; summary: string; sections: Array<{ id: string; title: string }> }>;
      assert.deepEqual(chapters.map((c) => [c.id, c.lang, c.title]), [["runs", "de", "Läufe"], ["remote-cli", "en", "Remote CLI"]]);
      assert.deepEqual(chapters[0]!.sections, [{ id: "waiting", title: "Wartet auf dich" }]);
      assert.equal(chapters[0]!.summary, "Wie du Läufe verfolgst und freigibst.");
      assert.equal(((await get(app, "/api/handbook?lang=en", "de")).json["chapters"] as Array<{ title: string }>)[0]!.title, "Runs");

      const one = await get(app, "/api/handbook/runs?lang=en");
      assert.equal(one.status, 200);
      const chapter = one.json["chapter"] as { id: string; lang: string; markdown: string; sections: unknown[] };
      assert.equal(chapter.lang, "en");
      assert.match(chapter.markdown, /^# Runs\n/);
      assert.match(chapter.markdown, /## Waiting for you\n/);

      const missing = await get(app, "/api/handbook/agents", "de");
      assert.equal(missing.status, 404);
      assert.equal(missing.json["code"], "not_found");
      assert.match(String(missing.json["error"]), /Kapitel des Handbuchs/);
      assert.deepEqual(missing.json["chapters"], ["runs", "remote-cli"]);
      assert.equal((await get(app, "/api/handbook/..%2Fsecrets")).status, 400);

      const found = await get(app, "/api/handbook/search?query=freigeben", "de");
      assert.equal(found.status, 200);
      assert.deepEqual((found.json["hits"] as Array<{ chapter: string; section: string }>).map((h) => [h.chapter, h.section]), [["runs", "waiting"]]);
      assert.equal((await get(app, "/api/handbook/search?query=a")).status, 400, "ein Suchwort braucht zwei Zeichen");
    }),
  ));

test("handbook über MCP: die Werkzeuge, die Kapitel als Ressourcen in der Sprache des Aufrufers und die Anleitung", () =>
  withHandbook(() =>
    withServer(async (_rt, app) => {
      await app.listen({ port: 0, host: "127.0.0.1" });
      const address = app.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const client = new Client({ name: "ergando-test", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { ...auth, "accept-language": "de" } } }));
      try {
        assert.match(client.getInstructions() ?? "", /handbook_search/);
        const tools = (await client.listTools()).tools.map((t) => t.name);
        for (const name of ["handbook_list", "handbook_get", "handbook_search"]) assert.ok(tools.includes(name), name);
        const hit = await client.callTool({ name: "handbook_search", arguments: { query: "runs_approve" } });
        assert.deepEqual(((hit.structuredContent as { hits: Array<{ chapter: string; section: string }> }).hits).map((h) => h.section), ["waiting"]);

        const resources = (await client.listResources()).resources;
        const book = resources.filter((r) => r.uri.startsWith("ergando://handbook/"));
        assert.deepEqual(book.map((r) => r.uri), ["ergando://handbook/de/runs", "ergando://handbook/en/remote-cli"]);
        assert.equal(book[0]!.title, "Kapitel des Handbuchs: Läufe");
        assert.equal(book[0]!.mimeType, "text/markdown");
        const read = await client.readResource({ uri: "ergando://handbook/en/runs" });
        assert.match(String((read.contents[0] as { text?: string }).text), /^# Runs\n/);
        await assert.rejects(client.readResource({ uri: "ergando://handbook/de/agents" }));
        const templates = (await client.listResourceTemplates()).resourceTemplates.map((r) => r.uriTemplate);
        assert.ok(templates.includes("ergando://handbook/{lang}/{chapter}"));
      } finally {
        await client.close();
      }
    }),
  ));
