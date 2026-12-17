// External MCP servers: what Ergando knows of each one, in the
// collection `mcp_servers`. A server has a name (the Ergando name rule, at
// most 30 characters, so its tools' names stay within 64 characters on the
// wire), an address, how Ergando signs in (none, a fixed key from the vault or
// the environment, or OAuth with an mcp_oauth entry of the vault), whether it
// is switched on, the longest a call may take, and the pinned tool list: what
// agents see of it. Nothing here is a secret: references only, never a value.

import type { Collection, Db } from "mongodb";
import type { ToolClass } from "../core/types.js";

/** A call to a tool takes this long at most unless the server says otherwise (seconds) */
export const DEFAULT_TIMEOUT_S = 60;
export const MIN_TIMEOUT_S = 5;
export const MAX_TIMEOUT_S = 600;
/** The vault an OAuth server's entry goes to when none is named */
export const DEFAULT_OAUTH_VAULT = "anbindungen";

/** How Ergando signs in at a server; references only */
export type McpAuth =
  | { type: "none" }
  /** `bearer`: ${vault:<vault>/<entry>} (static_bearer or secret) or ${env:NAME} */
  | { type: "bearer"; bearer: string }
  | {
      type: "oauth";
      /** The mcp_oauth entry, ${vault:<vault>/<entry>}: tokens and the registered client, written by Ergando alone */
      credential: string;
      /** The scope to ask for; without it the server's WWW-Authenticate or its scopes_supported decide */
      scope?: string;
      /** A client registered by hand at the authorization server (when it offers neither CIMD nor DCR) */
      client_id?: string;
      /** Its secret, a reference: ${vault:…} or ${env:…} */
      client_secret_ref?: string;
      /**
       * A login of this server takes an answer of the authorization server without `iss` (RFC 9207), for one
       * that sends none; only the start token (or a token with full rights) sets it. Without it such a login fails: a mixed-up answer of
       * another authorization server cannot be told from this one's.
       */
      iss_optional?: boolean;
    };

/** What the annotations of a tool say, as far as Ergando uses them */
export interface PinnedAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** One tool as it was pinned: what the model sees of it, and its original name for the call */
export interface PinnedTool {
  /** The tool part of Ergando's name: `mcp.<server>.<name>` */
  name: string;
  /** The name the server gave it */
  original: string;
  title?: string;
  /** Cut to the limit, with a visible mark */
  description: string;
  description_cut?: boolean;
  /** The JSON Schema of its arguments, an object; descriptions inside cut */
  input_schema: Record<string, unknown>;
  schema_cut?: boolean;
  annotations?: PinnedAnnotations;
  /** The class the annotations give (readOnlyHint: none, idempotentHint: idempotent, else at_most_once) */
  class: ToolClass;
  /** SHA-256 of the definition as the server gave it, before any cut: a changed tool shows in the diff */
  digest: string;
}

/** A tool the pin left out, and why */
export interface SkippedTool {
  original: string;
  reason: "limit" | "name" | "schema" | "schema_size" | "duplicate";
}

export interface PinnedList {
  at: string;
  by: string;
  /** SHA-256 over the digests of the live list at the time: a pin with `hash` checks it */
  hash: string;
  protocol_version?: string;
  server_info?: { name: string; version: string; title?: string };
  tools: PinnedTool[];
  skipped?: SkippedTool[];
}

/**
 * How the last sign-in through a one-time link ended (fix 24): the answer of
 * the authorization server came back to /oauth/mcp-callback, and the web UI
 * shows a failure on the server's page. Only answers that belong to a login of
 * this server; `detail` is the authorization server's error or the reason the
 * exchange failed, as the callback page shows it.
 */
export interface McpLoginOutcome {
  at: string;
  ok: boolean;
  /** The callback's problem (login.ts CallbackProblem) when it failed */
  problem?: string;
  detail?: string;
}

export interface McpServerDoc {
  _id: string;
  name: string;
  description?: string;
  url: string;
  auth: McpAuth;
  enabled: boolean;
  /** The longest a call may take, seconds */
  timeout_s: number;
  /** A tool's class set by a human, by tool part: it wins over the annotations */
  classes?: Record<string, ToolClass>;
  pinned?: PinnedList;
  /** The outcome of the last sign-in through a link; it changes no rev */
  last_login?: McpLoginOutcome;
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
  /** Counts every change: a confirm token and a pin with an old view check it */
  rev: number;
  /** Its group in the tenant (src/core/groups.ts); absent: "default" */
  group?: string;
}

/** A server as it is stored, without the _id */
export type McpServer = Omit<McpServerDoc, "_id">;

/** The class of a pinned tool as it counts: the human's word, else what its annotations say */
export function classOfTool(server: Pick<McpServer, "classes">, tool: Pick<PinnedTool, "name" | "class">): ToolClass {
  return server.classes?.[tool.name] ?? tool.class;
}

export class McpServerStore {
  constructor(private readonly db: Db) {}

  private get servers(): Collection<McpServerDoc> {
    return this.db.collection<McpServerDoc>("mcp_servers");
  }

  async init(): Promise<void> {
    // The _id is the name; nothing else is looked up
  }

  async list(): Promise<McpServer[]> {
    const docs = await this.servers.find({}).sort({ _id: 1 }).toArray();
    return docs.map(strip);
  }

  async get(name: string): Promise<McpServer | null> {
    const doc = await this.servers.findOne({ _id: name });
    return doc ? strip(doc) : null;
  }

  /** Creates a server; false when the name is taken */
  async create(server: Omit<McpServer, "rev">): Promise<boolean> {
    try {
      await this.servers.insertOne({ _id: server.name, ...server, rev: 1 });
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return false;
      throw err;
    }
  }

  /** Replaces the changeable fields when the server is still at `rev`; null when it is gone or changed meanwhile */
  async update(name: string, rev: number, set: Partial<Omit<McpServer, "name" | "rev" | "created_at" | "created_by">>, unset: Array<keyof McpServer> = []): Promise<McpServer | null> {
    const res = await this.servers.findOneAndUpdate(
      { _id: name, rev },
      { $set: set, $inc: { rev: 1 }, ...(unset.length > 0 ? { $unset: Object.fromEntries(unset.map((k) => [k, ""])) } : {}) },
      { returnDocument: "after" },
    );
    return res ? strip(res) : null;
  }

  /**
   * Notes how a sign-in ended. Not a change of the server: the rev stays, so a
   * confirm token or a test seen before still holds.
   */
  async noteLogin(name: string, outcome: McpLoginOutcome): Promise<void> {
    await this.servers.updateOne({ _id: name }, { $set: { last_login: outcome } });
  }

  async delete(name: string, rev: number): Promise<boolean> {
    const res = await this.servers.deleteOne({ _id: name, rev });
    return res.deletedCount === 1;
  }
}

function strip(doc: McpServerDoc): McpServer {
  const { _id: _ignored, ...rest } = doc;
  return rest;
}
