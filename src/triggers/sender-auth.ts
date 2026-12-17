// Sender authentication of a mail that came in over Ergando's own SMTP
// receiver or Mailverse: does the mail really come from the
// domain in its From? DMARC answers that — it passes when a DKIM signature
// aligned with the From domain held, or a matching SPF record. Two sources of
// the answer:
//
//   · `ergando` — a mail over the SMTP receiver is checked here with mailauth
//     (SPF, DKIM, DMARC, ARC), with the client's address, its HELO and the
//     MAIL FROM of the delivery. The DNS lookups go through a resolver of their
//     own for each check, at most MAX_LOOKUPS of them, and with a deadline: at
//     the deadline the resolver is cancelled and every lookup still asked or
//     asked later fails, so no work of that mail goes on. A mail with more than
//     ten DKIM signatures or ARC sets is not looked up at all (permerror). When
//     DNS fails or the deadline ends the check, the result is `temperror` and
//     says so (`retry`): the receiver then answers 451 and the sender tries
//     again later.
//   · `mailverse` — a mail over Mailverse's Mail-to-API was checked by
//     Mailverse at its own MX, with nothing forwarding in between, and the
//     result came in the signed body, with the From address it read.
//
// A pass counts only for the mail's one author (mail-author.ts): when the From
// is no single mailbox, or not one in the domain DMARC evaluated, DMARC's pass
// becomes `permerror` and the sender a trigger matches is empty. The
// Authentication-Results headers inside a mail never count: whoever writes the
// mail writes them. The overall verdict is `pass` when DMARC passed, `fail`
// when DMARC failed (the From domain says this mail is not from it), and
// `none` otherwise (no DMARC record, DNS failed, no check). ARC is reported,
// never trusted: who sealed it is nobody Ergando knows.

import { authenticate, type AuthenticateResult, type DNSResolver } from "mailauth";
import { domainOfAddress, readMailHead, type MailAuthor, type MailHead } from "./mail-author.js";

export const AUTH_RESULTS = ["pass", "fail", "softfail", "neutral", "none", "temperror", "permerror", "policy"] as const;
export type AuthResult = (typeof AUTH_RESULTS)[number];

/** The overall verdict: DMARC passed, failed, or there is nothing to say */
export type AuthVerdict = "pass" | "fail" | "none";

/** The compact result an item carries (IncomingItem.auth) and its head shows */
export interface SenderAuth {
  result: AuthVerdict;
  spf: AuthResult;
  dkim: AuthResult;
  dmarc: AuthResult;
  arc: AuthResult;
  /** Who checked: Ergando itself (smtp) or Mailverse (mailverse) */
  by: "ergando" | "mailverse";
}

/** What a sender check reads beside the mail: the delivery's envelope */
export interface AuthEnvelope {
  remoteIp?: string | undefined;
  helo?: string | undefined;
  mailFrom?: string | undefined;
}

/** The DNS of one sender check: its lookups, and how to end those still asked */
export interface DnsCheck {
  resolve: DNSResolver;
  cancel(): void;
}

/**
 * Where the DNS lookups of the sender check go: a resolver (tests: a stub,
 * never the real DNS), or a maker of one per check (the system's DNS, whose
 * check's deadline cancels what it still asks)
 */
export type DnsSource = DNSResolver | { perCheck(): DnsCheck };

export interface AuthCheckOptions {
  resolver: DnsSource;
  /** How long the whole check may take; then it is `temperror` (default 15 s) */
  timeoutMs?: number;
  /** The receiver's own name, for the Received chain mailauth looks at */
  mta?: string;
  /** How many DNS lookups one check may make (default MAX_LOOKUPS); beyond them it is `permerror` */
  maxLookups?: number;
}

/** DNS hangs at times: after this the check counts as failed for now */
export const AUTH_TIMEOUT_MS = 15_000;
/** DKIM signatures one mail may carry: with more none is looked up (one key lookup each) */
export const MAX_DKIM_SIGNATURES = 10;
/** ARC sets one mail may carry: with more none is looked up */
export const MAX_ARC_SETS = 10;
/** DNS lookups of one check: SPF's ten mechanisms with their MX hosts, ten signatures, DMARC's tree walk and ARC fit in */
export const MAX_LOOKUPS = 100;

/** What one check found: the verdict, the author a trigger matches ("" when there is none), whether to ask again later */
export interface SenderCheck {
  auth: SenderAuth;
  /** The address of the one author DMARC evaluated (a claim when it did not pass); "" when the From names none */
  author: string;
  /** DNS failed or the deadline ended the check: no verdict yet, the sender should try again */
  retry: boolean;
}

function result(value: unknown): AuthResult {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (AUTH_RESULTS as readonly string[]).includes(v) ? (v as AuthResult) : "none";
}

