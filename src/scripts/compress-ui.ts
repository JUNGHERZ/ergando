// Packs the web UI for the images: beside each text file of a state of the
// interface (page, code, styles, SVG; the list the service worker loads,
// src/server/sw.ts) a Brotli and a gzip version of it. The server's static
// mount hands out the one the browser takes (preCompressed in
// src/server/app.ts), so app.js travels as about a sixth of its size, and
// nothing is packed while a request waits. gzip as well, because over plain
// http browsers do not offer Brotli (some do to localhost).
//
// Only while an image is built (docker/Dockerfile), never in a checkout: the
// server does not compare a packed file with its original, so one left beside
// a file that changed since would go on delivering the old code.
//
//   node dist/scripts/compress-ui.js <folder of the interface>

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { buildShellManifest } from "../server/sw.js";

/** Text; the images of a state (PNG, ICO) are packed already */
const TEXT = /\.(?:html|js|css|svg)$/;

/** What stands beside a file, by the ending @fastify/static looks for */
const PACKERS: ReadonlyArray<{ ext: ".br" | ".gz"; pack: (raw: Buffer) => Buffer }> = [
  {
    ext: ".br",
    pack: (raw) =>
      brotliCompressSync(raw, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      }),
  },
  { ext: ".gz", pack: (raw) => gzipSync(raw, { level: constants.Z_BEST_COMPRESSION }) },
];

export interface PackedFile {
  /** Relative to the folder, with `/` */
  file: string;
  raw: number;
  /** Sizes by ending; an ending is missing where packing saved nothing */
  packed: Partial<Record<".br" | ".gz", number>>;
}

/** Writes the packed versions beside the files; one that would not be smaller is left out, and an older one there goes */
export function compressUi(dir: string): PackedFile[] {
  return buildShellManifest(dir)
    .files.map((url) => url.replace(/^\/ui\//, ""))
    .filter((file) => TEXT.test(file))
    .map((file) => {
      const path = join(dir, file);
      const raw = readFileSync(path);
      const packed: PackedFile["packed"] = {};
      for (const { ext, pack } of PACKERS) {
        const data = pack(raw);
        if (data.length < raw.length) {
          writeFileSync(path + ext, data);
          packed[ext] = data.length;
        } else rmSync(path + ext, { force: true });
      }
      return { file, raw: raw.length, packed };
    });
}

if (process.argv[1]?.endsWith("compress-ui.js")) {
  try {
    const dir = process.argv[2];
    if (!dir) throw new Error("usage: node dist/scripts/compress-ui.js <folder of the interface>");
    const files = compressUi(resolve(dir));
    const kb = (n: number): string => `${Math.round(n / 1024)} KB`;
    const sum = (size: (f: PackedFile) => number): string => kb(files.reduce((total, f) => total + size(f), 0));
    console.log(`${files.length} files of the web UI: ${sum((f) => f.raw)}, Brotli ${sum((f) => f.packed[".br"] ?? f.raw)}, gzip ${sum((f) => f.packed[".gz"] ?? f.raw)}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}
