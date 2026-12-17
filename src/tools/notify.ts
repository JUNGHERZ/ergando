// Notification & human-in-the-loop.
// notify.escalate is the safety valve for uncertainty: it reports `need_human` with
// the reason. The runner creates the escalation and thereby ends the run —
// the tool itself writes neither log nor queue.

import type { ToolResult } from "../core/types.js";
import type { ToolRegistry } from "./registry.js";
import { str } from "./util.js";
import { rowLine } from "../core/row-lines.js";

export function registerNotifyTools(reg: ToolRegistry): void {
  reg.register(
    {
      name: "notify.escalate",
      description:
        "Eskaliert die aktuelle E-Mail an einen Menschen (Human-in-the-Loop): legt einen offenen Eskalationsfall an. Zu verwenden, wenn die E-Mail nicht sicher klassifiziert werden kann oder eine Aktion außerhalb der Policy nötig wäre. Danach KEINE weitere Aktion an dieser Mail.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "Warum wird eskaliert?" },
          suggestion: { type: "string", description: "Optionaler Lösungsvorschlag für den Menschen" },
        },
        required: ["reason"],
      },
    },
    async (args): Promise<ToolResult> => {
      const reason = str(args.reason).trim() || "Unklarer Grund";
      const suggestion = str(args.suggestion).trim();
      return {
        ok: true,
        need_human: true,
        summary: suggestion ? `${reason} — Vorschlag: ${suggestion}` : reason,
        // The agent's own words stay as they are; only the word for its suggestion is said in the reader's language
        ...(suggestion ? { line: rowLine("escalation.suggestion", { reason, suggestion }) } : {}),
      };
    },
  );

  reg.register(
    {
      name: "notify.log",
      description: "Schreibt eine Notiz ins Audit-Log (z. B. Begründung einer Entscheidung).",
      parameters: {
        type: "object",
        properties: { message: { type: "string", description: "Log-Notiz" } },
        required: ["message"],
      },
    },
    async (args): Promise<ToolResult> => {
      const msg = str(args.message).trim();
      if (!msg) return { ok: false, error: "Parameter 'message' fehlt." };
      // The summary IS the note: it ends up as a detail in the log.
      return { ok: true, summary: msg };
    },
  );
}
