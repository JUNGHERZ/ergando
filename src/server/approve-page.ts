// The page behind the links of an approval mail.
//
// GET shows what the link would decide and decides nothing: mail scanners
// (Microsoft Defender, for one) open every link in a mail. Only the button on
// the page, a POST, decides: once, and only before the link runs out. The link
// is its own key: a random 32 bytes that the store keeps only as a hash, bound
// to the run, the call that waits and the decision. The decision goes into the
// run's log with the channel "mail", and the run back into the queue.
//
// Plain HTML without a script, in the browser's language, styled inline (the
// content security policy allows inline styles, no inline scripts).
//
// Both buttons take an input for the agent: the run's
// model reads it with the step's result, or as the reason of a denial. A fast
// path has no model: there the page says the input is only recorded.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Runtime } from "../engine/runtime.js";
import { NotWaiting, type ApprovalLink } from "../core/run-log.js";
import { t } from "../i18n/index.js";
import type { Locale } from "../i18n/locales.js";
import { esc } from "../tools/notify-mail.js";
import { INPUT_MAX } from "../engine/questions.js";
import { localeOf } from "./rest.js";
import { runtimeOf } from "./tenancy.js";
import { DEFAULT_TENANT, tenantPath } from "../core/tenant.js";

/** Who decided, as the run's log names it: whoever holds the mail */
const BY_MAIL = "Link in der Freigabe-Mail";

/** What a page's form may send: a note and an input of 4,000 characters, URL-encoded (up to 12 bytes a character) */
export const FORM_BODY_LIMIT = 64 * 1024;

