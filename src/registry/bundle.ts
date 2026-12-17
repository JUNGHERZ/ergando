// Skill bundles: a folder in the open Agent Skills format —
// SKILL.md with YAML frontmatter and Markdown, plus scripts/, assets/ and
// references/ as needed. Here a bundle is read and checked before the
// registry stores it: safe relative paths only, at most 10 MB and 500 files,
// SKILL.md at the root (a single top folder, as ZIP tools add it, is
// removed; a path holds at most 240 characters without it), a frontmatter
// that passes the strict manifest check. A version also goes
// out again as a ZIP, and two versions compare file by file.

import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { crc32, deflateRaw, inflateRaw } from "node:zlib";

/** zlib in its thread pool: inflating and deflating never block the event loop */
const inflate = promisify(inflateRaw);
const deflate = promisify(deflateRaw);
import * as yaml from "js-yaml";
import { formatPath, keyed, type RegistryIssue } from "./issues.js";
import { parseSkillManifest, type ParseResult } from "./parse.js";
import type { SkillManifest } from "./schema.js";

export const BUNDLE_MAX_BYTES = 10 * 1024 * 1024;
export const BUNDLE_MAX_FILES = 500;
/** Characters of a path inside the bundle, counted once a wrapping folder is gone (a downloaded ZIP's adds its name) */
export const BUNDLE_PATH_MAX = 240;

export interface BundleFile {
  path: string;
  data: Buffer;
}

export interface Bundle {
  manifest: SkillManifest;
  /** The Markdown of SKILL.md without its frontmatter: what goes into the prompt */
  body: string;
  /** Every file, SKILL.md included, sorted by path */
  files: BundleFile[];
  size: number;
  /** SHA-256 over paths and contents: equal content, equal hash */
  hash: string;
}


/**
 * A safe relative path, or null: no absolute paths, no `..`, no empty segments. Its length is checked by
 * parseBundle once a single wrapping folder is stripped (BUNDLE_PATH_MAX).
 */
export function normalizePath(raw: string): string | null {
  const path = raw.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!path || path.startsWith("/") || /^[a-zA-Z]:/.test(path) || path.includes("\0")) return null;
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return parts.join("/");
}

/** An archive over the limits of a bundle, or one that lies about itself: refused. */
export class BundleLimitError extends Error {}

/** Other archives are being packed or unpacked and enough wait already: try again soon. */
export class BundleBusyError extends Error {}

/** A SKILL.md is instructions, not material; references/ holds the long texts. */
export const SKILL_MD_MAX_BYTES = 1024 * 1024;

// One archive is unpacked at a time and one packed: zlib works in libuv's pool
// of four threads, which file reads and DNS lookups need too, and two of them
// stay free. A few more wait their turn; past them an upload or a download is
// refused at once instead of piling up in memory. Unpacking (uploads, checks)
// and packing (downloads) each have their own place, so downloads in a loop
// never make an upload answer busy.
const ARCHIVE_ACTIVE = 1;
const ARCHIVE_WAITING = 4;

class ArchiveSlot {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly busy: string) {}

  async take(): Promise<void> {
    if (this.active < ARCHIVE_ACTIVE) {
      this.active++;
      return;
    }
    if (this.queue.length >= ARCHIVE_WAITING) throw new BundleBusyError(this.busy);
    // release() hands its slot over: the count stays
    await new Promise<void>((resolve) => this.queue.push(resolve));
  }

  release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.active--;
  }
}

const unpacking = new ArchiveSlot("other bundles are being unpacked; try again in a moment");
const packing = new ArchiveSlot("other bundles are being packed; try again in a moment");

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/**
 * The files of a ZIP archive; directories are left out. Read here rather than
 * with a library, so that every limit holds while unpacking, not only before:
 * - count and declared sizes are checked on the central directory first;
 * - a stored entry must hold exactly what it declares;
 * - a deflated entry is inflated by Node's zlib with `maxOutputLength` at its
 *   declared size, which stops the moment an entry unpacks to more than it
 *   claims (a library that keeps inflating and drops the excess costs minutes
 *   of CPU on a hostile archive), and must then match size and CRC-32.
 * The work stays bounded too: entries may not overlap, so zlib reads all packed
 * data together at most once, and never more than the archive (about 12 MB
 * within the upload limit, under a second of work); a deflated entry may not be
 * packed more than an eighth larger than it declares (deflate grows data by a
 * few bytes per block at most), which trims what empty blocks can add; zlib runs
 * in its thread pool, not on the event loop, and one archive at a time.
 * Encrypted entries, ZIP64 and methods other than stored and deflate are refused.
 */
