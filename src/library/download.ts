// Downloading a library entry's ZIP through a guarded fetch:
// https only, a host name (no IP address) whose every address is public, the
// connection pinned to the addresses checked, no redirect followed, a size cap
// and a deadline. Notion hands out its files as short-lived signed links; only
// a test's fake (ERGANDO_NOTION_API_URL) is fetched without the guard, and only
// at its own address.

import { request } from "node:https";
import { isIP } from "node:net";
import { said, SaidError } from "../i18n/said.js";
import { testBase } from "../notion/client.js";
import type { LookupAddress } from "node:dns";
import { libraryNames } from "../tools/names.js";
import { isInternalAddress, pinnedLookup } from "../tools/watch-http.js";

export type Download = (url: string, maxBytes: number) => Promise<Buffer>;

const TIMEOUT_MS = 30_000;

function fail(key: "download.https_only" | "download.ip_literal" | "download.unresolved" | "download.internal" | "download.status" | "download.too_large" | "download.timeout" | "download.failed", params?: Record<string, string | number>): SaidError {
  return new SaidError(said(key, params));
}

/** A fake's file: the plain fetch, no redirect, the same cap */
async function fromTestBase(url: string, maxBytes: number): Promise<Buffer> {
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status !== 200) throw fail("download.status", { status: res.status });
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > maxBytes) throw fail("download.too_large", { max: Math.round(maxBytes / (1024 * 1024)) });
  return data;
}

export const guardedDownload: Download = async (raw, maxBytes) => {
  const base = testBase();
  if (base && raw.startsWith(`${base}/`)) return fromTestBase(raw, maxBytes);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw fail("download.https_only");
  }
  if (url.protocol !== "https:") throw fail("download.https_only");
  const host = url.hostname.replace(/\.$/, "");
  if (isIP(host.replace(/^\[|\]$/g, "")) !== 0) throw fail("download.ip_literal");
  const deadlineAt = Date.now() + TIMEOUT_MS;
  const left = (): number => deadlineAt - Date.now();
  let addresses: LookupAddress[];
  try {
    // The name servers asked directly, in a pool of its own, called off at the deadline
    addresses = await libraryNames.lookup(host, Date.now() + Math.max(1, left()));
  } catch {
    throw fail("download.unresolved", { host });
  }
  if (addresses.length === 0) throw fail("download.unresolved", { host });
  const internal = addresses.find((a) => isInternalAddress(a.address));
  if (internal) throw fail("download.internal", { host, address: internal.address });
  const budget = Math.max(1, left());
  return new Promise<Buffer>((resolve, reject) => {
    const req = request(
      {
        protocol: "https:",
        hostname: host,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        servername: host,
        headers: { "user-agent": "Ergando", accept: "*/*" },
        timeout: budget,
        lookup: pinnedLookup(host, addresses),
      },
      (res) => {
        // No redirect is followed: a 3xx is an answer like any other
        if (res.statusCode !== 200) {
          res.resume();
          reject(fail("download.status", { status: res.statusCode ?? 0 }));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            reject(fail("download.too_large", { max: Math.round(maxBytes / (1024 * 1024)) }));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.on("error", (err) => reject(fail("download.failed", { reason: err.message })));
      },
    );
    const deadline = setTimeout(() => req.destroy(fail("download.timeout", { seconds: TIMEOUT_MS / 1000 })), budget);
    req.on("timeout", () => req.destroy(fail("download.timeout", { seconds: TIMEOUT_MS / 1000 })));
    req.on("error", (err) => {
      clearTimeout(deadline);
      reject(err instanceof SaidError ? err : fail("download.failed", { reason: err.message }));
    });
    req.on("close", () => clearTimeout(deadline));
    req.end();
  });
};
