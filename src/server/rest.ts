// REST routes from the command catalog. Every operation
// becomes one route below /api; its input comes from the path, the query and
// the JSON body, checked against the operation's schema. Errors answer with
// `{ error, code, … }`: `error` stays a sentence (the web UI and the remote
// CLI show it as it is), in the language of Accept-Language.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import { MAX_ISSUES, OpError, type Caller, type Door, type OpContext, type Operation } from "../api/catalog.js";
import { isLocale, negotiate, t, type Locale } from "../i18n/index.js";
import { fromZod, localizeIssue } from "../registry/issues.js";
import type { Runtime } from "../engine/runtime.js";
import { doorOf } from "../api/access.js";
import { catalogRuntime } from "./tenancy.js";

/** More values than any operation takes: refused before the schema walks them. */
export const MAX_INPUT_VALUES = 5_000;

/**
 * Whether a parsed input holds more than `max` values (objects, arrays and
 * their members). Stops as soon as it knows, so a body of a million tiny
 * entries costs a few thousand steps, not a walk through the schema.
 */
export function tooManyValues(raw: unknown, max = MAX_INPUT_VALUES): boolean {
  let count = 0;
  const stack: unknown[] = [raw];
  while (stack.length > 0) {
    const value = stack.pop();
    if (++count > max) return true;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        stack.push(value[i]);
        if (count + stack.length > max) return true;
      }
    } else if (value !== null && typeof value === "object") {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        stack.push((value as Record<string, unknown>)[key]);
        if (count + stack.length > max) return true;
      }
    }
  }
  return false;
}

/** The schema's complaints as registry-style issues: path, code, message; the first `max` of them. */
/** The issues of an input as the registry words them, in the caller's language. */
export function zodIssues(error: z.ZodError, locale: Locale, max = MAX_ISSUES): Array<{ path: string; code: string; message: string }> {
  return fromZod(error.issues.slice(0, max) as Parameters<typeof fromZod>[0])
    .slice(0, max)
    .map((i) => localizeIssue(i, locale));
}

/**
 * Runs one operation for any caller (REST, MCP, the assistant's tool calls): parse, run, map errors.
 * Without a caller it runs as the start token, for the server's own calls and tests. `cap` keeps a call
 * at standard rights whatever the caller may (the assistant); `signal` ends with the
 * caller's time (the assistant's message), for an operation that honours it.
 */
export async function invoke(
  operation: Operation,
  rt: Runtime,
  locale: Locale,
  raw: unknown,
  caller: Caller = { kind: "start" },
  via: Door = "rest",
  cap?: "standard",
  signal?: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (tooManyValues(raw)) {
    return { status: 400, body: { error: t(locale, "error.input_too_large", { max: MAX_INPUT_VALUES }), code: "input_too_large" } };
  }
  // reportInput: a field of the wrong type is "invalid", only an absent one "missing"
  const parsed = operation.input.safeParse(raw ?? {}, { reportInput: true });
  if (!parsed.success) {
    const total = parsed.error.issues.length;
    return {
      status: 400,
      body: {
        error: t(locale, "error.invalid_input"),
        code: "invalid_input",
        issues: zodIssues(parsed.error, locale),
        ...(total > MAX_ISSUES ? { issues_total: total } : {}),
      },
    };
  }
  // The admin token manages the tenants and acts in none; every other token acts in its tenant only
  const door = doorOf(operation, caller);
  if (door !== "ok") return { status: 403, body: { error: t(locale, door === "admin_only" ? "error.admin_only" : door === "group_scope" ? "error.group_scope" : "error.tenant_only"), code: door } };
  const ctx: OpContext = { rt, locale, caller, via, ...(cap ? { cap } : {}), ...(signal ? { signal } : {}) };
  try {
    const result = await operation.run(ctx, parsed.data);
    return { status: 200, body: (result ?? {}) as Record<string, unknown> };
  } catch (err) {
    if (err instanceof OpError) {
      return { status: err.status, body: { error: err.message, code: err.code, ...(err.details ?? {}) } };
    }
    // The details go to the server log; the bus (seen by every live stream) gets the fact alone
    console.error(`[api] ${operation.name}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    rt.bus.emit("log", { line: `Interner Fehler in ${operation.name}; Einzelheiten im Server-Log` });
    return { status: 500, body: { error: t(locale, "error.internal"), code: "internal" } };
  }
}

/** The caller the auth hook found; a request without one gets no more than a client. */
export function callerOf(req: FastifyRequest): Caller {
  return req.caller ?? { kind: "client", id: "", name: "" };
}

export function localeOf(req: FastifyRequest): Locale {
  const header = req.headers["accept-language"];
  return negotiate(Array.isArray(header) ? header[0] : header);
}

/**
 * The language of a request outside the catalog's routes (the MCP endpoint, the sign-in,
 * the CLI page and its installer): `?lang=` on the address, for clients that send no
 * Accept-Language (curl, MCP clients), else Accept-Language.
 */
export function requestLocale(req: FastifyRequest): Locale {
  const lang = (req.query as Record<string, unknown> | undefined)?.["lang"];
  return isLocale(lang) ? lang : localeOf(req);
}

export function registerCatalogRoutes(app: FastifyInstance, operations: readonly Operation[]): void {
  for (const operation of operations) {
    app.route({
      method: operation.method,
      url: operation.path,
      ...(operation.bodyLimit ? { bodyLimit: operation.bodyLimit } : {}),
      handler: async (req: FastifyRequest, reply: FastifyReply) => {
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
        const query = (req.query ?? {}) as Record<string, unknown>;
        // A secret in the address lands in proxy logs and histories: refused, nothing is done
        const inQuery = (operation.bodyOnly ?? []).find((field) => Object.hasOwn(query, field));
        if (inQuery !== undefined) {
          return reply.code(400).send({ error: t(localeOf(req), "error.body_only", { field: inQuery }), code: "body_only" });
        }
        const raw = {
          ...query,
          ...(body as Record<string, unknown>),
          ...(req.params as Record<string, unknown>),
        };
        // The web UI names itself, so a decision there is logged with the channel ui
        // The runtime of the caller's tenant: what the operation reads and changes is that tenant's alone
        const res = await invoke(operation, catalogRuntime(req), localeOf(req), raw, callerOf(req), req.headers["x-ergando-client"] === "ui" ? "ui" : "rest");
        return reply.code(res.status).send(res.body);
      },
    });
  }
}
