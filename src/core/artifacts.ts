// The artifacts of runs: the files a run left in its sandbox's
// output folder, kept in GridFS (bucket `artifacts`) with the run and their
// path, so they outlive the sandbox and can be downloaded over REST and MCP.

import { createHash } from "node:crypto";
import { GridFSBucket, type Db, type ObjectId } from "mongodb";

export interface ArtifactInfo {
  run_id: string;
  /** Below the run's output folder, e.g. `protokoll.xlsx` or `anhang/liste.csv` */
  path: string;
  size: number;
  sha256: string;
  content_type: string;
  created_at: string;
}

interface ArtifactMeta {
  run_id: string;
  path: string;
  sha256: string;
  content_type: string;
}

interface ArtifactFile {
  _id: ObjectId;
  length: number;
  uploadDate: Date;
  metadata: ArtifactMeta;
}

const TYPES: Record<string, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  xml: "application/xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  svg: "image/svg+xml",
  zip: "application/zip",
};

/** A content type by the file's extension; unknown ones are bytes */
export function contentTypeOf(path: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  return TYPES[ext] ?? "application/octet-stream";
}

export class ArtifactStore {
  private readonly bucket: GridFSBucket;

  constructor(private readonly db: Db) {
    this.bucket = new GridFSBucket(db, { bucketName: "artifacts" });
  }

  async init(): Promise<void> {
    await this.db.collection("artifacts.files").createIndex({ "metadata.run_id": 1, "metadata.path": 1 });
  }

  private infoOf(f: ArtifactFile): ArtifactInfo {
    return {
      run_id: f.metadata.run_id,
      path: f.metadata.path,
      size: f.length,
      sha256: f.metadata.sha256,
      content_type: f.metadata.content_type,
      created_at: f.uploadDate.toISOString(),
    };
  }

  /** Keeps a run's files; one with a path the run has already replaces that one (a resumed run collects again) */
  async save(runId: string, files: ReadonlyArray<{ path: string; content: Buffer }>): Promise<ArtifactInfo[]> {
    const saved: ArtifactInfo[] = [];
    for (const f of files) {
      const old = await this.db.collection<ArtifactFile>("artifacts.files").find({ "metadata.run_id": runId, "metadata.path": f.path }).toArray();
      const meta: ArtifactMeta = { run_id: runId, path: f.path, sha256: createHash("sha256").update(f.content).digest("hex"), content_type: contentTypeOf(f.path) };
      const upload = this.bucket.openUploadStream(`${runId}/${f.path}`, { metadata: meta });
      await new Promise<void>((resolve, reject) => {
        upload.once("finish", () => resolve());
        upload.once("error", reject);
        upload.end(f.content);
      });
      for (const o of old) await this.bucket.delete(o._id).catch(() => undefined);
      saved.push({ run_id: runId, path: f.path, size: f.content.length, sha256: meta.sha256, content_type: meta.content_type, created_at: new Date().toISOString() });
    }
    return saved;
  }

  async list(runId: string): Promise<ArtifactInfo[]> {
    const files = await this.db
      .collection<ArtifactFile>("artifacts.files")
      .find({ "metadata.run_id": runId })
      .sort({ "metadata.path": 1, uploadDate: -1 })
      .toArray();
    // The newest of each path (a replaced one may linger a moment)
    const seen = new Set<string>();
    return files.filter((f) => !seen.has(f.metadata.path) && seen.add(f.metadata.path)).map((f) => this.infoOf(f));
  }

  /** The newest artifacts of all runs, for MCP's resources/list */
  async recent(limit: number): Promise<ArtifactInfo[]> {
    const files = await this.db.collection<ArtifactFile>("artifacts.files").find({}).sort({ uploadDate: -1 }).limit(limit).toArray();
    return files.map((f) => this.infoOf(f));
  }

  private async newest(runId: string, path: string): Promise<ArtifactFile | null> {
    return this.db.collection<ArtifactFile>("artifacts.files").findOne({ "metadata.run_id": runId, "metadata.path": path }, { sort: { uploadDate: -1 } });
  }

  /** One file whole, or null; with `maxBytes`, null for a larger one is not given: the caller checks `info.size` first */
  async read(runId: string, path: string): Promise<{ info: ArtifactInfo; content: Buffer } | null> {
    const file = await this.newest(runId, path);
    if (!file) return null;
    const chunks: Buffer[] = [];
    for await (const c of this.bucket.openDownloadStream(file._id)) chunks.push(c as Buffer);
    return { info: this.infoOf(file), content: Buffer.concat(chunks) };
  }

  async info(runId: string, path: string): Promise<ArtifactInfo | null> {
    const file = await this.newest(runId, path);
    return file ? this.infoOf(file) : null;
  }

  /** A file as a stream, for downloads */
  async open(runId: string, path: string): Promise<{ info: ArtifactInfo; stream: NodeJS.ReadableStream } | null> {
    const file = await this.newest(runId, path);
    if (!file) return null;
    return { info: this.infoOf(file), stream: this.bucket.openDownloadStream(file._id) };
  }
}
