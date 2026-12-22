// The web UI packed for the images (src/scripts/compress-ui.ts) and handed out
// by the server: every file of a state unpacks to exactly its content, the
// browser gets what it asked for, the service worker's state stays the same,
// and nothing outside the fixed files of the interface is ever compressed.
// And docker/Dockerfile packs them and takes the packed files into both images
// that serve the interface.

import { strict as assert } from "node:assert";
import test from "node:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { buildShellManifest } from "../server/sw.js";
import { TOKEN, withServer } from "../testing/server.js";
import { compressUi } from "./compress-ui.js";

const UNPACK = { br: brotliDecompressSync, gzip: gunzipSync } as const;
const EXT = { br: ".br", gzip: ".gz" } as const;

/** The real interface as an image holds it, without its sources; the bundle, which a checkout may not have built, stands in as a large text */
function uiCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "ergando-ui-packed-"));
  for (const file of ["index.html", "boot.js", "ergando.css", "glasskit.min.css", "sw.js"]) cpSync(join("ui", file), join(dir, file));
  cpSync("ui/assets", join(dir, "assets"), { recursive: true });
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "app.js"), readFileSync("ui/src/i18n/de.ts"));
  return dir;
}

async function withPackedUi(fn: (app: FastifyInstance, dir: string) => Promise<void>): Promise<void> {
  const dir = uiCopy();
  try {
    compressUi(dir);
    await withServer((_rt, app) => fn(app, dir), { UI_DIR: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const get = (app: FastifyInstance, url: string, encoding?: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") =>
  app.inject({ method, url, headers: { ...(encoding ? { "accept-encoding": encoding } : {}), ...headers } });

test("Gepackte Oberfläche: Brotli und gzip neben jeder Textdatei, nie neben Bildern, und der Stand des Service Workers bleibt derselbe", () => {
  const dir = uiCopy();
  try {
    const before = buildShellManifest(dir);
    const files = compressUi(dir);
    assert.deepEqual(buildShellManifest(dir), before, "gleiche Version, gleiche Dateiliste, nichts Gepacktes darin");
    assert.deepEqual(
      files.map((f) => `/ui/${f.file}`),
      before.files.filter((url) => /\.(html|js|css|svg)$/.test(url)),
    );
    const app = files.find((f) => f.file === "dist/app.js")!;
    assert.ok(app.packed[".br"]! < app.raw / 3 && app.packed[".gz"]! < app.raw / 2, JSON.stringify(app));
    assert.ok(!existsSync(join(dir, "assets", "icon-512.png.br")) && !existsSync(join(dir, "sw.js.br")), "weder Bilder noch der Worker, den der Server ausfüllt");

    // A file that no longer gains anything loses its packed versions of before
    writeFileSync(join(dir, "boot.js"), "//");
    assert.deepEqual(compressUi(dir).find((f) => f.file === "boot.js")?.packed, {});
    assert.ok(!existsSync(join(dir, "boot.js.br")) && !existsSync(join(dir, "boot.js.gz")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gepackte Oberfläche: der Browser bekommt, was er annimmt, und jede Datei entpackt sich zu genau ihrem Inhalt", () =>
  withPackedUi(async (app, dir) => {
    for (const url of buildShellManifest(dir).files) {
      const path = join(dir, url.replace(/^\/ui\//, ""));
      const raw = readFileSync(path);
      const plain = await get(app, url);
      assert.equal(plain.statusCode, 200, url);
      assert.equal(plain.headers["content-encoding"], undefined, `${url} ohne Accept-Encoding`);
      assert.ok(plain.rawPayload.equals(raw), url);
      assert.match(String(plain.headers.vary), /accept-encoding/i, `${url}: ein Cache dazwischen trennt die Fassungen`);
      for (const encoding of ["br", "gzip"] as const) {
        const res = await get(app, url, encoding);
        const packed = existsSync(path + EXT[encoding]);
        assert.equal(res.statusCode, 200, url);
        assert.equal(res.headers["content-encoding"], packed ? encoding : undefined, `${url} mit ${encoding}`);
        assert.ok((packed ? UNPACK[encoding](res.rawPayload) : res.rawPayload).equals(raw), `${url} entpackt`);
        assert.equal(Number(res.headers["content-length"]), res.rawPayload.length, url);
        assert.equal(res.headers["content-type"], plain.headers["content-type"], url);
        assert.match(String(res.headers.vary), /accept-encoding/i, url);
      }
    }
    // The address of the interface itself is its page
    const page = await get(app, "/ui/", "gzip, deflate, br, zstd");
    assert.equal(page.headers["content-encoding"], "br", "Brotli vor gzip");
    assert.match(String(page.headers["content-type"]), /^text\/html/);
    assert.equal(brotliDecompressSync(page.rawPayload).toString(), readFileSync(join(dir, "index.html"), "utf8"));
    assert.equal((await get(app, "/ui/ergando.css", "br;q=0, gzip")).headers["content-encoding"], "gzip", "ausgeschlossen ist ausgeschlossen");
    assert.equal((await get(app, "/ui/ergando.css", "identity")).headers["content-encoding"], undefined);
  }));

test("Gepackte Oberfläche: unverändert (304) je Fassung, Teilabruf und HEAD passen zur gepackten Datei", () =>
  withPackedUi(async (app, dir) => {
    const url = "/ui/ergando.css";
    const br = await get(app, url, "br");
    const gz = await get(app, url, "gzip");
    const plain = await get(app, url);
    assert.equal(new Set([br.headers.etag, gz.headers.etag, plain.headers.etag]).size, 3, "jede Fassung hat ihr eigenes ETag");
    const same = await get(app, url, "br", { "if-none-match": String(br.headers.etag) });
    assert.equal(same.statusCode, 304);
    assert.equal(same.rawPayload.length, 0);
    assert.match(String(same.headers.vary), /accept-encoding/i);
    assert.equal((await get(app, url, "br", { "if-none-match": String(plain.headers.etag) })).statusCode, 200, "die ungepackte Fassung ist eine andere");

    const packed = readFileSync(join(dir, "ergando.css.br"));
    const part = await get(app, url, "br", { range: "bytes=100-199" });
    assert.equal(part.statusCode, 206);
    assert.equal(part.headers["content-range"], `bytes 100-199/${packed.length}`);
    assert.ok(part.rawPayload.equals(packed.subarray(100, 200)));

    const head = await get(app, url, "br", {}, "HEAD");
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-encoding"], "br");
    assert.equal(Number(head.headers["content-length"]), packed.length);
    assert.equal(head.rawPayload.length, 0);
  }));

test("Gepackte Oberfläche: nie die API, /mcp, OAuth, die CLI, die Seiten hinter Einmal-Links oder der Worker", () =>
  withPackedUi(async (app) => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    for (const url of [
      "/health",
      "/api/openapi.json",
      "/api/agents",
      "/api/gibt-es-nicht",
      "/cli",
      "/cli/install.sh",
      "/approve/unbekannt",
      "/answer/unbekannt",
      "/.well-known/oauth-authorization-server",
      "/oauth/authorize",
      "/ui/sw.js",
      "/ui/manifest.webmanifest",
      "/ui/gibt-es-nicht.js",
    ]) {
      const res = await get(app, url, "gzip, deflate, br", auth);
      assert.equal(res.headers["content-encoding"], undefined, url);
    }
    const mcp = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...auth, "accept-encoding": "gzip, deflate, br", accept: "application/json, text/event-stream", "content-type": "application/json" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    assert.equal(mcp.statusCode, 200, mcp.body.slice(0, 200));
    assert.equal(mcp.headers["content-encoding"], undefined);
  }));

test("Ohne gepackte Dateien, wie in einem Checkout, geht die Oberfläche so hinaus, wie sie ist", () => {
  const dir = uiCopy();
  return withServer(
    async (_rt, app) => {
      for (const url of ["/ui/", "/ui/ergando.css", "/ui/dist/app.js", "/ui/assets/icon-192.png"]) {
        const res = await get(app, url, "gzip, deflate, br");
        assert.equal(res.statusCode, 200, url);
        assert.equal(res.headers["content-encoding"], undefined, url);
        assert.ok(res.rawPayload.equals(readFileSync(join(dir, url === "/ui/" ? "index.html" : url.slice(4)))), url);
      }
      assert.equal((await get(app, "/ui/gibt-es-nicht.js", "br")).statusCode, 404);
    },
    { UI_DIR: dir },
  ).finally(() => rmSync(dir, { recursive: true, force: true }));
});

test("Dockerfile: gepackt wird nach dem Bauen, und beide Images mit Oberfläche nehmen jede Datei samt ihren gepackten Fassungen mit", () => {
  const dockerfile = readFileSync("docker/Dockerfile", "utf8").replace(/\\\n/g, " ");
  const stage = (name: string): string => new RegExp(`^FROM \\S+ AS ${name}$([\\s\\S]*?)(?=^FROM |(?![\\s\\S]))`, "m").exec(dockerfile)?.[1] ?? "";
  const build = stage("build").split("\n").find((line) => line.startsWith("RUN ") && line.includes("npm run ui:build")) ?? "";
  const order = ["npm run ui:build", "npm run build", "node dist/scripts/compress-ui.js ui"].map((step) => build.indexOf(step));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!)), `Reihenfolge ${order.join(", ")}: ${build}`);

  const dir = uiCopy();
  try {
    compressUi(dir);
    const needed = buildShellManifest(dir)
      .files.map((url) => url.replace(/^\/ui\//, ""))
      .flatMap((file) => [file, ...[".br", ".gz"].map((ext) => file + ext).filter((packed) => existsSync(join(dir, packed)))])
      .concat("sw.js");
    assert.ok(needed.includes("dist/app.js.br") && needed.includes("glasskit.min.css.gz"), needed.join(", "));
    for (const image of ["runtime", "all"]) {
      const sources = [...stage(image).matchAll(/^COPY --from=build ((?:\/app\/ui\/\S+ )+)\.\/ui\S*$/gm)].flatMap((m) => m[1]!.trim().split(" "));
      assert.ok(sources.length > 0, `${image}: keine COPY-Zeile für ui/`);
      const taken = (file: string): boolean =>
        sources.some((source) => {
          const pattern = source.replace("/app/ui/", "");
          // A folder goes whole; in a name, * stands for anything but a slash
          if (!pattern.includes(".")) return file.startsWith(`${pattern}/`);
          return new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^$()|[\]{}\\]/g, "\\$&")).join("[^/]*")}$`).test(file);
        });
      assert.deepEqual(needed.filter((file) => !taken(file)), [], `${image}: fehlt im Image`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
