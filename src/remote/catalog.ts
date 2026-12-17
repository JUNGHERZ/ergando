// The operations the remote CLI offers come from the server: its
// /api/openapi.json (built from the command catalog), kept per server under
// ~/.ergando/catalog/ and fetched again when the server's version changes, so
// an operation the server gains works without a new CLI.
// Nothing here imports the server's code: the CLI is a bundle of its own.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ErgandoClient } from "./client.js";

export type ParamKind = "string" | "integer" | "number" | "boolean" | "array" | "object";
export type ParamIn = "path" | "query" | "body";
type Schema = Record<string, unknown>;

export interface CliParam {
  name: string;
  in: ParamIn;
  required: boolean;
  kind: ParamKind;
  /** The kind of a list's items */
  items?: ParamKind;
  enum?: string[];
  default?: unknown;
  /** A secret: never from the command line if it can be helped, asked hidden on a terminal */
  secret: boolean;
  /** Takes Base64 of bytes: a file that is not text goes as its Base64 (skills upload --zip @bundle.zip) */
  base64?: true;
  schema: Schema;
}

export interface CliOperation {
  /** `area.verb` */
  name: string;
  area: string;
  verb: string;
  method: string;
  /** With `{param}` placeholders, e.g. `/api/agents/{name}` */
  path: string;
  /** read, write or delete */
  effect: string;
  destructive: boolean;
  description: string;
  /** Path parameters first, in the order of the path; then the rest in the order of the schema */
  params: CliParam[];
}

export interface Catalog {
  /** The server's version the catalog belongs to */
  version: string;
  operations: CliOperation[];
  /** Read from the cache, not fetched now */
  cached: boolean;
  /** The server was not reachable: an older catalog from the cache */
  offline: boolean;
}

/** Fields that hold a secret although their name does not say so */
const SECRET_FIELDS: Readonly<Record<string, readonly string[]>> = { "credentials.set": ["value"], "memory.redact": ["also"] };
/** Names that mean a secret (confirm_token is none: the CLI fills it in itself) */
const SECRET_NAME = /(^|_)(password|passwd|passphrase|secret|token|api_?key|private_?key|access_?key|secret_?key)$/i;

export function isSecretParam(operation: string, name: string, schema: Schema = {}): boolean {
  if (name === "confirm_token") return false;
  return Boolean(SECRET_FIELDS[operation]?.includes(name)) || SECRET_NAME.test(name) || schema.format === "password" || schema.writeOnly === true;
}

/** Text fields that take Base64 of bytes although their schema does not say so */
const BASE64_FIELDS: Readonly<Record<string, readonly string[]>> = { "skills.upload": ["zip"], "skills.validate": ["zip"] };

/** Whether a text field takes Base64 of bytes: by name, or as its schema says (contentEncoding, format byte) */
export function isBase64Param(operation: string, name: string, schema: Schema = {}): boolean {
  return Boolean(BASE64_FIELDS[operation]?.includes(name)) || schema.contentEncoding === "base64" || schema.format === "byte";
}

function asSchema(value: unknown): Schema {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Schema) : {};
}

/** What a value of this schema is on the command line; a Flag (boolean or "true"/"1") is a boolean. */
export function kindOf(schema: Schema): ParamKind {
  const any = (Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null) as unknown[] | null;
  if (any) {
    const kinds = any.map((s) => kindOf(asSchema(s)));
    if (kinds.includes("boolean")) return "boolean";
    if (kinds.includes("object")) return "object";
    if (kinds.includes("array")) return "array";
    return kinds[0] ?? "string";
  }
  const type = Array.isArray(schema.type) ? (schema.type as unknown[]).find((x) => x !== "null") : schema.type;
  switch (type) {
    case "integer":
    case "number":
    case "boolean":
    case "array":
    case "object":
      return type;
    default:
      return "string";
  }
}

function enumOf(schema: Schema): string[] | undefined {
  if (Array.isArray(schema.enum)) return schema.enum.map(String);
  const any = Array.isArray(schema.anyOf) ? schema.anyOf : null;
  const inner = any?.map((s) => asSchema(s)).find((s) => Array.isArray(s.enum) && s.type !== "boolean");
  return inner && kindOf(schema) !== "boolean" ? (inner.enum as unknown[]).map(String) : undefined;
}

function param(operation: string, name: string, where: ParamIn, required: boolean, raw: unknown): CliParam {
  const schema = asSchema(raw);
  const kind = kindOf(schema);
  const items = kind === "array" ? kindOf(asSchema(schema.items)) : undefined;
  const values = enumOf(schema);
  return {
    name,
    in: where,
    required,
    kind,
    ...(items ? { items } : {}),
    ...(values ? { enum: values } : {}),
    ...("default" in schema ? { default: schema.default } : {}),
    secret: isSecretParam(operation, name, schema),
    ...(kind === "string" && isBase64Param(operation, name, schema) ? { base64: true as const } : {}),
    schema,
  };
}

