// Commands on a runner on another host. When the way to the runner breaks
// after the runner took the command, before its answer's first bytes reached
// the core, the runner may have run it (it flushes its headers, then starts
// the command), so the core calls it unclear (SandboxLost), never "no sandbox
// available". A runner that goes silent (its host off, the network cut) does
// not hold a command for ever: it ends after its own time and a margin, and a
// cancelled one after a short grace for the cancel's result. And a runner's
// health: only the fields the core knows, its texts cut short, a reason nested
// only a few levels deep.

import { strict as assert } from "node:assert";
import test from "node:test";
import { createServer as createHttpServer } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo } from "node:net";
import { runnerNode } from "../testing/runner-node.js";
import { say } from "../i18n/said.js";
import { RemoteProvider } from "./remote.js";
import { SandboxLost, SandboxUnavailable, type SandboxSpec } from "./types.js";

const spec: SandboxSpec = { id: "agent-rechner--net", agent: "rechner", scope: "agent", cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "public", idle_stop_ms: 600_000 };

/** The provider's timings for a test: a margin after a command's own time, a grace after a cancel */
type Timing = { execMarginMs?: number; cancelGraceMs?: number };
const provider = (url: string, token: string, timing: Timing = {}): RemoteProvider => new RemoteProvider({ url, token, timing });

