// The artifacts of runs over REST and MCP: runs.artifacts
// lists them with their addresses and gives one file, the download route
// sends it as it is (never as a page of Ergando), and MCP serves them as
// resources ergando://runs/<run>/artifacts/<path>.

import { strict as assert } from "node:assert";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import { artifactUri, parseArtifactUri } from "../core/artifact-links.js";

const auth = { authorization: `Bearer ${TOKEN}` };
const RUN = { runId: "0193-art-1", agent: "protokollant", trigger: "manuell", skill: "protokollant/manuell", itemId: "manual:x:1", messageId: "manual:x:1", subject: "Jour fixe", source: "manuell", mode: "agent" as const };

test("runs.artifacts nennt die Dateien eines Laufs mit Adressen und gibt eine heraus", () =>
  withServer(async (rt, app) => {
    await seedRun(rt.store, RUN);
    await rt.artifacts!.save(RUN.runId, [
      { path: "protokoll.xlsx", content: Buffer.from([0x50, 0x4b, 3, 4, 0, 255]) },
      { path: "anhang/bericht.md", content: Buffer.from("# Bericht\nÄrger: keiner\n") },
    ]);
    const list = await app.inject({ method: "GET", url: `/api/runs/${RUN.runId}/artifacts`, headers: auth });
    assert.equal(list.statusCode, 200, list.body);
    const items = list.json().artifacts as Array<{ path: string; size: number; content_type: string; download: string; resource: string; sha256: string }>;
    assert.deepEqual(items.map((a) => [a.path, a.size, a.content_type]), [
      ["anhang/bericht.md", 25, "text/markdown; charset=utf-8"],
      ["protokoll.xlsx", 6, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ]);
    assert.equal(items[1]!.download, `/api/runs/${RUN.runId}/artifacts/file?path=protokoll.xlsx`);
    assert.equal(items[0]!.resource, `ergando://runs/${RUN.runId}/artifacts/anhang/bericht.md`);
    assert.match(items[0]!.sha256, /^[0-9a-f]{64}$/);
    const text = await app.inject({ method: "GET", url: `/api/runs/${RUN.runId}/artifacts?path=anhang/bericht.md`, headers: auth });
    assert.equal(text.json().encoding, "utf8");
    assert.equal(text.json().content, "# Bericht\nÄrger: keiner\n");
    const bin = await app.inject({ method: "GET", url: `/api/runs/${RUN.runId}/artifacts?path=protokoll.xlsx`, headers: auth });
    assert.equal(bin.json().encoding, "base64");
    assert.deepEqual([...Buffer.from(bin.json().content, "base64")], [0x50, 0x4b, 3, 4, 0, 255]);
    assert.equal((await app.inject({ method: "GET", url: `/api/runs/${RUN.runId}/artifacts?path=fehlt.txt`, headers: auth })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `/api/runs/gibt-es-nicht/artifacts`, headers: auth })).statusCode, 404);
    // A run without artifacts has an empty list
    await seedRun(rt.store, { ...RUN, runId: "0193-art-2", itemId: "manual:x:2" });
    assert.deepEqual((await app.inject({ method: "GET", url: "/api/runs/0193-art-2/artifacts", headers: auth })).json().artifacts, []);
  }));