const METHODS = ["get", "post", "put", "patch", "delete"];

/** The operations of an OpenAPI document as the CLI uses them, in the document's order. */
export function parseCatalog(doc: unknown, flags: { cached?: boolean; offline?: boolean } = {}): Catalog {
  const d = asSchema(doc);
  const info = asSchema(d.info);
  const operations: CliOperation[] = [];
  for (const [path, methods] of Object.entries(asSchema(d.paths))) {
    for (const [method, rawOp] of Object.entries(asSchema(methods))) {
      if (!METHODS.includes(method)) continue;
      const op = asSchema(rawOp);
      const name = typeof op.operationId === "string" ? op.operationId : "";
      const dot = name.indexOf(".");
      if (dot <= 0 || dot === name.length - 1) continue;
      const params: CliParam[] = [];
      const raw = Array.isArray(op.parameters) ? op.parameters.map(asSchema) : [];
      // Path parameters in the order of the path, then query parameters
      const order = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "");
      for (const p of raw.filter((x) => x.in === "path").sort((a, b) => order.indexOf(String(a.name)) - order.indexOf(String(b.name)))) {
        params.push(param(name, String(p.name), "path", true, p.schema));
      }
      for (const p of raw.filter((x) => x.in === "query")) params.push(param(name, String(p.name), "query", p.required === true, p.schema));
      const body = asSchema(asSchema(asSchema(asSchema(op.requestBody).content)["application/json"]).schema);
      const required = Array.isArray(body.required) ? body.required.map(String) : [];
      for (const [field, schema] of Object.entries(asSchema(body.properties))) params.push(param(name, field, "body", required.includes(field), schema));
      operations.push({
        name,
        area: name.slice(0, dot),
        verb: name.slice(dot + 1),
        method: method.toUpperCase(),
        path,
        effect: typeof op["x-effect"] === "string" ? op["x-effect"] : method === "delete" ? "delete" : method === "get" ? "read" : "write",
        destructive: op["x-destructive"] === true,
        description: typeof op.summary === "string" ? op.summary : typeof op.description === "string" ? op.description : "",
        params,
      });
    }
  }
  return { version: typeof info.version === "string" ? info.version : "?", operations, cached: flags.cached === true, offline: flags.offline === true };
}

export function findOperation(catalog: Catalog, name: string): CliOperation | undefined {
  return catalog.operations.find((o) => o.name === name);
}

/** The areas in the order their first operation appears */
export function areasOf(catalog: Catalog): string[] {
  return [...new Set(catalog.operations.map((o) => o.area))];
}

export function operationsOf(catalog: Catalog, area: string): CliOperation[] {
  return catalog.operations.filter((o) => o.area === area);
}

interface CacheEntry {
  url: string;
  version: string;
  fetched_at: string;
  doc: unknown;
}

function cacheFile(dir: string, url: string): string {
  return join(dir, "catalog", `${createHash("sha256").update(url).digest("hex").slice(0, 16)}.json`);
}

async function readCache(file: string, url: string): Promise<CacheEntry | null> {
  try {
    const entry = JSON.parse(await readFile(file, "utf8")) as Partial<CacheEntry>;
    if (entry.url !== url || typeof entry.version !== "string" || !entry.doc) return null;
    return entry as CacheEntry;
  } catch {
    return null;
  }
}

async function writeCache(file: string, entry: CacheEntry): Promise<void> {
  try {
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(entry), { mode: 0o600 });
    await rename(tmp, file);
  } catch {
    // Without a cache the next call fetches the catalog again; nothing else changes
  }
}

/**
 * The server's catalog: from the cache when the server's version (its open
 * /health) is the one cached, otherwise fetched and cached. `refresh` fetches in
 * any case; `offlineOk` falls back to the cached catalog when the server
 * cannot be reached (for help), saying so.
 */
export async function loadCatalog(client: ErgandoClient, dir: string, opts: { refresh?: boolean; offlineOk?: boolean } = {}): Promise<Catalog> {
  const file = cacheFile(dir, client.url);
  const cached = await readCache(file, client.url);
  if (cached && !opts.refresh) {
    const version = await client.health().then(
      (h) => (typeof h.version === "string" ? h.version : null),
      () => null,
    );
    if (version === cached.version) return parseCatalog(cached.doc, { cached: true });
  }
  try {
    const doc = await client.openapi();
    const catalog = parseCatalog(doc);
    await writeCache(file, { url: client.url, version: catalog.version, fetched_at: new Date().toISOString(), doc });
    return catalog;
  } catch (err) {
    if (opts.offlineOk && cached) return parseCatalog(cached.doc, { cached: true, offline: true });
    throw err;
  }
}