/** The page's frame, also of OAuth's sign-in page (oauth-page.ts), which adds styles of its own */
export function frame(locale: Locale, title: string, body: string, style = ""): string {
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · Ergando</title>
<link rel="icon" href="/ui/assets/favicon.ico" sizes="32x32">
<style>
  :root { color-scheme: light dark; --bg: #eef2f6; --card: #ffffff; --text: #1a2a36; --muted: #5a6b78; --line: #dde3ea; --accent: #e8852d; --warn: #b26a00; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0e2530; --card: #16323f; --text: #eef3f6; --muted: #9fb2bf; --line: #2a4a5a; --warn: #f5a623; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: start center; padding: 10vh 16px 40px; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width: 100%; max-width: 520px; background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 24px; }
  .mark { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; font-weight: 600; }
  .mark img { width: 32px; height: 32px; }
  h1 { margin: 0 0 8px; font-size: 22px; }
  p { margin: 0 0 12px; }
  .muted { color: var(--muted); font-size: 14px; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; margin: 16px 0; }
  dt { color: var(--muted); }
  dd { margin: 0; overflow-wrap: anywhere; }
  pre { background: var(--bg); border-radius: 10px; padding: 12px; overflow: auto; font-size: 13px; margin: 0 0 16px; }
  code { font-size: 14px; }
  label { display: block; color: var(--muted); font-size: 14px; margin-bottom: 6px; }
  textarea { width: 100%; min-height: 72px; border: 1px solid var(--line); border-radius: 10px; padding: 10px; font: inherit; background: var(--card); color: var(--text); margin-bottom: 16px; }
  button { border: 0; border-radius: 12px; padding: 12px 20px; font: inherit; font-weight: 600; cursor: pointer; background: var(--accent); color: #fff; }
  button.deny { background: #c0392b; }
  .note { border-left: 4px solid var(--warn); padding: 8px 12px; background: var(--bg); border-radius: 8px; }
${style}</style>
</head>
<body>
<main>
<div class="mark"><img src="/ui/assets/ergando-favicon.svg" alt="">Ergando</div>
${body}
</main>
</body>
</html>`;
}

/** When a link or a request runs out, in Ergando's zone and naming it (a reader elsewhere would take it for theirs) */
export function until(locale: Locale, iso: string): string {
  return new Date(iso).toLocaleString(locale === "de" ? "de-DE" : "en-GB", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

/** A page that only says something: the link is used, ran out, unknown, or the run no longer waits; also of the answer page (answer-page.ts) */
export function notice(reply: FastifyReply, locale: Locale, status: number, title: string, text: string): FastifyReply {
  return reply
    .code(status)
    .header("cache-control", "no-store")
    .type("text/html; charset=utf-8")
    .send(frame(locale, title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`));
}

function confirmPage(locale: Locale, link: ApprovalLink, path: string, fastPath: boolean): string {
  const approve = link.decision === "approved";
  const c = link.context;
  const title = approve ? t(locale, "approve.title_approve") : t(locale, "approve.title_deny");
  return frame(
    locale,
    title,
    `<h1>${esc(title)}</h1>
<p>${esc(t(locale, "approve.lead", { agent: c.agent, tool: c.tool }))}</p>
<dl>
<dt>${esc(t(locale, "approve.k_subject"))}</dt><dd>${esc(c.subject)}</dd>
<dt>${esc(t(locale, "approve.k_trigger"))}</dt><dd>${esc(c.skill)}</dd>
<dt>${esc(t(locale, "approve.k_tool"))}</dt><dd><code>${esc(c.tool)}</code></dd>
</dl>
<pre>${esc(JSON.stringify(c.args, null, 2))}</pre>
<form method="post" action="${esc(path)}">
<label for="input">${esc(t(locale, "approve.input"))}</label>
<textarea id="input" name="input" maxlength="${INPUT_MAX}" aria-describedby="input-hint"></textarea>
<p class="muted" id="input-hint" style="margin-top:-10px">${esc(fastPath ? t(locale, "approve.input_fast_path") : t(locale, approve ? "approve.input_hint_approve" : "approve.input_hint_deny"))}</p>
<label for="note">${esc(t(locale, "approve.note"))}</label>
<textarea id="note" name="note" maxlength="500"></textarea>
<button type="submit"${approve ? "" : ' class="deny"'}>${esc(approve ? t(locale, "approve.button_approve") : t(locale, "approve.button_deny"))}</button>
</form>
<p class="muted" style="margin-top:14px">${esc(t(locale, "approve.hint", { until: until(locale, link.expires_at) }))}</p>`,
  );
}

/** Why a link cannot decide (any more), or null when it can (with whether its run is a fast path, which has no model) */
async function blocked(rt: Runtime, link: ApprovalLink): Promise<"used" | "expired" | "not_waiting" | { fastPath: boolean }> {
  if (link.used_at) return "used";
  if (Date.parse(link.expires_at) <= Date.now()) return "expired";
  const run = await rt.store.getRun(link.run_id);
  if (!run || run.status !== "waiting_approval" || run.current?.step === "question" || run.current?.call !== link.call_id) return "not_waiting";
  return { fastPath: run.mode === "fast_path" };
}

function refuse(reply: FastifyReply, locale: Locale, why: "used" | "expired" | "not_waiting" | "unknown"): FastifyReply {
  const status = why === "unknown" ? 404 : why === "expired" ? 410 : 409;
  return notice(reply, locale, status, t(locale, "approve.title_problem"), t(locale, `approve.${why}`));
}

export function registerApprovalPage(app: FastifyInstance): void {
  void app.register(async (scope) => {
    // The page's form posts as a form; only here
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: FORM_BODY_LIMIT }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });
    // The address holds the link's key: no page it leads to learns it
    scope.addHook("onSend", async (_req, reply) => {
      void reply.header("referrer-policy", "no-referrer");
    });

    scope.get("/approve/:token", async (req: FastifyRequest<{ Params: { token: string } }>, reply) => {
      const locale = localeOf(req);
      // The tenant its address names (/t/<tenant>/approve/…): a key of another tenant is unknown here
      const rt = runtimeOf(req);
      const link = await rt.store.peekApprovalLink(req.params.token);
      if (!link) return refuse(reply, locale, "unknown");
      const why = await blocked(rt, link);
      if (typeof why === "string") return refuse(reply, locale, why);
      return reply.header("cache-control", "no-store").type("text/html; charset=utf-8").send(confirmPage(locale, link, `${tenantPath(rt.tenant?.id ?? DEFAULT_TENANT)}/approve/${req.params.token}`, why.fastPath));
    });

    scope.post("/approve/:token", async (req: FastifyRequest<{ Params: { token: string }; Body: Record<string, string> | undefined }>, reply) => {
      const locale = localeOf(req);
      const rt = runtimeOf(req);
      const used = await rt.store.useApprovalLink(req.params.token);
      if (!used) return refuse(reply, locale, "unknown");
      if (used.result !== "ok") return refuse(reply, locale, used.result);
      const link = used.link;
      const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
      const input = typeof req.body?.input === "string" ? req.body.input.trim().slice(0, INPUT_MAX) : "";
      try {
        const decided = await rt.store.decideApproval(link.run_id, {
          decision: link.decision,
          by: BY_MAIL,
          ...(note ? { note } : {}),
          ...(input ? { input } : {}),
          channel: "mail",
          callId: link.call_id,
        });
        if (!decided) return refuse(reply, locale, "not_waiting");
      } catch (err) {
        if (err instanceof NotWaiting) return refuse(reply, locale, "not_waiting");
        // Nothing was decided: the link works again, the next click tries anew
        await rt.store.releaseApprovalLink(req.params.token).catch(() => undefined);
        throw err;
      }
      // Back in the queue: the pool takes it at once, and live views learn of it
      rt.bus.emit("run:changed", { runId: link.run_id, status: "queued", why: "decided" });
      if (rt.dispatcher) rt.dispatcher.wake();
      else rt.scheduler.enqueue({ reason: "approval" });
      console.log(`[approval] ${link.run_id}: ${link.context.tool} ${link.decision === "approved" ? "freigegeben" : "abgelehnt"} (Mail)`);
      // An input on a fast path only went into the log: the page says so
      const recorded = input && (await rt.store.getRun(link.run_id))?.mode === "fast_path" ? ` ${t(locale, "approve.done_input_recorded")}` : "";
      return notice(
        reply,
        locale,
        200,
        t(locale, "approve.title_done"),
        `${link.decision === "approved" ? t(locale, "approve.done_approved") : t(locale, "approve.done_denied")}${recorded}`,
      );
    });
  });
}
