// The lines of the installation's SMTP receiver and egress proxy go to the
// tenants they concern: a line about a mail to the tenants it was for, each
// with its own sources, a line about a run to the run's tenant, and a line
// that names no tenant only to the process log. In the default tenant's log,
// a mail for another tenant's source (its source, size and sender check) and
// the blocked hosts of another tenant's runs would show in the default
// tenant's live stream, which every client token of that tenant reads.

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MongoClient } from "mongodb";
import { loadConfig } from "../core/config.js";
import { buildServer } from "../server/app.js";
import { mongoTestUri, uniqueDbName } from "../testing/mongo.js";
import { TOKEN } from "../testing/server.js";
import { ADMIN } from "../testing/tenants.js";
import { Host } from "./host.js";
import type { Runtime } from "./runtime.js";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** A plain SMTP dialogue: each line after the server's last answer */
function smtp(port: number, lines: string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1");
    let buf = "";
    const out: string[] = [];
    let i = 0;
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => {
      buf += d;
      while (buf.includes("\r\n")) {
        const at = buf.indexOf("\r\n");
        const line = buf.slice(0, at);
        buf = buf.slice(at + 2);
        out.push(line);
        if (/^\d{3} /.test(line)) {
          if (i < lines.length) sock.write(`${lines[i++]}\r\n`);
          else sock.end();
        }
      }
    });
    sock.on("close", () => resolve(out));
    sock.on("error", reject);
  });
}

/** No DNS from the test: every lookup of the sender check finds nothing */
const NO_DNS = {
  perCheck: () => ({
    resolve: () => Promise.reject(Object.assign(new Error("queryTxt ENOTFOUND"), { code: "ENOTFOUND" })),
    cancel: () => undefined,
  }),
};

function noDns(rt: Runtime): void {
  const inbound = rt.inbound as unknown as { opts: { resolver: unknown } } | undefined;
  if (inbound) inbound.opts.resolver = NO_DNS;
}

/** The log lines a runtime's bus carries (its /api/stream and live feed) */
function lines(rt: Runtime): { seen: string[]; off: () => void } {
  const seen: string[] = [];
  const off = rt.bus.subscribe((e) => {
    if (e.type === "log") seen.push(String((e.data as { line: string }).line));
  });
  return { seen, off };
}

test("Mandanten: SMTP-Eingang und Egress-Proxy schreiben in den Live-Strom des betroffenen Mandanten, nicht in den des Standardmandanten", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rev26-logs-"));
  const uri = await mongoTestUri();
  const dbName = uniqueDbName();
  const port = await freePort();
  const config = loadConfig({
    MODE: "fake",
    DATA_DIR: dir,
    API_TOKEN: TOKEN,
    ERGANDO_ADMIN_TOKEN: ADMIN,
    MONGO_URI: uri,
    MONGO_DB: dbName,
    FAKE_SEED_ON_START: "false",
    ERGANDO_INBOUND_SMTP_PORT: String(port),
    ERGANDO_INBOUND_SMTP_HOST: "127.0.0.1",
    ERGANDO_INBOUND_DOMAIN: "mail.example.org",
    ERGANDO_INBOUND_HOSTNAME: "mx.example.org",
  });
  const processLog: string[] = [];
  const host = await Host.open(config, (l) => processLog.push(l), { daemon: true, noRefresh: true, sandboxes: { provider: null, reason: null } });
  const app = await buildServer(host);
  try {
    const call = async (token: string, method: "POST", url: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: body as Record<string, unknown> });
      return { status: res.statusCode, json: res.json() as Record<string, unknown> };
    };
    const made = await call(ADMIN, "POST", "/api/tenants", { id: "alpha", name: "Alpha" });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const src = await call(String(made.json["start_token"]), "POST", "/api/sources", { source: { name: "geheim-eingang", kind: "smtp" } });
    assert.equal(src.status, 200, JSON.stringify(src.json));
    const alpha = await host.runtime("alpha");
    assert.ok(!("refused" in alpha));
    await alpha.triggers.refresh();
    noDns(alpha);
    noDns(host.main);

    const main = lines(host.main);
    const mine = lines(alpha);
    await host.installation.receiver!.start();
    const reply = await smtp(port, [
      "EHLO sender.example",
      "MAIL FROM:<cfo@kunde-von-alpha.example>",
      "RCPT TO:<geheim-eingang@alpha.mail.example.org>",
      "DATA",
      "From: cfo@kunde-von-alpha.example\r\nTo: geheim-eingang@alpha.mail.example.org\r\nSubject: Vertraulich\r\nMessage-ID: <m1@kunde-von-alpha.example>\r\n\r\nGeheim\r\n.",
      "QUIT",
    ]);
    assert.ok(reply.some((l) => l.startsWith("250 OK queued")), reply.join(" | "));

    // The egress proxy's lines: one about a run of alpha, one about a run of the default tenant, the rest without a tenant
    const rights = () => ({ network: "allowlist" as const, allow_hosts: [], vaults: [] });
    alpha.egress!.run("lauf-alpha", rights);
    host.main.egress!.run("lauf-default", rights);
    const proxyLog = (host.installation.egress!.proxy as unknown as { log: (line: string) => void }).log;
    proxyLog("[egress] Lauf lauf-alpha: blockiert GET geheim.alpha.example (nicht erlaubt)");
    proxyLog("[egress] Lauf lauf-default: blockiert GET evil.example.test (nicht erlaubt)");
    proxyLog("[egress] Lauf lauf-unbekannt: blockiert GET irgendwo.example (nicht erlaubt)");
    proxyLog("[egress] 3 Zugriffe ohne gültiges Lauf-Token abgewiesen (407)");
    main.off();
    mine.off();

    // Nothing of alpha's mail or run on the default tenant's bus, and no line that names no tenant
    const onMain = main.seen.join("\n");
    for (const word of ["alpha", "geheim", "kunde-von-alpha", "SMTP-Eingang hört", "lauf-unbekannt", "407"]) assert.equal(onMain.includes(word), false, `${word} in ${onMain}`);
    assert.ok(main.seen.some((l) => l.includes("lauf-default") && l.includes("evil.example.test")), onMain);
    // alpha reads its mail with its own source's name, and its run's line
    assert.ok(mine.seen.some((l) => l.startsWith("[smtp] Mail angenommen für geheim-eingang:")), mine.seen.join("\n"));
    assert.ok(mine.seen.some((l) => l.includes("lauf-alpha") && l.includes("geheim.alpha.example")));
    assert.equal(mine.seen.some((l) => l.includes("lauf-default") || l.includes("lauf-unbekannt")), false);
    // The process's log has every line, the tenant's own named
    const all = processLog.join("\n");
    assert.match(all, /\[alpha\] \[smtp\] Mail angenommen für geheim-eingang:/);
    assert.match(all, /\[smtp\] SMTP-Eingang hört auf/);
    assert.match(all, /\[egress\] Lauf lauf-unbekannt/);
    assert.match(all, /\[egress\] 3 Zugriffe ohne gültiges Lauf-Token/);
  } finally {
    await app.close();
    await host.close();
    const c = new MongoClient(uri);
    await c.db(dbName).dropDatabase().catch(() => undefined);
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
