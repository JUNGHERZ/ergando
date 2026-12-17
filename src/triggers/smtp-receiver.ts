// Ergando's own SMTP receiver: an MX for the addresses of the
// sources of kind smtp, <local_part>@<domain>, in the core process. It is off
// unless ERGANDO_INBOUND_SMTP_PORT names a port (2525 in the container, which
// the host publishes as 25). Every answer on purpose:
//
//   · 421 on connect while the database does not answer: never take what
//     cannot be stored; the sending server tries again by itself. 421 too
//     for a client address over its connections per minute or with five
//     connections open already (IPv6 counted per /64), and at the end of a
//     session's lifetime (ten minutes): no address holds every slot.
//   · 550 "No such user here" for a foreign domain and for an unknown address
//     alike. That hides nothing: an address that exists gets 250, so RCPT
//     tells which do. What keeps probing short is the cap: after ten unknown
//     recipients the connection ends with 421.
//   · 452 from the eleventh recipient on, 552 over the size limit (announced
//     with SIZE), 451 when a lookup or storing fails (temporary). 451 4.3.1
//     when the bytes of the mails being received at once would go over the
//     receiver's memory budget (four times the size limit, at least 64 MiB):
//     a mail's size is reserved at DATA (what SIZE announced, else in growing
//     slices). 451 4.4.3 when the sender check could not finish because DNS
//     failed or took too long: nothing is stored, the sender tries again.
//     554 5.6.0 for a mail that cannot be read: it never will be.
//   · A duplicate (a Message-ID the source has) gets 250 and is dropped:
//     anything else would make the sending server try for days.
//
// The mail is stored before the answer: 250 only once it is in
// the inbox. No AUTH (this is an MX, not a submission server); STARTTLS when a
// key and certificate for the MX name are configured. The mail is collected in
// memory up to the limit, in one buffer of the reserved size, so its sender
// check and Message-ID are known before it is stored.

import { isIPv6 } from "node:net";
import { readFile } from "node:fs/promises";
import { SMTPServer, type SMTPServerDataStream, type SMTPServerSession } from "smtp-server";
import { SlidingWindowLimiter } from "../core/limiter.js";
import type { RawMailDelivery, RawMailReceipt } from "./inbound.js";

/** What /health and sources.test say of the receiver */
export interface SmtpReceiverState {
  listening: boolean;
  port: number;
  host: string;
  /** The name it greets with (the MX name) */
  hostname: string;
  /** STARTTLS offered (a key and a certificate were read) */
  starttls: boolean;
  /** The largest mail taken, in bytes (announced with SIZE) */
  max_bytes: number;
  /** Why it does not listen, in the words of whatever refused (a port in use, a file not read) */
  error?: string;
}

export interface SmtpReceiverOptions {
  port: number;
  host: string;
  hostname: string;
  /** Files of the TLS key and certificate; both set: STARTTLS */
  tlsKey?: string;
  tlsCert?: string;
  maxBytes: number;
  /** Recipients of one mail (default 10): the next one gets 452 */
  maxRecipients?: number;
  /** Connections per client address and minute (default 120): more get 421 */
  connectionsPerMinute?: number;
  /** Connections at once (default 50) */
  maxClients?: number;
  /** Connections of one client address (an IPv6 /64) at once (default 5): more get 421 */
  connectionsPerAddress?: number;
  /** How long a session may last (default 10 minutes); then 421, once no mail of it is being taken */
  sessionLifetimeMs?: number;
  /** Unknown recipients one connection may try (default 10); the next ends it with 421 */
  maxUnknownRecipients?: number;
  /** Bytes of the mails being received and stored at once (default four times maxBytes, at least 64 MiB): beyond them 451 */
  memoryBytes?: number;
  /** Idle time before a connection is closed (default 60 s) */
  socketTimeoutMs?: number;
  /** Grace for open connections on stop (default 5 s), then 421 */
  closeTimeoutMs?: number;
}

