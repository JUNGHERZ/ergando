// The remote CLI's one entry: it picks the language, reads the
// call, connects, and runs a hand-written command, an operation of the server's
// catalog, the help or the menu. Every operation runs as `ergando <area>.<verb>`
// or `ergando <area> <verb>`; single-word commands stay, two words that name an
// operation go to it. Answers come rendered for people, or raw with --json.
// Exit codes: 0 done, 1 error (also an answer that says it failed: ok or valid
// false), 2 wrong call, 3 not confirmed (nothing deleted).

import pc from "picocolors";
import { ApiError, ErgandoClient, NetworkError, clearConfig, configFile, isTokenText, loadConfig, normalizeUrl, saveConfig } from "./client.js";
import {
  CliError,
  UnknownOption,
  UsageError,
  asFlag,
  buildInput,
  fillPath,
  parseHead,
  parseOpArgs,
  parseCommand,
  parsePlain,
  scanLang,
  sourceOf,
  emptyGlobals,
  type BuiltInput,
  type InputContext,
} from "./args.js";
import { areasOf, findOperation, loadCatalog, operationsOf, type Catalog, type CliOperation } from "./catalog.js";
import { HANDLERS } from "./commands.js";
import { makeContext, type Ctx } from "./context.js";
import { COMMANDS, closest, findCommand, helpArea, helpCommand, helpOperation, helpOverview, type Command } from "./help.js";
import { pickLocale, setLocale, t } from "./i18n/index.js";
import type { CliIO } from "./io.js";
import { render } from "./render.js";
import { runMenu } from "./menu.js";
import { cliVersion } from "./version.js";
import { visible } from "./visible.js";

/** Operations may take long (a dry run asks the model for each item) */
const OPERATION_TIMEOUT_MS = 5 * 60_000;

/** What the words of a call name. */
export type Route =
  | { kind: "operation"; op: CliOperation; used: 1 | 2 }
  | { kind: "command"; command: Command }
  | { kind: "area"; area: string }
  | { kind: "unknown" };

/**
 * The words of a call against the catalog: `area.verb`, or `area verb` when
 * that names an operation (except after a command that takes any word, such as
 * `run <agent>`, or a number after `runs` and `events`), else a hand-written
 * command, else an area alone.
 */
export function route(first: string, second: string | undefined, catalog: Catalog | null): Route {
  if (first.includes(".")) {
    const op = catalog ? findOperation(catalog, first) : undefined;
    return op ? { kind: "operation", op, used: 1 } : { kind: "unknown" };
  }
  const command = findCommand(first);
  const takesWord = command?.takes === "word" || command?.takes === "own" || (command?.takes === "number" && /^\d+$/.test(second ?? ""));
  if (second !== undefined && catalog && !takesWord) {
    const op = findOperation(catalog, `${first}.${second}`);
    if (op) return { kind: "operation", op, used: 2 };
  }
  if (command) return { kind: "command", command };
  if (catalog && areasOf(catalog).includes(first)) return { kind: "area", area: first };
  return { kind: "unknown" };
}

/** Whether routing these words needs the server's catalog */
function needsCatalog(first: string, second: string | undefined): boolean {
  if (first.includes(".")) return true;
  const command = findCommand(first);
  if (!command) return true;
  if (second === undefined || command.takes === "word" || command.takes === "own") return false;
  return !(command.takes === "number" && /^\d+$/.test(second));
}

function unknownCommand(typed: string, catalog: Catalog | null): UsageError {
  const commands = COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
  const candidates = typed.includes(" ")
    ? [...(catalog?.operations.map((o) => `${o.area} ${o.verb}`) ?? [])]
    : typed.includes(".")
      ? [...(catalog?.operations.map((o) => o.name) ?? [])]
      : [...commands, ...(catalog ? areasOf(catalog) : [])];
  const near = closest(typed, candidates);
  return new UsageError(t("usage.unknown_command", { command: typed }), near.length > 0 ? t("hint.did_you_mean", { list: near.join(", ") }) : t("hint.help"));
}

