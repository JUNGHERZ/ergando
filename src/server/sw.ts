// The service worker of the user interface (ui/sw.js) serves the interface as
// one closed state per version from its cache. Which files belong to a state
// and what it is called, this route fills in: built from the files themselves
// (a checksum over path and content), never counted up by hand. Every change
// to a file the interface loads makes a new sw.js; the browser loads the new
// state in the background, and the interface offers "Reload"
// (ui/src/sw-update.ts).
//
// The files are looked at on every request (there are a few), and the state is
// built anew only when one of them changed: in the container it is built once,
// locally every rebuild of the interface becomes a new version.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

export interface ShellManifest {
  /** 12 hex characters of the checksum, part of the cache's name */
  version: string;
  /** The addresses the worker loads on install, sorted */
  files: string[];
}

/** What belongs to a state: the page, code, styles and images */
const SHELL_FILE = /\.(?:html|js|css|svg|png|ico|webmanifest|woff2?)$/;
/** What never does: the sources, the worker itself, and pages other than the one page */
const SKIP = [/^src\//, /^sw\.js$/, /^tsconfig/, /(^|\/)\./];

/** Every file under `dir`, as paths relative to it with `/` */
function walk(dir: string, base = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP.some((s) => s.test(`${rel}/`))) out.push(...walk(dir, rel));
    } else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/** The files of the interface that make up a state, by their address under /ui/ */
function shellFiles(uiDir: string): Array<{ url: string; path: string }> {
  return walk(uiDir)
    .filter((rel) => SHELL_FILE.test(rel) && !SKIP.some((s) => s.test(rel)))
    .filter((rel) => !rel.endsWith(".html") || rel === "index.html")
    .map((rel) => ({ url: `/ui/${rel}`, path: join(uiDir, rel) }))
    .sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}

export function buildShellManifest(uiDir: string): ShellManifest {
  const entries = shellFiles(uiDir);
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(`${entry.url}\n`);
    hash.update(readFileSync(entry.path));
    hash.update("\n");
  }
  return { version: hash.digest("hex").slice(0, 12), files: entries.map((e) => e.url) };
}

const VERSION_MARK = /\/\* ergando:version \*\/ '[^']*'/;
const PRECACHE_MARK = /\/\* ergando:precache \*\/ \[\]/;

/** Fills version and file list into the template ui/sw.js. */
export function renderServiceWorker(template: string, manifest: ShellManifest): string {
  if (!VERSION_MARK.test(template) || !PRECACHE_MARK.test(template)) {
    throw new Error("ui/sw.js: die Marken für Version oder Dateiliste fehlen");
  }
  return template
    .replace(VERSION_MARK, `/* ergando:version */ '${manifest.version}'`)
    .replace(PRECACHE_MARK, () => `/* ergando:precache */ ${JSON.stringify(manifest.files, null, 2)}`);
}

/** GET /ui/sw.js: the worker with this state filled in. Without the template there is no worker (404). */
export function registerServiceWorkerRoute(app: FastifyInstance, uiDir: string): void {
  let built: { signature: string; body: string } | null = null;
  // A fixed route wins over the static mount's wildcard under /ui/
  app.get("/ui/sw.js", async (_req, reply) => {
    const template = join(uiDir, "sw.js");
    let signature: string;
    try {
      // Size and time of every file: cheap to look at, and a changed file changes it
      signature = [template, ...shellFiles(uiDir).map((f) => f.path)]
        .map((path) => {
          const st = statSync(path);
          return `${path}:${st.size}:${st.mtimeMs}`;
        })
        .join("|");
    } catch {
      return reply.code(404).send({ error: "not found" });
    }
    if (!built || built.signature !== signature) {
      built = { signature, body: renderServiceWorker(readFileSync(template, "utf8"), buildShellManifest(uiDir)) };
    }
    return reply
      .header("cache-control", "no-cache")
      .header("service-worker-allowed", "/ui/")
      .type("text/javascript; charset=utf-8")
      .send(built.body);
  });
}
