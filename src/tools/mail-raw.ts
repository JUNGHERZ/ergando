// A mail as it came over the wire (RFC822 bytes) in Ergando's words, and a
// forward of the original: one place for the IMAP adapter and for the mails
// that come in over Ergando's own SMTP receiver or Mailverse,
// so that a mail reads the same whichever way it came.

import { createHash } from "node:crypto";
import { simpleParser, type ParsedMail } from "mailparser";
import type { MailAttachment, MailMessage } from "../core/types.js";
import type { SmtpSender } from "./smtp-send.js";
import { UncertainSend } from "./send-errors.js";

/** Where a mail lies: its folder, in a mailbox its UID with the folder's UIDVALIDITY, and whether it was read */
export interface RawMailPlace {
  folder: string;
  uid?: number;
  uidvalidity?: number;
  seen?: boolean;
}

/**
 * A mail's ID when it has no Message-ID of its own: from its bytes, so the same
 * mail delivered again gets the same ID (and the inbox keeps it once).
 */
export function contentId(source: Buffer): string {
  return `sha1-${createHash("sha1").update(source).digest("hex").slice(0, 16)}`;
}

/** The raw bytes of a mail read into a MailMessage; the original stays with it (Base64), for a forward */
export async function parseRawMail(source: Buffer, place: RawMailPlace): Promise<MailMessage> {
  const parsed: ParsedMail = await simpleParser(source);
  const messageId = parsed.messageId ?? contentId(source);
  // The sender a trigger matches: the From's one mailbox; a group, several mailboxes or none give none, never the header's text
  const mailboxes = parsed.from?.value ?? [];
  const from = mailboxes.length === 1 && !mailboxes[0]!.group ? (mailboxes[0]!.address ?? "") : "";
  const to = (parsed.to && !Array.isArray(parsed.to) ? parsed.to.value : []).map((a) => a.address ?? "").filter((a) => a.length > 0);
  const attachments: MailAttachment[] = (parsed.attachments ?? []).map((a) => ({
    filename: a.filename ?? "anhang.bin",
    contentType: a.contentType ?? "application/octet-stream",
    size: a.size ?? (a.content ? a.content.length : 0) ?? 0,
    content: a.content ? Buffer.from(a.content).toString("base64") : "",
  }));
  return {
    id: messageId,
    ...(place.uid !== undefined ? { uid: place.uid } : {}),
    ...(place.uidvalidity !== undefined ? { uidvalidity: place.uidvalidity } : {}),
    folder: place.folder,
    from,
    to,
    subject: parsed.subject ?? "(ohne Betreff)",
    date: (parsed.date ?? new Date()).toISOString(),
    bodyText: parsed.text ?? "",
    seen: place.seen ?? false,
    attachments,
    raw: source.toString("base64"),
    // The conversation it belongs to
    ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
    ...(parsed.references ? { references: Array.isArray(parsed.references) ? parsed.references : [parsed.references] } : {}),
  };
}

/** A subject as a file name: without the characters file systems refuse, at most 60 characters */
export function sanitizeForFile(name: string): string {
  const clean = name.replace(/[/\\:*?"<>|]/g, "_").trim();
  return clean.length > 0 ? clean.slice(0, 60) : "original";
}

/**
 * Forwards a mail: a new mail to `to` with the original, unchanged, as an
 * RFC822 attachment (headers and body as they came). A send cut off after the
 * whole message went over is an UncertainSend: whether it went out is unknown.
 */
export async function forwardOriginal(
  send: SmtpSender,
  opts: { from: string; to: string; msg: MailMessage; source: Buffer; comment?: string | undefined },
): Promise<void> {
  const { msg, to, comment } = opts;
  const sending = send({
    from: opts.from,
    to,
    subject: comment ? `FW: ${msg.subject} — ${comment}` : `FW: ${msg.subject}`,
    text: ["Weitergeleitet von Ergando.", comment ? `Kommentar: ${comment}` : null, `Original von: ${msg.from}`, `Betreff: ${msg.subject}`]
      .filter((l): l is string => l !== null)
      .join("\n"),
    attachments: [
      {
        // Original message unchanged as an RFC822 attachment (headers + body are preserved)
        filename: `${sanitizeForFile(msg.subject)}.eml`,
        contentType: "message/rfc822",
        content: opts.source,
      },
    ],
  });
  try {
    await sending;
  } catch (err) {
    // The whole message went over, and no answer came: whether it went out is unknown
    if (err instanceof UncertainSend) throw new UncertainSend(`mail.forward: Ob die Mail an ${to} ging, ist unklar (${err.message}).`);
    throw err;
  }
}
