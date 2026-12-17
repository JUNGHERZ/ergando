// Placeholder for sources without a mailbox (e.g. webhooks): mail actions fail
// with a clear message instead of silently ending up on some other mailbox,
// and a setup with only a webhook starts without any mailbox.

import type { MailAdapter, MailLocation, MailMessage } from "../core/types.js";

export class NoMailboxAdapter implements MailAdapter {
  readonly mode = "none" as const;

  constructor(private readonly sourceName: string) {}

  private fail(action: string): never {
    throw new Error(
      `Quelle "${this.sourceName}" hat kein Postfach — ${action} ist für dieses Item nicht möglich.`,
    );
  }

  async list(): Promise<MailMessage[]> {
    return [];
  }

  async forward(): Promise<void> {
    this.fail("Weiterleiten");
  }

  async move(): Promise<MailLocation> {
    this.fail("Verschieben");
  }

  async markSeen(): Promise<void> {
    this.fail("Als gelesen markieren");
  }

  async dispose(): Promise<void> {}
}
