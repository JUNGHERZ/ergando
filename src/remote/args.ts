// The command line of the remote CLI: global options, the
// command's words, and an operation's inputs. Path parameters come as words in
// the order of the path, every other input as `--name value`, typed by the
// operation's schema: numbers, flags (`--flag`, `--flag false`), lists and
// documents as JSON (or YAML), `@file` reads a file, `@-` stdin, `@@` starts a
// value with @. Secrets are asked hidden on a terminal; one on the command line
// works but is warned about, because it ends up in the shell history. A file
// that is not UTF-8 text goes as Base64 only where the operation takes that:
// never as a secret, else refused with a hint.

import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { load as loadYaml } from "js-yaml";
import type { CliOperation, CliParam, ParamKind } from "./catalog.js";
import type { InStream, Prompts } from "./io.js";
import { t } from "./i18n/index.js";
import { visible } from "./visible.js";

/** A failure the CLI words itself: its sentence, a hint where to look, and the exit code. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

/** A wrong call: exit code 2. */
export class UsageError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, hint, 2);
  }
}

/** An option the operation does not know (in a cached catalog: perhaps one the server gained since) */
export class UnknownOption extends UsageError {}

export interface Globals {
  url?: string;
  token?: string;
  lang?: string;
  json: boolean;
  yes: boolean;
  help: boolean;
  /** --version or -v before the command: the CLI's own version, without a login or a server */
  version: boolean;
}

/** Options that take a value, wherever they stand (--url and --token before an operation, see parseOpArgs) */
const GLOBAL_VALUE = ["url", "token", "lang"] as const;
const GLOBAL_BOOL = ["json", "yes", "help"] as const;
type GlobalValue = (typeof GLOBAL_VALUE)[number];
type GlobalBool = (typeof GLOBAL_BOOL)[number];

const TRUE = ["true", "1", "yes", "on"];
const FALSE = ["false", "0", "no", "off"];

export function isBoolWord(value: string): boolean {
  const v = value.toLowerCase();
  return TRUE.includes(v) || FALSE.includes(v);
}

function boolOf(value: string, name: string): boolean {
  const v = value.trim().toLowerCase();
  if (TRUE.includes(v)) return true;
  if (FALSE.includes(v)) return false;
  throw new UsageError(t("usage.expects_bool", { name, value }));
}

export interface Flag {
  name: string;
  value?: string;
}

/** `--name`, `--name=value`, `-y`, `-h`; a word, a number such as -5, `-` and `@-` are no flags. */
export function asFlag(token: string): Flag | null {
  if (token.startsWith("--") && token.length > 2) {
    const eq = token.indexOf("=");
    return eq > 2 ? { name: token.slice(2, eq), value: token.slice(eq + 1) } : { name: token.slice(2) };
  }
  if (token === "-y") return { name: "yes" };
  if (token === "-h") return { name: "help" };
  return null;
}

function isGlobalValue(name: string): name is GlobalValue {
  return (GLOBAL_VALUE as readonly string[]).includes(name);
}

function isGlobalBool(name: string): name is GlobalBool {
  return (GLOBAL_BOOL as readonly string[]).includes(name);
}

/** --lang wherever it stands, so even an error about the call comes in the language asked for */
export function scanLang(argv: readonly string[]): string | undefined {
  let lang: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token === "--") break;
    const flag = asFlag(token);
    if (flag?.name === "lang") lang = flag.value ?? argv[i + 1];
  }
  return lang;
}

export function emptyGlobals(): Globals {
  return { json: false, yes: false, help: false, version: false };
}

/** Takes one global option at argv[i]; answers how many tokens it used, 0 if it is none. */
function takeGlobal(globals: Globals, argv: readonly string[], i: number): number {
  const flag = asFlag(argv[i] ?? "");
  if (!flag) return 0;
  if (isGlobalValue(flag.name)) {
    const value = flag.value ?? argv[i + 1];
    if (value === undefined) throw new UsageError(t("usage.needs_value", { name: flag.name }));
    globals[flag.name] = value;
    return flag.value === undefined ? 2 : 1;
  }
  if (isGlobalBool(flag.name)) {
    globals[flag.name] = flag.value === undefined ? true : boolOf(flag.value, flag.name);
    return 1;
  }
  return 0;
}