/**
 * A token as it may be sent: without the spaces and line ends around it, visible
 * ASCII, else refused without showing it (one with a line break or a NUL would
 * stand whole in fetch's error). `from` names where it came from;
 * null: typed in at the prompt. Empty: none.
 */
function checkedToken(raw: string, from: string | null): string {
  const token = raw.trim();
  if (token === "" || isTokenText(token)) return token;
  throw new UsageError(from === null ? t("usage.bad_token_typed") : t("usage.bad_token", { from }), t("hint.bad_token"));
}

/** --token of each call, read once: @- takes stdin only once, and a second connect must not find it empty */
const tokensRead = new WeakMap<Ctx, { raw: string; token: string }>();

/** A value of --token: typed in (with a warning), or from a file (@file, ~ expands) or stdin (@-, which then no input can have) */
async function tokenValue(ctx: Ctx, raw: string): Promise<string> {
  const read = tokensRead.get(ctx);
  if (read?.raw === raw) return read.token;
  const source = await sourceOf(raw, inputContext(ctx), ctx.stdinUsed, "token");
  if (source.from === "dir") throw new UsageError(t("usage.dir_not_here", { name: "token", path: source.label }));
  if (source.from === "literal") ctx.err(pc.yellow(t("input.token_in_argv")));
  const token = checkedToken(source.from === "literal" ? source.text : source.bytes.toString("utf8"), "--token");
  tokensRead.set(ctx, { raw, token });
  return token;
}

/**
 * The server and token of this call. The URL: --url, else ERGANDO_URL, else
 * the login. The token: --token, else ERGANDO_TOKEN (when ERGANDO_URL is unset
 * or names the same server), else the login's when it is for the same server:
 * a token never goes to another server than the one it came with. A token
 * asked for on a terminal holds for this call when the server was named with
 * --url, or when it would replace the login of another server: a one-off --url
 * never replaces the saved login.
 */
async function connect(ctx: Ctx, opts: { login?: boolean } = {}): Promise<ErgandoClient> {
  const g = ctx.globals;
  const env = ctx.io.env;
  const saved = await loadConfig(ctx.dir);
  const envUrl = env.ERGANDO_URL ? normalizeUrl(env.ERGANDO_URL) : undefined;
  const url = g.url ? normalizeUrl(g.url) : (envUrl ?? saved?.url);
  const mayLogin = ctx.interactive && opts.login !== false;
  if (!url) {
    if (mayLogin) return login(ctx, {});
    throw new CliError(t("error.not_logged_in"), t("hint.login"));
  }
  let token = g.token !== undefined ? await tokenValue(ctx, g.token) : undefined;
  if (token === undefined && env.ERGANDO_TOKEN && (!envUrl || envUrl === url)) token = checkedToken(env.ERGANDO_TOKEN, "ERGANDO_TOKEN") || undefined;
  if (token === undefined && saved?.url === url) token = checkedToken(saved.token, configFile(ctx.dir)) || undefined;
  if (!token) {
    if (mayLogin) return login(ctx, { url }, { save: !g.url && !saved });
    throw new CliError(t("error.no_token", { url }), t("hint.login_url", { url }));
  }
  return new ErgandoClient({ url, token });
}

/**
 * Login (like mongosh, Claude Code): checks the token with one call and saves it.
 * `explicit` is `ergando login`; otherwise a command asked for it on a terminal,
 * and with --json its confirmation goes to stderr, out of the command's answer.
 * Without `save` the token holds for this call only and the saved login stays.
 */
