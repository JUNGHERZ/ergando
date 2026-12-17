// Ergando's local CLI: administration on this installation's own database,
// beside the daemon. Everything the API covers goes through the
// remote CLI (`ergando`, see docs/REMOTE-CLI.md); what stays here needs no
// running server: importing documents, the demo data, and starting the roles.
//
//   node dist/cli.js import <file.yaml>   agent, source or provider (alias: apply)
//   node dist/cli.js seed [--demo]        demo mailbox (and demo agents and source)
//   node dist/cli.js core|runner|all      start a role, as node dist/main.js <role>
//   node dist/cli.js help                 the commands, and what replaced the removed ones
//
// Its texts are German, like the daemon's log it stands beside.

// Load .env from the working directory (Node 22 builtin; does not override
// variables that are already set; an error when no .env exists is fine).
try {
  process.loadEnvFile();
} catch {
  // no .env present — ENV then comes from the environment / the container
}

import { readFile } from "node:fs/promises";
import * as yaml from "js-yaml";
import { createRuntime, type Runtime } from "./engine/runtime.js";
import type { RegistryIssue } from "./registry/index.js";
import { DEMO_LANGS, type DemoLang } from "./core/config.js";
import { seedDemoMailbox } from "./scripts/seed-demo-mailbox.js";
import { demoFolder, demoLanguage, seedDemoRegistry, summarizeSeed } from "./scripts/seed-demo-registry.js";

function print(line = ""): void {
  process.stdout.write(line + "\n");
}

/** The roles of main.js */
const ROLES = ["core", "runner", "all"];

/**
 * The commands the API covers since 0.6.3, and the remote CLI's command for
 * each: `help` lists them, and calling one says where it went.
 */
const MOVED: ReadonlyArray<{ names: readonly string[]; usage: string; now: string }> = [
  { names: ["agents"], usage: "agents", now: "ergando agents" },
  { names: ["agents:versions"], usage: "agents:versions <agent>", now: "ergando agents versions <agent>" },
  { names: ["agents:archive"], usage: "agents:archive <agent>", now: "ergando agents delete <agent>" },
  { names: ["agents:run", "skills:run"], usage: "agents:run <agent>", now: "ergando run <agent>" },
  { names: ["agents:retry-failed"], usage: "agents:retry-failed [agent]", now: "ergando runs list --status failed [--agent <agent>], dann ergando runs retry <lauf>" },
  { names: ["sources", "triggers"], usage: "sources", now: "ergando sources" },
  { names: ["providers"], usage: "providers", now: "ergando providers list" },
  { names: ["providers:test"], usage: "providers:test [a] [m]", now: "ergando providers test [--name <a>] [--model <m>]" },
  { names: ["providers:delete"], usage: "providers:delete <a>", now: "ergando providers delete <a>" },
  { names: ["models"], usage: "models [a]", now: "ergando models list [--provider <a>]" },
  { names: ["escalations"], usage: "escalations", now: "ergando escalations" },
  { names: ["escalations:resolve"], usage: "escalations:resolve <id>", now: "ergando resolve <id>" },
  { names: ["events"], usage: "events [n]", now: "ergando events [n]" },
  { names: ["stats"], usage: "stats", now: "ergando stats" },
  { names: ["dev"], usage: "dev", now: "npm run dev (Daemon), dann ergando run" },
];

function help(): void {
  const width = Math.max(...MOVED.map((m) => m.usage.length));
  print(`
Ergando – lokale Verwaltung
===========================
Arbeitet direkt auf der Datenbank dieser Installation (MONGO_URI aus der Umgebung oder .env).

 import <datei.yaml>   Agent, Quelle oder Anbindung (beide mit kind:) anlegen oder aktualisieren (Alias: apply)
 seed                  Demo-Postfach neu befüllen (Fake-Modus)
 seed --demo           dazu Demo-Agenten und -Quelle in die Registry (aus demo/<sprache>/)
 seed --lang en|de     die Demo in dieser Sprache (sonst ERGANDO_DEMO_LANG oder die schon angelegte, sonst en)
 core | runner | all   Eine Rolle starten, wie node dist/main.js <rolle>
 help                  Diese Hilfe

Alles andere geht über die API, am einfachsten mit der Remote-CLI
(ergando help zeigt alle Operationen, docs/REMOTE-CLI.md beschreibt sie):
${MOVED.map((m) => ` ${m.usage.padEnd(width)}  → ${m.now}`).join("\n")}
`);
}

function describeIssues(issues: RegistryIssue[]): string[] {
  return issues.map((i) => `  ⚠️  ${i.path || "(oberste Ebene)"} · ${i.code} · ${i.message}`);
}

