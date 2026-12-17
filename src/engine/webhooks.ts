// Outgoing webhooks: outside systems such as n8n, Notion or
// other agents learn of a run's end, its escalation or its wait for an
// approval without asking. A subscription names an address, the events it
// wants and, if it likes, the agents. The delivery is written in the
// transaction of the change it tells of (store.queueDeliveries), so none is
// lost while no process sends and none is made twice; this sender in the
// daemon takes the due ones and posts them.
//
// Each post is signed: X-Ergando-Signature: t=<unix seconds>,v1=<hex
// HMAC-SHA256 of "<t>.<body>" with the subscription's secret>, the time
// against replays; X-Ergando-Delivery carries the delivery's id, the same in
// every try, so a receiver tells doubles apart. A try that fails comes again
// later, waiting longer each time, for up to 24 hours. Only https to public
// addresses (every address the name resolves to is checked, the connection
// pinned to them, no redirects); http only to localhost when
// ERGANDO_WEBHOOK_ALLOW_LOCAL is set (development and tests).

import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { DeliveryAttempt, DeliveryRow, StateStore, WebhookRow } from "../core/store.js";
import { SecretBox, WrongMasterKey } from "../core/secret-box.js";
import { isInternalAddress, pinnedLookup } from "../tools/watch-http.js";
import { outboundNames } from "../tools/names.js";
import { redact } from "../api/export.js";

/** How long one post may take, the name lookup included */
export const POST_TIMEOUT_MS = 10_000;
/** How long a delivery is tried */
export const DELIVERY_WINDOW_MS = 24 * 3_600_000;
/** The first wait after a failed try; each next one three times as long, at most MAX_RETRY_MS */
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 4 * 3_600_000;
/** Deliveries taken per round, and posted side by side */
const PER_ROUND = 10;
const AT_ONCE = 4;
/** How long a taken delivery belongs to this process */
const LEASE_MS = 60_000;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Why an address may not receive webhooks */
export type WebhookUrlProblem = { code: "invalid" | "https" | "credentials" | "ip" | "internal"; message: string };

/** Why an address may not receive webhooks, or null when it may (its addresses are checked on each post) */
export function webhookUrlProblem(raw: string, allowLocal: boolean): WebhookUrlProblem | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { code: "invalid", message: `„${raw.slice(0, 80)}“ ist keine Adresse.` };
  }
  if (url.username || url.password) return { code: "credentials", message: "Eine Adresse mit Zugangsdaten nimmt Ergando nicht." };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const local = LOCAL_HOSTS.has(host);
  if (url.protocol === "http:") return allowLocal && local ? null : { code: "https", message: "Nur https-Adressen (http nur für localhost in der Entwicklung)." };
  if (url.protocol !== "https:") return { code: "https", message: "Nur https-Adressen." };
  if (local) return allowLocal ? null : { code: "internal", message: "Eine interne Adresse empfängt keine Webhooks." };
  if (isIP(host.replace(/^\[|\]$/g, ""))) return { code: "ip", message: "Nur Hostnamen, keine IP-Adressen." };
  return null;
}

/**
 * The addresses a host of a webhook resolves to now, checked: an address
 * inside is refused (each post checks again). Null for localhost when allowed.
 */
export async function webhookAddresses(raw: string, allowLocal: boolean): Promise<{ problem: WebhookUrlProblem | { code: "unresolved"; message: string } } | null> {
  const url = new URL(raw);
  const host = url.hostname.replace(/\.$/, "");
  if (allowLocal && LOCAL_HOSTS.has(host.toLowerCase())) return null;
  let addresses: Awaited<ReturnType<typeof outboundNames.lookup>>;
  try {
    // In the pool of webhooks and watchers: what anyone else looks up cannot hold it up
    addresses = await outboundNames.lookup(host, Date.now() + POST_TIMEOUT_MS);
  } catch {
    return { problem: { code: "unresolved", message: `${host} lässt sich nicht auflösen.` } };
  }
  if (addresses.length === 0) return { problem: { code: "unresolved", message: `${host} lässt sich nicht auflösen.` } };
  const internal = addresses.find((a) => isInternalAddress(a.address));
  return internal ? { problem: { code: "internal", message: `${host} zeigt auf eine interne Adresse (${internal.address}); Webhooks gehen nur ins öffentliche Netz.` } } : null;
}

/** A post as the sender makes it; throws with a reason the log may read. Tests put a fake here. */
export type WebhookPost = (url: string, body: string, headers: Record<string, string>, opts: { allowLocal: boolean }) => Promise<{ status: number }>;

/** A permanent problem: trying again changes nothing */
class Permanent extends Error {}

