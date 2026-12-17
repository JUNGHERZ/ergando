// File storage tools with a path allowlist from the agent's policy.
// Everything the agent wants to save must lie under an allowed root path
// (policy.allowed_paths, default /data/ablage). Path traversal is
// caught (resolve + prefix check).

import { existsSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ToolDefinition, ToolResult } from "../core/types.js";
import type { ToolRegistry } from "./registry.js";
import { str, strArray, PolicyRefusal } from "./util.js";
import { rowLine } from "../core/row-lines.js";

/** A path as the log and the API show it: relative to the storage root, never the server's own layout. */
function shown(root: string, path: string): string {
  const rel = relative(root, path);
  return rel ? `ablage/${rel.split("\\").join("/")}` : "ablage";
}

/**
 * A file name without path separators, control characters or characters file
 * systems refuse, and never "." or "..": what is left can only name a file
 * inside the folder it is joined to.
 */
export function sanitizeFilename(name: string): string {
  const clean = name.replace(/[/\\:*?"<>|\p{Cc}]/gu, "_").trim();
  return clean.length > 0 && !/^\.+$/.test(clean) ? clean : "anhang.bin";
}

/** The file `name` directly inside `dir`; refuses any name that would lead elsewhere. */
function fileIn(dir: string, name: string): string {
  const path = resolve(dir, name);
  if (dirname(path) !== resolve(dir)) throw new PolicyRefusal(`Dateiname "${name}" verlässt den Zielordner`);
  return path;
}

function resolveUnder(root: string, rel: string): string {
  const abs = resolve(join(root, rel));
  const rootAbs = resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) {
    throw new PolicyRefusal(`Pfad außerhalb der erlaubten Wurzel: ${rel}`);
  }
  return abs;
}
void resolveUnder; // internal helper function (reserved for future use)

/**
 * Real path: the deepest existing ancestor with symlinks resolved, with the rest
 * appended. This also allows checking a target folder that does not exist yet.
 */
function realPathOf(p: string): string {
  let existing = p;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return p;
    existing = parent;
  }
  return join(realpathSync(existing), relative(existing, p));
}

const isUnder = (path: string, root: string): boolean => path === root || path.startsWith(root + sep);

/**
 * Path police: resolve `rel` (target folder, relative to the storage root) and check
 * it against the allowed roots.
 *
 * Semantics: the target is first resolved relative to the storage root
 * (`ablageRoot/rel`). `roots` (policy.allowed_paths) is a list of allowed
 * target prefixes — relative to the storage root or absolute. An empty list
 * allows nothing (as in the registry model: no folder, no
 * writing). Traversal outside is caught in both directions
 * (resolve + prefix check). Used by the storage tools AND the fast path —
 * one rule, one place.
 */
export function resolvePolicyPath(roots: string[], ablageRoot: string, rel: string): string {
  const clean = rel.replace(/^\/+/, "").replace(/\\/g, "/");
  const ablageAbs = resolve(ablageRoot);
  const target = resolve(join(ablageAbs, clean));
  if (target !== ablageAbs && !target.startsWith(ablageAbs + sep)) {
    throw new PolicyRefusal(`Pfad außerhalb der Ablage-Wurzel: ${rel}`);
  }
  if (roots.length === 0) {
    throw new PolicyRefusal(`Keine Ablage-Ordner erlaubt (policy.allowed_paths ist leer) — "${rel}" wird nicht geschrieben`);
  }
  const allowed = roots.map((r) => (isAbsolute(r) ? resolve(r) : resolve(join(ablageAbs, r))));
  const ok = allowed.some((root) => isUnder(target, root));
  if (!ok) {
    throw new PolicyRefusal(`Zielordner "${rel}" liegt nicht unter den erlaubten Wurzeln (${roots.join(", ")})`);
  }
  // The check above is purely textual. A symlink in the storage could lead out of
  // it — so the same check is run once more on the real paths.
  const realTarget = realPathOf(target);
  if (!isUnder(realTarget, realPathOf(ablageAbs)) || !allowed.map(realPathOf).some((root) => isUnder(realTarget, root))) {
    throw new PolicyRefusal(`Zielordner "${rel}" führt über einen Symlink aus den erlaubten Wurzeln hinaus`);
  }
  return target;
}