export async function unzipBundle(zip: Buffer): Promise<BundleFile[]> {
  await unpacking.take();
  try {
    return await readArchive(zip);
  } finally {
    unpacking.release();
  }
}

/**
 * The files of a bundle as skills.upload and skills.validate take it: a ZIP as Base64, or path → text, or
 * path → { base64 } for a binary file. A ZIP that cannot be read throws (BundleLimitError, BundleBusyError, or
 * what reading hit).
 */
export async function bundleFilesOf(input: { zip?: string | undefined; files?: Record<string, string | { base64: string }> | undefined }): Promise<BundleFile[]> {
  if (input.zip !== undefined) return unzipBundle(Buffer.from(input.zip, "base64"));
  return Object.entries(input.files ?? {}).map(([path, content]) => ({
    path,
    data: typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content.base64, "base64"),
  }));
}

async function readArchive(zip: Buffer): Promise<BundleFile[]> {
  const fail = (message: string): never => {
    throw new BundleLimitError(message);
  };
  // End of central directory: the last 22 bytes, or further back after a comment
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === EOCD) {
      end = i;
      break;
    }
  }
  if (end < 0) fail("not a ZIP archive (no end of central directory)");
  const total = zip.readUInt16LE(end + 10);
  const cdSize = zip.readUInt32LE(end + 12);
  const cdOffset = zip.readUInt32LE(end + 16);
  if (total === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) fail("ZIP64 archives are not supported");
  if (cdOffset + cdSize > end) fail("the central directory lies outside the archive");

  const entries: Array<{ name: string; method: number; size: number; originalSize: number; crc: number; offset: number }> = [];
  let declared = 0;
  let at = cdOffset;
  for (let n = 0; n < total; n++) {
    if (at + 46 > end || zip.readUInt32LE(at) !== CENTRAL) fail("the central directory is damaged");
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 20);
    const originalSize = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const offset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString(flags & 0x800 ? "utf8" : "latin1");
    at += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    if (flags & 0x1) fail(`entry "${name}" is encrypted`);
    if (method !== 0 && method !== 8) fail(`entry "${name}" uses compression method ${method}; only stored and deflate are read`);
    if (size === 0xffffffff || originalSize === 0xffffffff) fail("ZIP64 archives are not supported");
    if (method === 0 && size !== originalSize) fail(`entry "${name}" is stored with ${size} bytes but declares ${originalSize}`);
    if (method === 8 && size > originalSize + (originalSize >> 3) + 64) fail(`entry "${name}" is packed into ${size} bytes but declares only ${originalSize}`);
    entries.push({ name, method, size, originalSize, crc, offset });
    declared += originalSize;
    if (entries.length > BUNDLE_MAX_FILES) fail(`more than ${BUNDLE_MAX_FILES} files; a bundle holds at most ${BUNDLE_MAX_FILES}`);
    if (declared > BUNDLE_MAX_BYTES) fail(`more than ${BUNDLE_MAX_BYTES} bytes unpacked; a bundle version holds at most ${BUNDLE_MAX_BYTES} (10 MB)`);
  }

  // Where each entry's data lies; no two may share bytes
  const placed = entries
    .map((e) => {
      if (e.offset + 30 > cdOffset || zip.readUInt32LE(e.offset) !== LOCAL) fail(`entry "${e.name}" points outside the archive`);
      const start = e.offset + 30 + zip.readUInt16LE(e.offset + 26) + zip.readUInt16LE(e.offset + 28);
      if (start + e.size > cdOffset) fail(`entry "${e.name}" runs past its data`);
      return { ...e, start };
    })
    .sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < placed.length; i++) {
    const prev = placed[i - 1]!;
    if (placed[i]!.offset < prev.start + prev.size) fail(`entries "${prev.name}" and "${placed[i]!.name}" overlap`);
  }

  const files: BundleFile[] = [];
  for (const e of entries) {
    const at = placed.find((p) => p.name === e.name && p.offset === e.offset)!;
    const packed = zip.subarray(at.start, at.start + e.size);
    let data: Buffer;
    if (e.method === 0) data = Buffer.from(packed);
    else {
      try {
        data = await inflate(packed, { maxOutputLength: Math.max(e.originalSize, 1) });
      } catch (err) {
        const tooLarge = (err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE";
        return fail(tooLarge ? `entry "${e.name}" unpacks to more than the ${e.originalSize} bytes it declares` : `entry "${e.name}" cannot be unpacked`);
      }
    }
    if (data.length !== e.originalSize) fail(`entry "${e.name}" unpacks to ${data.length} bytes but declares ${e.originalSize}`);
    if (crc32(data) !== e.crc) fail(`entry "${e.name}" fails its checksum`);
    files.push({ path: e.name, data });
  }
  return files;
}

