// Email actions. Security feature: mail.forward accepts recipients
// exclusively from the agent's policy (forward_recipients) – the model cannot
// specify arbitrary addresses (protection against prompt injection via mail content).

import type { ToolContext, ToolDefinition, ToolResult } from "../core/types.js";
import type { ToolRegistry } from "./registry.js";
import { str, strArray } from "./util.js";
import { UncertainSend } from "./send-errors.js";
import { maybe, rowLine } from "../core/row-lines.js";

export function registerMailTools(reg: ToolRegistry): void {
  reg.register(
    {
      name: "mail.forward",
      effect: "write",
      // Sent is sent: never twice, not even across runs and agents
      delivery: "at_most_once",
      lock: (args, ctx) => `forward:${ctx.messageId}:${str(args.to).trim().toLowerCase()}`,
      description:
        "Leitet die aktuelle E-Mail an eine Empfängeradresse weiter. Der Empfänger MUSS exakt in der Policy-Liste (forward_recipients) enthalten sein – freie Adressen werden abgelehnt.",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string", description: "Empfängeradresse (muss in der Policy des Agenten erlaubt sein)" },
          comment: { type: "string", description: "Optionaler kurzer Kommentar zur Weiterleitung" },
        },
        required: ["to"],
      },
    },
    async (args, ctx: ToolContext): Promise<ToolResult> => {
      const to = str(args.to).trim();
      if (!to) return { ok: false, error: "Parameter 'to' fehlt." };
      const allowed = ctx.policy.forward_recipients ?? [];
      if (!allowed.includes(to)) {
        return {
          ok: false,
          error: `Empfänger "${to}" ist laut Policy nicht erlaubt. Erlaubt sind nur: ${allowed.join(", ") || "(keine)"}`,
          policy: true,
          line: rowLine("mail.recipient_refused", { to, allowed: allowed.length > 0 ? allowed.join(", ") : rowLine("mail.none") }),
        };
      }
      const comment = str(args.comment) || undefined;
      // The row's words as a code beside the summary, which is what the model reads
      const commented = maybe(comment, "sfx.comment", { comment });
      if (ctx.dryRun) {
        return { ok: true, simulated: true, summary: `(Trockenlauf) würde weiterleiten an ${to}${comment ? ` (Kommentar: ${comment})` : ""}`, line: rowLine("dry", { what: rowLine("mail.would_forward", { to, comment: commented }) }) };
      }
      try {
        await ctx.mail.forward(ctx.message, to, comment);
      } catch (err) {
        // Cut off during or after DATA: it may have gone out, so it is never sent again and a human looks
        if (err instanceof UncertainSend) return { ok: false, error: err.message, uncertain: true, need_human: true };
        throw err;
      }
      return { ok: true, summary: `E-Mail weitergeleitet an ${to}${comment ? ` (Kommentar: ${comment})` : ""}`, line: rowLine("mail.forwarded", { to, comment: commented }) };
    },
  );

  reg.register(
    {
      name: "mail.move",
      effect: "write",
      description: "Verschiebt die aktuelle E-Mail in einen anderen Postfach-Ordner.",
      parameters: {
        type: "object",
        properties: {
          folder: { type: "string", description: 'Zielordner, z. B. "Archiv/Buchhaltung"' },
        },
        required: ["folder"],
      },
    },
    async (args, ctx): Promise<ToolResult> => {
      const folder = str(args.folder).trim();
      if (!folder) return { ok: false, error: "Parameter 'folder' fehlt." };
      if (folder === ctx.message.folder) {
        return { ok: true, summary: `Mail ist bereits in "${folder}" – kein Verschieben nötig.`, line: rowLine("mail.already_in", { folder }) };
      }
      if (ctx.dryRun) {
        return { ok: true, simulated: true, summary: `(Trockenlauf) würde verschieben: ${ctx.message.folder} → ${folder}`, line: rowLine("dry", { what: rowLine("mail.would_move", { from: ctx.message.folder, to: folder }) }) };
      }
      const from = ctx.message.folder;
      const now = await ctx.mail.move(ctx.message, folder);
      // The mail lies elsewhere now: a later action of the run (mark as read, forward) finds it there,
      // also a run resumed after a crash (the location is kept with the result)
      const { uid: _uid, uidvalidity: _uidvalidity, ...rest } = ctx.message;
      ctx.message = { ...rest, ...now };
      return { ok: true, summary: `E-Mail verschoben: ${from} → ${folder}`, location: now, line: rowLine("mail.moved", { from, to: folder }) };
    },
  );

  reg.register(
    {
      name: "mail.mark_seen",
      effect: "write",
      description: "Markiert die aktuelle E-Mail als gelesen.",
      parameters: { type: "object", properties: {} },
    },
    async (_args, ctx): Promise<ToolResult> => {
      if (ctx.dryRun) return { ok: true, simulated: true, summary: "(Trockenlauf) würde als gelesen markieren.", line: rowLine("dry", { what: rowLine("mail.would_mark") }) };
      // A mail without a mailbox (SMTP, Mailverse) has nothing to mark: its adapter says so
      const instead = await ctx.mail.markSeen(ctx.message);
      return typeof instead === "string" ? { ok: true, summary: instead } : { ok: true, summary: "E-Mail als gelesen markiert.", line: rowLine("mail.marked") };
    },
  );

  reg.register(
    {
      name: "mail.list_attachments",
      description:
        "Listet die Anhänge der aktuellen E-Mail auf (Dateiname, Typ, Größe) – nützlich zur Entscheidung, was gespeichert werden soll.",
      parameters: { type: "object", properties: {} },
    },
    async (_args, ctx): Promise<ToolResult> => {
      const atts = ctx.message.attachments ?? [];
      if (atts.length === 0) return { ok: true, summary: "Die E-Mail hat keine Anhänge.", line: rowLine("mail.no_attachments") };
      const lines = atts.map(
        (a, i) => `${i + 1}. ${a.filename} (${a.contentType}, ${Math.round(a.size / 1024)} KB)`,
      );
      return { ok: true, summary: `${atts.length} Anhang/Anhänge:\n${lines.join("\n")}`, line: rowLine("mail.attachments", { count: atts.length }) };
    },
  );

  // suppresses the unused-import warning in strict setups
  void strArray;
}
