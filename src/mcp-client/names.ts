// Names of the tools of external MCP servers. A foreign tool
// may be called anything the MCP specification allows (letters of both cases,
// digits, `_`, `-`, `.`, up to 128 characters, and in practice more); Ergando
// names it `mcp.<server>.<tool>` with a tool part that fits TOOL_RE, never
// holds `__` (on the wire a dot goes out as `__` and comes back as a dot) and
// keeps the wire form `mcp__<server>__<tool>` within the 64 characters OpenAI
// allows. The pinned record keeps the original name for the call.
//
// A name stays what it was across pins as long as its original stays; a new
// one that collides with another, or that is too long, gets a short suffix of
// the hash of its original name. All colliding new names get one, so the
// outcome does not depend on the order the server lists its tools in.

import { createHash } from "node:crypto";
import { MCP_SERVER_NAME_MAX, MCP_TOOL_PART, MCP_TOOL_RE } from "../registry/names.js";

/** OpenAI's limit for a function name; Anthropic allows 128 */
export const WIRE_NAME_MAX = 64;
/** `mcp__` and `__` around the server on the wire */
const WIRE_OVERHEAD = "mcp__".length + "__".length;
const PART_RE = new RegExp(`^${MCP_TOOL_PART}$`);

/** The longest tool part for a server: what the wire leaves after `mcp__<server>__` */
export function toolPartMax(server: string): number {
  return WIRE_NAME_MAX - WIRE_OVERHEAD - server.length;
}

/** The Ergando name of a tool part of a server */
export function mcpToolName(server: string, part: string): string {
  return `mcp.${server}.${part}`;
}

/** Server and tool part of an Ergando name `mcp.<server>.<tool>`, or null for any other name */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  const m = MCP_TOOL_RE.exec(name);
  return m ? { server: m[1]!, tool: m[2]! } : null;
}

/** Whether a name is one of an external MCP server's tools */
export function isMcpToolName(name: string): boolean {
  return MCP_TOOL_RE.test(name);
}

/** The wire form of a tool name, as src/model/anthropic.ts and openai.ts send it */
export function wireName(name: string): string {
  return name.replace(/\./g, "__");
}

/**
 * A foreign name as a tool part: camelCase split with `_`, lowercase, every
 * run of other characters one `_` (a single hyphen stays a hyphen), no
 * separator at the ends. Empty: `tool`.
 */
export function slugOf(original: string): string {
  const split = original
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
  const slug = split
    .replace(/[^a-z0-9]+/g, (run) => (run === "-" ? "-" : "_"))
    .replace(/^[-_]+|[-_]+$/g, "");
  return slug === "" ? "tool" : slug;
}

function hashOf(original: string, length: number): string {
  return createHash("sha256").update(original, "utf8").digest("hex").slice(0, length);
}

/** A base cut so that `_` and a suffix of this length fit into max, without a separator at its end */
function withSuffix(base: string, original: string, max: number, length: number): string {
  const room = Math.max(1, max - 1 - length);
  const cut = base.slice(0, room).replace(/[-_]+$/, "") || "t";
  return `${cut}_${hashOf(original, length)}`;
}

/** Whether a tool part is usable for a server: the shape and the length */
export function validPart(server: string, part: string): boolean {
  return PART_RE.test(part) && part.length <= toolPartMax(server) && !part.includes("__");
}

/**
 * The tool parts of a server's tools, by original name. `previous` maps the
 * originals of the last pin to their parts: those stay (a part that no longer
 * fits is made anew). New ones get their slug, or the slug with a hash suffix
 * where it is too long or meets another part.
 */
export function mapToolNames(server: string, originals: readonly string[], previous: ReadonlyMap<string, string> = new Map()): Map<string, string> {
  if (server.length > MCP_SERVER_NAME_MAX) throw new Error(`Servername länger als ${MCP_SERVER_NAME_MAX} Zeichen: ${server}`);
  const max = toolPartMax(server);
  const out = new Map<string, string>();
  const taken = new Set<string>();
  const unique = [...new Set(originals)];
  // What the last pin named stays
  for (const original of unique) {
    const part = previous.get(original);
    if (part !== undefined && validPart(server, part) && !taken.has(part)) {
      out.set(original, part);
      taken.add(part);
    }
  }
  const fresh = unique.filter((o) => !out.has(o));
  const bases = new Map(fresh.map((o) => [o, slugOf(o)] as const));
  // How many new names want each base: two that want the same one both get a suffix
  const wanted = new Map<string, number>();
  for (const base of bases.values()) wanted.set(base, (wanted.get(base) ?? 0) + 1);
  // Sorted by original, so a suffix that has to grow grows the same way every time
  for (const original of [...fresh].sort()) {
    const base = bases.get(original)!;
    let part = base;
    if (base.length > max || taken.has(base) || (wanted.get(base) ?? 0) > 1) {
      let length = 6;
      part = withSuffix(base, original, max, length);
      while (taken.has(part) && length < 16) {
        length += 2;
        part = withSuffix(base, original, max, length);
      }
    }
    out.set(original, part);
    taken.add(part);
  }
  return out;
}
