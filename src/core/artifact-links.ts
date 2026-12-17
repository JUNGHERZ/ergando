// Where a run's artifact can be fetched: over REST with the
// same bearer as the API, and as an MCP resource.

/** The download address: GET with the bearer, the file as it is */
export function artifactUrl(runId: string, path: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/artifacts/file?path=${encodeURIComponent(path)}`;
}

/** The MCP resource: ergando://runs/<run>/artifacts/<path> */
export function artifactUri(runId: string, path: string): string {
  return `ergando://runs/${encodeURIComponent(runId)}/artifacts/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** A resource URI back to run and path; null when it is none of Ergando's */
export function parseArtifactUri(uri: string): { runId: string; path: string } | null {
  const m = /^ergando:\/\/runs\/([^/]+)\/artifacts\/(.+)$/.exec(uri);
  if (!m) return null;
  try {
    return { runId: decodeURIComponent(m[1]!), path: m[2]!.split("/").map(decodeURIComponent).join("/") };
  } catch {
    return null;
  }
}