export function registerStorageTools(reg: ToolRegistry, ablageRoot: string): void {
  reg.register(
    {
      name: "storage.save_attachments",
      effect: "write",
      description:
        "Speichert Anhänge der aktuellen E-Mail unter dem Ablage-Ordner (relativ zur erlaubten Wurzel, z. B. 'rechnungen/2026-08').",
      parameters: {
        type: "object",
        properties: {
          folder: { type: "string", description: "Relativer Zielordner unter der Ablage-Wurzel" },
          only: {
            type: "array",
            items: { type: "string" },
            description: "Optional: nur Anhänge mit diesen Dateinamen speichern",
          },
          filename_prefix: { type: "string", description: "Optionaler Präfix für alle Dateinamen" },
        },
        required: ["folder"],
      },
    },
    async (args, ctx): Promise<ToolResult> => {
      const rel = str(args.folder).trim();
      if (!rel) return { ok: false, error: "Parameter 'folder' fehlt." };
      const only = strArray(args.only);
      // The prefix is model input: it is part of the file name and cleaned with it,
      // after the folder check, so it can never add a path of its own
      const prefix = str(args.filename_prefix).trim();
      const nameOf = (filename: string): string => sanitizeFilename((prefix ? `${prefix}_` : "") + filename);
      const targetDir = resolvePolicyPath(ctx.policy.allowed_paths ?? [], ablageRoot, rel);
      const atts = ctx.message.attachments ?? [];
      const chosen = only.length > 0 ? atts.filter((a) => only.includes(a.filename)) : atts;
      if (chosen.length === 0) {
        return { ok: false, error: "Keine passenden Anhänge gefunden." };
      }
      if (ctx.dryRun) {
        const names = chosen.map((a) => nameOf(a.filename));
        return {
          ok: true,
          simulated: true,
          summary: `(Trockenlauf) würde ${names.length} Anhang/Anhänge speichern unter ${shown(ablageRoot, targetDir)}: ${names.join(", ")}`,
          line: rowLine("dry", { what: rowLine("storage.would_save", { count: names.length, dir: shown(ablageRoot, targetDir), names: names.join(", ") }) }),
        };
      }
      await mkdir(targetDir, { recursive: true });
      const saved: string[] = [];
      for (const a of chosen) {
        const fname = nameOf(a.filename);
        const buf = Buffer.from(a.content, "base64");
        await writeFile(fileIn(targetDir, fname), buf);
        saved.push(fname);
      }
      return {
        ok: true,
        summary: `${saved.length} Anhang/Anhänge gespeichert unter ${shown(ablageRoot, targetDir)}: ${saved.join(", ")}`,
        line: rowLine("storage.saved", { count: saved.length, dir: shown(ablageRoot, targetDir), names: saved.join(", ") }),
      };
    },
  );

  reg.register(
    {
      name: "storage.save_text_file",
      effect: "write",
      description:
        "Speichert eine Textdatei (z. B. extrahierte Rechnungsdaten als CSV/JSON) unter dem Ablage-Ordner.",
      parameters: {
        type: "object",
        properties: {
          folder: { type: "string", description: "Relativer Zielordner unter der Ablage-Wurzel" },
          filename: { type: "string", description: "Dateiname" },
          content: { type: "string", description: "Dateiinhalt (Text)" },
        },
        required: ["folder", "filename", "content"],
      },
    },
    async (args, ctx): Promise<ToolResult> => {
      const rel = str(args.folder).trim();
      const fname = sanitizeFilename(str(args.filename));
      const content = str(args.content);
      if (!rel || !fname) return { ok: false, error: "'folder' und 'filename' sind erforderlich." };
      const targetDir = resolvePolicyPath(ctx.policy.allowed_paths ?? [], ablageRoot, rel);
      const path = shown(ablageRoot, join(targetDir, fname));
      if (ctx.dryRun) {
        return { ok: true, simulated: true, summary: `(Trockenlauf) würde speichern: ${path} (${content.length} Zeichen)`, line: rowLine("dry", { what: rowLine("storage.would_save_file", { path, count: content.length }) }) };
      }
      await mkdir(targetDir, { recursive: true });
      await writeFile(fileIn(targetDir, fname), content, "utf8");
      return { ok: true, summary: `Datei gespeichert: ${path} (${content.length} Zeichen)`, line: rowLine("storage.file_saved", { path, count: content.length }) };
    },
  );

  void basename;
}