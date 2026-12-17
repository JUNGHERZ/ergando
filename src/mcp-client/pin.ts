// Pinning the tools of an external MCP server. The model sees
// only what a human pinned: a server that changes a description or a schema
// (a "rug pull", or plain prompt injection through a tool description) changes
// nothing for the agents until someone looks at the diff and pins again.
//
// The limits, so one server cannot flood an agent's prompt:
// - at most MAX_TOOLS tools per server (the rest is skipped, named),
// - a description at most DESCRIPTION_MAX characters, a title TITLE_MAX,
//   a description inside the schema SCHEMA_DESCRIPTION_MAX (cut with a mark),
// - the schema at most SCHEMA_MAX_BYTES as JSON after those cuts (else skipped),
// - an original name at most ORIGINAL_MAX characters (else skipped).

import { createHash } from "node:crypto";
import type { ToolClass } from "../core/types.js";
import { mapToolNames } from "./names.js";
import type { PinnedAnnotations, PinnedList, PinnedTool, SkippedTool } from "./store.js";

export const MAX_TOOLS = 100;
export const DESCRIPTION_MAX = 8_000;
export const TITLE_MAX = 200;
export const SCHEMA_DESCRIPTION_MAX = 1_000;
export const SCHEMA_MAX_BYTES = 32 * 1024;
export const ORIGINAL_MAX = 256;
/** What a cut text ends with */
export const CUT_MARK = " […]";

/** A tool as the server lists it (tools/list), only what Ergando reads */
export interface LiveTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

/** A canonical JSON text: keys sorted at every level, so the same definition always gives the same digest */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The digest of a live tool: name, title, description, schema and annotations as the server gave them */
export function digestOf(tool: LiveTool): string {
  return sha256(canonical({ name: tool.name, title: tool.title ?? null, description: tool.description ?? null, inputSchema: tool.inputSchema ?? null, annotations: tool.annotations ?? null }));
}

/** The hash of a whole live list: its digests, sorted */
export function listHash(tools: readonly LiveTool[]): string {
  return sha256(tools.map(digestOf).sort().join("\n"));
}

/** A text cut to `max` characters with the mark; whether it was cut */
export function cutText(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  return { text: `${text.slice(0, Math.max(0, max - CUT_MARK.length)).trimEnd()}${CUT_MARK}`, cut: true };
}

/** The class a tool's annotations give: read only changes nothing, idempotent may run again, anything else at most once */
export function classOfAnnotations(annotations: PinnedAnnotations | undefined): ToolClass {
  if (annotations?.readOnlyHint === true) return "none";
  if (annotations?.idempotentHint === true) return "idempotent";
  return "at_most_once";
}

function annotationsOf(raw: Record<string, unknown> | undefined): PinnedAnnotations | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: PinnedAnnotations = {};
  if (typeof raw.title === "string" && raw.title.trim() !== "") out.title = cutText(raw.title.trim(), TITLE_MAX).text;
  for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    if (typeof raw[hint] === "boolean") out[hint] = raw[hint];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * A schema with every `description` inside cut to SCHEMA_DESCRIPTION_MAX and
 * the top `$schema` left out (a model's tool definition does not need it).
 */
function cutSchema(schema: Record<string, unknown>): { schema: Record<string, unknown>; cut: boolean } {
  let cut = false;
  const walk = (value: unknown, depth: number): unknown => {
    if (depth > 64) return {};
    if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (key === "description" && typeof v === "string") {
          const c = cutText(v, SCHEMA_DESCRIPTION_MAX);
          if (c.cut) cut = true;
          out[key] = c.text;
        } else out[key] = walk(v, depth + 1);
      }
      return out;
    }
    return value;
  };
  const { $schema: _schema, ...rest } = schema;
  const out = walk(rest, 0) as Record<string, unknown>;
  if (out.type !== "object") out.type = "object";
  if (!out.properties || typeof out.properties !== "object" || Array.isArray(out.properties)) out.properties = {};
  return { schema: out, cut };
}

/**
 * The tools as they would be pinned: the limits applied, the names mapped
 * (those of the last pin kept), sorted by Ergando name; with what was skipped.
 */
export function pinTools(server: string, live: readonly LiveTool[], previous: readonly PinnedTool[] = []): { tools: PinnedTool[]; skipped: SkippedTool[] } {
  const skipped: SkippedTool[] = [];
  const seen = new Set<string>();
  const usable: LiveTool[] = [];
  for (const tool of [...live].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (typeof tool.name !== "string" || tool.name.length === 0 || tool.name.length > ORIGINAL_MAX) {
      skipped.push({ original: String(tool.name ?? "").slice(0, ORIGINAL_MAX), reason: "name" });
      continue;
    }
    if (seen.has(tool.name)) {
      skipped.push({ original: tool.name, reason: "duplicate" });
      continue;
    }
    seen.add(tool.name);
    const schema = tool.inputSchema;
    if (schema !== undefined && (typeof schema !== "object" || schema === null || Array.isArray(schema))) {
      skipped.push({ original: tool.name, reason: "schema" });
      continue;
    }
    if (usable.length >= MAX_TOOLS) {
      skipped.push({ original: tool.name, reason: "limit" });
      continue;
    }
    usable.push(tool);
  }
  const names = mapToolNames(
    server,
    usable.map((t) => t.name),
    new Map(previous.map((p) => [p.original, p.name])),
  );
  const tools: PinnedTool[] = [];
  for (const tool of usable) {
    const { schema, cut: schemaCut } = cutSchema((tool.inputSchema as Record<string, unknown> | undefined) ?? { type: "object", properties: {} });
    if (Buffer.byteLength(JSON.stringify(schema), "utf8") > SCHEMA_MAX_BYTES) {
      skipped.push({ original: tool.name, reason: "schema_size" });
      continue;
    }
    const description = cutText((tool.description ?? "").trim(), DESCRIPTION_MAX);
    const annotations = annotationsOf(tool.annotations);
    const title = typeof tool.title === "string" && tool.title.trim() !== "" ? cutText(tool.title.trim(), TITLE_MAX).text : undefined;
    tools.push({
      name: names.get(tool.name)!,
      original: tool.name,
      ...(title ? { title } : {}),
      description: description.text,
      ...(description.cut ? { description_cut: true } : {}),
      input_schema: schema,
      ...(schemaCut ? { schema_cut: true } : {}),
      ...(annotations ? { annotations } : {}),
      class: classOfAnnotations(annotations),
      digest: digestOf(tool),
    });
  }
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { tools, skipped };
}

/** What the live list adds, changes and removes against the pinned one, by original name */
export interface PinDiff {
  added: string[];
  changed: string[];
  removed: string[];
}

export function diffTools(pinned: PinnedList | undefined, live: readonly LiveTool[]): PinDiff {
  const before = new Map((pinned?.tools ?? []).map((t) => [t.original, t.digest] as const));
  // A tool the last pin skipped is not "added" again and again: the test lists it under skipped (with the reason) instead
  const skipped = new Set((pinned?.skipped ?? []).map((s) => s.original));
  const now = new Map(live.map((t) => [t.name, digestOf(t)] as const));
  const added: string[] = [];
  const changed: string[] = [];
  for (const [name, digest] of now) {
    const was = before.get(name);
    if (was === undefined) {
      if (!skipped.has(name)) added.push(name);
    } else if (was !== digest) changed.push(name);
  }
  const removed = [...before.keys()].filter((name) => !now.has(name));
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}