export interface Head {
  globals: Globals;
  /** The command's first word, if any */
  word?: string;
  /** What follows it */
  rest: string[];
}

/** The global options before the command, its first word and the rest. */
export function parseHead(argv: readonly string[]): Head {
  const globals = emptyGlobals();
  let i = 0;
  while (i < argv.length) {
    const token = argv[i] ?? "";
    if (token === "--") {
      i++;
      break;
    }
    const used = takeGlobal(globals, argv, i);
    if (used > 0) {
      i += used;
      continue;
    }
    // The CLI's version only here, before the command: after it, --version is an operation's own (agents.get)
    if (token === "--version" || token === "-v") {
      globals.version = true;
      i++;
      continue;
    }
    const flag = asFlag(token);
    if (flag) throw new UsageError(t("usage.option_before_command", { name: flag.name }), t("hint.help"));
    break;
  }
  const word = argv[i];
  return { globals, ...(word !== undefined ? { word } : {}), rest: argv.slice(i + 1) };
}

/** The words of a hand-written command; global options may stand anywhere among them. */
export function parsePlain(rest: readonly string[], globals: Globals, command: string): string[] {
  return parseCommand(rest, globals, command, []).words;
}

/**
 * The words of a hand-written command and the options of its own that take a value (`--thread t1` or
 * `--thread=t1`); global options may stand anywhere among them, any other option is refused.
 */
export function parseCommand(rest: readonly string[], globals: Globals, command: string, own: readonly string[]): { words: string[]; options: Record<string, string> } {
  const words: string[] = [];
  const options: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] ?? "";
    if (token === "--") {
      words.push(...rest.slice(i + 1));
      break;
    }
    const used = takeGlobal(globals, rest, i);
    if (used > 0) {
      i += used - 1;
      continue;
    }
    const flag = asFlag(token);
    if (flag && own.includes(flag.name)) {
      const value = flag.value ?? rest[i + 1];
      if (value === undefined || (flag.value === undefined && asFlag(value) !== null)) throw new UsageError(t("usage.needs_value", { name: flag.name }));
      options[flag.name] = value;
      if (flag.value === undefined) i++;
      continue;
    }
    if (flag) throw new UsageError(t("usage.unknown_option", { name: flag.name, command }), t("hint.help_command", { command }));
    words.push(token);
  }
  return { words, options };
}

export interface OpArgs {
  /** Raw values per parameter, in the order given (a list takes several) */
  given: Map<string, string[]>;
  /** Words: the path parameters in order */
  words: string[];
}

/**
 * The inputs of an operation. A flag the operation knows is its own (webhooks.create
 * has --url); --json, --yes, --help and --lang are global anywhere; --url and
 * --token after the operation, when it has no such input, are refused: they choose
 * the server, and the operation was looked up on the one before them.
 */
export function parseOpArgs(op: CliOperation, rest: readonly string[], globals: Globals): OpArgs {
  const given = new Map<string, string[]>();
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] ?? "";
    if (token === "--") {
      words.push(...rest.slice(i + 1));
      break;
    }
    const flag = asFlag(token);
    if (!flag) {
      words.push(token);
      continue;
    }
    const name = flag.name.replace(/-/g, "_");
    const param = op.params.find((p) => p.name === name);
    if (param) {
      let value = flag.value;
      if (param.kind === "boolean") {
        if (value === undefined) {
          const next = rest[i + 1];
          if (next !== undefined && isBoolWord(next)) {
            value = next;
            i++;
          } else value = "true";
        }
      } else if (value === undefined) {
        value = rest[i + 1];
        if (value === undefined) throw new UsageError(t("usage.needs_value", { name: flag.name }), t("hint.help_command", { command: op.name }));
        i++;
      }
      given.set(name, [...(given.get(name) ?? []), value]);
      continue;
    }
    if (flag.name === "url" || flag.name === "token") {
      throw new UsageError(t("usage.connection_first", { name: flag.name, command: op.name }));
    }
    const used = takeGlobal(globals, rest, i);
    if (used > 0) {
      i += used - 1;
      continue;
    }
    throw new UnknownOption(t("usage.unknown_option", { name: flag.name, command: op.name }), t("hint.help_command", { command: op.name }));
  }
  return { given, words };
}

