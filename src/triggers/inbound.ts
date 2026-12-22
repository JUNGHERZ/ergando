// Mail that comes in by itself: over Ergando's own SMTP
// receiver (sources of kind smtp) or as a signed post of Mailverse's
// Mail-to-API (kind mailverse). Both hand the raw mail to one core,
// ingestRawMail, with what the transport knows (the client's address, its
// HELO, MAIL FROM, the recipients, Mailverse's verdict and the From it read).
// The sender is checked first (unless Mailverse checked it): a check that DNS
// could not finish stores nothing (the SMTP receiver answers 451, the sender
// tries again). Then the mail is read as the IMAP path reads it, at most two
// at once, keeps its raw source and attachments like an IMAP item, and carries
// its sender check; its sender is the one author DMARC evaluated (empty when
// the From names none, mail-author.ts), never the header's text. Its item ID
// comes per source through Ergando's one ID builder from its Message-ID (none
// or an empty one: from its bytes) together with the author's domain and
// whether the check passed, so a forged mail that comes first cannot take the
// ID of the real one; its mailId and conversation keep the plain Message-ID.
// It is in the inbox before the transport answers; a mail the
// source has already is counted as a repeat and never routed twice. Neither
// kind collects anything: a pass finds their items in the inbox, and a fresh
// one wakes a routing pass.

import { Resolver } from "node:dns/promises";
import type { DNSResolver } from "mailauth";
import type { Db } from "mongodb";
import { itemId } from "../core/ids.js";
import type { InboxStore } from "../core/inbox.js";
import type { MailMessage } from "../core/types.js";
import { said, SaidError, type Text } from "../i18n/said.js";
import { contentId, parseRawMail } from "../tools/mail-raw.js";
import { headerSize, readMailHead } from "./mail-author.js";
import { authMeta, checkSender, mailverseVerdict, type DnsSource, type SenderAuth } from "./sender-auth.js";
import { MAILVERSE_SECRET_RE, verifyMailverseSignature } from "./mailverse.js";
import { SmtpReceiver, type SmtpReceiverDeps, type SmtpReceiverOptions, type SmtpReceiverState } from "./smtp-receiver.js";
import { bareMessageId, elapsed, mailToItem, type IncomingItem, type SourceTestResult, type TestStep, type TriggerSource } from "./types.js";

/** The folder of a mail that lies in no mailbox: a trigger's `match.folder: INBOX` takes it */
export const INBOUND_FOLDER = "INBOX";

/** What a delivery of one mail knows */
export interface RawMailDelivery {
  /** The sources it is for, each once, with the addresses it reached them by */
  targets: ReadonlyArray<{ source: string; recipients: readonly string[] }>;
  /** The mail as it came (RFC822) */
  raw: Buffer;
  transport: "smtp" | "mailverse";
  envelope: { mailFrom: string; remoteIp?: string; helo?: string; tls?: boolean };
  /** Mailverse's verdict; without it Ergando checks the sender itself (smtp) */
  auth?: SenderAuth;
  /** The From address the verdict in `auth` was reached for (Mailverse's headers.from.address) */
  authAuthor?: string;
}

/** What became of it: per source the item's ID and whether it was new, and the sender check */
export interface RawMailReceipt {
  messageId: string;
  items: Array<{ source: string; id: string; fresh: boolean }>;
  auth: SenderAuth;
}

export interface InboundDeps {
  inbox: InboxStore;
  /** The DNS lookups of the sender check (tests: a stub, never the real DNS), a resolver of their own per check */
  resolver: DnsSource;
  /** The receiver's own name, for the sender check */
  hostname?: string;
  /** How long a sender check may take (default 15 s) */
  authTimeoutMs?: number;
  /** A fresh item is in the inbox: a pass may route it now */
  wake?: () => void;
}

/** The sender check could not finish (DNS failed or took too long): nothing was stored, the sender should try again */
export class SenderCheckDeferred extends Error {
  readonly code = "sender_check_deferred";

  constructor(readonly auth: SenderAuth) {
    super(`sender check unfinished (SPF ${auth.spf}, DKIM ${auth.dkim}, DMARC ${auth.dmarc})`);
  }
}

