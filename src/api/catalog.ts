// The command catalog: every operation is described exactly
// once — name, input schema, effect and handler. REST routes (src/server/rest.ts),
// MCP tools (src/server/mcp.ts) and the OpenAPI description come from it, so a
// function exists in all three or in none (the parity test checks that).
//
// Rules that keep the surface usable for Claude and other agents:
// - Names are `area.verb`, descriptions are English.
// - Answers are compact JSON; lists page with `next_cursor`.
// - Errors carry a stable code and a hint in the caller's language.
// - Deleting takes two calls: a preview with a confirm_token, then the call
//   with that token.

import type { z } from "zod";
import type { Runtime } from "../engine/runtime.js";
import { t, type Locale, type MessageKey } from "../i18n/index.js";
import type { TokenScope } from "../core/token-scope.js";

export type Effect = "read" | "write" | "delete";
export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

/**
 * Who calls: the start token from the environment, or a client token from tokens.create or an OAuth grant, with
 * its scope (standard or full rights; none counts as standard). What the caller may do is checked in one
 * place, src/api/access.ts.
 */
export type Caller = { kind: "start" } | { kind: "client"; id: string; name: string; scope?: TokenScope } | { kind: "admin" };

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the auth hook in app.ts for every protected route */
    caller: Caller | null;
  }
}

export interface OpContext {
  rt: Runtime;
  locale: Locale;
  caller: Caller;
  /** Which door the call came through (a decision on an approval names it in the run's log) */
  /** The door the call came through: REST, MCP, REST from Ergando's own web UI (it says so in a header), or the assistant */
  via?: Door;
  /**
   * The most this call may do, whatever the caller may: the assistant's tool calls run with the
   * caller's identity but never with more than a standard token's rights (src/api/access.ts reads it)
   */
  cap?: "standard";
  /** Ends with the caller's time (the assistant's message): a long operation (a dry run) stops there */
  signal?: AbortSignal;
}

/** The doors of a call: REST, MCP, the web UI, the assistant's tool calls */
export type Door = "rest" | "mcp" | "ui" | "assistant";

export interface Operation<I extends z.ZodType = z.ZodType> {
  /** `area.verb`, e.g. `agents.list` */
  name: string;
  /** One line, English */
  description: string;
  /** An object schema; path parameters are fields of it */
  input: I;
  method: HttpMethod;
  /** Below /api, with `:param` placeholders, e.g. `/api/agents/:name` */
  path: string;
  effect: Effect;
  /** Larger request bodies than the default 1 MiB, e.g. for bundle uploads */
  bodyLimit?: number;
  /** Calls a model and costs money even when it changes nothing (MCP: not idempotent, open world) */
  costs?: boolean;
  /** Reaches a system outside Ergando, such as a provider's API or a mailbox (MCP: open world) */
  external?: boolean;
  /**
   * Changes something that cannot be brought back without being a delete, such
   * as replacing a secret (MCP: destructive, like the delete operations)
   */
  destructive?: boolean;
  /**
   * Only for the admin token (ERGANDO_ADMIN_TOKEN): it manages the tenants and acts in none of them. Every
   * other operation is a tenant's, and the admin token gets 403 there
   */
  admin?: boolean;
  /**
   * How it stands to the groups of a tenant (src/api/group-access.ts): "gated" checks the caller's groups
   * itself (lists leave out, single things answer 404 for, new things go into the caller's groups), "shared" reads
   * what belongs to the whole tenant. Without it a token limited to groups gets 403 group_scope
   */
  groups?: "gated" | "shared";
  /**
   * Fields REST takes from the JSON body only: one in the query string is
   * refused (400 body_only), because an address ends up in proxy logs and histories
   */
  bodyOnly?: readonly string[];
  run(ctx: OpContext, input: z.output<I>): Promise<unknown>;
}

/** Room for a 10 MB bundle as Base64 plus the JSON around it. */
export const UPLOAD_BODY_LIMIT = 16 * 1024 * 1024;

/** An error answer names at most this many issues, and how many there were. */
export const MAX_ISSUES = 20;

/** Keeps the input type of one operation while the catalog holds them all. */
export function op<I extends z.ZodType>(operation: Operation<I>): Operation {
  return operation as unknown as Operation;
}

/** An error with an HTTP status, a stable code and a translated hint. */
export class OpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }

  static translated(
    status: number,
    code: string,
    locale: Locale,
    key: MessageKey,
    params?: Readonly<Record<string, string | number>>,
    details?: Record<string, unknown>,
  ): OpError {
    return new OpError(status, code, t(locale, key, params), details);
  }
}

/** The MCP tool name of an operation: dots are not allowed there. */
export function toolName(operation: Pick<Operation, "name">): string {
  return operation.name.replace(/\./g, "_");
}

/** Lists page with an opaque cursor; here it is the offset of the next page. */
export function page<T>(items: readonly T[], cursor: string | undefined, limit: number): { items: T[]; next_cursor?: string } {
  const start = cursor ? Number.parseInt(Buffer.from(cursor, "base64url").toString("utf8"), 10) || 0 : 0;
  const slice = items.slice(start, start + limit);
  const next = start + limit < items.length ? Buffer.from(String(start + limit), "utf8").toString("base64url") : undefined;
  return { items: slice, ...(next ? { next_cursor: next } : {}) };
}
