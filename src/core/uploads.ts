// One-time upload addresses: a client that cannot send a large file as Base64
// inside a call (an MCP tool call, a script) asks uploads.create for an
// address, PUTs the file there without a bearer (the address is the key,
// once, for 15 minutes), and names the upload in agents.run. The database
// knows only the address's hash; the file waits under
// DATA_DIR/pending-uploads until a run takes it, at most an hour.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "mongodb";
import { uuidv7 } from "./ids.js";

/** An address takes its file for this long; the file waits for a run for this long */
export const UPLOAD_OPEN_MS = 15 * 60_000;
export const UPLOAD_KEEP_MS = 60 * 60_000;
/** Uploads one token may have waiting (open or sent, not taken): each up to 10 MB */
export const UPLOADS_PER_OWNER = 20;

/** Too many uploads wait for this token already */
export class UploadsFullError extends Error {}

interface UploadDoc {
  _id: string;
  token_hash: string;
  filename: string;
  content_type: string;
  max_bytes: number;
  /** Who asked for it: only that caller's runs take it */
  owner: string;
  state: "open" | "ready";
  created_at: Date;
  /** Until when the PUT, then until when a run may take it */
  expires_at: Date;
  size?: number;
  sha256?: string;
}

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");

export type PutResult = { ok: true; size: number } | { ok: false; why: "unknown" | "used" | "expired" | "too_large" };

export class UploadStore {
  constructor(
    private readonly db: Db,
    private readonly dir: string,
  ) {}

  private get col() {
    return this.db.collection<UploadDoc>("uploads");
  }

  async init(): Promise<void> {
    await this.col.createIndex({ token_hash: 1 }, { unique: true });
    await this.col.createIndex({ expires_at: 1 });
  }

  /** Expired uploads and their files go */
  async sweep(now = new Date()): Promise<number> {
    const old = await this.col.find({ expires_at: { $lt: now } }, { projection: { _id: 1 } }).toArray();
    for (const u of old) {
      await rm(join(this.dir, u._id), { force: true }).catch(() => undefined);
      await this.col.deleteOne({ _id: u._id });
    }
    return old.length;
  }

  async create(opts: { filename: string; content_type?: string; max_bytes: number; owner: string }): Promise<{ id: string; token: string; expires_at: string }> {
    await this.sweep();
    if ((await this.col.countDocuments({ owner: opts.owner })) >= UPLOADS_PER_OWNER) {
      throw new UploadsFullError(`${UPLOADS_PER_OWNER} uploads wait for this token already`);
    }
    const id = uuidv7();
    const token = randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + UPLOAD_OPEN_MS);
    await this.col.insertOne({
      _id: id,
      token_hash: hash(token),
      filename: opts.filename,
      content_type: opts.content_type ?? "application/octet-stream",
      max_bytes: opts.max_bytes,
      owner: opts.owner,
      state: "open",
      created_at: new Date(),
      expires_at: expires,
    });
    return { id, token, expires_at: expires.toISOString() };
  }

  /** Whether an address takes a file now, and up to how many bytes; read before the body is (put checks again) */
  async check(token: string): Promise<{ ok: true; max_bytes: number } | { ok: false; why: "unknown" | "used" | "expired" }> {
    const doc = await this.col.findOne({ token_hash: hash(token) }, { projection: { state: 1, expires_at: 1, max_bytes: 1 } });
    if (!doc) return { ok: false, why: "unknown" };
    if (doc.state !== "open") return { ok: false, why: "used" };
    if (doc.expires_at.getTime() < Date.now()) return { ok: false, why: "expired" };
    return { ok: true, max_bytes: doc.max_bytes };
  }

  /** The file for an address, once: later PUTs, an expired address and a larger file are refused */
  async put(token: string, body: Buffer): Promise<PutResult> {
    const doc = await this.col.findOne({ token_hash: hash(token) });
    if (!doc) return { ok: false, why: "unknown" };
    if (doc.state !== "open") return { ok: false, why: "used" };
    if (doc.expires_at.getTime() < Date.now()) return { ok: false, why: "expired" };
    if (body.length > doc.max_bytes) return { ok: false, why: "too_large" };
    // One PUT wins: the state changes before the file is written
    const won = await this.col.updateOne(
      { _id: doc._id, state: "open" },
      { $set: { state: "ready", size: body.length, sha256: createHash("sha256").update(body).digest("hex"), expires_at: new Date(Date.now() + UPLOAD_KEEP_MS) } },
    );
    if (won.modifiedCount !== 1) return { ok: false, why: "used" };
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, doc._id), body);
    return { ok: true, size: body.length };
  }

  /** The sizes of uploads this caller could take now (sent, not expired, its own): read before any is taken */
  async sizes(ids: string[], owner: string): Promise<Map<string, number>> {
    const docs = await this.col.find({ _id: { $in: ids }, owner, state: "ready", expires_at: { $gte: new Date() } }, { projection: { size: 1 } }).toArray();
    return new Map(docs.map((d) => [d._id, d.size ?? 0]));
  }

  /** An uploaded file for a run of the same caller, taken once; null when there is none (or not yet, or not theirs) */
  async take(id: string, owner: string): Promise<{ filename: string; content_type: string; data: Buffer } | null> {
    const doc = await this.col.findOneAndDelete({ _id: id, owner, state: "ready", expires_at: { $gte: new Date() } });
    if (!doc) return null;
    const path = join(this.dir, doc._id);
    try {
      const data = await readFile(path);
      return { filename: doc.filename, content_type: doc.content_type, data };
    } finally {
      await rm(path, { force: true }).catch(() => undefined);
    }
  }

  /** Puts an upload back that a run could not take after all (agents.run failed after taking it) */
  async restore(id: string, owner: string, file: { filename: string; content_type: string; data: Buffer }): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, id), file.data);
    await this.col.insertOne({
      _id: id,
      token_hash: hash(randomBytes(32).toString("base64url")),
      filename: file.filename,
      content_type: file.content_type,
      max_bytes: file.data.length,
      owner,
      state: "ready",
      created_at: new Date(),
      expires_at: new Date(Date.now() + UPLOAD_KEEP_MS),
      size: file.data.length,
    });
  }
}
