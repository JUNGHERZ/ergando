// Escalation notification: when notify.escalate is triggered, the responsible
// human receives a short mail (human-in-the-loop needs visibility).
// Without SMTP_HOST or without a recipient the notification is disabled —
// the escalation itself lives on in the queue in the store.

import type { AppConfig } from "../core/config.js";
import type { ApprovalMailInfo, QuestionMailInfo } from "../core/run-log.js";
import { smtpSender } from "./smtp-send.js";

export type EscalationNotifier = (info: {
  skill: string;
  messageId: string;
  subject: string;
  reason: string;
  escalationId: number;
}) => Promise<void>;

export function createEscalationNotifier(cfg: AppConfig): EscalationNotifier | undefined {
  const to = cfg.escalationNotifyTo.trim();
  if (!to) return undefined; // deliberately disabled
  const host = cfg.smtp.host;
  if (!host) {
    // No SMTP configured: in fake mode only a notice; the escalation still ends up in the queue.
    return undefined;
  }

  // TLS on port 465 from the start, otherwise STARTTLS required; a failure says whether the mail may have gone (smtp-send.ts)
  const send = smtpSender({ host, port: cfg.smtp.port, tls: cfg.smtp.tls, user: cfg.smtp.user, password: cfg.smtp.password });

  return async (info) => {
    const lines = [
      `Skill:     ${info.skill}`,
      `Betreff:   ${oneLine(info.subject)}`,
      `Message-ID: ${info.messageId}`,
      `Eskalation: #${info.escalationId}`,
      "",
      "Grund:",
      info.reason,
      "",
      // The remote CLI's command (the local CLI has no escalations:resolve) and the inbox of the web UI
      "Auflösen mit der Remote-CLI:  ergando resolve " + info.escalationId,
      ...(cfg.publicUrl ? [`Oder in der Oberfläche:       ${cfg.publicUrl}/ui/?place=runs&tab=waiting`] : []),
    ];
    await send({
      from: cfg.smtp.from || cfg.smtp.user || "ergando@localhost",
      to,
      subject: `[Ergando] Eskalation #${info.escalationId} — ${info.subject}`.slice(0, 150),
      text: lines.join("\n"),
    });
  };
}

/**
 * A value from outside (a mail's subject) as one line of a mail's text: line
 * breaks and other control characters would let it set lines of its own, such
 * as a link above the real ones.
 */
export function oneLine(text: string, max = 300): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** The addresses of ESCALATION_NOTIFY_TO, for approval mails of agents that name no approvers */
export function defaultApprovers(cfg: AppConfig): string[] {
  return cfg.escalationNotifyTo
    .split(/[,;\s]+/)
    .map((a) => a.trim())
    .filter(Boolean);
}

/** A value for an HTML page or mail, escaped */
export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

/**
 * The mail to the approvers when a run waits for an approval: what
 * the agent wants to do, and two links, to approve and to deny. Each opens a
 * page of Ergando where the decision is confirmed with a click: scanners that
 * open every link in a mail (Microsoft Defender, for one) decide nothing. Only
 * with SMTP and a public address (ERGANDO_PUBLIC_URL) for the links.
 */