/** A POST to a public address only (or to localhost when allowed), pinned to the addresses checked, no redirects */
export const guardedPost: WebhookPost = async (raw, body, headers, opts) => {
  const problem = webhookUrlProblem(raw, opts.allowLocal);
  if (problem) throw new Permanent(problem.message);
  const url = new URL(raw);
  const host = url.hostname.replace(/\.$/, "");
  const deadlineAt = Date.now() + POST_TIMEOUT_MS;
  const left = (): number => deadlineAt - Date.now();
  const local = opts.allowLocal && LOCAL_HOSTS.has(host.toLowerCase());
  let lookup: never | undefined;
  if (!local) {
    let addresses: Awaited<ReturnType<typeof outboundNames.lookup>>;
    try {
      addresses = await outboundNames.lookup(host, deadlineAt);
    } catch {
      throw new Error(left() <= 0 ? `Keine Antwort nach ${POST_TIMEOUT_MS / 1000} s.` : `${host} lässt sich nicht auflösen.`);
    }
    const internal = addresses.find((a) => isInternalAddress(a.address));
    if (internal) throw new Permanent(`${host} zeigt auf eine interne Adresse (${internal.address}); Webhooks gehen nur ins öffentliche Netz.`);
    lookup = pinnedLookup(host, addresses);
  }
  const budget = Math.max(1, left());
  const request = url.protocol === "http:" ? httpRequest : httpsRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port || (url.protocol === "http:" ? 80 : 443),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        ...(url.protocol === "https:" ? { servername: host } : {}),
        headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
        timeout: budget,
        ...(lookup ? { lookup } : {}),
      },
      (res) => {
        // The answer's body says nothing Ergando needs: read and dropped
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
        res.on("error", reject);
      },
    );
    const deadline = setTimeout(() => req.destroy(new Error(`Keine Antwort nach ${POST_TIMEOUT_MS / 1000} s.`)), budget);
    req.on("timeout", () => req.destroy(new Error(`Keine Antwort nach ${POST_TIMEOUT_MS / 1000} s.`)));
    req.on("error", (err) => {
      clearTimeout(deadline);
      reject(err);
    });
    req.on("close", () => clearTimeout(deadline));
    req.end(body);
  });
};

/**
 * The body a delivery goes out with: the run in it blacked out and cut like
 * runs.export does (its subject and detail are free text);
 * anything else as it was written.
 */
export function bodyOf(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as { run?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || !parsed.run) return payload;
    return JSON.stringify({ ...parsed, run: redact(parsed.run) });
  } catch {
    return payload;
  }
}

/** The signature header of a body: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>"> */
export function signature(secret: string, body: string, unixSeconds: number): string {
  return `t=${unixSeconds},v1=${createHmac("sha256", secret).update(`${unixSeconds}.${body}`).digest("hex")}`;
}

/** What binds a subscription's sealed secret to it */
export const secretBinding = (webhookId: string): string => `webhook:${webhookId}`;

export interface SenderDeps {
  store: StateStore;
  /** Opens the subscriptions' secrets; null without ERGANDO_MASTER_KEY */
  box: SecretBox | null;
  /** This process, for the deliveries it takes */
  owner: string;
  log: (line: string) => void;
  allowLocal: boolean;
  post?: WebhookPost;
  now?: () => number;
  /** The first wait after a failed try (tests make it short) */
  firstRetryMs?: number;
}

export class WebhookSender {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = true;
  /** Tests under way (webhooks.test): stopping waits for them too */
  private readonly tests = new Set<Promise<unknown>>();

  constructor(private readonly deps: SenderDeps) {}