/** The overall verdict from DMARC's answer */
export function verdictOf(dmarc: AuthResult): AuthVerdict {
  if (dmarc === "pass") return "pass";
  if (dmarc === "fail") return "fail";
  return "none";
}

type Parts = { spf: AuthResult; dkim: AuthResult; dmarc: AuthResult; arc: AuthResult };

function compact(parts: Parts, by: SenderAuth["by"]): SenderAuth {
  return { result: verdictOf(parts.dmarc), ...parts, by };
}

/** Mailverse's result from the signed body (`auth` of inbound.message); every part `none` when it sent none */
export function authFromMailverse(value: unknown): SenderAuth {
  const v = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return compact({ spf: result(v.spf), dkim: result(v.dkim), dmarc: result(v.dmarc), arc: result(v.arc) }, "mailverse");
}

/**
 * Mailverse's verdict for the mail as stored: it counts for the one author of
 * the mail's From, when that is a mailbox in the domain of the From address
 * Mailverse read (`named`, its headers.from.address; Mailverse's verdict names
 * no domain of its own). Otherwise a pass is `permerror`, and the author is
 * empty when Mailverse read another one.
 */
export function mailverseVerdict(auth: SenderAuth, named: string | undefined, author: MailAuthor | null): { auth: SenderAuth; author: string } {
  const namedDomain = named ? domainOfAddress(named) : null;
  if (author && namedDomain && author.domain === namedDomain) return { auth, author: author.address };
  return {
    auth: auth.dmarc === "pass" ? compact({ spf: auth.spf, dkim: auth.dkim, dmarc: "permerror", arc: auth.arc }, auth.by) : auth,
    author: namedDomain ? "" : (author?.address ?? ""),
  };
}

/** A lookup that the check's end or cap refused: mailauth reads it as a DNS failure (not as "no record") */
function refused(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** One check's DNS: counted, and ended at its deadline with everything still asked */
class CheckDns {
  private closed = false;
  private asked = 0;
  /** More lookups were wanted than the cap allows */
  exceeded = false;
  private readonly pending = new Set<(err: Error) => void>();

  constructor(
    private readonly dns: DnsCheck,
    private readonly max: number,
  ) {}

  readonly resolve: DNSResolver = (name, rrtype) => {
    if (this.closed) return Promise.reject(refused(`DNS lookup after the check ended: ${name}`, "ECANCELLED"));
    if (++this.asked > this.max) {
      this.exceeded = true;
      return Promise.reject(refused(`more than ${this.max} DNS lookups in one check`, "ELIMIT"));
    }
    return new Promise((resolve, reject) => {
      const stop = (err: Error): void => reject(err);
      this.pending.add(stop);
      this.dns.resolve(name, rrtype).then(
        (answer) => {
          this.pending.delete(stop);
          resolve(answer);
        },
        (err: unknown) => {
          this.pending.delete(stop);
          reject(err);
        },
      );
    });
  };

  /** The check is over: what is still asked fails now, nothing more is asked, the resolver stops */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.pending) stop(refused("DNS lookup cancelled at the end of the check", "ECANCELLED"));
    this.pending.clear();
    this.dns.cancel();
  }
}