/** The mail cannot be read (the parser refused it): it never will be, so it is refused for good */
export class UnreadableMail extends Error {
  readonly code = "unreadable_mail";

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** At most `max` at once; the others wait in turn */
export class Gate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly max: number) {}

  /** Waits for a place; the function returned gives it back (once) */
  async acquire(): Promise<() => void> {
    if (this.active < this.max) this.active++;
    // A place given back goes on to the next in turn, without counting down and up again
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    };
  }
}

/** Mails read and stored at once: reading one costs several times its size in memory */
export const MAX_CONCURRENT_INGESTS = 2;
/**
 * The header a mail may have: the parser's own limit, so no mail is refused that it would read. Known before the
 * sender check, which reads the header in one go while nothing else in the process runs.
 */
export const MAX_HEADER_BYTES = 1024 * 1024;

/**
 * Stores one mail for its sources: checked (unless Mailverse checked it), read,
 * and into the inbox, before the caller answers its sender. Throws
 * SenderCheckDeferred when the check could not finish and UnreadableMail when
 * the mail cannot be read; any other error (the database) is temporary.
 */
export async function ingestRawMail(deps: InboundDeps, delivery: RawMailDelivery, gate?: Gate): Promise<RawMailReceipt> {
  const { envelope } = delivery;
  if (headerSize(delivery.raw) > MAX_HEADER_BYTES) throw new UnreadableMail(`header of more than ${MAX_HEADER_BYTES} bytes`);
  const head = readMailHead(delivery.raw);
  let auth: SenderAuth;
  let author: string;
  if (delivery.auth) {
    ({ auth, author } = mailverseVerdict(delivery.auth, delivery.authAuthor, head.author));
  } else {
    // First the sender, while only the mail's bytes are held: its DNS may take up to the deadline
    const checked = await checkSender(
      delivery.raw,
      { remoteIp: envelope.remoteIp, helo: envelope.helo, mailFrom: envelope.mailFrom },
      { resolver: deps.resolver, ...(deps.hostname ? { mta: deps.hostname } : {}), ...(deps.authTimeoutMs !== undefined ? { timeoutMs: deps.authTimeoutMs } : {}) },
    );
    if (checked.retry) throw new SenderCheckDeferred(checked.auth);
    ({ auth, author } = checked);
  }
  const release = gate ? await gate.acquire() : () => undefined;
  try {
    let msg: MailMessage;
    try {
      msg = await parseRawMail(delivery.raw, { folder: INBOUND_FOLDER });
    } catch (err) {
      throw new UnreadableMail(err);
    }
    // No Message-ID or an empty one (<>): the mail's bytes name it, as when it has none
    if (bareMessageId(msg.id) === "") msg.id = contentId(delivery.raw);
    // The sender a trigger matches, a run names and a joined run is told of: the one author, never the header's text
    msg.from = author;
    // The ID: the Message-ID with the author's domain and whether the check passed (the plain one stays the mailId)
    const key = `${msg.id}\n${author ? (head.author?.domain ?? "") : ""}\n${auth.result === "pass" ? "pass" : "no-pass"}`;
    const items: IncomingItem[] = delivery.targets.map(({ source, recipients }) => {
      const item = mailToItem(source, INBOUND_FOLDER, msg);
      item.id = itemId("email", source, key);
      // What the transport knew, and the sender check: data for the agent (the prompt's block, ctx.item.meta)
      item.payload.meta = {
        transport: delivery.transport,
        envelope_from: envelope.mailFrom,
        envelope_to: recipients.join(", "),
        ...(envelope.remoteIp ? { client_ip: envelope.remoteIp } : {}),
        ...(envelope.helo ? { helo: envelope.helo } : {}),
        ...authMeta(auth),
      };
      item.auth = auth;
      return item;
    });
    const fresh = new Set(await deps.inbox.ingest(items));
    if (fresh.size > 0) deps.wake?.();
    return { messageId: msg.id, auth, items: items.map((i) => ({ source: i.source, id: i.id, fresh: fresh.has(i.id) })) };
  } finally {
    release();
  }
}