async function login(ctx: Ctx, given: { url?: string; token?: string }, opts: { explicit?: boolean; save?: boolean } = {}): Promise<ErgandoClient> {
  const explicit = opts.explicit === true;
  const save = opts.save !== false;
  const say = explicit || !ctx.globals.json ? ctx.out : ctx.err;
  if (ctx.interactive && (!given.url || !given.token)) say(`${pc.bold("Ergando")} ${pc.dim(`— ${t("login.title")}`)}`);
  let url = given.url;
  if (!url) {
    if (!ctx.interactive) throw new UsageError(t("login.needs_url"), t("hint.login"));
    const answer = await ctx.prompts.text(t("login.url"), {
      placeholder: "https://ergando.example.com",
      validate: (v) => (/^https?:\/\//.test(v.trim()) ? undefined : t("login.url_invalid")),
    });
    if (answer === null) throw new CliError(t("login.cancelled"));
    url = answer;
  }
  url = normalizeUrl(url);
  if (!/^https?:\/\//.test(url)) throw new UsageError(t("login.url_invalid"));
  let token = given.token;
  if (!token) {
    if (!ctx.interactive) throw new UsageError(t("login.needs_token"), t("hint.login"));
    const answer = await ctx.prompts.secret(t("login.token"));
    if (answer === null || answer.trim() === "") throw new CliError(t("login.cancelled"));
    token = checkedToken(answer, null);
  }
  const client = new ErgandoClient({ url, token });
  let model = "";
  try {
    model = (await client.stats()).model;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) throw new CliError(t("login.invalid_token"));
    // The admin token works in no tenant: it has no model, only the tenants' operations
    if (err instanceof ApiError && err.status === 403 && err.code === "tenant_only") model = t("login.admin_model");
    else throw new CliError(t("login.failed", { reason: err instanceof Error ? err.message : String(err) }));
  }
  if (!save) {
    say(`${pc.green(`✔ ${t("login.connected")}`)} · ${t("login.once", { model: visible(String(model)), url })}`);
    return client;
  }
  const file = await saveConfig({ url, token }, ctx.dir);
  if (explicit && ctx.globals.json) ctx.json({ ok: true, url, model, config: file });
  else say(`${pc.green(`✔ ${t("login.connected")}`)} · ${t("login.saved", { model: visible(String(model)), file })}`);
  return client;
}

/** The catalog for help and suggestions: from the cache when the server is away, none without a login. */
async function optionalCatalog(ctx: Ctx): Promise<{ catalog: Catalog | null; client: ErgandoClient | null }> {
  try {
    const client = await connect(ctx, { login: false });
    return { catalog: await loadCatalog(client, ctx.dir, { offlineOk: true }), client };
  } catch {
    return { catalog: null, client: null };
  }
}

function operationJson(op: CliOperation): Record<string, unknown> {
  return {
    name: op.name,
    method: op.method,
    path: op.path,
    effect: op.effect,
    ...(op.destructive ? { destructive: true } : {}),
    description: op.description,
    params: op.params.map((p) => ({
      name: p.name,
      in: p.in,
      type: p.kind,
      ...(p.items ? { items: p.items } : {}),
      required: p.required,
      ...(p.enum ? { enum: p.enum } : {}),
      ...(p.default !== undefined ? { default: p.default } : {}),
      ...(p.secret ? { secret: true } : {}),
    })),
  };
}

async function showHelp(ctx: Ctx, words: string[]): Promise<number> {
  const { catalog, client } = await optionalCatalog(ctx);
  const [topic, sub] = words;
  const print = (list: string[]): number => {
    for (const line of list) ctx.out(line);
    return 0;
  };
  if (!topic) {
    if (ctx.globals.json) {
      ctx.json({
        version: catalog?.version ?? null,
        commands: COMMANDS.map((c) => ({ name: c.name, ...(c.args ? { args: c.args } : {}), ...(c.aliases ? { aliases: c.aliases } : {}), description: t(c.key) })),
        operations: catalog?.operations.map(operationJson) ?? [],
      });
      return 0;
    }
    return print(helpOverview(catalog, ctx.width, client?.url));
  }
  const name = sub !== undefined ? `${topic}.${sub}` : topic;
  const op = catalog ? findOperation(catalog, name) : undefined;
  if (op) {
    if (ctx.globals.json) {
      ctx.json(operationJson(op));
      return 0;
    }
    return print(helpOperation(op, ctx.width));
  }
  if (sub === undefined && catalog && areasOf(catalog).includes(topic)) {
    if (ctx.globals.json) {
      ctx.json({ area: topic, operations: operationsOf(catalog, topic).map(operationJson) });
      return 0;
    }
    return print(helpArea(catalog, topic, ctx.width));
  }
  const command = sub === undefined ? findCommand(topic) : undefined;
  if (command) return print(helpCommand(command));
  throw unknownCommand(sub !== undefined ? `${topic} ${sub}` : topic, catalog);
}

/** Shows an answer and answers the exit code it means: 1 when it says it failed (ok or valid false), else 0 */
function show(ctx: Ctx, result: unknown): number {
  if (ctx.globals.json) ctx.json(result);
  else {
    const out = render(result, { width: ctx.width });
    if (out.length === 0) out.push(pc.green(`✔ ${t("result.done")}`));
    for (const line of out) ctx.out(line);
  }
  return failed(result) ? 1 : 0;
}

/**
 * An answer that went through but says it failed: a test with ok false (sources
 * test, providers test, webhooks test), a check with valid false (agents validate,
 * skills validate). A script sees it in the exit code.
 */
function failed(result: unknown): boolean {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return false;
  const answer = result as Record<string, unknown>;
  return answer.ok === false || answer.valid === false;
}

function call(client: ErgandoClient, op: CliOperation, input: BuiltInput): Promise<Record<string, unknown>> {
  const hasBody = Object.keys(input.body).length > 0;
  return client.request(op.method, fillPath(op, input.path), {
    query: input.query,
    ...(hasBody ? { body: input.body } : {}),
    timeoutMs: OPERATION_TIMEOUT_MS,
  });
}

/**
 * Deleting takes two calls: the preview with a confirm_token,
 * then the call with it. On a terminal the CLI shows the preview and asks;
 * --yes confirms without asking; without a terminal and without --yes it shows
 * the preview, deletes nothing and ends with exit code 3.
 */
async function confirmed(ctx: Ctx, client: ErgandoClient, op: CliOperation, input: BuiltInput): Promise<number> {
  const preview = await call(client, op, input);
  if (preview.done !== false || typeof preview.confirm_token !== "string") return show(ctx, preview);
  const token = preview.confirm_token;
  if (!ctx.globals.yes) {
    if (ctx.globals.json && !ctx.interactive) ctx.json(preview);
    else {
      ctx.out(pc.bold(t("confirm.preview", { name: op.name })));
      for (const line of render(preview.preview ?? {}, { width: ctx.width - 2 })) ctx.out(`  ${line}`);
    }
    if (!ctx.interactive) {
      ctx.err(t("confirm.needed", { token: visible(token) }));
      return 3;
    }
    if (!(await ctx.prompts.confirm(t("confirm.question", { name: visible(op.name) })))) {
      ctx.err(t("confirm.declined"));
      return 3;
    }
  }
  const where = op.params.find((p) => p.name === "confirm_token")?.in ?? "query";
  const second: BuiltInput =
    where === "body" ? { ...input, body: { ...input.body, confirm_token: token } } : { ...input, query: [...input.query, ["confirm_token", token]] };
  return show(ctx, await call(client, op, second));
}

function inputContext(ctx: Ctx): InputContext {
  return {
    cwd: ctx.io.cwd,
    home: ctx.io.home,
    stdin: ctx.io.stdin,
    interactive: ctx.interactive,
    prompts: ctx.prompts,
    warn: (line) => ctx.err(pc.yellow(line)),
    // One stdin per call, --token @- included
    stdinUsed: ctx.stdinUsed,
  };
}

/** One operation of the catalog: its inputs read and checked, called, its answer shown. */
async function operation(ctx: Ctx, client: ErgandoClient, catalog: Catalog, op: CliOperation, rest: string[]): Promise<number> {
  let args;
  try {
    args = parseOpArgs(op, rest, ctx.globals);
  } catch (err) {
    // An option the cached catalog does not know may be one the server gained: look once more
    if (!(err instanceof UnknownOption) || !catalog.cached) throw err;
    const fresh = await loadCatalog(client, ctx.dir, { refresh: true });
    const again = findOperation(fresh, op.name);
    if (!again) throw err;
    op = again;
    args = parseOpArgs(op, rest, ctx.globals);
  }
  if (ctx.globals.help) {
    if (ctx.globals.json) ctx.json(operationJson(op));
    else for (const line of helpOperation(op, ctx.width)) ctx.out(line);
    return 0;
  }
  const input = await buildInput(op, args, inputContext(ctx));
  if (op.params.some((p) => p.name === "confirm_token") && !("confirm_token" in input.values)) return confirmed(ctx, client, op, input);
  return show(ctx, await call(client, op, input));
}

async function main(ctx: Ctx): Promise<number> {
  const head = parseHead(ctx.io.argv);
  Object.assign(ctx.globals, head.globals);
  const first = head.word;

  // The CLI's own version, before any login or server
  if (ctx.globals.version) {
    if (ctx.globals.json) ctx.json({ version: cliVersion() });
    else ctx.out(cliVersion());
    return 0;
  }

  if (first === undefined) {
    if (ctx.globals.help || !ctx.interactive) {
      await showHelp(ctx, []);
      return ctx.globals.help ? 0 : 2;
    }
    const client = await connect(ctx);
    await runMenu(client, client.url);
    return 0;
  }
  if (first === "help") return showHelp(ctx, parsePlain(head.rest, ctx.globals, "help"));
  if (first === "login") {
    const words = parsePlain(head.rest, ctx.globals, "login");
    if (words.length > 0) throw new UsageError(t("usage.too_many", { args: words.join(" ") }), t("hint.help_command", { command: "login" }));
    const token = ctx.globals.token !== undefined ? await tokenValue(ctx, ctx.globals.token) : undefined;
    await login(ctx, { ...(ctx.globals.url ? { url: ctx.globals.url } : {}), ...(token ? { token } : {}) }, { explicit: true });
    return 0;
  }
  if (first === "logout") {
    const words = parsePlain(head.rest, ctx.globals, "logout");
    if (words.length > 0) throw new UsageError(t("usage.too_many", { args: words.join(" ") }));
    const file = await clearConfig(ctx.dir);
    if (ctx.globals.json) ctx.json({ ok: true, config: file });
    else ctx.out(pc.dim(t("logout.done", { file })));
    return 0;
  }

  const next = head.rest[0];
  const second = next !== undefined && next !== "--" && asFlag(next) === null ? next : undefined;
  let client: ErgandoClient | null = null;
  let catalog: Catalog | null = null;
  if (needsCatalog(first, second)) {
    try {
      client = await connect(ctx);
    } catch (err) {
      // Not logged in: a word close to a command is a typo, said as one, before asking for a login
      const commands = COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
      if (err instanceof CliError && !findCommand(first) && !first.includes(".") && closest(first, commands).length > 0) throw unknownCommand(first, null);
      throw err;
    }
    catalog = await loadCatalog(client, ctx.dir);
  }
  let found = route(first, second, catalog);
  // Not in a cached catalog: perhaps an operation the server gained since; look once more
  // (an area with a verb it lacks too, as `ergando tokens list`)
  const stale =
    found.kind === "unknown" ||
    (found.kind === "area" && second !== undefined) ||
    (found.kind === "command" && second !== undefined && found.command.takes !== "word");
  if (client && catalog?.cached && stale) {
    catalog = await loadCatalog(client, ctx.dir, { refresh: true });
    found = route(first, second, catalog);
  }

  if (found.kind === "operation") {
    const rest = head.rest.slice(found.used === 2 ? 1 : 0);
    return operation(ctx, client ?? (await connect(ctx)), catalog as Catalog, found.op, rest);
  }
  if (found.kind === "area") {
    if (second !== undefined) throw unknownCommand(`${first} ${second}`, catalog);
    return showHelp(ctx, [first]);
  }
  if (found.kind === "unknown") throw unknownCommand(first, catalog);

  const command = found.command;
  const { words: args, options } = parseCommand(head.rest, ctx.globals, command.name, command.options ?? []);
  if (ctx.globals.help) return showHelp(ctx, [command.name]);
  if (command.takes === "none" && args.length > 0) throw unknownCommand(`${command.name} ${args[0] ?? ""}`, catalog);
  if (command.takes === "number" && args.length > 0 && !/^\d+$/.test(args[0] ?? "")) throw unknownCommand(`${command.name} ${args[0] ?? ""}`, catalog);
  if (args.length > 1) throw new UsageError(t("usage.too_many", { args: args.slice(1).join(" ") }), t("hint.help_command", { command: command.name }));
  const handler = HANDLERS[command.name];
  if (!handler) throw unknownCommand(first, catalog);
  return handler(ctx, client ?? (await connect(ctx)), args, options);
}

/**
 * How a failure is said: the server's sentence with status and code (and its
 * issues), or the CLI's own. Texts that may come from the server or from data
 * show the characters a terminal acts on as escapes.
 */
function failure(ctx: Ctx, err: unknown): number {
  if (err instanceof CliError) {
    ctx.err(`${pc.red("✖")} ${visible(err.message)}`);
    if (err.hint) ctx.err(pc.dim(visible(err.hint)));
    return err.exitCode;
  }
  if (err instanceof ApiError) {
    if (ctx.globals.json && err.body) {
      ctx.json({ status: err.status, ...err.body });
      return 1;
    }
    if (err.status === 401) {
      ctx.err(`${pc.red("✖")} ${t("error.unauthorized")}`);
      ctx.err(pc.dim(t("hint.login")));
      return 1;
    }
    ctx.err(`${pc.red("✖")} ${visible(err.message)} ${pc.dim(`(${err.status}${err.code ? `, ${visible(err.code)}` : ""})`)}`);
    const issues = Array.isArray(err.body?.issues) ? (err.body.issues as Array<{ path?: unknown; message?: unknown; code?: unknown }>) : [];
    for (const issue of issues) {
      const path = typeof issue.path === "string" && issue.path !== "" ? visible(issue.path) : t("error.top_level");
      ctx.err(`  · ${path}: ${visible(String(issue.message ?? issue.code ?? ""))}`);
    }
    if (typeof err.body?.issues_total === "number") ctx.err(pc.dim(`  ${t("error.issues_total", { count: err.body.issues_total })}`));
    return 1;
  }
  if (err instanceof NetworkError) {
    ctx.err(`${pc.red("✖")} ${visible(err.message)}`);
    return 1;
  }
  ctx.err(`${pc.red("✖")} ${visible(err instanceof Error ? err.message : String(err))}`);
  if (ctx.io.env.ERGANDO_DEBUG && err instanceof Error && err.stack) ctx.err(pc.dim(visible(err.stack)));
  return 1;
}

/** Runs one call of the CLI and answers its exit code. */
export async function dispatch(io: CliIO): Promise<number> {
  const lang = scanLang(io.argv);
  const picked = pickLocale(lang, io.env);
  setLocale(picked ?? pickLocale(undefined, io.env) ?? "en");
  const ctx = makeContext(io, emptyGlobals());
  if (picked === null) return failure(ctx, new UsageError(t("usage.bad_lang", { lang: lang ?? "" })));
  try {
    return await main(ctx);
  } catch (err) {
    return failure(ctx, err);
  }
}
