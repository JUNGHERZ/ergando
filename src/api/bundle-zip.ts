// A version of a skill bundle as a ZIP, to download the
// bundle: skills.download gives it as Base64 over REST and MCP, and
// GET /api/skills/<name>/download/file gives it as it is, like the download of
// a run's artifact. The archive holds the files below a folder named after the
// bundle, so skills.upload takes it back as the same content.

import type { Registry } from "../registry/store.js";
import { zipBundle } from "../registry/bundle.js";

/** The largest ZIP skills.download gives in its answer, as runs.artifacts does with a file; a larger one over the download address */
export const BUNDLE_ZIP_READ_MAX = 10 * 1024 * 1024;

/** The download address: GET with the same bearer, the ZIP as it is */
export function bundleZipUrl(name: string, version: number): string {
  return `/api/skills/${encodeURIComponent(name)}/download/file?version=${version}`;
}

export interface BundleZip {
  name: string;
  version: number;
  /** <name>-v<version>.zip */
  filename: string;
  /** How many files it holds */
  files: number;
  zip: Buffer;
}

/**
 * The ZIP of a bundle's version (default: the current one), stamped with the
 * time the version was saved; null when there is no such bundle or version.
 * Only that version is read (not every version with its
 * SKILL.md). Throws BundleBusyError while enough other downloads wait for
 * their turn; uploads have a place of their own.
 */
export async function bundleZip(registry: Registry, name: string, version?: number): Promise<BundleZip | null> {
  const found = await registry.skillVersionFiles(name, version);
  if (!found) return null;
  const zip = await zipBundle(found.files, { folder: name, modified: new Date(found.created_at) });
  return { name, version: found.version, filename: `${name}-v${found.version}.zip`, files: found.files.length, zip };
}
