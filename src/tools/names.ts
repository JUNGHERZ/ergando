// Name lookups that cannot hold up one another. Node's dns.lookup asks the
// system resolver on the thread pool (four threads, which reading files and
// crypto need too) and cannot be called off: a name whose server never
// answers holds its thread for as long as the system gives it, and one limit
// shared by the documents of OAuth clients (anyone on the internet may name
// one), webhooks, watchers and the egress proxy would let one of them hold up
// the others. Here every consumer has a pool of its own, and a lookup asks the
// name servers directly (c-ares, as dns.resolve does: no thread), for IPv4 and
// IPv6 at once, and is called off at its deadline.
//
// c-ares does not read /etc/hosts: localhost and *.localhost are loopback
// without asking (RFC 6761 §6.3), an IP address is itself, every other name
// comes from the name servers of /etc/resolv.conf (in a container Docker's).
// The callers check the addresses (isInternalAddress) and pin their
// connections to them.

import type { LookupAddress } from "node:dns";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

/** When one family has answered with addresses, the other gets this much longer (a server may drop AAAA questions) */
const OTHER_FAMILY_MS = 500;
/** One question waits at most this long for its answer (c-ares; the deadline calls it off earlier) */
const QUERY_TIMEOUT_MS = 5000;

/** Tests: the name servers to ask instead of the system's ("ip" or "ip:port"); null: the system's */
let servers: string[] | null = null;

export function useNameServers(list: string[] | null): void {
  servers = list;
}

type Settled = { ok: true; value: string[] } | { ok: false; error: unknown };

const settle = (p: Promise<string[]>): Promise<Settled> =>
  p.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );

/** The A and AAAA records of a name, asked at once on a resolver of its own, called off at the deadline */
async function ask(name: string, deadlineAt: number): Promise<LookupAddress[]> {
  const left = deadlineAt - Date.now();
  // The codes say it in every language (the egress proxy shows them in the web UI)
  if (left <= 0) throw Object.assign(new Error(`${name}: keine Zeit mehr für die Namensauflösung`), { code: "ETIMEOUT" });
  const resolver = new Resolver({ timeout: Math.max(1, Math.min(left, QUERY_TIMEOUT_MS)), tries: 1 });
  if (servers) resolver.setServers(servers);
  const deadline = setTimeout(() => resolver.cancel(), left);
  let grace: NodeJS.Timeout | undefined;
  const v4 = settle(resolver.resolve4(name));
  const v6 = settle(resolver.resolve6(name));
  for (const family of [v4, v6]) {
    void family.then((r) => {
      if (r.ok && r.value.length > 0 && !grace) grace = setTimeout(() => resolver.cancel(), OTHER_FAMILY_MS);
    });
  }
  try {
    const [a, b] = await Promise.all([v4, v6]);
    const found: LookupAddress[] = [...(a.ok ? a.value.map((address) => ({ address, family: 4 })) : []), ...(b.ok ? b.value.map((address) => ({ address, family: 6 })) : [])];
    if (found.length > 0) return found;
    const why = !a.ok ? a.error : !b.ok ? b.error : null;
    throw why instanceof Error ? why : Object.assign(new Error(`${name}: keine Adresse`), { code: "ENODATA" });
  } finally {
    clearTimeout(deadline);
    clearTimeout(grace);
  }
}

const LOOPBACK: readonly LookupAddress[] = [
  { address: "127.0.0.1", family: 4 },
  { address: "::1", family: 6 },
];

/** The lookups of one consumer: at most `max` at once, the others wait in order until their deadline */
export class NameLookups {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    readonly label: string,
    private readonly max: number,
  ) {}

  /** The addresses of a name, IPv4 first; rejects when there is none or the deadline (ms since the epoch) passes */
  async lookup(host: string, deadlineAt: number): Promise<LookupAddress[]> {
    const name = host.toLowerCase().replace(/\.$/, "");
    const literal = name.replace(/^\[|\]$/g, "");
    const family = isIP(literal);
    if (family !== 0) return [{ address: literal, family }];
    if (name === "localhost" || name.endsWith(".localhost")) return LOOPBACK.map((a) => ({ ...a }));
    await this.slot(deadlineAt);
    try {
      return await ask(name, deadlineAt);
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }

  /** A place among the lookups at once, in the order they came; none after the deadline */
  private async slot(deadlineAt: number): Promise<void> {
    if (this.running < this.max) {
      this.running++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const go = (): void => {
        clearTimeout(timer);
        this.running++;
        resolve();
      };
      const timer = setTimeout(() => {
        const at = this.waiting.indexOf(go);
        if (at >= 0) this.waiting.splice(at, 1);
        reject(Object.assign(new Error(`keine Namensauflösung frei in der Frist (${this.label})`), { code: "ETIMEOUT" }));
      }, Math.max(0, deadlineAt - Date.now()));
      this.waiting.push(go);
    });
  }
}

/** The documents of OAuth clients, which anyone may name: a pool of their own, so that they hold up nothing else */
export const documentNames = new NameLookups("Client-Dokumente", 4);
/** Outgoing webhooks and the http checks of watchers */
export const outboundNames = new NameLookups("Webhooks und Wächter", 8);
/** The egress proxy of the sandboxes */
export const egressNames = new NameLookups("Egress", 16);
/** External MCP servers and their authorization servers */
export const mcpNames = new NameLookups("MCP-Server", 8);
/** The files of skills libraries, such as Notion's signed links */
export const libraryNames = new NameLookups("Skill-Bibliotheken", 4);
