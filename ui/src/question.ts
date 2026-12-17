// A run's question to a human: what the inbox and the run's
// pane show of it, and how a human answers there. The run waits in
// waiting_approval with the step "question" until the first answer, the
// deadline or a cancel. A choice is a button of its own (a remark beside it is
// optional); a question without choices takes a text, which the host's
// "Answer" button sends.

import { html } from "hybrids";
import { dateTime, t } from "./i18n/index.js";
import type { EventRow, RunRow } from "./api.js";
import { runState } from "./run-state.js";

export interface Question {
  question: string;
  choices: string[];
  /** ISO-8601; when nobody answered by then, the run goes on without an answer */
  deadline: string;
}

/** Where an open run is: a row of runs.list carries it in `current`, a run of sources.items or agents.month as `step` */
type Stepped = { status: string; current?: { step?: string } | null; step?: string };
const stepOf = (r: Stepped): string | undefined => r.current?.step ?? r.step;

/** A run that waits on the answer to a question, not on an approval */
export function asking(r: Stepped): boolean {
  return r.status === "waiting_approval" && stepOf(r) === "question";
}

/**
 * A run's state in words, as its badge in the table says it: a run on a question waits for an answer, not for an
 * approval, and one without hurry for its batch, not asleep, so
 * every list of runs names them apart as the chips do, a source's run chips and a trigger's month too
 */
export function stateWord(r: Stepped & { outcome?: string | null }): string {
  if (asking(r)) return t("runs.st_asking");
  if (r.status === "waiting" && stepOf(r) === "batch") return t("runs.st_batch");
  return t(`runs.st_${runState(r)}`);
}

/** The question a run waits on, from its rows: the row of question.asked carries it whole */
export function questionOf(r: RunRow, events: EventRow[]): Question | undefined {
  const row = [...events].reverse().find((e) => e.type === "question.asked");
  const args = row?.args as { question?: unknown; choices?: unknown; deadline?: unknown } | undefined;
  if (!args || typeof args.question !== "string") return undefined;
  return {
    question: args.question,
    choices: Array.isArray(args.choices) ? args.choices.filter((c): c is string => typeof c === "string") : [],
    deadline: typeof args.deadline === "string" ? args.deadline : (r.current?.until ?? ""),
  };
}

/** What a host gives the block: the text being written, whether an answer is under way, and what to do */
export interface AnswerControls<H> {
  text: string;
  busy: boolean;
  /** In a run's pane its notes are small (size sm), in the inbox the question is the page's subject */
  compact?: boolean;
  onText: (host: H, value: string) => void;
  onAnswer: (host: H, choice?: string) => void;
}

/** The question whole, its deadline, and the answer: a button per choice with a remark field, or a text field */
export function questionBlock<H extends HTMLElement>(r: RunRow, q: Question | undefined, c: AnswerControls<H>) {
  const input = (h: H, e: Event): void => c.onText(h, String((e.currentTarget as unknown as { value?: unknown }).value ?? ""));
  const pending = t("question.pending", { agent: r.agent || r.skill });
  return html`${c.compact ? html`<glk-status tone="warning" size="sm">${pending}</glk-status>` : html`<glk-status tone="warning">${pending}</glk-status>`}
    ${q
      ? html`<p class="e-question">${q.question}</p>
          <p class="e-hint">${t("question.deadline", { until: q.deadline ? dateTime(q.deadline) : "–" })}</p>
          ${q.choices.length > 0
            ? html`<glk-textarea label="${t("question.remark")}" rows="2" maxlength="4000" hint="${t("question.remark_hint")}" value="${c.text}" onglk-input=${input}></glk-textarea>
                <div class="e-choices" role="group" aria-label="${t("question.choices")}">
                  ${q.choices.map(
                    (choice) =>
                      html`<glk-button variant="secondary" size="sm auto" disabled="${c.busy}" onclick=${(h: H) => c.onAnswer(h, choice)}>${choice}</glk-button>`,
                  )}
                </div>`
            : html`<glk-textarea label="${t("question.answer")}" rows="3" maxlength="4000" hint="${t("question.answer_hint")}" value="${c.text}" onglk-input=${input}></glk-textarea>`}`
      : html`<glk-status tone="info" size="sm">${t("runs.loading")}</glk-status>`}`;
}