test("Der Download gibt die Datei, wie sie ist, als Anhang und nie als Seite; zu Großes nur dort", () =>
  withServer(async (rt, app) => {
    await seedRun(rt.store, RUN);
    const big = Buffer.alloc(10 * 1024 * 1024 + 1, 0x41);
    await rt.artifacts!.save(RUN.runId, [
      { path: "seite.html", content: Buffer.from("<script>alert(1)</script>") },
      { path: "gross.bin", content: big },
    ]);
    const res = await app.inject({ method: "GET", url: `/api/runs/${RUN.runId}/artifacts/file?path=seite.html`, headers: auth });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "<script>alert(1)</script>");
    assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(res.headers["content-disposition"], "attachment; filename*=UTF-8''seite.html");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["content-security-policy"], "sandbox; default-src 'none'");
    // Only with the bearer, like the API
    assert.equal((await app.inject({ method: "GET", url: `/api/runs/${RUN.runId}/artifacts/file?path=seite.html` })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: `/api/runs/${RUN.runId}/artifacts/file?path=fehlt`, headers: auth })).statusCode, 404);
    // Larger than 10 MB: the operation says where to get it, the download gives it
    const tooLarge = await app.inject({ method: "GET", url: `/api/runs/${RUN.runId}/artifacts?path=gross.bin`, headers: { ...auth, "accept-language": "de" } });
    assert.equal(tooLarge.statusCode, 413);
    assert.match(tooLarge.json().error, /artifacts\/file\?path=gross\.bin/);
    const whole = await app.inject({ method: "GET", url: `/api/runs/${RUN.runId}/artifacts/file?path=gross.bin`, headers: auth });
    assert.equal(whole.rawPayload.length, big.length);
  }));

test("MCP: die Artefakte als Ressourcen ergando://runs/<lauf>/artifacts/<pfad>", () =>
  withServer(async (rt, app) => {
    await seedRun(rt.store, RUN);
    await rt.artifacts!.save(RUN.runId, [
      { path: "anhang/bericht.md", content: Buffer.from("# Bericht\n") },
      { path: "protokoll.xlsx", content: Buffer.from([0x50, 0x4b, 3, 4]) },
    ]);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = new Client({ name: "ergando-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: auth } }));
    try {
      const { resourceTemplates } = await client.listResourceTemplates();
      // The handbook has a template of its own beside the artifacts
      assert.deepEqual(resourceTemplates.map((t) => t.uriTemplate), ["ergando://handbook/{lang}/{chapter}", "ergando://runs/{run}/artifacts/{path}"]);
      const { resources } = await client.listResources();
      // The handbook's chapters come first in the list; the artifacts follow
      assert.deepEqual(resources.map((r) => r.uri).filter((u) => u.startsWith("ergando://runs/")).sort(), [artifactUri(RUN.runId, "anhang/bericht.md"), artifactUri(RUN.runId, "protokoll.xlsx")]);
      const md = await client.readResource({ uri: artifactUri(RUN.runId, "anhang/bericht.md") });
      assert.deepEqual(md.contents, [{ uri: artifactUri(RUN.runId, "anhang/bericht.md"), mimeType: "text/markdown; charset=utf-8", text: "# Bericht\n" }]);
      const xlsx = await client.readResource({ uri: artifactUri(RUN.runId, "protokoll.xlsx") });
      assert.equal((xlsx.contents[0] as { blob?: string }).blob, Buffer.from([0x50, 0x4b, 3, 4]).toString("base64"));
      await assert.rejects(client.readResource({ uri: artifactUri(RUN.runId, "fehlt.md") }), /No such resource/);
      await assert.rejects(client.readResource({ uri: "file:///etc/passwd" }), /No such resource/);
      // The same over the tool
      const listed = await client.callTool({ name: "runs_artifacts", arguments: { id: RUN.runId } });
      const parsed = JSON.parse((listed.content as Array<{ text: string }>)[0]!.text) as { artifacts: unknown[] };
      assert.equal(parsed.artifacts.length, 2);
    } finally {
      await client.close();
    }
  }));

test("Adressen der Artefakte: Pfade mit Leerzeichen und Umlauten gehen hin und zurück", () => {
  const uri = artifactUri("0193-a/b", "Ordner mit Ä/datei #1.md");
  assert.equal(uri, "ergando://runs/0193-a%2Fb/artifacts/Ordner%20mit%20%C3%84/datei%20%231.md");
  assert.deepEqual(parseArtifactUri(uri), { runId: "0193-a/b", path: "Ordner mit Ä/datei #1.md" });
  assert.equal(parseArtifactUri("ergando://runs/x/andere/y"), null);
  assert.equal(parseArtifactUri("ergando://runs/%E0%A4%A/artifacts/x"), null);
});