export interface SmtpReceiverDeps {
  /** Whether the database answers now: without it every connection gets 421 */
  ready(): Promise<boolean>;
  /** The sources an address goes to (empty: unknown, 550); throws when it cannot be looked up (451) */
  targets(address: string): string[];
  /** Stores a mail for its sources (ingestRawMail) */
  deliver(delivery: RawMailDelivery): Promise<RawMailReceipt>;
  log(line: string): void;
  /**
   * A line about a mail for these targets: the installation's receiver gives each tenant the line with its
   * own targets only; without it the line with every target goes to log
   */
  logFor?(targets: readonly string[], line: (targets: readonly string[]) => string): void;
}

const MAX_RECIPIENTS = 10;
const CONNECTIONS_PER_MINUTE = 120;
const CONNECTIONS_PER_ADDRESS = 5;
const SESSION_LIFETIME_MS = 10 * 60_000;
const MAX_UNKNOWN_RECIPIENTS = 10;
/** What a mail whose size was not announced reserves first; the reservation doubles as it grows */
const FIRST_SLICE = 64 * 1024;
/** A session past its lifetime while a mail of it is being taken: asked again after this, and ended anyway at twice the lifetime */
const BUSY_RETRY_MS = 5_000;
const NO_SUCH_USER = "No such user here";

/** An answer with its SMTP code */
function smtpError(code: number, message: string): Error & { responseCode: number } {
  return Object.assign(new Error(message), { responseCode: code });
}

/**
 * Whom a connection is counted for: the client's address, an IPv4 address in
 * IPv6 form as IPv4, an IPv6 address by its /64 (a host usually has a whole
 * /64, one address per connection costs it nothing)
 */
