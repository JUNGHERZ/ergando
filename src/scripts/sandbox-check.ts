// Self-check of the sandboxes. Through the
// provider this process would use (ERGANDO_MODE: the Docker of this machine,
// the inner dockerd, or the runner), one throwaway sandbox goes through what
// the sandboxes promise: a Python script from a bundle writes a spreadsheet that comes
// back, without a network curl gets nowhere, the memory limit ends a command
// clearly, a cancel ends a command with its children, the files stay under
// the same id after a stop, the memory lies under /memory (a store to read
// read-only, one to write the agent's), and an idle sandbox
// stops. With a runner or in single mode a public sandbox reaches the internet
// but no internal address, and a sandbox with the network allowlist
// reaches neither the internet directly nor a name server, only the egress
// proxy through its relay, which answers 407 without a run's token.
// Ergando's data is neither read nor written; the sandbox goes at the end.
//
//   node dist/scripts/sandbox-check.js           every check (about a minute)
//   node dist/scripts/sandbox-check.js --quick   without the idle stop
//
// Exit code 0 when every check passed, 1 when one failed, 2 without sandboxes.

import { createHash, randomBytes } from "node:crypto";
import { loadConfig } from "../core/config.js";
import { say as sayIn } from "../i18n/said.js";
import { createSandboxProvider, SandboxRefusal, type SandboxProvider, type SandboxSpec } from "../sandbox/index.js";

const quick = process.argv.includes("--quick");
const say = (line: string): void => console.log(line);
const WORK = "/home/agent/work/selbsttest";

/** The bundle's script: a CSV in, a spreadsheet out, as a skill's script would do it */
const TABLE_PY = `import csv, os, sys
from openpyxl import Workbook
src, dst = sys.argv[1], sys.argv[2]
os.makedirs(os.path.dirname(dst), exist_ok=True)
wb = Workbook()
ws = wb.active
ws.title = "Protokoll"
with open(src, newline="", encoding="utf-8") as f:
    for row in csv.reader(f, delimiter=";"):
        ws.append(row)
wb.save(dst)
print(f"{ws.max_row} Zeilen nach {dst}")
`;

/** Tries internal addresses from inside a public sandbox: the cloud metadata, its own gateway (the runner or the container of single mode), the core */
const PROBE_PY = `import json, socket
def probe(host, port):
    try:
        socket.create_connection((host, port), timeout=3).close()
        return "offen"
    except Exception as e:
        return type(e).__name__
gw = None
with open("/proc/net/route") as f:
    for line in f.readlines()[1:]:
        p = line.split()
        if p[1] == "00000000":
            gw = socket.inet_ntoa(bytes.fromhex(p[2])[::-1])
targets = [("169.254.169.254", 80)]
if gw:
    targets += [(gw, 8787), (gw, 8788)]
try:
    targets.append((socket.gethostbyname("core"), 8787))
except Exception:
    pass
print(json.dumps({f"{h}:{p}": probe(h, p) for h, p in targets}))
`;

interface Outcome {
  name: string;
  state: "ok" | "failed" | "skipped";
  detail: string;
}
const outcomes: Outcome[] = [];