/** Where a value came from: typed in, a file, a folder or stdin */
export type Source =
  | { from: "literal"; text: string }
  | { from: "file" | "stdin"; bytes: Buffer; label: string }
  | { from: "dir"; files: Map<string, Buffer>; label: string };

export interface InputContext {
  cwd: string;
  home: string;
  stdin: InStream;
  /** Both stdin and stdout are a terminal: the CLI may ask */
  interactive: boolean;
  prompts: Prompts;
  warn(line: string): void;
  /** Whether stdin went to a value already in this call (--token @- too); without it, one per buildInput */
  stdinUsed?: { done: boolean };
}

export interface BuiltInput {
  path: Record<string, string>;
  query: Array<[string, string]>;
  body: Record<string, unknown>;
  /** Every input by name (for the confirmation step and tests) */
  values: Record<string, unknown>;
}

/** At most this many files from a folder (a skill bundle holds at most 500) */
const MAX_DIR_FILES = 1_000;

function isText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

async function readStdin(stdin: InStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}

/** The files below a folder, by their path relative to it; hidden files and links stay out. */
async function readDir(root: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  const walk = async (dir: string): Promise<void> => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        if (files.size >= MAX_DIR_FILES) throw new UsageError(t("usage.dir_too_many", { path: root, max: MAX_DIR_FILES }));
        files.set(relative(root, full).split("\\").join("/"), await readFile(full));
      }
    }
  };
  await walk(root);
  return files;
}

/** Where a value comes from: typed in, @file (~ expands), @dir/, @- (stdin, once per call) or @@ for a leading @ */
export async function sourceOf(raw: string, ctx: InputContext, stdinUsed: { done: boolean }, name: string): Promise<Source> {
  if (raw.startsWith("@@")) return { from: "literal", text: raw.slice(1) };
  if (!raw.startsWith("@") || raw === "@") return { from: "literal", text: raw };
  const spec = raw.slice(1);
  if (spec === "-") {
    if (stdinUsed.done) throw new UsageError(t("usage.stdin_twice"));
    stdinUsed.done = true;
    if (ctx.stdin.isTTY) ctx.warn(t("input.reading_stdin", { name }));
    return { from: "stdin", bytes: await readStdin(ctx.stdin), label: "stdin" };
  }
  const path = resolve(ctx.cwd, expandHome(spec, ctx.home));
  try {
    const info = await lstat(path);
    if (info.isDirectory()) return { from: "dir", files: await readDir(path), label: spec };
    return { from: "file", bytes: await readFile(path), label: spec };
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const code = (err as { code?: string }).code;
    throw new UsageError(t("usage.cannot_read", { path: spec, reason: code ?? (err instanceof Error ? err.message : String(err)) }));
  }
}

/** A document: JSON, else YAML (the format of the agent and source files in demo/) */
function parseDocument(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return loadYaml(text);
    } catch (err) {
      throw new UsageError(t("usage.not_document", { path: label, reason: err instanceof Error ? err.message.split("\n")[0] ?? "" : String(err) }));
    }
  }
}

function textOf(source: Exclude<Source, { from: "dir" }>): string {
  return source.from === "literal" ? source.text : source.bytes.toString("utf8");
}