export function clientKey(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1]!;
  const plain = address.split("%")[0] ?? address;
  if (!isIPv6(plain)) return address;
  const groupsOf = (part: string): string[] => (part ? part.split(":").flatMap((g) => (g.includes(".") ? ["0", "0"] : [g])) : []);
  const [left = "", right] = plain.split("::");
  const head = groupsOf(left);
  const groups = right === undefined ? head : [...head, ...Array<string>(Math.max(0, 8 - head.length - groupsOf(right).length)).fill("0"), ...groupsOf(right)];
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g || "0", 16).toString(16))
    .join(":")}::/64`;
}

/** The bytes of the mails being received and stored at once, across all connections */
class ByteBudget {
  private used = 0;

  constructor(readonly total: number) {}

  take(bytes: number): boolean {
    if (this.used + bytes > this.total) return false;
    this.used += bytes;
    return true;
  }

  give(bytes: number): void {
    this.used = Math.max(0, this.used - bytes);
  }
}

interface Collected {
  /** The mail (empty when it was over the limit or the budget) */
  raw: Buffer;
  /** Its bytes, also those not kept */
  size: number;
  exceeded: boolean;
  /** The budget had no room for it */
  starved: boolean;
  /** What it holds of the budget: given back once it is stored */
  reserved: number;
}

/**
 * The mail's bytes up to the limit, in one buffer reserved against the budget
 * (what SIZE announced, else a first slice that doubles as needed); beyond
 * the limit or the budget only how many bytes came, the rest is read and dropped.
 */
function collect(stream: SMTPServerDataStream, limit: number, budget: ByteBudget, announced: number): Promise<Collected> {
  return new Promise((resolve, reject) => {
    let reserved = Math.min(limit, announced > 0 ? announced : FIRST_SLICE);
    let starved = !budget.take(reserved);
    if (starved) reserved = 0;
    let buffer = Buffer.allocUnsafe(reserved);
    let size = 0;
    let exceeded = false;
    const drop = (): void => {
      budget.give(reserved);
      reserved = 0;
      buffer = Buffer.alloc(0);
    };
    stream.on("data", (chunk: Buffer) => {
      const end = size + chunk.length;
      if (!exceeded && !starved) {
        if (end > limit) {
          exceeded = true;
          drop();
        } else if (end > reserved) {
          const next = Math.min(limit, Math.max(end, reserved * 2));
          if (!budget.take(next - reserved)) {
            starved = true;
            drop();
          } else {
            const grown = Buffer.allocUnsafe(next);
            buffer.copy(grown, 0, 0, size);
            buffer = grown;
            reserved = next;
          }
        }
        if (!exceeded && !starved) chunk.copy(buffer, size);
      }
      size = end;
    });
    stream.once("error", (err: Error) => {
      drop();
      reject(err);
    });
    stream.once("end", () =>
      resolve({ raw: buffer.subarray(0, exceeded || starved ? 0 : size), size, exceeded: exceeded || stream.sizeExceeded, starved, reserved }),
    );
  });
}

/** What the receiver keeps of one connection */
interface Session {
  key: string;
  started: number;
  /** Unknown recipients it tried */
  unknown: number;
  /** A mail of it is being received or stored: its lifetime waits for the answer */
  busy: boolean;
  timer: NodeJS.Timeout | undefined;
  /** Counted among the open connections of its key */
  counted: boolean;
}

export class SmtpReceiver {
  private server: SMTPServer | null = null;
  private listening = false;
  private boundPort = 0;
  private starttls = false;
  private problem: string | null = null;
  private readonly limiter: SlidingWindowLimiter;
  private readonly budget: ByteBudget;
  /** Open connections per client key, and what is kept of each by session ID */
  private readonly open = new Map<string, number>();
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly opts: SmtpReceiverOptions,
    private readonly deps: SmtpReceiverDeps,
  ) {
    this.limiter = new SlidingWindowLimiter({ max: opts.connectionsPerMinute ?? CONNECTIONS_PER_MINUTE, windowMs: 60_000 });
    this.budget = new ByteBudget(opts.memoryBytes ?? Math.max(4 * opts.maxBytes, 64 * 1024 ** 2));
  }

  /** The port it listens on (with port 0 the one the system gave) */
  get port(): number {
    return this.boundPort || this.opts.port;
  }

  /** Starts listening; a failure (a port in use, a key file not read) is kept for /health and thrown */
  async start(): Promise<void> {
    if (this.server) return;
    let tls: { key: Buffer; cert: Buffer } | null = null;
    try {
      if (this.opts.tlsKey && this.opts.tlsCert) tls = { key: await readFile(this.opts.tlsKey), cert: await readFile(this.opts.tlsCert) };
    } catch (err) {
      this.problem = `TLS-Schlüssel oder -Zertifikat nicht lesbar (${err instanceof Error ? err.message : String(err)})`;
      throw new Error(this.problem);
    }
    const server = this.create(tls);
    server.on("error", (err: Error) => this.deps.log(`[smtp] Fehler: ${err.message}`));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.opts.port, this.opts.host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
    } catch (err) {
      this.problem = err instanceof Error ? err.message : String(err);
      throw err;
    }
    const address = server.server.address();
    this.boundPort = typeof address === "object" && address ? address.port : this.opts.port;
    this.server = server;
    this.listening = true;
    this.starttls = tls !== null;
    this.problem = null;
    this.deps.log(`[smtp] SMTP-Eingang hört auf ${this.opts.host}:${this.boundPort} als ${this.opts.hostname || "(ohne Namen)"}${tls ? " mit STARTTLS" : " ohne TLS"}`);
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.listening = false;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const session of this.sessions.values()) clearTimeout(session.timer);
  }

  state(): SmtpReceiverState {
    return {
      listening: this.listening,
      port: this.port,
      host: this.opts.host,
      hostname: this.opts.hostname,
      starttls: this.starttls,
      max_bytes: this.opts.maxBytes,
      ...(this.problem ? { error: this.problem } : {}),
    };
  }

  /** What is kept of a connection (one that onConnect did not count gets a record too, never counted) */
  private sessionOf(session: SMTPServerSession): Session {
    let kept = this.sessions.get(session.id);
    if (!kept) {
      kept = { key: clientKey(session.remoteAddress), started: Date.now(), unknown: 0, busy: false, timer: undefined, counted: false };
      this.sessions.set(session.id, kept);
    }
    return kept;
  }

  /** A session's lifetime is over: 421 and the connection ends; while one of its mails is being taken, a little later */
  private expire(id: string): void {
    const kept = this.sessions.get(id);
    const connection = [...(this.server?.connections ?? [])].find((c) => c.id === id);
    if (!kept || !connection) return;
    const lifetime = this.opts.sessionLifetimeMs ?? SESSION_LIFETIME_MS;
    if (kept.busy && Date.now() - kept.started < 2 * lifetime) {
      kept.timer = setTimeout(() => this.expire(id), BUSY_RETRY_MS);
      kept.timer.unref();
      return;
    }
    this.deps.log(`[smtp] Sitzung von ${connection.remoteAddress} nach ${Math.round((Date.now() - kept.started) / 1000)} s beendet (421)`);
    connection.send(421, "4.4.2 Session too long, closing connection");
  }

  private create(tls: { key: Buffer; cert: Buffer } | null): SMTPServer {
    const { deps, opts } = this;
    const maxRecipients = opts.maxRecipients ?? MAX_RECIPIENTS;
    const perAddress = opts.connectionsPerAddress ?? CONNECTIONS_PER_ADDRESS;
    const maxUnknown = opts.maxUnknownRecipients ?? MAX_UNKNOWN_RECIPIENTS;
    return new SMTPServer({
      ...(opts.hostname ? { name: opts.hostname } : {}),
      banner: "Ergando",
      secure: false,
      // An MX: no AUTH; STARTTLS only with a certificate for the MX name
      ...(tls ? { key: tls.key, cert: tls.cert, disabledCommands: ["AUTH"] } : { hideSTARTTLS: true, disabledCommands: ["AUTH", "STARTTLS"] }),
      size: opts.maxBytes,
      maxClients: opts.maxClients ?? 50,
      socketTimeout: opts.socketTimeoutMs ?? 60_000,
      // On stop, open sessions get a moment, then 421: the sending server tries again later
      closeTimeout: opts.closeTimeoutMs ?? 5_000,
      disableReverseLookup: true,
      logger: false,

      onConnect: (session: SMTPServerSession, callback: (err?: Error | null) => void) => {
        const key = clientKey(session.remoteAddress);
        if (!this.limiter.check(key).allowed) return callback(smtpError(421, "Too many connections, try again later"));
        const open = this.open.get(key) ?? 0;
        if (open >= perAddress) return callback(smtpError(421, "Too many connections from your address, try again later"));
        // Counted now, counted down in onClose (which follows every connection, a refused one too)
        this.open.set(key, open + 1);
        const kept: Session = { key, started: Date.now(), unknown: 0, busy: false, timer: undefined, counted: true };
        kept.timer = setTimeout(() => this.expire(session.id), opts.sessionLifetimeMs ?? SESSION_LIFETIME_MS);
        kept.timer.unref();
        this.sessions.set(session.id, kept);
        deps.ready().then(
          (ok) => callback(ok ? undefined : smtpError(421, "Service not available, try again later")),
          () => callback(smtpError(421, "Service not available, try again later")),
        );
      },

      onClose: (session: SMTPServerSession) => {
        const kept = this.sessions.get(session.id);
        if (!kept) return;
        this.sessions.delete(session.id);
        clearTimeout(kept.timer);
        if (!kept.counted) return;
        const open = (this.open.get(kept.key) ?? 1) - 1;
        if (open > 0) this.open.set(kept.key, open);
        else this.open.delete(kept.key);
      },

      // Every sender, the empty one (<>) of a bounce too: the sender check reads it
      onMailFrom: (_address, _session, callback) => callback(),

      onRcptTo: (address, session, callback) => {
        if (session.envelope.rcptTo.length >= maxRecipients) return callback(smtpError(452, "Too many recipients"));
        let targets: string[];
        try {
          targets = deps.targets(address.address);
        } catch (err) {
          deps.log(`[smtp] Empfängerprüfung fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`);
          return callback(smtpError(451, "Temporary lookup failure, try again later"));
        }
        if (targets.length > 0) return callback();
        // A foreign domain and an unknown address get the same answer; probing for addresses ends after a few
        const kept = this.sessionOf(session);
        if (++kept.unknown > maxUnknown) {
          deps.log(`[smtp] ${session.remoteAddress} hat ${kept.unknown} unbekannte Empfänger versucht: Verbindung mit 421 beendet`);
          return callback(smtpError(421, "4.7.0 Too many unknown recipients, closing connection"));
        }
        return callback(smtpError(550, NO_SUCH_USER));
      },

      onData: (stream, session, callback) => {
        const kept = this.sessionOf(session);
        kept.busy = true;
        const answer = (err: Error | null, message?: string): void => {
          kept.busy = false;
          callback(err, message);
        };
        const args = session.envelope.mailFrom ? session.envelope.mailFrom.args : false;
        const announced = args && typeof args.SIZE === "string" ? Number(args.SIZE) : 0;
        const mailFrom = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
        // The sources of the accepted recipients, each once with the addresses it was reached by
        const bySource = new Map<string, string[]>();
        const sayFor = (line: (targets: readonly string[]) => string): void => (deps.logFor ? deps.logFor([...bySource.keys()], line) : deps.log(line([...bySource.keys()])));
        collect(stream, opts.maxBytes, this.budget, announced).then(
          async ({ raw, size, exceeded, starved, reserved }) => {
            try {
              if (exceeded) return answer(smtpError(552, "Message exceeds maximum size"));
              if (starved) {
                deps.log(`[smtp] Kein Speicher frei für die Mail von ${mailFrom || "<>"} (${size} Bytes, ${this.budget.total} Bytes für alle Mails zugleich): 451, der Absender versucht es später wieder`);
                return answer(smtpError(451, "4.3.1 Insufficient system storage, try again later"));
              }
              for (const rcpt of session.envelope.rcptTo) {
                for (const source of deps.targets(rcpt.address)) bySource.set(source, [...(bySource.get(source) ?? []), rcpt.address.toLowerCase()]);
              }
              // Every source gone between RCPT and DATA: later the sender hears 550
              if (bySource.size === 0) return answer(smtpError(451, "Temporary failure, try again later"));
              const receipt = await deps.deliver({
                targets: [...bySource].map(([source, recipients]) => ({ source, recipients })),
                raw,
                transport: "smtp",
                envelope: { mailFrom, remoteIp: session.remoteAddress, helo: session.hostNameAppearsAs || "", tls: Boolean(session.secure) },
              });
              const fresh = receipt.items.filter((i) => i.fresh).length;
              sayFor(
                (targets) =>
                  `[smtp] Mail angenommen für ${targets.join(", ")}: ${raw.length} Bytes, ${fresh} neu, ${receipt.items.length - fresh} Duplikat(e), Absender ${receipt.auth.result} (DMARC ${receipt.auth.dmarc})`,
              );
              return answer(null, fresh > 0 ? "OK queued" : "OK duplicate");
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              const code = (err as { code?: unknown } | null)?.code;
              if (code === "sender_check_deferred") {
                sayFor(() => `[smtp] Absenderprüfung der Mail von ${mailFrom || "<>"} nicht abgeschlossen (DNS gescheitert oder zu langsam, ${message}): 451, nichts gespeichert, der Absender versucht es wieder`);
                return answer(smtpError(451, "4.4.3 Sender check failed for now (DNS), try again later"));
              }
              if (code === "unreadable_mail") {
                sayFor(() => `[smtp] Die Mail von ${mailFrom || "<>"} lässt sich nicht lesen (${message}): mit 554 dauerhaft abgewiesen`);
                return answer(smtpError(554, "5.6.0 Message cannot be parsed"));
              }
              deps.log(`[smtp] Annahme fehlgeschlagen: ${message}`);
              return answer(smtpError(451, "Temporary failure, try again later"));
            } finally {
              this.budget.give(reserved);
            }
          },
          (err: Error) => {
            deps.log(`[smtp] Datenstrom abgebrochen: ${err.message}`);
            return answer(smtpError(451, "Temporary failure, try again later"));
          },
        );
      },
    });
  }
}
