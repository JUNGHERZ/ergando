// The health of the sandboxes with a Docker that takes connections and never
// answers: it says Docker is unreachable within its bound instead of waiting
// with it, and /health and the agent form with it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { DockerEngine } from "./engine.js";

test("Ein Docker, der Verbindungen annimmt und nie antwortet, hält die Gesundheit der Sandboxen höchstens fünf Sekunden auf", async () => {
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  try {
    const engine = new DockerEngine({ host: `tcp://127.0.0.1:${port}`, log: () => undefined });
    const started = Date.now();
    const health = await engine.health();
    const took = Date.now() - started;
    assert.ok(took < 8_000, `${took} ms`);
    assert.ok(sockets.length > 0, "der Docker sah keine Verbindung");
    assert.equal(health.ready, false);
    assert.equal(health.docker, "unreachable");
    assert.match(health.detail ?? "", /^Docker nicht erreichbar unter tcp:\/\/127\.0\.0\.1:\d+ \(ETIMEDOUT\)$/);
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
  }
});
