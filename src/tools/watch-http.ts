// The http check of a watcher: Ergando itself asks
// a page whether something changed, without a model and without code of the
// model. Because the agent names the address, the request is fenced in like
// an outgoing webhook: https on port 443 only, only hosts the agent's policy
// names (watch_hosts), every address the name resolves to checked (no private,
// loopback, link-local, carrier-grade NAT, multicast or cloud metadata
// address), the connection made only to the address that was checked, no
// redirects followed, a deadline and a limit on the answer's size.

import type { LookupAddress } from "node:dns";
import { request } from "node:https";
import { isIP } from "node:net";
import { outboundNames } from "./names.js";

/** How long one check may take */
export const CHECK_TIMEOUT_MS = 10_000;
/** The most of an answer a check reads */
export const CHECK_MAX_BYTES = 256 * 1024;

/** Why a watcher's address may not be checked, or null when it may (a host's addresses are checked on each request) */
export function urlProblem(raw: string, hosts: readonly string[]): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `„${raw.slice(0, 80)}“ ist keine Adresse.`;
  }
  if (url.protocol !== "https:") return "Nur https-Adressen lassen sich prüfen.";
  if (url.port !== "" && url.port !== "443") return "Nur Port 443 lässt sich prüfen.";
  if (url.username || url.password) return "Eine Adresse mit Zugangsdaten lässt sich nicht prüfen.";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isIP(host.replace(/^\[|\]$/g, ""))) return "Nur Hostnamen lassen sich prüfen, keine IP-Adressen.";
  if (!hosts.includes(host)) {
    return hosts.length === 0
      ? "Dieser Agent darf keine Seiten prüfen (policy.watch_hosts ist leer)."
      : `${host} steht nicht unter den Hosts, die dieser Agent prüfen darf (policy.watch_hosts: ${hosts.join(", ")}).`;
  }
  return null;
}

