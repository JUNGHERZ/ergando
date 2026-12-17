// Mailverse's Mail-to-API: an endpoint there posts every mail
// it takes as `inbound.message` (version 1), signed with the endpoint's secret
// over the exact bytes of the body, to /trigger/mailverse/<name>. Ergando takes
// the raw mail it carries (format json+raw) and Mailverse's own sender check,
// with the From address Mailverse read (its verdict names no domain itself).

import { createHmac, timingSafeEqual } from "node:crypto";

/** A Mailverse signing secret as the endpoint shows it */
export const MAILVERSE_SECRET_RE = /^whsec_[A-Za-z0-9_-]{20,200}$/;

/** How far a signature's time may lie from now, in seconds (as Mailverse documents it) */
export const SIGNATURE_TOLERANCE_S = 300;

/** `t=<unix seconds>,v1=<hex>[,v1=<hex>]` read: its time and signatures; null when it has no time or no signature */
function parseSignatureHeader(header: string | undefined): { t: number; signatures: Buffer[] } | null {
  if (!header || header.length > 1000) return null;
  let t: number | null = null;
  const signatures: Buffer[] = [];
  for (const part of header.split(",")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === "t" && /^\d{1,12}$/.test(value)) t = Number(value);
    else if (name === "v1" && /^[0-9a-f]{64}$/.test(value)) signatures.push(Buffer.from(value, "hex"));
  }
  return t !== null && signatures.length > 0 ? { t, signatures } : null;
}

/**
 * Whether a signature header can be right before the body is read: there, well
 * formed and in time. One that cannot is refused without reading the body.
 */
export function signatureLooksValid(header: string | undefined, now = Date.now(), toleranceSeconds = SIGNATURE_TOLERANCE_S): boolean {
  const parsed = parseSignatureHeader(header);
  return parsed !== null && Math.abs(now / 1000 - parsed.t) <= toleranceSeconds;
}

/**
 * Checks `Mailverse-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>]`: an
 * HMAC-SHA256 with the whole secret (with its `whsec_`) over `<t>.<body>`,
 * compared in constant time; a time further than the tolerance from now fails.
 * Several v1 values may stand while Mailverse rolls a secret.
 */
export function verifyMailverseSignature(raw: Buffer, header: string | undefined, secret: string, now = Date.now(), toleranceSeconds = SIGNATURE_TOLERANCE_S): boolean {
  const parsed = parseSignatureHeader(header);
  if (!parsed || !secret) return false;
  if (Math.abs(now / 1000 - parsed.t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${parsed.t}.`).update(raw).digest();
  return parsed.signatures.some((given) => given.length === expected.length && timingSafeEqual(given, expected));
}

/** The signature header Mailverse would send for a body (tests, and a test post from the CLI) */
export function signMailverseBody(raw: Buffer | string, secret: string, now = Date.now()): string {
  const t = Math.floor(now / 1000);
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.`).update(raw).digest("hex")}`;
}

/** What Ergando reads of an inbound.message */
export interface MailverseInbound {
  /** Mailverse's test send from its dashboard: the connection works, there is no mail */
  test: boolean;
  /** The raw mail, or why there is none: `missing` (the endpoint's format is not json+raw), `linked` (only a URL: too large to be embedded) */
  raw: Buffer | "missing" | "linked";
  envelope: { mailFrom: string; recipients: string[]; remoteIp: string; helo: string; tls: boolean };
  /** The address the mail was for at Mailverse */
  recipient: string;
  /** Mailverse's sender check, as it sent it */
  auth: unknown;
  /** The From address Mailverse read and checked the sender for (headers.from.address); "" when it read none */
  author: string;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max).trim() : "";
}

/** The parts of a parsed inbound.message body Ergando uses; null when it is no inbound.message */
export function readMailverseInbound(payload: unknown): MailverseInbound | null {
  const body = record(payload);
  if (body.type !== "inbound.message") return null;
  const raw = record(body.raw);
  const envelope = record(body.envelope);
  const recipient = record(body.recipient);
  const from = record(record(body.headers).from);
  const rcptTo = Array.isArray(envelope.rcptTo) ? envelope.rcptTo : [];
  return {
    test: body.test === true,
    raw:
      typeof raw.content === "string" && raw.content
        ? Buffer.from(raw.content, "base64")
        : typeof raw.url === "string" && raw.url
          ? "linked"
          : "missing",
    envelope: {
      mailFrom: text(envelope.mailFrom, 320).toLowerCase(),
      recipients: rcptTo.map((r) => text(r, 320).toLowerCase()).filter((r) => r.length > 0).slice(0, 50),
      remoteIp: text(envelope.remoteIp, 64),
      helo: text(envelope.helo, 255),
      tls: envelope.tls === true || (typeof envelope.tls === "string" && envelope.tls.length > 0),
    },
    recipient: text(recipient.address, 320).toLowerCase(),
    auth: body.auth,
    author: text(from.address, 320).toLowerCase(),
  };
}