export interface MailInboundOptions extends InboundDeps {
  /** Whether the database answers now: the SMTP receiver says 421 and Mailverse hears 503 without it */
  ready: () => Promise<boolean>;
  /** The sources of kind smtp an address reaches (the trigger registry) */
  targets: (address: string) => string[];
  /** The SMTP receiver; null: off (ERGANDO_INBOUND_SMTP_PORT not set) */
  smtp: SmtpReceiverOptions | null;
  log: (line: string) => void;
  /** The installation's receiver: a line about a mail to the tenants it was for, each with its own sources */
  logFor?: SmtpReceiverDeps["logFor"];
  /** Mails read and stored at once (default MAX_CONCURRENT_INGESTS); the sender checks run beside them */
  maxConcurrentIngests?: number;
  /**
   * The installation's receiver for every tenant: a mail that came over SMTP goes this way to the tenants
   * its targets belong to, instead of into this inbox
   */
  route?: (delivery: RawMailDelivery) => Promise<RawMailReceipt>;
  /** A tenant's side without a receiver of its own: how the installation's receiver stands */
  receiverState?: () => SmtpReceiverState | null;
}

/**
 * The daemon's part of mail that comes in by itself: the SMTP receiver (when
 * configured) and the one way into the inbox both transports take.
 */
export class MailInbound {
  readonly smtp: SmtpReceiver | null;
  private readonly gate: Gate;

  constructor(private readonly opts: MailInboundOptions) {
    this.gate = new Gate(Math.max(1, opts.maxConcurrentIngests ?? MAX_CONCURRENT_INGESTS));
    this.smtp = opts.smtp
      ? new SmtpReceiver(opts.smtp, {
          ready: opts.ready,
          targets: opts.targets,
          deliver: (d) => (opts.route ? opts.route(d) : this.deliver(d)),
          log: opts.log,
          ...(opts.logFor ? { logFor: opts.logFor } : {}),
        })
      : null;
  }

  /** Stores one mail for its sources (ingestRawMail), both transports through one gate */
  deliver(delivery: RawMailDelivery): Promise<RawMailReceipt> {
    return ingestRawMail(this.opts, delivery, this.gate);
  }

  /** Whether the database answers now */
  ready(): Promise<boolean> {
    return this.opts.ready();
  }

  /** The receiver's state for /health and sources.test; null when it is off */
  smtpState(): SmtpReceiverState | null {
    return this.smtp?.state() ?? this.opts.receiverState?.() ?? null;
  }

  /** Starts the receiver; a failure is logged and kept for /health, the daemon goes on without it */
  async start(): Promise<void> {
    if (!this.smtp) return;
    try {
      await this.smtp.start();
    } catch (err) {
      this.opts.log(`[smtp] Achtung: Der SMTP-Eingang hört nicht (${err instanceof Error ? err.message : String(err)}); Quellen der Art smtp bekommen keine Mails`);
    }
  }

  async close(): Promise<void> {
    await this.smtp?.stop();
  }
}

/**
 * Whether the database answers: a ping with a short deadline (a server that is
 * gone would otherwise keep a connection waiting for half a minute), an answer
 * kept for two seconds.
 */
