// The policy of what the server answers: the web UI loads everything from Ergando itself and no other page may frame
// it; the same goes for the pages of an approval and of a question, the JSON of the API and the service worker. A route
// with a policy of its own (the OAuth consent, a sandboxed download) keeps it.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";

/** A policy as its directives: name → sources */
function directives(policy: string): Record<string, string[]> {
  return Object.fromEntries(
    policy
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .filter((d) => d[0])
      .map(([name, ...sources]) => [name!, sources]),
  );
}

test("CSP: Skripte, Stile, Schriften und Bilder der Web-UI nur von Ergando selbst, kein Rahmen, keine Basis, keine Plugins", () =>
  withServer(async (_rt, app) => {
    const res = await app.inject({ method: "GET", url: "/ui/" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(directives(String(res.headers["content-security-policy"] ?? "")), {
      "default-src": ["'self'"],
      "script-src": ["'self'"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "data:"],
      "font-src": ["'self'"],
      "object-src": ["'none'"],
      "base-uri": ["'none'"],
      "form-action": ["'self'"],
      "frame-ancestors": ["'none'"],
    });
    assert.equal(res.headers["x-frame-options"], "DENY");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    // The UI's own page asks for nothing from elsewhere, nor do its styles
    const index = readFileSync("ui/index.html", "utf8");
    for (const m of index.matchAll(/\b(?:src|href)="([^"]+)"/g)) assert.match(m[1]!, /^\/ui\//, m[1]);
    for (const css of ["ui/ergando.css", "ui/glasskit.min.css"]) {
      assert.doesNotMatch(readFileSync(css, "utf8"), /url\(\s*["']?(?:https?:)?\/\/|@import\s+(?:url\()?\s*["']?(?:https?:)?\/\//i, css);
    }
  }));

test("CSP: der Service Worker, das Manifest, die API und die Seite einer Freigabe tragen dieselbe Richtlinie, X-Frame-Options und nosniff", () =>
  withServer(async (_rt, app) => {
    const policy = (await app.inject({ method: "GET", url: "/ui/" })).headers["content-security-policy"];
    assert.match(String(policy), /frame-ancestors 'none'/);
    const answers = {
      "/ui/sw.js": await app.inject({ method: "GET", url: "/ui/sw.js" }),
      "/ui/manifest.webmanifest": await app.inject({ method: "GET", url: "/ui/manifest.webmanifest" }),
      "/health": await app.inject({ method: "GET", url: "/health" }),
      "/api/agents": await app.inject({ method: "GET", url: "/api/agents", headers: { authorization: `Bearer ${TOKEN}` } }),
      "/api/agents (ohne Token)": await app.inject({ method: "GET", url: "/api/agents" }),
      "/approve/…": await app.inject({ method: "GET", url: `/approve/${"x".repeat(43)}`, headers: { "accept-language": "en" } }),
    };
    for (const [what, res] of Object.entries(answers)) {
      assert.equal(res.headers["content-security-policy"], policy, what);
      assert.equal(res.headers["x-frame-options"], "DENY", what);
      assert.equal(res.headers["x-content-type-options"], "nosniff", what);
    }
    assert.match(String(answers["/ui/sw.js"].headers["content-type"]), /javascript/);
    assert.match(String(answers["/ui/manifest.webmanifest"].headers["content-type"]), /manifest\+json/);
    assert.equal(answers["/api/agents"].statusCode, 200);
    assert.equal(answers["/api/agents (ohne Token)"].statusCode, 401);
    // The approval's page has its styles inline: 'unsafe-inline' for styles keeps them, no script needs it
    assert.match(answers["/approve/…"].body, /<style>/);
    assert.doesNotMatch(answers["/approve/…"].body, /<script\b/);
  }));

test("CSP: eine Route mit eigener Richtlinie behält sie, der Download eines Artefakts bleibt in der Sandbox", () =>
  withServer(async (rt, app) => {
    const run = { runId: "0193-csp-1", agent: "protokollant", trigger: "manuell", skill: "protokollant/manuell", itemId: "manual:csp:1", messageId: "manual:csp:1", subject: "CSP", source: "manuell", mode: "agent" as const };
    await seedRun(rt.store, run);
    await rt.artifacts!.save(run.runId, [{ path: "seite.html", content: Buffer.from("<script>alert(1)</script>") }]);
    const res = await app.inject({ method: "GET", url: `/api/runs/${run.runId}/artifacts/file?path=seite.html`, headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-security-policy"], "sandbox; default-src 'none'");
    assert.equal(res.headers["x-frame-options"], "DENY");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
  }));
