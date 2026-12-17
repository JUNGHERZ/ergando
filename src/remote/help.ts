// The help of the remote CLI: the hand-written commands, the
// server's operations by area with the first sentence of their description,
// one operation with its parameters, and close matches for a command it does
// not know. The descriptions come from the server and stay English; what the
// server's catalog says shows the characters a terminal acts on as escapes.

import pc from "picocolors";
import { areasOf, operationsOf, type Catalog, type CliOperation, type CliParam } from "./catalog.js";
import { cliName } from "./args.js";
import { t, type MessageKey } from "./i18n/index.js";
import { visible, visibleDeep } from "./visible.js";

export interface Command {
  name: string;
  args?: string;
  key: MessageKey;
  /** Another name for the same command */
  aliases?: readonly string[];
  /**
   * What may follow it: nothing, a number, or any word. A second word that is
   * no number goes to the operation `<name>.<word>` if there is one; a command
   * that takes any word keeps it.
   */
  takes: "none" | "number" | "word" | "own";
  /** Options of its own that take a value, besides the global ones (watch --thread) */
  options?: readonly string[];
}

/** The hand-written commands: one word each; two words that name an operation go to it */
export const COMMANDS: readonly Command[] = [
  { name: "login", args: "[--url <url>] [--token <token>]", key: "cmd.login", takes: "own" },
  { name: "logout", key: "cmd.logout", takes: "own" },
  { name: "help", args: "[<area>[.<verb>] | <command>]", key: "cmd.help", takes: "own" },
  { name: "stats", key: "cmd.stats", takes: "none" },
  { name: "agents", key: "cmd.agents", takes: "none" },
  { name: "sources", key: "cmd.sources", takes: "none" },
  { name: "triggers", key: "cmd.triggers", aliases: ["skills"], takes: "none" },
  { name: "trigger", args: "<agent/trigger>", key: "cmd.trigger", aliases: ["skill"], takes: "word" },
  { name: "escalations", key: "cmd.escalations", takes: "none" },
  { name: "resolve", args: "<id>", key: "cmd.resolve", takes: "word" },
  { name: "events", args: "[n]", key: "cmd.events", takes: "number" },
  { name: "runs", args: "[n]", key: "cmd.runs", takes: "number" },
  { name: "run", args: "[agent]", key: "cmd.run", takes: "word" },
  { name: "watch", args: "[run-id] [--thread <t1>]", key: "cmd.watch", takes: "word", options: ["thread"] },
  { name: "reload", key: "cmd.reload", takes: "none" },
];

/** An operation as the help shows it: its texts visible (they come from the server's catalog) */
function visibleOp(op: CliOperation): CliOperation {
  return {
    ...op,
    name: visible(op.name),
    area: visible(op.area),
    verb: visible(op.verb),
    method: visible(op.method),
    path: visible(op.path),
    effect: visible(op.effect),
    description: visible(op.description),
    params: op.params.map((p) => ({
      ...p,
      name: visible(p.name),
      ...(p.enum ? { enum: p.enum.map(visible) } : {}),
      ...(p.default !== undefined ? { default: visibleDeep(p.default) } : {}),
    })),
  };
}

function visibleCatalog(catalog: Catalog): Catalog {
  return { ...catalog, version: visible(catalog.version), operations: catalog.operations.map(visibleOp) };
}

export function findCommand(word: string): Command | undefined {
  return COMMANDS.find((c) => c.name === word || c.aliases?.includes(word));
}

/** The first sentence of a description: up to a full stop before a space (e.g. and i.e. do not end one). */
export function firstSentence(text: string): string {
  const re = /[.!?](?=\s|$)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const before = text.slice(Math.max(0, m.index - 4), m.index + 1);
    if (/\b(e\.g|i\.e|etc|vs)\.$/.test(before)) continue;
    return text.slice(0, m.index + 1);
  }
  return text;
}