/** IPv4 as a 32-bit number */
function v4(address: string): number {
  return address.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

function inV4(address: string, cidr: string): boolean {
  const [base, bits] = cidr.split("/");
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (v4(address) & mask) >>> 0 === (v4(base ?? "0.0.0.0") & mask) >>> 0;
}

const BLOCKED_V4 = [
  "0.0.0.0/8", // this network
  "10.0.0.0/8", // private
  "100.64.0.0/10", // carrier-grade NAT
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local, cloud metadata
  "172.16.0.0/12", // private
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // documentation
  "192.168.0.0/16", // private
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // documentation
  "203.0.113.0/24", // documentation
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved, broadcast
];

/** IPv6 as eight 16-bit numbers (an IPv4 tail counts as two); null when it is none */
function hextets(address: string): number[] | null {
  let a = address.toLowerCase();
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (tail?.[1]) {
    if (isIP(tail[1]) !== 4) return null;
    const n = v4(tail[1]);
    a = `${a.slice(0, -tail[1].length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : null;
  const fill = rest === null ? 0 : 8 - head.length - rest.length;
  if (fill < 0 || (rest === null && head.length !== 8)) return null;
  const parts = [...head, ...Array<string>(fill).fill("0"), ...(rest ?? [])];
  const out = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN));
  return out.length === 8 && out.every((n) => Number.isInteger(n)) ? out : null;
}

/** The IPv4 address in the last two hextets */
const v4Of = (hi: number, lo: number): string => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/** An address a watcher must never reach: anything but the public internet */
export function isInternalAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return BLOCKED_V4.some((cidr) => inV4(address, cidr));
  if (family !== 6) return true;
  const h = hextets(address);
  if (!h) return true;
  const zeros = (n: number): boolean => h.slice(0, n).every((x) => x === 0);
  // Every form that carries IPv4 is judged as that IPv4: mapped ::ffff:a.b.c.d (also written
  // ::ffff:7f00:1), compatible ::a.b.c.d (with :: and ::1), translated ::ffff:0:a.b.c.d, and 6to4 2002:aabb:ccdd::/16
  if (zeros(5) && h[5] === 0xffff) return isInternalAddress(v4Of(h[6]!, h[7]!));
  if (zeros(6)) return isInternalAddress(v4Of(h[6]!, h[7]!));
  if (zeros(4) && h[4] === 0xffff && h[5] === 0) return isInternalAddress(v4Of(h[6]!, h[7]!));
  if (h[0] === 0x2002) return isInternalAddress(v4Of(h[1]!, h[2]!));
  const first = h[0]!;
  if (first === 0x64 && h[1] === 0xff9b) return true; // NAT64 64:ff9b::/96 and 64:ff9b:1::/48: they reach IPv4 behind them
  if (first === 0x2001 && h[1] === 0) return true; // Teredo 2001::/32: a tunnel to IPv4 that cannot be judged
  if (first === 0x2001 && h[1] === 0xdb8) return true; // documentation
  if (first === 0x100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // discard 100::/64
  if ((first & 0xfe00) === 0xfc00) return true; // unique local fc00::/7 (AWS metadata fd00:ec2::254 among them)
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // site-local fec0::/10 (deprecated, still routed in places)
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
}

export interface HttpAnswer {
  status: number;
  body: string;
}

/** A GET as a watcher makes it; throws with a reason the model and the log may read */
export type HttpGet = (url: string) => Promise<HttpAnswer>;

/**
 * A lookup for a request that answers only with these addresses, checked
 * before: a second lookup could answer differently. Node asks for all of them
 * when it races families (autoSelectFamily), so IPv4 and IPv6 both stay
 * possible.
 */
export function pinnedLookup(host: string, addresses: readonly LookupAddress[]): never {
  return ((_name: string, opts: { all?: boolean; family?: number }, cb: (err: Error | null, address: unknown, family?: number) => void) => {
    const pool = opts.family === 4 || opts.family === 6 ? addresses.filter((a) => a.family === opts.family) : addresses;
    if (pool.length === 0) {
      cb(Object.assign(new Error(`${host}: keine Adresse dieser Art`), { code: "ENOTFOUND" }), undefined);
      return;
    }
    if (opts.all) cb(null, pool.map((a) => ({ address: a.address, family: a.family })));
    else cb(null, pool[0]!.address, pool[0]!.family);
  }) as never;
}

/** A promise that gives up after `ms` */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Keine Antwort nach ${CHECK_TIMEOUT_MS / 1000} s.`)), Math.max(0, ms));
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * GET over https to a public address only: the name is resolved once (within
 * the check's deadline), every address checked, and the connection pinned to
 * these addresses; no redirect is followed (a 3xx is an answer like any
 * other), and the answer is cut off after CHECK_MAX_BYTES; the whole check,
 * lookup included, takes at most CHECK_TIMEOUT_MS.
 */
export const guardedGet: HttpGet = async (raw) => {
  const url = new URL(raw);
  const host = url.hostname.replace(/\.$/, "");
  const deadlineAt = Date.now() + CHECK_TIMEOUT_MS;
  const left = (): number => deadlineAt - Date.now();
  // The name servers asked directly, in the pool of webhooks and watchers, called off at the deadline
  let addresses: LookupAddress[];
  try {
    addresses = await outboundNames.lookup(host, deadlineAt);
  } catch {
    throw new Error(left() <= 0 ? `Keine Antwort nach ${CHECK_TIMEOUT_MS / 1000} s.` : `${host} lässt sich nicht auflösen.`);
  }
  const internal = addresses.find((a) => isInternalAddress(a.address));
  if (internal) throw new Error(`${host} zeigt auf eine interne Adresse (${internal.address}); geprüft wird nur im öffentlichen Netz.`);
  const budget = Math.max(1, left());
  return new Promise<HttpAnswer>((resolve, reject) => {
    const req = request(
      {
        protocol: "https:",
        hostname: host,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        servername: host,
        headers: { "user-agent": "Ergando-Waechter/1", accept: "*/*" },
        timeout: budget,
        // Only the addresses that were checked: a second lookup could answer differently
        lookup: pinnedLookup(host, addresses),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > CHECK_MAX_BYTES) {
            chunks.push(chunk.subarray(0, Math.max(0, CHECK_MAX_BYTES - (size - chunk.length))));
            res.destroy();
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    const deadline = setTimeout(() => req.destroy(new Error(`Keine Antwort nach ${CHECK_TIMEOUT_MS / 1000} s.`)), budget);
    req.on("timeout", () => req.destroy(new Error(`Keine Antwort nach ${CHECK_TIMEOUT_MS / 1000} s.`)));
    req.on("error", (err) => {
      clearTimeout(deadline);
      reject(err);
    });
    req.on("close", () => clearTimeout(deadline));
    req.end();
  });
};