/**
 * A bundle version as a ZIP archive (the download on the skills page), what
 * unzipBundle reads: every file below one folder, the
 * bundle's name, as Agent Skills tools expect a skill and skills.upload strips
 * it again, names in UTF-8. Each file is deflated where that makes it smaller
 * and stored otherwise, all with one time (the version's), so a version packs
 * to the same bytes each time. No ZIP64: a bundle stays far below its limits
 * (500 files, 10 MB). zlib runs in its thread pool, one archive packed at a
 * time, in a place of its own beside unpacking.
 */
export async function zipBundle(files: readonly BundleFile[], opts: { folder?: string; modified?: Date } = {}): Promise<Buffer> {
  await packing.take();
  try {
    return await writeArchive(files, opts.folder ? `${opts.folder}/` : "", dosTime(opts.modified));
  } finally {
    packing.release();
  }
}

/** ZIP's MS-DOS stamp: a time without a zone in two-second steps from 1980, here in UTC, so the bytes do not depend on the server's zone */
function dosTime(at: Date | undefined): { time: number; date: number } {
  const d = at && !Number.isNaN(at.getTime()) && at.getUTCFullYear() >= 1980 ? at : new Date(Date.UTC(1980, 0, 1));
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((Math.min(d.getUTCFullYear(), 2107) - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

async function writeArchive(files: readonly BundleFile[], prefix: string, stamp: { time: number; date: number }): Promise<Buffer> {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(prefix + f.path, "utf8");
    const packed = f.data.length > 0 ? await deflate(f.data) : f.data;
    const method = packed.length < f.data.length ? 8 : 0;
    const body = method === 8 ? packed : f.data;
    const crc = crc32(f.data);
    // Version 2.0 to extract, names in UTF-8 (bit 11), the method, the stamp, CRC-32 and both sizes
    const fields = (head: Buffer, at: number): void => {
      head.writeUInt16LE(20, at);
      head.writeUInt16LE(0x0800, at + 2);
      head.writeUInt16LE(method, at + 4);
      head.writeUInt16LE(stamp.time, at + 6);
      head.writeUInt16LE(stamp.date, at + 8);
      head.writeUInt32LE(crc, at + 10);
      head.writeUInt32LE(body.length, at + 14);
      head.writeUInt32LE(f.data.length, at + 18);
      head.writeUInt16LE(name.length, at + 22);
    };
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    fields(local, 4);
    parts.push(local, name, body);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(CENTRAL, 0);
    // Made by Unix (3) with version 2.0, so the attributes below hold: a plain file, rw-r--r--
    entry.writeUInt16LE((3 << 8) | 20, 4);
    fields(entry, 6);
    entry.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** What one version of a bundle changes against another, file by file (the check before the upload) */
export interface BundleChanges {
  added: Array<{ path: string; size: number }>;
  removed: Array<{ path: string; size: number }>;
  /** Same path, other bytes: the size now and before */
  changed: Array<{ path: string; size: number; before: number }>;
  unchanged: number;
}

/** The files `after` adds, removes and changes against `before`, in the order of their paths */
export function bundleChanges(before: readonly BundleFile[], after: readonly BundleFile[]): BundleChanges {
  const old = new Map(before.map((f) => [f.path, f.data]));
  const now = new Set(after.map((f) => f.path));
  const changes: BundleChanges = { added: [], removed: [], changed: [], unchanged: 0 };
  for (const f of after) {
    const was = old.get(f.path);
    if (!was) changes.added.push({ path: f.path, size: f.data.length });
    else if (!was.equals(f.data)) changes.changed.push({ path: f.path, size: f.data.length, before: was.length });
    else changes.unchanged++;
  }
  for (const f of before) if (!now.has(f.path)) changes.removed.push({ path: f.path, size: f.data.length });
  const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  changes.added.sort(byPath);
  changes.removed.sort(byPath);
  changes.changed.sort(byPath);
  return changes;
}

function splitFrontmatter(text: string): { front: unknown; body: string } | string {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return "SKILL.md must start with a YAML frontmatter between two --- lines";
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return "the frontmatter of SKILL.md has no closing --- line";
  try {
    const front = yaml.load(normalized.slice(4, end));
    return { front, body: normalized.slice(end + 4).replace(/^[^\n]*\n/, "").trim() };
  } catch (err) {
    return `the frontmatter of SKILL.md is not valid YAML: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`;
  }
}

export function parseBundle(input: BundleFile[]): ParseResult<Bundle> {
  const issues: RegistryIssue[] = [];
  let files: BundleFile[] = [];
  for (const f of input) {
    const path = normalizePath(f.path);
    if (path === null) issues.push(keyed(f.path, "invalid", "issue.bundle_path"));
    else files.push({ path, data: f.data });
  }
  if (issues.length > 0) return { ok: false, issues };

  // ZIP tools like to wrap everything in one folder: strip it if SKILL.md sits right below
  if (!files.some((f) => f.path === "SKILL.md")) {
    const tops = new Set(files.map((f) => f.path.split("/")[0]));
    const [top] = [...tops];
    // Only when every path lies inside that folder: a file named like the folder itself
    // would otherwise be left with an empty path
    if (tops.size === 1 && top && files.every((f) => f.path.startsWith(`${top}/`)) && files.some((f) => f.path === `${top}/SKILL.md`)) {
      files = files.map((f) => ({ path: f.path.slice(top.length + 1), data: f.data }));
    }
  }
  // The length counts inside the bundle, without the folder: the ZIP skills.download makes comes back
  for (const f of files) {
    if (f.path.length > BUNDLE_PATH_MAX) issues.push(keyed(f.path, "invalid", "issue.bundle_path_long", { length: f.path.length, max: BUNDLE_PATH_MAX }));
  }
  if (issues.length > 0) return { ok: false, issues };
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.path)) issues.push(keyed(f.path, "duplicate", "issue.bundle_twice"));
    seen.add(f.path);
  }
  const size = files.reduce((n, f) => n + f.data.length, 0);
  if (files.length > BUNDLE_MAX_FILES) issues.push(keyed("", "invalid", "issue.bundle_files", { files: files.length, max: BUNDLE_MAX_FILES }));
  if (size > BUNDLE_MAX_BYTES) issues.push(keyed("", "invalid", "issue.bundle_size", { size, max: BUNDLE_MAX_BYTES }));
  const skillMd = files.find((f) => f.path === "SKILL.md");
  if (!skillMd) issues.push(keyed("SKILL.md", "missing", "issue.bundle_skill_md"));
  else if (skillMd.data.length > SKILL_MD_MAX_BYTES) {
    issues.push(keyed("SKILL.md", "invalid", "issue.skill_md_size", { size: skillMd.data.length, max: SKILL_MD_MAX_BYTES }));
  }
  if (issues.length > 0 || !skillMd) return { ok: false, issues };

  const split = splitFrontmatter(skillMd.data.toString("utf8"));
  if (typeof split === "string") return { ok: false, issues: [{ path: "SKILL.md", code: "invalid", message: split }] };
  const manifest = parseSkillManifest(split.front);
  if (!manifest.ok) {
    return { ok: false, issues: manifest.issues.map((i) => ({ ...i, path: formatPath(["SKILL.md", ...(i.path ? [i.path] : [])]) })) };
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash("sha256");
  for (const f of files) hash.update(f.path).update("\0").update(f.data).update("\0");
  return { ok: true, value: { manifest: manifest.value, body: split.body, files, size, hash: hash.digest("hex") } };
}