/** Whether two domains may be aligned (one is the other or below it): DMARC might pass once DNS answers */
function mayAlign(a: string, b: string): boolean {
  const x = a.toLowerCase().replace(/\.$/, "");
  const y = b.toLowerCase().replace(/\.$/, "");
  return x !== "" && y !== "" && (x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`));
}

/** The compact result of mailauth's answer, held against the mail's one author */
function settle(checked: AuthenticateResult, head: MailHead, dns: CheckDns): SenderCheck {
  // A signature counts for DKIM when it held and is aligned with the From domain
  const rows = checked.dkim?.results ?? [];
  const aligned = rows.find((r) => r.status?.result === "pass" && r.status?.aligned);
  const parts: Parts = {
    spf: result(checked.spf ? checked.spf.status?.result : "none"),
    dkim: aligned ? "pass" : result(rows[0]?.status?.result ?? "none"),
    // No single author domain (group syntax without one domain, several From fields): DMARC cannot be evaluated
    dmarc: checked.dmarc ? result(checked.dmarc.status?.result) : checked.dmarcSkipReason ? "permerror" : "none",
    arc: result(checked.arc ? checked.arc.status?.result : "none"),
  };
  let author = head.author?.address ?? "";
  const evaluated = checked.dmarc ? String(checked.dmarc.status?.header?.from ?? "").toLowerCase().replace(/\.$/, "") : "";
  if (evaluated && head.author?.domain !== evaluated) {
    // DMARC spoke of a domain that is not the one mailbox of the From (a group, a From read otherwise): not for matching, no pass
    author = "";
    if (parts.dmarc === "pass") parts.dmarc = "permerror";
  }
  if (dns.exceeded) {
    // Too many lookups is no passing failure: asked again, the mail asks as many
    for (const key of ["spf", "dkim", "dmarc", "arc"] as const) if (parts[key] === "temperror") parts[key] = "permerror";
  }
  const auth = compact(parts, "ergando");
  // DNS failed where it decides: DMARC itself, or SPF or a signature of the author's domain while DMARC did not pass
  const domain = head.author?.domain ?? evaluated;
  const retry =
    auth.result !== "pass" &&
    (parts.dmarc === "temperror" ||
      (parts.dmarc === "fail" &&
        domain !== "" &&
        ((checked.spf && checked.spf.status?.result === "temperror" && mayAlign(checked.spf.domain ?? "", domain)) ||
          rows.some((r) => r.status?.result === "temperror" && (Boolean(r.status?.aligned) || mayAlign(r.signingDomain ?? "", domain))))));
  return { auth, author, retry };
}

/**
 * Checks a mail that came over the SMTP receiver. DNS through `opts.resolver`
 * only, a resolver of its own per check when the source makes one; when DNS
 * fails or the check takes longer than the deadline, SPF, DKIM and DMARC are
 * `temperror`, the verdict is `none`, and `retry` says so.
 */
export async function checkSender(raw: Buffer, envelope: AuthEnvelope, opts: AuthCheckOptions): Promise<SenderCheck> {
  const head = readMailHead(raw);
  const author = head.author?.address ?? "";
  if (head.dkimSignatures > MAX_DKIM_SIGNATURES || head.arcSets > MAX_ARC_SETS) {
    console.error(
      `[inbound] Absenderprüfung ohne DNS: ${head.dkimSignatures} DKIM-Signatur(en) und ${head.arcSets} ARC-Satz/-Sätze, höchstens ${MAX_DKIM_SIGNATURES} und ${MAX_ARC_SETS} werden geprüft`,
    );
    const parts: Parts = {
      spf: "none",
      dkim: head.dkimSignatures > MAX_DKIM_SIGNATURES ? "permerror" : "none",
      dmarc: "permerror",
      arc: head.arcSets > MAX_ARC_SETS ? "permerror" : "none",
    };
    return { auth: compact(parts, "ergando"), author, retry: false };
  }
  const late: SenderCheck = { auth: compact({ spf: "temperror", dkim: "temperror", dmarc: "temperror", arc: "none" }, "ergando"), author, retry: true };
  const source = opts.resolver;
  const dns = new CheckDns(typeof source === "function" ? { resolve: source, cancel: () => undefined } : source.perCheck(), opts.maxLookups ?? MAX_LOOKUPS);
  let timer: NodeJS.Timeout | undefined;
  const work = authenticate(raw, {
    ...(envelope.remoteIp ? { ip: envelope.remoteIp } : {}),
    ...(envelope.helo ? { helo: envelope.helo } : {}),
    // An empty MAIL FROM (a bounce) is checked by HELO
    ...(envelope.mailFrom ? { sender: envelope.mailFrom } : {}),
    ...(opts.mta ? { mta: opts.mta } : {}),
    // No BIMI: it needs requests to the sender's web server, and says nothing about the question here
    disableBimi: true,
    resolver: dns.resolve,
  });
  try {
    const checked = await Promise.race([
      work,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), opts.timeoutMs ?? AUTH_TIMEOUT_MS);
      }),
    ]);
    if (!checked) {
      // Every lookup ends now; what mailauth still does without DNS is over within moments, and waited for
      dns.close();
      await Promise.race([work.catch(() => null), new Promise((resolve) => setTimeout(resolve, 1_000).unref())]);
      console.error("[inbound] Absenderprüfung dauerte zu lange");
      return late;
    }
    return settle(checked, head, dns);
  } catch (err) {
    console.error(`[inbound] Absenderprüfung gescheitert: ${err instanceof Error ? err.message : String(err)}`);
    // mailauth gave up on the mail itself: asking again gives the same
    return { auth: compact({ spf: "permerror", dkim: "permerror", dmarc: "permerror", arc: "none" }, "ergando"), author, retry: false };
  } finally {
    if (timer) clearTimeout(timer);
    dns.close();
  }
}

/** The verdict alone (checkSender) */
export async function checkSenderAuth(raw: Buffer, envelope: AuthEnvelope, opts: AuthCheckOptions): Promise<SenderAuth> {
  return (await checkSender(raw, envelope, opts)).auth;
}

/** The result as the item's meta (the prompt's data block and ctx.item.meta): flat keys */
export function authMeta(auth: SenderAuth): Record<string, string> {
  return { sender_auth: auth.result, spf: auth.spf, dkim: auth.dkim, dmarc: auth.dmarc, arc: auth.arc, sender_auth_by: auth.by };
}

/** Whether a value is a compact result as an item carries it (an item read back from the inbox) */
export function isSenderAuth(value: unknown): value is SenderAuth {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (v.result === "pass" || v.result === "fail" || v.result === "none") && (v.by === "ergando" || v.by === "mailverse");
}