export function databaseReady(db: Db, timeoutMs = 2_000): () => Promise<boolean> {
  let goodUntil = 0;
  return async () => {
    if (Date.now() < goodUntil) return true;
    let timer: NodeJS.Timeout | undefined;
    try {
      const ok = await Promise.race([
        db.command({ ping: 1 }).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
      if (ok) goodUntil = Date.now() + 2_000;
      return ok;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

/**
 * The system's DNS for the sender check: a resolver of its own for each check,
 * each lookup with a deadline of its own, cancelled with everything it still
 * asks when the check ends (`servers`: other name servers, for tests)
 */
export function systemResolver(opts: { timeoutMs?: number; servers?: string[] } = {}): DnsSource {
  return {
    perCheck() {
      const resolver = new Resolver({ timeout: opts.timeoutMs ?? 5_000, tries: 2 });
      if (opts.servers) resolver.setServers(opts.servers);
      return {
        // What node:dns answers for each record type is what mailauth reads (TXT as string[][], MX as objects)
        resolve: (name, rrtype) => resolver.resolve(name, rrtype) as ReturnType<DNSResolver>,
        cancel: () => resolver.cancel(),
      };
    },
  };
}

/** An address as the receiver compares it: lower case, without a +tag in its local part; null when it is none */
export function normalizeAddress(address: string): string | null {
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return null;
  let local = address.slice(0, at).toLowerCase();
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  return `${local}@${address.slice(at + 1).toLowerCase()}`;
}

/** The address of a source of kind smtp: <local_part or its name>@<domain or ERGANDO_INBOUND_DOMAIN>; null without a domain */
export function smtpAddressOf(name: string, params: Record<string, unknown>, defaultDomain: string): string | null {
  const local = typeof params.local_part === "string" && params.local_part ? params.local_part : name;
  const domain = typeof params.domain === "string" && params.domain ? params.domain : defaultDomain;
  return domain ? `${local}@${domain}`.toLowerCase() : null;
}

/** Where Mailverse posts for a source of kind mailverse */
export function mailversePath(name: string): string {
  return `/trigger/mailverse/${name}`;
}

/** A source of kind smtp: its mails come over the receiver; it collects nothing */
export class SmtpSource implements TriggerSource {
  readonly kind = "smtp";
  readonly description: Text;

  constructor(
    readonly name: string,
    /** Its address, null while no domain is known */
    readonly address: string | null,
    /** The receiver's state now; null when it is off */
    private readonly receiver: () => SmtpReceiverState | null,
  ) {
    this.description = address ? said("source.desc.smtp", { address }) : said("source.desc.smtp_no_address");
  }

  async collect(): Promise<IncomingItem[]> {
    return [];
  }

  /** Whether the receiver listens, with what, and the source's address (sources.test) */
  async test(): Promise<SourceTestResult> {
    const start = performance.now();
    const state = this.receiver();
    const error: Text | null = !state
      ? said("source.smtp_off")
      : !state.listening
        ? said("source.smtp_not_listening", { port: state.port, reason: state.error ?? "?" })
        : !this.address
          ? said("source.smtp_no_domain")
          : null;
    const step: TestStep = {
      step: "listen",
      ok: error === null,
      ms: elapsed(start),
      address: this.address,
      ...(state ? { port: state.port, hostname: state.hostname, starttls: state.starttls, max_bytes: state.max_bytes } : {}),
      ...(error ? { error } : {}),
    };
    return { ok: error === null, steps: [step], ...(error ? { error } : {}) };
  }

  async dispose(): Promise<void> {}
}

/** A source of kind mailverse: Mailverse posts its mails; it collects nothing */
export class MailverseSource implements TriggerSource {
  readonly kind = "mailverse";
  readonly description: Text;
  readonly path: string;

  constructor(
    readonly name: string,
    private readonly secret: string,
    /** ERGANDO_PUBLIC_URL: with it the test names the whole address to paste into Mailverse */
    private readonly publicUrl: string,
  ) {
    // A value that is no signing secret of Mailverse would fail every post: the source says so at once
    if (!MAILVERSE_SECRET_RE.test(secret)) throw new SaidError(said("source.mailverse_secret_format"));
    this.path = mailversePath(name);
    this.description = said("source.desc.mailverse", { path: this.path });
  }

  /** Whether a post is signed with this source's secret, in time */
  verify(raw: Buffer, header: string | undefined, now = Date.now()): boolean {
    return verifyMailverseSignature(raw, header, this.secret, now);
  }

  async collect(): Promise<IncomingItem[]> {
    return [];
  }

  /** Ready when its secret was read; the address to paste into Mailverse (sources.test) */
  async test(): Promise<SourceTestResult> {
    const start = performance.now();
    const step: TestStep = { step: "ready", ok: true, ms: elapsed(start), path: this.path, url: this.publicUrl ? `${this.publicUrl}${this.path}` : null };
    return { ok: true, steps: [step] };
  }

  async dispose(): Promise<void> {}
}