function scalar(kind: ParamKind, text: string, name: string): unknown {
  const value = text.trim();
  if (kind === "integer") {
    if (!/^[+-]?\d+$/.test(value)) throw new UsageError(t("usage.expects_integer", { name, value }));
    return Number(value);
  }
  if (kind === "number") {
    const n = Number(value);
    if (value === "" || !Number.isFinite(n)) throw new UsageError(t("usage.expects_number", { name, value }));
    return n;
  }
  if (kind === "boolean") return boolOf(value, name);
  return text;
}

/** The parameter `encoding` of an operation that names the encoding of its `content` (memory.write) */
function encodingOf(op: CliOperation): CliParam | undefined {
  return op.params.find((p) => p.name === "encoding" && p.in !== "path" && p.enum?.includes("base64") === true);
}

/**
 * A file that is not UTF-8 text for a text parameter: as its Base64 where the
 * parameter takes that (skills upload --zip) or where the operation names the
 * encoding of its content (memory write --content, which then says base64);
 * a secret is text only (a password file in Latin-1 would otherwise go into
 * the vault as its Base64), anything else is refused before the call.
 */
function binaryText(op: CliOperation, param: CliParam, source: { bytes: Buffer; label: string }, name: string, encoded: Map<string, string>): string {
  if (param.secret) throw new UsageError(t("usage.binary_secret", { name, path: source.label }), t("hint.binary_secret"));
  if (param.base64) return source.bytes.toString("base64");
  if (param.name === "content" && encodingOf(op)) {
    encoded.set(param.name, source.label);
    return source.bytes.toString("base64");
  }
  throw new UsageError(t("usage.binary_not_here", { name, path: source.label }), t("hint.binary"));
}

/** One value as the parameter takes it; `encoded` notes a content that went as Base64 for its operation's encoding. */
function coerce(op: CliOperation, param: CliParam, source: Source, name: string, encoded: Map<string, string>): unknown {
  if (source.from === "dir") {
    // A folder: { "<path>": { base64 } } for each file — what skills.upload and agents.run take as files
    if (param.kind !== "object") throw new UsageError(t("usage.dir_not_here", { name, path: source.label }));
    return Object.fromEntries([...source.files].map(([path, bytes]) => [path, { base64: bytes.toString("base64") }]));
  }
  const binary = source.from !== "literal" && !isText(source.bytes);
  switch (param.kind) {
    case "string": {
      if (binary) return binaryText(op, param, source, name, encoded);
      let text = textOf(source);
      // A secret from a file or stdin loses its final line break (echo adds one; a value holds none)
      if (param.secret && source.from !== "literal") text = text.replace(/\r?\n$/, "");
      return text;
    }
    case "integer":
    case "number":
    case "boolean":
      if (binary) throw new UsageError(t("usage.not_document", { path: source.label, reason: "binary" }));
      return scalar(param.kind, textOf(source), name);
    case "array": {
      if (binary) throw new UsageError(t("usage.not_document", { path: source.label, reason: "binary" }));
      const text = textOf(source);
      if (source.from === "literal" && !text.trim().startsWith("[")) {
        // A comma-separated list of words or numbers
        const parts = text.split(",").map((s) => s.trim()).filter((s) => s !== "");
        return parts.map((part) => (param.items === "integer" || param.items === "number" || param.items === "boolean" ? scalar(param.items, part, name) : part));
      }
      const value = parseDocument(text, source.from === "literal" ? `--${name}` : source.label);
      if (!Array.isArray(value)) throw new UsageError(t("usage.expects_list", { name }));
      return value;
    }
    case "object": {
      if (binary) throw new UsageError(t("usage.not_document", { path: source.label, reason: "binary" }));
      const value = parseDocument(textOf(source), source.from === "literal" ? `--${name}` : source.label);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new UsageError(t("usage.expects_object", { name }));
      return value;
    }
  }
}

/** How a parameter is named on the command line: <word> for path parameters, --name otherwise */
export function cliName(param: CliParam): string {
  return param.in === "path" ? `<${param.name}>` : `--${param.name}`;
}