/** Saves one document from a YAML (or JSON) file: a provider or a source with `kind:`, an agent otherwise. */
async function importFile(rt: Runtime, file: string): Promise<number> {
  const input = yaml.load(await readFile(file, "utf8"));
  const kind = typeof input === "object" && input !== null && "kind" in input ? String(input.kind) : undefined;
  // kind anthropic | openai: a provider; any other kind: a source; no kind: an agent
  const isProvider = kind === "anthropic" || kind === "openai";
  const isSource = kind !== undefined && !isProvider;
  const result = isProvider
    ? await rt.agentRegistry.saveProvider(input)
    : isSource
      ? await rt.agentRegistry.saveSource(input)
      : await rt.agentRegistry.saveAgent(input, { origin: { via: "cli" } });
  if (!result.ok) {
    print(`✖ ${file} nicht gespeichert:`);
    if ("issues" in result) for (const line of describeIssues(result.issues)) print(line);
    else print(`  ⚠️  zwischenzeitlich geändert (aktuell Version ${result.conflict.current})`);
    return 1;
  }
  const what = isProvider ? `Anbindung "${result.record.name}"` : isSource ? `Quelle "${result.record.name}"` : `Agent "${result.record.name}"`;
  const version = "version" in result.record ? ` v${String(result.record.version)}` : "";
  print(`✔ ${what}${version} ${result.created ? "angelegt" : result.changed ? "aktualisiert" : "unverändert"}`);
  return 0;
}

async function seed(rt: Runtime, demo: boolean, asked: DemoLang | undefined): Promise<number> {
  let code = 0;
  const lang = await demoLanguage(rt.agentRegistry, asked ?? rt.config.demoLang);
  if (demo) {
    const report = await seedDemoRegistry(rt.agentRegistry, demoFolder(rt.config.demoDir, lang));
    print(summarizeSeed(report));
    for (const f of report.failed) print(`⚠️  ${f.file}: ${f.problem}`);
    if (report.failed.length > 0) code = 1;
    await rt.triggers.refresh();
  }
  const n = await seedDemoMailbox(rt, lang);
  print(`Demo-Postfach befüllt (${lang}): ${n} Mails`);
  return code;
}

/** --lang en|de (also --lang=de) of seed: undefined without it, null for anything else */
function seedLang(argv: readonly string[]): DemoLang | undefined | null {
  const at = argv.findIndex((a) => a === "--lang" || a.startsWith("--lang="));
  if (at < 0) return undefined;
  const value = (argv[at]!.startsWith("--lang=") ? argv[at]!.slice("--lang=".length) : (argv[at + 1] ?? "")).trim().toLowerCase();
  return (DEMO_LANGS as readonly string[]).includes(value) ? (value as DemoLang) : null;
}

/** Opens the runtime for one command and closes it again. */
async function withRuntime(fn: (rt: Runtime) => Promise<number>): Promise<number> {
  const rt = await createRuntime();
  try {
    return await fn(rt);
  } finally {
    await rt.close();
  }
}

async function main(): Promise<number> {
  const command = process.argv[2] ?? "help";

  if (command === "help" || command === "--help" || command === "-h") {
    help();
    return 0;
  }

  if (ROLES.includes(command)) {
    // main.js reads the role from process.argv[2], which is this very word; it runs until a signal ends it
    await import("./main.js");
    return 0;
  }

  if (command === "import" || command === "apply") {
    const file = process.argv[3];
    if (!file) {
      print("Nutzung: import <datei.yaml>   (ein Agent; eine Quelle oder Anbindung mit `kind:`)");
      return 2;
    }
    return withRuntime((rt) => importFile(rt, file));
  }

  if (command === "seed") {
    const lang = seedLang(process.argv.slice(3));
    if (lang === null) {
      print("Nutzung: seed [--demo] [--lang en|de]   (die Sprache der Demo: en oder de)");
      return 2;
    }
    return withRuntime((rt) => seed(rt, process.argv.includes("--demo"), lang));
  }

  const moved = MOVED.find((m) => m.names.includes(command));
  if (moved) {
    print(`„${command}“ gibt es in der lokalen CLI nicht mehr; das geht jetzt über die API: ${moved.now}`);
    print("ergando help zeigt alle Operationen der Remote-CLI, `help` die verbliebenen lokalen Befehle.");
    return 2;
  }
  print(`Unbekannter Befehl: ${command} — 'help' zeigt alle Befehle.`);
  return 2;
}

main().then(
  (code) => {
    // The roles set their own exit: a started server keeps the process alive until its signal
    if (!ROLES.includes(process.argv[2] ?? "")) process.exitCode = code;
  },
  (err: unknown) => {
    console.error("FATAL:", err);
    process.exit(1);
  },
);
