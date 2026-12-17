// A runner on another host is not the core's equal (it holds no secret of
// Ergando's); one that answers without end (taken over, or broken) must not
// make the core hold whatever it sends. Its answers have a cap per call, a
// command's stream a cap per line and in all, and a line is found without
// reading the whole stream again for each piece.

import { strict as assert } from "node:assert";
import test from "node:test";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { RemoteProvider } from "./remote.js";
import { SandboxLost } from "./types.js";

const MB = 1024 * 1024;

/** Writes `total` bytes of `fill` after `head`, as fast as the reader takes them; resolves with what went out */
function pour(res: ServerResponse, head: string, total: number, fill = 0x61): Promise<number> {
  return new Promise((resolve) => {
    const piece = Buffer.alloc(MB, fill);
    let sent = 0;
    res.on("close", () => resolve(sent));
    res.write(head);
    const more = (): void => {
      while (sent < total) {
        sent += piece.length;
        if (!res.write(piece)) {
          res.once("drain", more);
          return;
        }
      }
      res.end();
      resolve(sent);
    };
    more();
  });
}

test("Die Antwort eines Runners hat eine Grenze im Core (health, list, ein Befehl ohne Zeilenende)", async () => {
  const sent: Record<string, Promise<number>> = {};
  const runner = createHttpServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]!;
    if (path === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      sent.health = pour(res, '{"status":"ok","pad":"', 96 * MB);
    } else if (path === "/v1/sandboxes" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      sent.list = pour(res, '{"sandboxes":[],"pad":"', 96 * MB);
    } else if (path.endsWith("/exec")) {
      req.resume();
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      // One line of output that never ends
      sent.exec = pour(res, '{"o":"stdout","t":"', 48 * MB);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => runner.listen(0, "127.0.0.1", r));
  const provider = new RemoteProvider({ url: `http://127.0.0.1:${(runner.address() as AddressInfo).port}`, token: "t".repeat(40) });
  try {
    const health = await provider.health();
    assert.equal(health.ready, false);
    await assert.rejects(provider.list());
    const exec = await provider.exec("agent-rechner", { command: "true", timeout_ms: 10_000 }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(exec instanceof SandboxLost, `ein Befehl, dessen Antwort abbricht, ist unklar: ${String(exec)}`);
    const took = { health: await sent.health!, list: await sent.list!, exec: await sent.exec! };
    // At most 16 MiB per answer; what the runner wrote beyond that waited in the sockets' buffers when the core hung up
    for (const [what, bytes] of Object.entries(took)) assert.ok(bytes <= 24 * MB, `${what}: der Core las ${bytes / MB} MiB vom Runner, ohne Grenze`);
  } finally {
    runner.closeAllConnections();
    await new Promise<void>((r) => runner.close(() => r()));
  }
});

test("Lange Zeilen unter der Grenze und Zeichen über Stückgrenzen kommen ganz an", async () => {
  // A line of 1 MiB of output, then one with characters of several bytes split across pieces, then the result
  const big = "x".repeat(MB);
  const words = "Grüße, Œuvre, 東京, 🙂 ".repeat(2_000);
  const body = Buffer.from(
    `${JSON.stringify({ o: "stdout", t: big })}\n${JSON.stringify({ o: "stderr", t: words })}\n${JSON.stringify({ result: { exit_code: 0, ended: "exited", stdout: "", stderr: "", stdout_bytes: MB, stderr_bytes: Buffer.byteLength(words), duration_ms: 1 } })}\n`,
  );
  const runner = createHttpServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    // In pieces of 7 bytes at first (a character split in two), then 64 KiB each
    let at = 0;
    const next = (): void => {
      if (at >= body.length) return void res.end();
      const size = at < 4_096 ? 7 : 64 * 1024;
      res.write(body.subarray(at, at + size));
      at += size;
      setImmediate(next);
    };
    next();
  });
  await new Promise<void>((r) => runner.listen(0, "127.0.0.1", r));
  const provider = new RemoteProvider({ url: `http://127.0.0.1:${(runner.address() as AddressInfo).port}`, token: "t".repeat(40) });
  try {
    const out: Record<string, string> = { stdout: "", stderr: "" };
    const res = await provider.exec("agent-rechner", { command: "true", timeout_ms: 10_000, onOutput: (s, t) => (out[s] += t) });
    assert.equal(res.exit_code, 0);
    assert.equal(out.stdout, big);
    assert.equal(out.stderr, words);
  } finally {
    runner.closeAllConnections();
    await new Promise<void>((r) => runner.close(() => r()));
  }
});