  start(everyMs = 3_000): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.timer = setInterval(() => this.kick(), everyMs);
    this.timer.unref?.();
    this.kick();
  }

  /** Takes nothing new; a round under way ends first */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.running) await this.running;
    await Promise.allSettled([...this.tests]);
  }

  /** Posting soon, unless it is under way */
  kick(): void {
    if (this.running || this.stopped) return;
    this.running = this.pump()
      .catch((err: unknown) => this.deps.log(`✖ Webhooks: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        this.running = null;
      });
  }

  /**
   * Keeps up to AT_ONCE deliveries under way, one per subscription at a time,
   * and takes the next due one as soon as a place is free; ends when nothing is
   * due and nothing is under way, or when the sender stops (it lets those under
   * way end). Rounds of ten that wait for their slowest post would let a
   * receiver that never answers slow every subscription to a few deliveries a
   * minute.
   */
  private async pump(): Promise<void> {
    const underway = new Map<Promise<void>, string>();
    for (;;) {
      if (!this.stopped && underway.size < AT_ONCE) {
        const busy = [...new Set(underway.values())];
        const [d] = await this.deps.store.claimDeliveries(this.deps.owner, 1, LEASE_MS, { webhooks: busy });
        if (!d) {
          // A delivery that ended while the claim ran freed its subscription: look again before waiting, or the
          // others of that subscription would wait for whatever is still under way (a receiver that hangs)
          const still = new Set(underway.values());
          if (busy.some((w) => !still.has(w))) continue;
        }
        if (d) {
          const done: Promise<void> = this.deliver(d)
            .then(
              () => undefined,
              (err: unknown) => this.deps.log(`✖ Webhook ${d.webhook_id}: Zustellung ${d.id}: ${err instanceof Error ? err.message : String(err)}`),
            )
            .finally(() => underway.delete(done));
          underway.set(done, d.webhook_id);
          continue;
        }
      }
      if (underway.size === 0) return;
      await Promise.race(underway.keys());
    }
  }

  /**
   * Posts the deliveries due now, a few at a time, each batch to its end even
   * when one fails (with Promise.all the others would run on
   * unawaited); returns how many it tried. Tests call it directly.
   */
  async round(): Promise<number> {
    const due = await this.deps.store.claimDeliveries(this.deps.owner, PER_ROUND, LEASE_MS);
    for (let i = 0; i < due.length; i += AT_ONCE) {
      for (const r of await Promise.allSettled(due.slice(i, i + AT_ONCE).map((d) => this.deliver(d)))) {
        if (r.status === "rejected") this.deps.log(`✖ Webhooks: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
      }
    }
    return due.length;
  }

  /** webhooks.test: a ping to the subscription now, one try, noted like any delivery; stopping waits for it */
  async test(hook: WebhookRow): Promise<{ delivery: DeliveryRow; attempt: DeliveryAttempt }> {
    const work = (async () => {
      const at = new Date(this.now()).toISOString();
      const { payload, ...delivery } = await this.deps.store.addDelivery({
        webhook_id: hook.id,
        event: "ping",
        owner: this.deps.owner,
        leaseMs: LEASE_MS,
        body: (id) => JSON.stringify({ id, event: "ping", created_at: at, webhook: hook.id }),
      });
      const attempt = await this.deliver({ ...delivery, payload });
      const done = (await this.deps.store.listDeliveries({ webhook: hook.id, limit: 1 })).find((x) => x.id === delivery.id);
      return { delivery: done ?? { ...delivery, attempts: [attempt] }, attempt };
    })();
    this.tests.add(work);
    try {
      return await work;
    } finally {
      this.tests.delete(work);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** One try of a delivery this process holds: posted and noted, delivered, to try again later or given up */
  private async deliver(d: DeliveryRow & { payload: string }): Promise<DeliveryAttempt> {
    const { store, box, owner } = this.deps;
    const started = this.now();
    const attempt = (status: number | null, error?: string): DeliveryAttempt => ({ at: new Date(started).toISOString(), status, ...(error ? { error } : {}), ms: Math.max(0, this.now() - started) });
    const hook = await store.getWebhook(d.webhook_id);
    if (!hook) {
      const a = attempt(null, "Das Abo gibt es nicht mehr.");
      await store.finishDelivery(d.id, owner, a, { failed: true });
      return a;
    }
    let result: DeliveryAttempt;
    let permanent = false;
    try {
      if (!box) throw new Error("ERGANDO_MASTER_KEY ist nicht gesetzt: ohne ihn lässt sich nicht signieren.");
      const secret = box.open(hook.secret, secretBinding(hook.id));
      const body = bodyOf(d.payload);
      const headers = {
        "content-type": "application/json",
        "user-agent": "Ergando-Webhook/1",
        "x-ergando-event": d.event,
        "x-ergando-delivery": d.id,
        "x-ergando-signature": signature(secret, body, Math.floor(this.now() / 1000)),
      };
      const res = await (this.deps.post ?? guardedPost)(hook.url, body, headers, { allowLocal: this.deps.allowLocal });
      result = attempt(res.status, res.status >= 200 && res.status < 300 ? undefined : `HTTP ${res.status}`);
      // 410 Gone: the receiver says it will never take this one
      permanent = res.status === 410;
    } catch (err) {
      result = attempt(null, err instanceof Error ? err.message : String(err));
      permanent = err instanceof Permanent;
      if (err instanceof WrongMasterKey) this.deps.log(`✖ Webhook ${hook.id}: ${err.message}`);
    }
    const ok = result.status !== null && result.status >= 200 && result.status < 300;
    if (ok) {
      await store.finishDelivery(d.id, owner, result, { delivered: true });
      return result;
    }
    // Waiting longer each time, for up to 24 hours from the change it tells of
    const wait = Math.min((this.deps.firstRetryMs ?? FIRST_RETRY_MS) * 3 ** d.attempts.length, MAX_RETRY_MS);
    const next = this.now() + wait;
    // A test ping has its one try, not retries for a day
    if (d.event === "ping") {
      await store.finishDelivery(d.id, owner, result, { failed: true });
    } else if (permanent || next - Date.parse(d.created_at) > DELIVERY_WINDOW_MS) {
      await store.finishDelivery(d.id, owner, result, { failed: true });
      this.deps.log(`⚠️  Webhook ${hook.id}: Zustellung ${d.id} (${d.event}) aufgegeben: ${result.error ?? ""}`);
    } else {
      await store.finishDelivery(d.id, owner, result, { retry_at: new Date(next).toISOString() });
    }
    return result;
  }
}
