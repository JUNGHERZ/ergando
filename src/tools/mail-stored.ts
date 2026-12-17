// The mail actions of an item that came in by itself: over
// Ergando's own SMTP receiver or Mailverse. Such a mail lies in no mailbox —
// Ergando has it only as the raw source the inbox keeps with the item. So:
//
// - a forward works: it sends that original over the SMTP access of the
//   environment (SMTP_HOST …), as from a real mailbox;
// - marking as read has nothing to mark: it succeeds and says so, because a
//   fast path's "then mark as read" must not fail on such an item;
// - moving has no folder to move to: it fails with words that say why, and a
//   fast path `move` on such a source is refused when the agent is saved.
//
// The mode is "none" (no mailbox): a fast path leaves its closing "mark as read" out.

import type { AppConfig } from "../core/config.js";
import type { MailAdapter, MailLocation, MailMessage } from "../core/types.js";
import { forwardOriginal } from "./mail-raw.js";
import { smtpSender, type SmtpSender } from "./smtp-send.js";

/** How the mail came in, for the words of an action that cannot be done */
const VIA: Record<"smtp" | "mailverse", string> = { smtp: "über Ergandos SMTP-Eingang", mailverse: "über Mailverse" };

export class StoredMailAdapter implements MailAdapter {
  readonly mode = "none" as const;

  constructor(
    private readonly sourceName: string,
    private readonly kind: "smtp" | "mailverse",
    private readonly smtp: AppConfig["smtp"],
    /** Tests: what sends a forward (default: SMTP from the config) */
    private readonly send?: SmtpSender,
  ) {}

  async list(): Promise<MailMessage[]> {
    return [];
  }

  async forward(msg: MailMessage, to: string, comment?: string): Promise<void> {
    if (!this.smtp.host && !this.send) {
      throw new Error("mail.forward: SMTP ist nicht konfiguriert (SMTP_HOST fehlt) — Weiterleiten braucht einen SMTP-Zugang.");
    }
    if (!msg.raw) {
      throw new Error(`mail.forward: Von der Mail „${msg.subject}“ (Quelle "${this.sourceName}") ist keine Rohfassung gespeichert; weiterleiten lässt sie sich nicht.`);
    }
    const send = this.send ?? smtpSender({ host: this.smtp.host, port: this.smtp.port, tls: this.smtp.tls, user: this.smtp.user, password: this.smtp.password });
    const from = this.smtp.from || this.smtp.user;
    if (!from) throw new Error("mail.forward: Kein Absender für die Weiterleitung (SMTP_FROM oder SMTP_USER fehlt).");
    await forwardOriginal(send, { from, to, msg, source: Buffer.from(msg.raw, "base64"), comment });
  }

  async move(msg: MailMessage, toFolder: string): Promise<MailLocation> {
    throw new Error(
      `Die Mail „${msg.subject}“ kam ${VIA[this.kind]} in die Quelle "${this.sourceName}" und liegt in keinem Postfach — in den Ordner "${toFolder}" verschieben lässt sie sich nicht.`,
    );
  }

  /** Nothing to mark: such a mail lies in no mailbox; mail.mark_seen says so instead of "marked as read" */
  async markSeen(): Promise<string> {
    return `Nichts zu markieren: Die Mail kam ${VIA[this.kind]} und liegt in keinem Postfach.`;
  }

  async dispose(): Promise<void> {}
}
