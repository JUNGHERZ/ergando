// Paths in a sandbox: what an agent, a tool or an operation may name. Every
// file operation runs inside the container as the user `agent`, so a symlink
// leads nowhere the agent could not go anyway; these checks keep the names
// themselves in bounds (no NUL, no `..` out of the roots, no absolute names in
// an archive).

import { posix } from "node:path";
import { SANDBOX_HOME, SANDBOX_MEMORY, SANDBOX_SKILLS, SandboxRefusal } from "./types.js";

const MAX_PATH = 1024;

/**
 * An absolute, normalized path below the roots a sandbox opens: the agent's
 * home and the mirrored memory for writing (a store the agent may only read is
 * read-only there), its home, the memory and the skill bundles for reading. A relative path
 * counts from `base` (a run's tools: the run's folder, as for its commands),
 * else from the home.
 */
export function sandboxPath(raw: unknown, opts: { write?: boolean; base?: string } = {}): string {
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > MAX_PATH || raw.includes("\0")) {
    throw new SandboxRefusal("Kein gültiger Pfad in der Sandbox");
  }
  const abs = posix.normalize(raw.startsWith("/") ? raw : posix.join(opts.base ?? SANDBOX_HOME, raw)).replace(/(.)\/+$/, "$1");
  const roots = opts.write ? [SANDBOX_HOME, SANDBOX_MEMORY] : [SANDBOX_HOME, SANDBOX_MEMORY, SANDBOX_SKILLS];
  if (!roots.some((r) => abs === r || abs.startsWith(`${r}/`))) {
    throw new SandboxRefusal(`Pfad ${abs} liegt außerhalb der Sandbox: ${opts.write ? "geschrieben wird nur unter" : "gelesen wird nur unter"} ${roots.join(" und ")}`);
  }
  return abs;
}

/** A name inside an archive or below a directory: relative, without `..` or empty parts */
export function relativeName(raw: string): string {
  const name = raw.replace(/^\.\//, "");
  if (name === "" || name.length > MAX_PATH || name.includes("\0") || name.startsWith("/")) {
    throw new SandboxRefusal(`Kein gültiger Dateiname: ${JSON.stringify(raw.slice(0, 80))}`);
  }
  const parts = name.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new SandboxRefusal(`Kein gültiger Dateiname: ${JSON.stringify(raw.slice(0, 80))}`);
  }
  return name;
}

/** Parses sizes like 512m, 1g or 1.5g into bytes */
export function parseBytes(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)([kmg])$/i.exec(raw.trim());
  if (!m) throw new Error(`Keine Größe: ${raw}`);
  const unit = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase() as "k" | "m" | "g"];
  return Math.round(Number(m[1]) * unit);
}