export function createApprovalMailer(cfg: AppConfig): ((info: ApprovalMailInfo) => Promise<void>) | undefined {
  if (!cfg.smtp.host || !cfg.publicUrl) return undefined;
  const send = smtpSender({ host: cfg.smtp.host, port: cfg.smtp.port, tls: cfg.smtp.tls, user: cfg.smtp.user, password: cfg.smtp.password });
  return async (info) => {
    const approve = `${cfg.publicUrl}/approve/${info.approve}`;
    const deny = `${cfg.publicUrl}/approve/${info.deny}`;
    const args = JSON.stringify(info.args, null, 2);
    const until = new Date(info.expires_at).toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" });
    const lines = [
      `Ein Lauf von „${info.agent}“ wartet auf deine Freigabe.`,
      "",
      `Werkzeug:    ${info.tool}`,
      `Gegenstand:  ${oneLine(info.subject)}`,
      `Trigger:     ${info.skill}`,
      `Lauf:        ${info.run_id}`,
      "Argumente:",
      args,
      "",
      `Freigeben:   ${approve}`,
      `Ablehnen:    ${deny}`,
      "",
      `Jeder Link öffnet eine Seite, auf der du die Entscheidung bestätigst. Er gilt einmal, bis ${until}.`,
    ];
    const button = (href: string, label: string, primary: boolean) =>
      `<a href="${esc(href)}" style="display:inline-block;padding:10px 18px;margin-right:8px;border-radius:10px;text-decoration:none;font-weight:600;${primary ? "background:#E8852D;color:#fff" : "background:#eef1f4;color:#1a2a36"}">${esc(label)}</a>`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:12pt;color:#1a2a36">
<p>Ein Lauf von <b>${esc(info.agent)}</b> wartet auf deine Freigabe.</p>
<table style="border-collapse:collapse;font-size:11pt">
<tr><td style="padding:2px 12px 2px 0;color:#5a6b78">Werkzeug</td><td><code>${esc(info.tool)}</code></td></tr>
<tr><td style="padding:2px 12px 2px 0;color:#5a6b78">Gegenstand</td><td>${esc(info.subject)}</td></tr>
<tr><td style="padding:2px 12px 2px 0;color:#5a6b78">Trigger</td><td>${esc(info.skill)}</td></tr>
</table>
<pre style="background:#f5f7fa;padding:10px;border-radius:8px;font-size:10pt">${esc(args)}</pre>
<p>${button(approve, "Freigeben", true)}${button(deny, "Ablehnen", false)}</p>
<p style="color:#5a6b78;font-size:10pt">Jeder Link öffnet eine Seite, auf der du die Entscheidung bestätigst. Er gilt einmal, bis ${esc(until)}.</p>
</div>`;
    await send({
      from: cfg.smtp.from || cfg.smtp.user || "ergando@localhost",
      to: info.to,
      subject: `[Ergando] Freigabe: ${info.tool} für ${info.agent} – ${info.subject}`.slice(0, 150),
      text: lines.join("\n"),
      html,
    });
  };
}

/**
 * The mail to the approvers when a run asks them a question (human.ask): the
 * question, its choices, and one link to a page of Ergando where
 * it is answered with a click or a text. Opening the link answers nothing. Only
 * with SMTP and a public address (ERGANDO_PUBLIC_URL) for the link.
 */
export function createQuestionMailer(cfg: AppConfig): ((info: QuestionMailInfo) => Promise<void>) | undefined {
  if (!cfg.smtp.host || !cfg.publicUrl) return undefined;
  const send = smtpSender({ host: cfg.smtp.host, port: cfg.smtp.port, tls: cfg.smtp.tls, user: cfg.smtp.user, password: cfg.smtp.password });
  return async (info) => {
    const link = `${cfg.publicUrl}/answer/${info.token}`;
    const at = (iso: string) => new Date(iso).toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" });
    const choices = info.choices ?? [];
    const lines = [
      `Ein Lauf von „${info.agent}“ hat eine Frage an dich.`,
      "",
      `Gegenstand:  ${oneLine(info.subject)}`,
      `Trigger:     ${info.skill}`,
      `Lauf:        ${info.run_id}`,
      `Frist:       ${at(info.deadline)}`,
      "",
      // The question as a quote: what the model wrote cannot set lines of its own, such as a link above the real one
      "Frage:",
      ...info.question.split(/\r?\n/).map((line) => `> ${line.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")}`),
      ...(choices.length > 0 ? ["", "Zur Auswahl:", ...choices.map((c) => `- ${oneLine(c, 100)}`)] : []),
      "",
      `Antworten:   ${link}`,
      "",
      `Der Link öffnet eine Seite, auf der du antwortest. Er gilt einmal, bis ${at(info.expires_at)}. Ohne Antwort bis zur Frist geht der Lauf ohne weiter.`,
    ];
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:12pt;color:#1a2a36">
<p>Ein Lauf von <b>${esc(info.agent)}</b> hat eine Frage an dich.</p>
<table style="border-collapse:collapse;font-size:11pt">
<tr><td style="padding:2px 12px 2px 0;color:#5a6b78">Gegenstand</td><td>${esc(info.subject)}</td></tr>
<tr><td style="padding:2px 12px 2px 0;color:#5a6b78">Trigger</td><td>${esc(info.skill)}</td></tr>
<tr><td style="padding:2px 12px 2px 0;color:#5a6b78">Frist</td><td>${esc(at(info.deadline))}</td></tr>
</table>
<p style="background:#f5f7fa;padding:10px;border-radius:8px;white-space:pre-wrap">${esc(info.question)}</p>
${choices.length > 0 ? `<p>Zur Auswahl: ${choices.map((c) => `<b>${esc(c)}</b>`).join(" · ")}</p>` : ""}
<p><a href="${esc(link)}" style="display:inline-block;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:600;background:#E8852D;color:#fff">Antworten</a></p>
<p style="color:#5a6b78;font-size:10pt">Der Link öffnet eine Seite, auf der du antwortest. Er gilt einmal, bis ${esc(at(info.expires_at))}.</p>
</div>`;
    await send({
      from: cfg.smtp.from || cfg.smtp.user || "ergando@localhost",
      to: info.to,
      subject: `[Ergando] Frage von ${info.agent} – ${info.subject}`.slice(0, 150),
      text: lines.join("\n"),
      html,
    });
  };
}

/** The runner's deps for approval mails and mails with questions: the mailers and the default approvers, when mails can go out */
export function approvalMail(
  cfg: AppConfig,
): { notifyApproval: (info: ApprovalMailInfo) => Promise<void>; notifyQuestion?: (info: QuestionMailInfo) => Promise<void>; approvalDefaultTo: string[] } | Record<string, never> {
  const notifyApproval = createApprovalMailer(cfg);
  const notifyQuestion = createQuestionMailer(cfg);
  return notifyApproval ? { notifyApproval, ...(notifyQuestion ? { notifyQuestion } : {}), approvalDefaultTo: defaultApprovers(cfg) } : {};
}