/** The inputs of an operation read, typed and checked: what goes into the path, the query and the body. */
export async function buildInput(op: CliOperation, args: OpArgs, ctx: InputContext): Promise<BuiltInput> {
  const values: Record<string, unknown> = {};
  const stdinUsed = ctx.stdinUsed ?? { done: false };
  /** Contents that went as Base64 because the operation names their encoding: by name, with where they came from */
  const encoded = new Map<string, string>();
  // Words fill the path parameters not given as flags, in the order of the path
  const open = op.params.filter((p) => p.in === "path" && !args.given.has(p.name));
  // No path parameter left, one word, and the operation takes a `name`: the word is that name
  // (`ergando providers test anthropic-direkt`, `ergando vaults create quellen`)
  if (open.length === 0 && args.words.length === 1 && !args.given.has("name") && op.params.some((p) => p.name === "name" && p.in !== "path")) {
    args.given.set("name", [args.words[0]!]);
    args.words = [];
  }
  if (args.words.length > open.length) {
    throw new UsageError(t("usage.too_many", { args: args.words.slice(open.length).join(" ") }), t("hint.help_command", { command: op.name }));
  }
  open.forEach((p, i) => {
    const word = args.words[i];
    if (word !== undefined) args.given.set(p.name, [word]);
  });

  for (const param of op.params) {
    const raw = args.given.get(param.name);
    if (!raw || raw.length === 0) continue;
    if (param.secret && raw.some((r) => !r.startsWith("@") || r.startsWith("@@"))) {
      ctx.warn(t("input.secret_in_argv", { name: param.name }));
    }
    if (param.kind === "array" && raw.length > 1) {
      const parts: unknown[] = [];
      for (const r of raw) {
        const value = coerce(op, param, await sourceOf(r, ctx, stdinUsed, param.name), param.name, encoded);
        parts.push(...(Array.isArray(value) ? value : [value]));
      }
      values[param.name] = parts;
    } else {
      values[param.name] = coerce(op, param, await sourceOf(raw[raw.length - 1] ?? "", ctx, stdinUsed, param.name), param.name, encoded);
    }
  }

  // A content that went as Base64 says so in the operation's encoding; one given otherwise contradicts it
  const encoding = encodingOf(op);
  const label = [...encoded.values()][0];
  if (encoding && label !== undefined) {
    const given = values[encoding.name];
    if (given !== undefined && given !== "base64") {
      throw new UsageError(t("usage.binary_encoding", { path: label, value: String(given) }), t("hint.binary_encoding"));
    }
    values[encoding.name] = "base64";
  }

  // Secrets not given: asked hidden on a terminal
  for (const param of op.params) {
    if (!param.secret || param.name in values || !param.required) continue;
    if (!ctx.interactive) throw new UsageError(t("usage.secret_missing", { name: param.name }));
    // The names come from the server's catalog and go to the terminal by way of the prompt
    const answer = await ctx.prompts.secret(t("input.secret_prompt", { name: visible(param.name), operation: visible(op.name) }));
    if (answer === null || answer === "") throw new UsageError(t("usage.cancelled"));
    values[param.name] = answer;
  }

  const missing = op.params.filter((p) => p.required && !(p.name in values));
  if (missing.length > 0) {
    throw new UsageError(t("usage.missing", { names: missing.map(cliName).join(", ") }), t("hint.help_command", { command: op.name }));
  }

  const built: BuiltInput = { path: {}, query: [], body: {}, values };
  for (const param of op.params) {
    if (!(param.name in values)) continue;
    const value = values[param.name];
    if (param.in === "path") built.path[param.name] = String(value);
    else if (param.in === "query") {
      for (const item of Array.isArray(value) ? value : [value]) {
        built.query.push([param.name, typeof item === "object" && item !== null ? JSON.stringify(item) : String(item)]);
      }
    } else built.body[param.name] = value;
  }
  return built;
}

/** The operation's path with its parameters filled in */
export function fillPath(op: CliOperation, path: Record<string, string>): string {
  return op.path.replace(/\{(\w+)\}/g, (_all, name: string) => encodeURIComponent(path[name] ?? ""));
}