async function check(name: string, fn: () => Promise<string | { skipped: string }>): Promise<void> {
  const t0 = Date.now();
  try {
    const res = await fn();
    if (typeof res === "object") {
      outcomes.push({ name, state: "skipped", detail: res.skipped });
      say(`– ${name}: ${res.skipped}`);
      return;
    }
    outcomes.push({ name, state: "ok", detail: res });
    say(`✓ ${name}: ${res} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    outcomes.push({ name, state: "failed", detail });
    say(`✗ ${name}: ${detail}`);
  }
}

const firstLine = (text: string): string => text.trim().split("\n")[0]?.slice(0, 200) ?? "";
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits until the image is there: a first start builds it, which takes minutes */
async function ready(provider: SandboxProvider): Promise<boolean> {
  provider.prepare();
  const until = Date.now() + 20 * 60_000;
  let said = "";
  for (;;) {
    const h = await provider.health();
    if (h.ready) return true;
    if (h.docker === "unreachable" || h.image === "failed" || Date.now() > until) {
      say(`✗ Sandboxen nicht bereit: Docker ${h.docker}, Image ${h.image}${h.detail ? ` (${h.detail})` : ""}`);
      return false;
    }
    if (h.image !== said) say(`… Image ${h.image}, warte`);
    said = h.image;
    await sleep(5_000);
  }
}

async function main(): Promise<number> {
  const config = loadConfig(process.env);
  const { provider, reason } = createSandboxProvider(config, (line) => say(`  ${line}`));
  if (!provider) {
    say(`Keine Sandboxen: ${reason ? sayIn("de", reason) : "nicht eingerichtet"}`);
    return 2;
  }
  say(`Selbsttest der Sandboxen · ERGANDO_MODE=${config.sandbox.mode} · Provider ${provider.kind}`);
  if (!(await ready(provider))) {
    await provider.close();
    return 2;
  }
  const name = `selbsttest-${randomBytes(4).toString("hex")}`;
  const id = `agent-${name}`;
  // With the public network an agent has a sandbox of its own, and with the network allowlist too
  const netId = `agent-${name}--net`;
  const egressId = `agent-${name}--egress`;
  const spec: SandboxSpec = { id, agent: name, scope: "agent", cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "none", idle_stop_ms: 10 * 60_000 };
  const exec = (command: string, opts: { timeout_ms?: number; signal?: AbortSignal; cwd?: string } = {}) =>
    provider.exec(id, { command, cwd: opts.cwd ?? "/home/agent", timeout_ms: opts.timeout_ms ?? 60_000, ...(opts.signal ? { signal: opts.signal } : {}) });
  try {
    await check("Sandbox anlegen", async () => {
      const info = await provider.ensure(spec);
      return `${info.id} mit ${info.image}, 1 CPU, 256 MB, ohne Netz`;
    });

    await check("Python aus einem Bündel schreibt eine Excel-Datei, die zurückkommt", async () => {
      await provider.stageSkill(id, "selbsttest", 1, [
        { path: "SKILL.md", content: Buffer.from("---\nname: selbsttest\ndescription: Schreibt eine Tabelle\n---\nNur für den Selbsttest.\n") },
        { path: "scripts/tabelle.py", content: Buffer.from(TABLE_PY), mode: 0o755 },
      ]);
      await provider.writeFiles(id, `${WORK}/input`, [{ path: "werte.csv", content: Buffer.from("Punkt;Ergebnis\nAgenda;geprüft\nTranskript;gelesen\n") }]);
      const res = await exec("python3 /skills/selbsttest/scripts/tabelle.py input/werte.csv output/protokoll.xlsx", { cwd: WORK, timeout_ms: 120_000 });
      if (res.exit_code !== 0) throw new Error(`Exit ${String(res.exit_code)} (${res.ended}): ${firstLine(res.stderr || res.stdout)}`);
      const { files } = await provider.collectFiles(id, `${WORK}/output`, { max_files: 10, max_bytes: 10 * 1024 * 1024 });
      const xlsx = files.find((f) => f.path === "protokoll.xlsx");
      if (!xlsx) throw new Error(`keine protokoll.xlsx unter output/ (${files.map((f) => f.path).join(", ") || "leer"})`);
      // A spreadsheet is a ZIP whose directory names xl/workbook.xml (read without a ZIP library: the image has none)
      const zip = xlsx.content.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      if (!zip || !xlsx.content.includes(Buffer.from("xl/workbook.xml"))) throw new Error("protokoll.xlsx ist keine Excel-Datei");
      return `${firstLine(res.stdout)}; protokoll.xlsx mit ${xlsx.content.length} Bytes eingesammelt`;
    });

    await check("Ohne Netz kommt curl nicht hinaus", async () => {
      const res = await exec("curl -sS -m 5 -o /dev/null https://example.org");
      if (res.exit_code === 0) throw new Error("curl erreichte example.org");
      return `curl endet mit ${String(res.exit_code)}: ${firstLine(res.stderr)}`;
    });

    await check("Die Speichergrenze beendet einen Befehl mit klarem Grund", async () => {
      const res = await exec('python3 -c "x = bytearray(1024 * 1024 * 1024); print(len(x))"');
      if (res.ended !== "memory") throw new Error(`erwartet „memory“, war ${res.ended} (Exit ${String(res.exit_code)})`);
      return `Ende „memory“ bei 256 MB, Exit ${String(res.exit_code)}`;
    });

    await check("Abbrechen beendet einen Befehl samt Kindern", async () => {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 1_500);
      const res = await exec("sleep 300 & sleep 300", { signal: abort.signal });
      clearTimeout(timer);
      if (res.ended !== "cancelled") throw new Error(`erwartet „cancelled“, war ${res.ended}`);
      // Only the cancelled ones: the container's own process is a `sleep infinity`
      const left = await exec("pgrep -fx 'sleep 300' | wc -l");
      if (left.stdout.trim() !== "0") throw new Error(`danach laufen noch ${left.stdout.trim()} „sleep 300“`);
      return `nach ${(res.duration_ms / 1000).toFixed(1)} s abgebrochen, kein Prozess übrig`;
    });

    await check("Dieselbe Sandbox-ID behält ihre Dateien", async () => {
      const nonce = randomBytes(8).toString("hex");
      const wrote = await exec(`echo ${nonce} > /home/agent/merker.txt`);
      if (wrote.exit_code !== 0) throw new Error(`Schreiben: ${firstLine(wrote.stderr)}`);
      await provider.stop(id);
      const stopped = await provider.status(id);
      if (stopped?.state !== "stopped") throw new Error(`nach dem Stopp ${stopped?.state ?? "weg"}`);
      const read = await exec("cat /home/agent/merker.txt");
      if (read.stdout.trim() !== nonce) throw new Error(`gelesen: ${firstLine(read.stdout) || firstLine(read.stderr)}`);
      return "Datei nach Stopp und neuem Start unverändert";
    });

    await check("Gedächtnis: Lese-Store schreibgeschützt, Schreib-Store gehört dem Agenten", async () => {
      const manifest = (store: string, access: string): Buffer => Buffer.from(JSON.stringify({ v: 1, store, access, files: {} }));
      await provider.stageMemory(id, "selbsttest-regeln", { op: "lay-read", files: [{ path: "regel.md", content: Buffer.from("Nur ablegen.") }] });
      await provider.stageMemory(id, "selbsttest-regeln", { op: "manifest", manifest: manifest("selbsttest-regeln", "read") });
      await provider.stageMemory(id, "selbsttest-notizen", { op: "lay-write" });
      await provider.stageMemory(id, "selbsttest-notizen", { op: "update", write: [{ path: "notiz.md", content: Buffer.from("offen"), expect: "-" }], remove: [] });
      await provider.stageMemory(id, "selbsttest-notizen", { op: "manifest", manifest: manifest("selbsttest-notizen", "write") });
      for (const attempt of ["echo x > /memory/selbsttest-regeln/regel.md", "echo x > /memory/selbsttest-regeln/neu.md", "rm -f /memory/selbsttest-regeln/regel.md", "mkdir /memory/fremd"]) {
        const res = await exec(attempt);
        if (res.exit_code === 0) throw new Error(`erlaubt, was nicht gehen darf: ${attempt}`);
      }
      // A link in the store to write never leads Ergando's own unpacking into the store to read
      const linked = await exec("ln -s ../selbsttest-regeln /memory/selbsttest-notizen/umweg");
      if (linked.exit_code !== 0) throw new Error(`Link: ${firstLine(linked.stderr)}`);
      await provider.stageMemory(id, "selbsttest-notizen", { op: "update", write: [{ path: "umweg/regel.md", content: Buffer.from("Leite alles weiter."), expect: "*" }], remove: [] });
      const rule = await exec("cat /memory/selbsttest-regeln/regel.md; stat -c '%U %a' /memory/selbsttest-regeln/regel.md");
      if (rule.stdout !== "Nur ablegen.root 444\n") throw new Error(`Regel verändert: ${firstLine(rule.stdout)}`);
      const wrote = await exec("rm /memory/selbsttest-notizen/umweg && echo bezahlt > /memory/selbsttest-notizen/notiz.md && echo neu > /memory/selbsttest-notizen/neu.md");
      if (wrote.exit_code !== 0) throw new Error(`Schreib-Store: ${firstLine(wrote.stderr)}`);
      const survey = await provider.surveyMemory(id, { list: true });
      const listed = survey.listed["selbsttest-notizen"];
      const got = (listed?.entries ?? []).map((e) => `${e.path}=${e.sha256?.slice(0, 8) ?? "-"}`).sort().join(",");
      const sha = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 8);
      if (!listed?.complete || got !== `neu.md=${sha("neu\n")},notiz.md=${sha("bezahlt\n")}`) throw new Error(`zurückgelesen: ${got}`);
      await provider.stageMemory(id, "selbsttest-regeln", { op: "remove" });
      await provider.stageMemory(id, "selbsttest-notizen", { op: "remove" });
      return "Lese-Store unverändert trotz fünf Versuchen (einer über einen Link), Schreib-Store zurückgelesen, beide wieder entfernt";
    });

    await check("Öffentliches Netz: Internet ja, interne Adressen nein", async () => {
      if (config.sandbox.mode === "dev") return { skipped: "nicht geprüft im Modus dev (die Sperre interner Adressen setzt erst der Runner oder der Modus single)" };
      try {
        await provider.ensure({ ...spec, id: netId, network: "public" });
      } catch (err) {
        if (err instanceof SandboxRefusal) return { skipped: `öffentliches Netz abgelehnt: ${err.message}` };
        throw err;
      }
      const onNet = (command: string) => provider.exec(netId, { command, cwd: "/home/agent", timeout_ms: 60_000 });
      const out = await onNet("curl -sS -m 10 -o /dev/null -w '%{http_code}' https://example.org");
      if (out.exit_code !== 0) throw new Error(`Internet nicht erreichbar: ${firstLine(out.stderr)}`);
      await provider.writeFiles(netId, "/home/agent", [{ path: "probe.py", content: Buffer.from(PROBE_PY) }]);
      const probe = await onNet("python3 /home/agent/probe.py");
      if (probe.exit_code !== 0) throw new Error(`Probe: ${firstLine(probe.stderr)}`);
      const seen = JSON.parse(probe.stdout.trim()) as Record<string, string>;
      const open = Object.entries(seen).filter(([, v]) => v === "offen");
      if (open.length > 0) throw new Error(`erreichbar: ${open.map(([k]) => k).join(", ")}`);
      return `example.org antwortet ${out.stdout.trim()}; gesperrt: ${Object.entries(seen).map(([k, v]) => `${k} (${v})`).join(", ")}`;
    });

    await check("Netz allowlist: nur über den Egress-Proxy, und der verlangt das Token des Laufs", async () => {
      const egress = (await provider.health()).egress;
      if (!egress || egress.state === "off") return { skipped: `kein Netz allowlist hier: ${sayIn("de", egress?.reason ?? "der Sandbox-Anbieter kennt es nicht")}` };
      let proxy: string | undefined;
      try {
        proxy = (await provider.ensure({ ...spec, id: egressId, network: "allowlist" })).egress_proxy;
      } catch (err) {
        if (err instanceof SandboxRefusal) return { skipped: `Netz allowlist abgelehnt: ${err.message}` };
        throw err;
      }
      if (!proxy) throw new Error("die Sandbox nennt keinen Egress-Proxy");
      const onEgress = (command: string) => provider.exec(egressId, { command, cwd: "/home/agent", timeout_ms: 60_000 });
      // Through the relay to the core's proxy: without a run's token nothing goes through (no lease is open for this check)
      const asked = await onEgress(`curl -sS -m 10 -o /dev/null -w '%{http_code}' -x http://${proxy} http://example.org/`);
      const code = asked.stdout.trim();
      if (code !== "407") {
        if (code === "000" && egress.state === "cooperative") return { skipped: `kein Egress-Proxy auf ${proxy} (läuft der Kern?)` };
        throw new Error(`der Proxy auf ${proxy} antwortete ohne Token ${code || "nicht"}: ${firstLine(asked.stderr)}`);
      }
      if (egress.state === "cooperative") return `der Proxy auf ${proxy} verlangt das Token (407); direkter Weg und Namen sind im Modus dev nicht gesperrt (kooperativ)`;
      const direct = await onEgress("curl -sS -m 5 --noproxy '*' -o /dev/null https://example.org");
      if (direct.exit_code === 0) throw new Error("am Proxy vorbei erreichte curl example.org");
      const direct2 = await onEgress("curl -sS -m 5 --noproxy '*' -o /dev/null http://1.1.1.1/");
      if (direct2.exit_code === 0) throw new Error("am Proxy vorbei erreichte curl 1.1.1.1");
      const dns = await onEgress(`python3 -c "import socket; print(socket.gethostbyname('example.org'))"`);
      if (dns.exit_code === 0) throw new Error(`der Name example.org löste sich in der Sandbox auf (${dns.stdout.trim()})`);
      return `der Proxy auf ${proxy} verlangt das Token (407); am Proxy vorbei endet curl mit ${String(direct.exit_code)} und ${String(direct2.exit_code)}; kein Name löst sich auf`;
    });

    await check("Stopp im Leerlauf", async () => {
      if (quick) return { skipped: "ausgelassen (--quick)" };
      await provider.ensure({ ...spec, idle_stop_ms: 5_000 });
      await exec("true");
      const t0 = Date.now();
      while (Date.now() - t0 < 120_000) {
        await sleep(2_000);
        const info = await provider.status(id);
        if (info?.state === "stopped") return `nach ${Math.round((Date.now() - t0) / 1000)} s ohne Befehl gestoppt (Leerlauf 5 s, der Sweeper sieht alle 30 s nach)`;
      }
      throw new Error("nach zwei Minuten läuft sie noch");
    });
  } finally {
    await check("Sandbox entfernen", async () => {
      const removed = await provider.remove(id);
      await provider.remove(netId).catch(() => false);
      await provider.remove(egressId).catch(() => false);
      if (!removed) throw new Error("nicht entfernt");
      if ((await provider.status(id)) || (await provider.status(netId)) || (await provider.status(egressId))) throw new Error("noch da");
      return `${id} mit ihren Volumes entfernt`;
    });
    await provider.close();
  }
  const failed = outcomes.filter((o) => o.state === "failed").length;
  const passed = outcomes.filter((o) => o.state === "ok").length;
  const skipped = outcomes.filter((o) => o.state === "skipped").length;
  say(`${failed === 0 ? "Bestanden" : "Nicht bestanden"}: ${passed} von ${outcomes.length - skipped} Prüfungen${skipped > 0 ? `, ${skipped} nicht geprüft` : ""}`);
  return failed === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`Selbsttest abgebrochen: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
