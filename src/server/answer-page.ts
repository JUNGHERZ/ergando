// The page behind the link of a mail with a question: an
// agent asked its approvers with human.ask, and the mail's link leads here.
//
// GET shows the question and answers nothing: mail scanners open every link in
// a mail. Only a button on the page, a POST, answers: once, and only before the
// link runs out. With choices each is a button of its own (a remark beside it
// is optional); without them a text field and "Answer". The link is its own
// key: a random 32 bytes that the store keeps only as a hash, bound to the run
// and the call of the question, in a collection of its own, so it can never
// decide an approval. The answer goes into the run's log with the channel
// "mail", and the run back into the queue.
//
// Plain HTML without a script, like the approval page (approve-page.ts).

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Runtime } from "../engine/runtime.js";
import { NotAsking, type QuestionLink } from "../core/run-log.js";
import { t } from "../i18n/index.js";
import type { Locale } from "../i18n/locales.js";
import { esc } from "../tools/notify-mail.js";
import { ANSWER_MAX, BY_QUESTION_MAIL, checkAnswer } from "../engine/questions.js";
import { FORM_BODY_LIMIT, frame, notice, until } from "./approve-page.js";
import { localeOf } from "./rest.js";
import { runtimeOf } from "./tenancy.js";
import { DEFAULT_TENANT, tenantPath } from "../core/tenant.js";

const STYLE = `  .question { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bg); border-radius: 10px; padding: 12px; margin: 0 0 16px; }
  .choices { display: flex; flex-wrap: wrap; gap: 10px; }
  .choices button { overflow-wrap: anywhere; text-align: left; }
`;

function answerPage(locale: Locale, link: QuestionLink, path: string): string {
  const c = link.context;
  const title = t(locale, "answer.title");
  const choices = c.choices ?? [];
  const form =
    choices.length > 0
      ? `<label for="answer">${esc(t(locale, "answer.remark"))}</label>
<textarea id="answer" name="answer" maxlength="${ANSWER_MAX}"></textarea>
<p class="muted">${esc(t(locale, "answer.choices"))}</p>
<div class="choices">${choices.map((choice) => `<button type="submit" name="choice" value="${esc(choice)}">${esc(choice)}</button>`).join("")}</div>`
      : `<label for="answer">${esc(t(locale, "answer.text"))}</label>
<textarea id="answer" name="answer" maxlength="${ANSWER_MAX}" required></textarea>
<button type="submit">${esc(t(locale, "answer.button"))}</button>`;
  return frame(
    locale,
    title,
    `<h1>${esc(title)}</h1>
<p>${esc(t(locale, "answer.lead", { agent: c.agent }))}</p>
<p class="question">${esc(c.question)}</p>
<dl>
<dt>${esc(t(locale, "answer.k_subject"))}</dt><dd>${esc(c.subject)}</dd>
<dt>${esc(t(locale, "answer.k_trigger"))}</dt><dd>${esc(c.skill)}</dd>
<dt>${esc(t(locale, "answer.k_deadline"))}</dt><dd>${esc(until(locale, c.deadline))}</dd>
</dl>
<form method="post" action="${esc(path)}">
${form}
</form>
<p class="muted" style="margin-top:14px">${esc(t(locale, "answer.hint", { until: until(locale, link.expires_at) }))}</p>`,
    STYLE,
  );
}

/** Why a link cannot answer (any more), or null when it can */
async function blocked(rt: Runtime, link: QuestionLink): Promise<"used" | "expired" | "not_waiting" | null> {
  if (link.used_at) return "used";
  if (Date.parse(link.expires_at) <= Date.now()) return "expired";
  const run = await rt.store.getRun(link.run_id);
  if (!run || run.status !== "waiting_approval" || run.current?.step !== "question" || run.current?.call !== link.call_id) return "not_waiting";
  return null;
}

function refuse(reply: FastifyReply, locale: Locale, why: "used" | "expired" | "not_waiting" | "unknown"): FastifyReply {
  const status = why === "unknown" ? 404 : why === "expired" ? 410 : 409;
  return notice(reply, locale, status, t(locale, "answer.title_problem"), t(locale, `answer.${why}`));
}

export function registerAnswerPage(app: FastifyInstance): void {
  void app.register(async (scope) => {
    // The page's form posts as a form; only here
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: FORM_BODY_LIMIT }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });
    // The address holds the link's key: no page it leads to learns it
    scope.addHook("onSend", async (_req, reply) => {
      void reply.header("referrer-policy", "no-referrer");
    });

    scope.get("/answer/:token", async (req: FastifyRequest<{ Params: { token: string } }>, reply) => {
      const locale = localeOf(req);
      // The tenant its address names (/t/<tenant>/answer/…): a key of another tenant is unknown here
      const rt = runtimeOf(req);
      const link = await rt.store.peekQuestionLink(req.params.token);
      if (!link) return refuse(reply, locale, "unknown");
      const why = await blocked(rt, link);
      if (why) return refuse(reply, locale, why);
      return reply.header("cache-control", "no-store").type("text/html; charset=utf-8").send(answerPage(locale, link, `${tenantPath(rt.tenant?.id ?? DEFAULT_TENANT)}/answer/${req.params.token}`));
    });

    scope.post("/answer/:token", async (req: FastifyRequest<{ Params: { token: string }; Body: Record<string, string> | undefined }>, reply) => {
      const locale = localeOf(req);
      const rt = runtimeOf(req);
      const body = req.body ?? {};
      const given = {
        ...(typeof body.answer === "string" && body.answer.trim() ? { answer: body.answer } : {}),
        ...(typeof body.choice === "string" ? { choice: body.choice } : {}),
      };
      // A form that does not fit the question answers nothing and keeps the link
      const peeked = await rt.store.peekQuestionLink(req.params.token);
      if (!peeked) return refuse(reply, locale, "unknown");
      const fits = checkAnswer(peeked.context, given);
      if ("error" in fits) {
        return notice(reply, locale, 400, t(locale, "answer.title_problem"), t(locale, "answer.invalid", { reason: t(locale, fits.error, fits.values ?? {}) }));
      }
      const used = await rt.store.useQuestionLink(req.params.token);
      if (!used) return refuse(reply, locale, "unknown");
      if (used.result !== "ok") return refuse(reply, locale, used.result);
      const link = used.link;
      try {
        const answered = await rt.store.answerQuestion(link.run_id, { reason: "answered", ...fits, by: BY_QUESTION_MAIL, channel: "mail", callId: link.call_id });
        if (!answered) return refuse(reply, locale, "not_waiting");
      } catch (err) {
        if (err instanceof NotAsking) return refuse(reply, locale, "not_waiting");
        // Nothing was answered: the link works again, the next click tries anew
        await rt.store.releaseQuestionLink(req.params.token).catch(() => undefined);
        throw err;
      }
      // Back in the queue: the pool takes it at once, and live views learn of it
      rt.bus.emit("run:changed", { runId: link.run_id, status: "queued", why: "answered" });
      if (rt.dispatcher) rt.dispatcher.wake();
      else rt.scheduler.enqueue({ reason: "answer" });
      console.log(`[question] ${link.run_id}: beantwortet (Mail)`);
      return notice(reply, locale, 200, t(locale, "answer.title_done"), t(locale, "answer.done"));
    });
  });
}