test("Bricht der Weg zum Runner, nachdem er den Befehl nahm, aber bevor seine Antwort ankam, ist der Befehl unklar (SandboxLost)", async () => {
  const node = await runnerNode("heim");
  node.fake.handler = async () => {
    await new Promise((r) => setTimeout(r, 200));
    return { exit_code: 0, stdout: "POST gesendet\n" };
  };
  await node.fake.ensure(spec);
  const runnerPort = Number(new URL(node.url).port);
  // A reverse proxy in front of the runner that goes away (restart, reload) right when the runner starts answering
  const proxy = createNetServer((client) => {
    client.on("error", () => undefined);
    const up = netConnect({ host: "127.0.0.1", port: runnerPort });
    up.on("error", () => undefined);
    client.pipe(up);
    up.once("data", () => {
      client.destroy();
      up.destroy();
    });
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const p = provider(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, node.token);
  try {
    const err = await p.exec(spec.id, { command: "curl -X POST https://api.example.com/pay", timeout_ms: 10_000 }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.equal(node.fake.commands.length, 1, "der Runner nahm den Befehl und führte ihn aus");
    assert.ok(err instanceof SandboxUnavailable, String(err));
    assert.ok(err instanceof SandboxLost, `der Core nennt einen Befehl, der lief, „nicht erreichbar“ statt unklar: ${(err as Error).message}`);
  } finally {
    await new Promise<void>((r) => proxy.close(() => r()));
    await node.app.close();
  }
});

test("Erreicht der Befehl keinen Runner (niemand hört), bleibt es „nicht erreichbar“, nicht unklar", async () => {
  const gone = createNetServer();
  await new Promise<void>((r) => gone.listen(0, "127.0.0.1", r));
  const port = (gone.address() as AddressInfo).port;
  await new Promise<void>((r) => gone.close(() => r()));
  const err = await provider(`http://127.0.0.1:${port}`, "t".repeat(40))
    .exec(spec.id, { command: "true", timeout_ms: 1_000 })
    .then(
      () => null,
      (e: unknown) => e,
    );
  assert.ok(err instanceof SandboxUnavailable, String(err));
  assert.ok(!(err instanceof SandboxLost), `ein Befehl, der nie hinausging, gilt nicht als unklar: ${String(err)}`);
});

/** A runner that took the command (its headers came) and then says nothing more, the cancel included */
async function silentRunner(): Promise<{ url: string; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const server = createHttpServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    if (req.url?.endsWith("/exec")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.flushHeaders();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function outcome(work: Promise<unknown>, ms: number): Promise<{ what: string; after: number }> {
  const began = Date.now();
  const what = await Promise.race([
    work.then(
      () => "ergebnis",
      (e: unknown) => (e instanceof SandboxLost ? "unklar" : `fehler ${String(e)}`),
    ),
    new Promise<string>((r) => setTimeout(() => r("hängt"), ms).unref()),
  ]);
  return { what, after: Date.now() - began };
}

test("Ein Befehl auf einem Runner, der verstummt, endet nach seiner Frist und einem Rand als unklar", async () => {
  const silent = await silentRunner();
  try {
    const p = provider(silent.url, "t".repeat(40), { execMarginMs: 400, cancelGraceMs: 300 });
    const got = await outcome(p.exec(spec.id, { command: "sleep 1", timeout_ms: 300 }), 5_000);
    assert.equal(got.what, "unklar", `5 s nach einem Befehl mit timeout_ms 300 (Rand 400 ms): ${got.what}`);
    assert.ok(got.after >= 600, `nicht vor Frist und Rand: nach ${got.after} ms`);
    // The runner is asked to end it, should it still run there
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(silent.seen.some((s) => s.includes("/cancel")), JSON.stringify(silent.seen));
  } finally {
    await silent.close();
  }
});

test("Ein abgebrochener Befehl auf einem Runner, der verstummt, endet nach einer kurzen Gnadenfrist als unklar", async () => {
  const silent = await silentRunner();
  try {
    const p = provider(silent.url, "t".repeat(40), { execMarginMs: 60_000, cancelGraceMs: 300 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200).unref();
    const got = await outcome(p.exec(spec.id, { command: "sleep 60", timeout_ms: 60_000, signal: ac.signal }), 5_000);
    assert.ok(silent.seen.some((s) => s.includes("/cancel")), "der Abbruch ging als cancel an den Runner");
    assert.equal(got.what, "unklar", `5 s nach dem Abbruch (Gnadenfrist 300 ms) wartet der Core noch: ${got.what}`);
    assert.ok(got.after < 2_000, `nach ${got.after} ms`);
  } finally {
    await silent.close();
  }
});

test("Ein Runner, der nach dem Abbruch das Ergebnis schickt, gibt es innerhalb der Gnadenfrist ab", async () => {
  const node = await runnerNode("heim");
  node.fake.handler = async (_box, opts) => {
    await new Promise<void>((resolve) => {
      if (opts.signal?.aborted) return resolve();
      opts.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return { exit_code: null, ended: "cancelled" as const };
  };
  await node.fake.ensure(spec);
  try {
    const p = provider(node.url, node.token, { execMarginMs: 60_000, cancelGraceMs: 5_000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200).unref();
    const res = await p.exec(spec.id, { command: "sleep 60", timeout_ms: 60_000, signal: ac.signal });
    assert.equal(res.ended, "cancelled");
  } finally {
    await node.app.close();
  }
});

test("Gesundheit: der Core gibt von der Antwort eines Runners nur die Felder weiter, die er kennt, Texte gekürzt und einen Grund höchstens wenige Ebenen tief", async () => {
  // A reason nested 50 000 deep: JSON.parse takes it, saying it (and serialising it) overflows the stack; with the
  // rest well within the 256 KiB the core reads of a health
  const depth = 50_000;
  const deep = `${"[".repeat(depth)}"x"${"]".repeat(depth)}`;
  let status = 200;
  const runner = createHttpServer((req, res) => {
    req.resume();
    if (status !== 200) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { kind: "failed", message: `intern: ${"E".repeat(100_000)}` } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(`{"version":"0.11.9","health":{"ready":true,"docker":"ok","image":"ready","detail":"${"D".repeat(20_000)}","intern":{"pfad":"/var/lib/ergando"},"public":true,"egress":{"state":"off","extra":1,"reason":${deep}}}}`);
  });
  await new Promise<void>((r) => runner.listen(0, "127.0.0.1", r));
  const p = provider(`http://127.0.0.1:${(runner.address() as AddressInfo).port}`, "t".repeat(32));
  try {
    const h = await p.health();
    assert.deepEqual(Object.keys(h).sort(), ["detail", "docker", "egress", "image", "public", "ready", "version"], `Felder des Runners: ${Object.keys(h).join(", ")}`);
    assert.equal(h.ready, true);
    assert.ok((h.detail ?? "").length <= 500, `detail mit ${h.detail?.length} Zeichen`);
    assert.deepEqual(Object.keys(h.egress ?? {}).sort(), ["reason", "state"]);
    assert.doesNotThrow(() => say("en", h.egress!.reason!), "den Grund zu sagen sprengt den Stack");
    assert.doesNotThrow(() => JSON.stringify(h));
    // An error answer: its words cut short as well
    status = 500;
    const down = await p.health();
    assert.equal(down.ready, false);
    assert.ok((down.detail ?? "").length <= 600, `detail mit ${down.detail?.length} Zeichen`);
  } finally {
    await new Promise<void>((r) => runner.close(() => r()));
  }
});