function fit(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, Math.max(1, width - 1))}…`;
}

function wrapText(text: string, width: number, indent = ""): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(indent + line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(indent + line);
  return lines;
}

function typeOf(param: CliParam): string {
  if (param.enum) return param.enum.join("|");
  if (param.kind === "array") return `${t("help.list_of")} ${param.items ?? "string"}`;
  return param.kind;
}

/** How an operation is called: `ergando <area> <verb> <path…> --required <type> [--optional <type>]` */
export function usageLine(op: CliOperation): string {
  return usageParts(op).join(" ");
}

function usageParts(op: CliOperation): string[] {
  const parts = [`ergando ${op.area} ${op.verb}`];
  for (const p of op.params) {
    if (p.name === "confirm_token") continue;
    if (p.in === "path") parts.push(`<${p.name}>`);
    else if (p.kind === "boolean") parts.push(`[--${p.name}]`);
    else parts.push(p.required ? `--${p.name} <${p.kind}>` : `[--${p.name} <${p.kind}>]`);
  }
  return parts;
}

/** Parts on lines of at most `width`, broken only between parts; the lines after the first indented further. */
function wrapParts(parts: string[], width: number, indent: string, more: string): string[] {
  const lines: string[] = [];
  let line = "";
  for (const part of parts) {
    const pad = lines.length === 0 ? indent : more;
    if (line && pad.length + line.length + 1 + part.length > width) {
      lines.push(pad + line);
      line = part;
    } else line = line ? `${line} ${part}` : part;
  }
  if (line) lines.push((lines.length === 0 ? indent : more) + line);
  return lines;
}

/** An operation's name with its path parameters, as the overview lists it */
function verbWithWords(op: CliOperation): string {
  return [op.verb, ...op.params.filter((p) => p.in === "path").map(cliName)].join(" ");
}

function heading(text: string): string {
  return pc.bold(text);
}

function operationLines(ops: readonly CliOperation[], width: number, indent: string, nameWidth = Math.min(30, Math.max(...ops.map((o) => verbWithWords(o).length)))): string[] {
  return ops.map((o) => {
    const name = verbWithWords(o);
    const room = Math.max(20, width - indent.length - nameWidth - 2);
    return `${indent}${name.padEnd(nameWidth)}  ${pc.dim(fit(firstSentence(o.description), room))}`;
  });
}

function globalLines(): string[] {
  const rows: Array<[string, MessageKey]> = [
    ["--json", "help.opt_json"],
    ["--yes, -y", "help.opt_yes"],
    ["--lang de|en", "help.opt_lang"],
    ["--url <url> --token <token>", "help.opt_connection"],
    ["--help, -h", "help.opt_help"],
    ["--version, -v", "help.opt_version"],
  ];
  const w = Math.max(...rows.map(([o]) => o.length));
  return rows.map(([option, key]) => `  ${option.padEnd(w)}  ${t(key)}`);
}

/** `ergando help`: commands, the server's operations by area, options, values and exit codes. */
export function helpOverview(raw: Catalog | null, width: number, url?: string): string[] {
  const catalog = raw ? visibleCatalog(raw) : null;
  const server = url !== undefined ? visible(url) : undefined;
  const out: string[] = [];
  out.push(heading(t("help.title")) + (server ? pc.dim(` · ${server}${catalog ? ` (${catalog.version})` : ""}`) : ""));
  out.push("");
  out.push(heading(t("help.usage")));
  const usage: Array<[string, string]> = [
    ["ergando", t("help.usage_menu")],
    [`ergando <command> [${t("help.arguments")}]`, t("help.usage_command")],
    ["ergando <area> <verb> [<…>] [--name value]", t("help.usage_operation")],
  ];
  const uw = Math.max(...usage.map(([u]) => u.length));
  for (const [u, text] of usage) out.push(`  ${u.padEnd(uw)}  ${pc.dim(text)}`);
  out.push("");
  out.push(heading(t("help.commands")));
  const labels = COMMANDS.map((c) => [c.name, ...(c.args ? [c.args] : [])].join(" "));
  const w = Math.max(...labels.map((l) => l.length));
  COMMANDS.forEach((c, i) => {
    const alias = c.aliases ? ` ${pc.dim(t("help.alias", { names: c.aliases.join(", ") }))}` : "";
    out.push(`  ${(labels[i] ?? "").padEnd(w)}  ${t(c.key)}${alias}`);
  });
  out.push("");
  if (catalog) {
    out.push(heading(t("help.operations", { count: catalog.operations.length })) + (catalog.offline ? pc.dim(` ${t("help.offline")}`) : ""));
    // One column for the names of all areas, so the descriptions line up
    const nameWidth = Math.min(30, Math.max(...catalog.operations.map((o) => verbWithWords(o).length)));
    for (const area of areasOf(catalog)) {
      out.push(`  ${pc.bold(area)}`);
      out.push(...operationLines(operationsOf(catalog, area), width, "    ", nameWidth));
    }
  } else {
    out.push(heading(t("help.operations_none")));
    out.push(`  ${t("help.login_for_operations")}`);
  }
  out.push("");
  out.push(heading(t("help.options")));
  out.push(...globalLines());
  out.push("");
  out.push(heading(t("help.values")));
  out.push(...wrapText(t("help.values_text"), Math.max(40, width - 2), "  "));
  out.push("");
  out.push(heading(t("help.exit_codes")));
  out.push(`  ${t("help.exit_codes_text")}`);
  out.push("");
  out.push(pc.dim(t("help.more")));
  return out;
}

/** `ergando help <area>`: its operations, and the hand-written command of the same name if there is one. */
export function helpArea(raw: Catalog, word: string, width: number): string[] {
  const catalog = visibleCatalog(raw);
  const area = visible(word);
  const out = [heading(t("help.area", { area }))];
  const command = findCommand(word);
  // The word as typed: `skills` is also the old name of `triggers`
  if (command) out.push(`  ergando ${[area, command.args].filter(Boolean).join(" ")}  ${pc.dim(t(command.key))}`);
  out.push(...operationLines(operationsOf(catalog, area), width, "  ").map((line) => line.replace(/^ {2}/, `  ergando ${area} `)));
  out.push("");
  out.push(pc.dim(t("help.more_operation", { example: `${area}.${operationsOf(catalog, area)[0]?.verb ?? "list"}` })));
  return out;
}

/** `ergando help <area>.<verb>`: what it does, how it is called, its parameters. */
export function helpOperation(raw: CliOperation, width: number): string[] {
  const op = visibleOp(raw);
  const out: string[] = [];
  out.push(`${heading(op.name)}  ${pc.dim(`${op.method} ${op.path} · ${op.effect}${op.destructive ? " · destructive" : ""}`)}`);
  out.push("");
  out.push(...wrapText(op.description, Math.max(40, width)));
  out.push("");
  out.push(heading(t("help.usage")));
  out.push(...wrapParts(usageParts(op), Math.max(40, width), "  ", "      "));
  out.push(`  ${pc.dim(t("help.usage_dotted", { name: op.name }))}`);
  const shown = op.params.filter((p) => p.name !== "confirm_token");
  if (shown.length > 0) {
    out.push("");
    out.push(heading(t("help.parameters")));
    const rows = shown.map((p) => [
      p.in === "path" ? `<${p.name}>` : `--${p.name}`,
      typeOf(p) + (p.secret ? ` ${t("help.secret")}` : ""),
      p.required ? t("render.yes") : t("render.no"),
      p.in,
      p.default !== undefined ? JSON.stringify(p.default) : "",
    ]);
    const head = [t("help.col_name"), t("help.col_type"), t("help.col_required"), t("help.col_in"), t("help.col_default")];
    const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
    const line = (cells: string[]): string => `  ${cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] ?? 0))).join("  ")}`.trimEnd();
    out.push(pc.dim(line(head)));
    for (const row of rows) out.push(line(row));
  }
  const notes: string[] = [];
  if (op.params.some((p) => p.name === "confirm_token")) notes.push(t("help.note_confirm"));
  if (op.params.some((p) => p.secret)) notes.push(t("help.note_secret"));
  if (op.params.some((p) => p.kind === "object" || p.kind === "array")) notes.push(t("help.note_documents"));
  if (notes.length > 0) {
    out.push("");
    for (const note of notes) out.push(...wrapText(note, Math.max(40, width - 2), "  "));
  }
  return out;
}

/** `ergando help <command>` for a hand-written command */
export function helpCommand(command: Command): string[] {
  const out = [`${heading(`ergando ${[command.name, command.args].filter(Boolean).join(" ")}`)}`, `  ${t(command.key)}`];
  if (command.aliases) out.push(`  ${pc.dim(t("help.alias", { names: command.aliases.join(", ") }))}`);
  return out;
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = row[j] ?? 0;
      row[j] = Math.min((row[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = temp;
    }
  }
  return row[b.length] ?? 0;
}

/** Up to `max` candidates close to a word: those it begins, then the nearest by edits. */
export function closest(word: string, candidates: readonly string[], max = 3): string[] {
  const w = word.toLowerCase();
  const limit = Math.max(2, Math.floor(w.length / 3));
  return [...new Set(candidates)]
    .map((c) => ({ c, d: distance(w, c.toLowerCase()), starts: w.length >= 2 && c.toLowerCase().startsWith(w) }))
    .filter((x) => x.starts || x.d <= limit)
    .sort((a, b) => (a.starts !== b.starts ? (a.starts ? -1 : 1) : a.d - b.d))
    .slice(0, max)
    .map((x) => x.c);
}
