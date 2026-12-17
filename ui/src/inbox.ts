// "Waits for you": the runs that need a
// human in one inbox, approvals, questions and escalations, the
// longest waiting first. On the left the list with the three kinds and their
// counts; on the right the one chosen, with exactly what there is to decide:
// the tool and its arguments with an input for the agent, "Deny" and
// "Approve"; the question with its choices as buttons, or a text and "Answer";
// or the escalation's reason with a note and "Resolve". Narrower than 900px the
// list stands alone and the decision opens in a sheet.

import { define, html } from "hybrids";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { toast } from "./toast.js";
import { dateTime, shortTime, t } from "./i18n/index.js";
import { api, type Escalation, type EventRow, type RunDetail, type RunRow } from "./api.js";
import { focusLater, pane } from "./panes.js";
import { runNo } from "./runs-table.js";
import { exportRunFile, statusBadge } from "./runs.js";
import { asking, questionBlock, questionOf } from "./question.js";

type Kind = "approvals" | "questions" | "escalations";

interface InboxHost extends HTMLElement {
  locale: string;
  /** Something changed (the shell's stream): the inbox reads again */
  stamp: number;
  kind: Kind;
  approvals: RunRow[];
  /** Runs that wait on the answer to a question */
  questions: RunRow[];
  escalations: Escalation[];
  loaded: boolean;
  /** The one chosen: "run:<id>" (an approval or a question) or "esc:<number>"; "" none */
  chosen: string;
  detail?: RunDetail;
  /** The text field of the one chosen: a decision's note, a resolution's note, or the answer to a question */
  note: string;
  /** A decision's input for the run's model */
  input: string;
  busy: boolean;
  /** From 900px list and decision side by side; narrower the decision in a sheet */
  split: boolean;
  load(): Promise<void>;
  choose(key: string): Promise<void>;
  decide(decision: "approve" | "deny"): Promise<void>;
  /** Answers the question chosen: with a choice, or with the text written */
  answer(choice?: string): Promise<void>;
  resolve(): Promise<void>;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** How long something waits, as people say it: 40 s, 14 min, 2 h, 3 days */
function since(iso: string | undefined): string {
  const ms = iso ? Date.now() - Date.parse(iso) : NaN;
  if (!Number.isFinite(ms) || ms < 0) return "–";
  const s = Math.round(ms / 1000);
  if (s < 60) return t("inbox.span_s", { n: s });
  if (s < 3600) return t("inbox.span_min", { n: Math.floor(s / 60) });
  if (s < 48 * 3600) return t("inbox.span_h", { n: Math.floor(s / 3600) });
  return t("inbox.span_d", { count: Math.floor(s / 86_400) });
}

/** A moment of today by its time alone, another with its date */
function when(iso: string | undefined): string {
  if (!iso) return "–";
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? shortTime(iso) : dateTime(iso);
}

/** The escalation chosen, or the run waiting for an approval or an answer */
function chosenOf(host: InboxHost): { run?: RunRow; esc?: Escalation } {
  if (host.chosen.startsWith("run:")) return { run: [...host.approvals, ...host.questions].find((r) => r.run_id === host.chosen.slice(4)) };
  if (host.chosen.startsWith("esc:")) return { esc: host.escalations.find((e) => String(e.id) === host.chosen.slice(4)) };
  return {};
}

/** The call a run waits for, with its arguments whole */
function waitingCall(r: RunRow, events: EventRow[]): EventRow | undefined {
  const tool = r.current?.tool;
  return [...events].reverse().find((e) => e.type === "approval.requested" && (!tool || e.tool === tool));
}

/** What the run did before it waited: its tools so far, in order, each once */
function doneSoFar(events: EventRow[]): string {
  const tools = events.filter((e) => e.type === "tool.result" && e.status === "ok").map((e) => e.tool);
  return [...new Set(tools)].join(", ");
}

/** Opens the run in the list of runs (the shell switches the tab) */
function openRun(host: InboxHost, runId: string): void {
  host.dispatchEvent(new CustomEvent("open-run", { bubbles: true, composed: true, detail: runId }));
}

function listItem(host: InboxHost, key: string, title: string, subtitle: string, lead: unknown) {
  return html`<glk-list-item
    interactive
    wrap
    selected="${host.chosen === key}"
    title="${title}"
    subtitle="${subtitle}"
    onglk-click=${(h: InboxHost) => void h.choose(key)}
    >${lead}${host.split ? "" : icon.right("trailing")}</glk-list-item
  >`;
}

/** The keys of the kind shown, in the list's order */
function keysOf(host: InboxHost): string[] {
  if (host.kind === "escalations") return host.escalations.map((e) => `esc:${e.id}`);
  return (host.kind === "approvals" ? host.approvals : host.questions).map((r) => `run:${r.run_id}`);
}

/** The first of a kind, as the key the inbox chooses by */
function firstOf(host: InboxHost, kind: Kind): string {
  if (kind === "escalations") return host.escalations[0] ? `esc:${host.escalations[0].id}` : "";
  const first = (kind === "approvals" ? host.approvals : host.questions)[0];
  return first ? `run:${first.run_id}` : "";
}

/**
 * Where the keyboard goes on after a decision, an answer or a resolution: the entry it was on
 * left the list and took the focus along to the page. Side by side to the heading of the next one, which the inbox
 * chose; with the sheet, once it is gone, to the entry now at the same place in the list; with none left, to the
 * list's heading.
 */
function focusNext(host: InboxHost, place: number): void {
  focusLater(host, () => {
    const next = host.split ? host.querySelector<HTMLElement>(".e-pane:not(.e-pane--list) .e-pane-name") : null;
    if (next) return next;
    const entries = host.querySelectorAll<HTMLElement>(".e-pane--list glk-list-item");
    return entries[Math.min(Math.max(place, 0), entries.length - 1)] ?? host.querySelector<HTMLElement>(".e-pane--list .e-pane-title");
  });
}

/**
 * Where the keyboard goes on after a decision, an answer or a resolution that failed: the entry stays chosen,
 * but its buttons were disabled while it went out and the focus fell to the page. Onto the entry's name, in its pane
 * or as the title of its sheet.
 */
function focusChosen(host: InboxHost): void {
  focusLater(host, () =>
    host.split
      ? host.querySelector<HTMLElement>(".e-pane:not(.e-pane--list) .e-pane-name")
      : host.querySelector("glk-sheet[open]")?.shadowRoot?.querySelector<HTMLElement>('[part~="title"]:not([hidden])'),
  );
}

/** The list of the kind shown: approvals by their tool and how long they wait, questions by their deadline, escalations by number and reason */
function list(host: InboxHost) {
  const options = [
    { value: "approvals", label: t("inbox.approvals"), badge: host.approvals.length },
    { value: "questions", label: t("inbox.questions"), badge: host.questions.length },
    { value: "escalations", label: t("inbox.escalations"), badge: host.escalations.length },
  ];
  const items =
    host.kind === "approvals"
      ? host.approvals.map((r) =>
          listItem(host, `run:${r.run_id}`, `${runNo(r)} · ${r.agent || r.skill}`, `${r.current?.tool ?? "–"} · ${t("inbox.since", { d: since(r.current?.since) })}`, icon.clock("leading")),
        )
      : host.kind === "questions"
        ? host.questions.map((r) =>
            listItem(host, `run:${r.run_id}`, `${runNo(r)} · ${r.agent || r.skill}`, `${t("inbox.asks")} · ${t("inbox.since", { d: since(r.current?.since) })}`, icon.help("leading")),
          )
        : host.escalations.map((e) =>
            listItem(
              host,
              `esc:${e.id}`,
              `${t("inbox.esc_no", { id: e.id })}${typeof e.run_no === "number" ? ` · #${e.run_no}` : ""} · ${e.agent || e.skill}`,
              `${e.reason} · ${t("inbox.since", { d: since(e.ts) })}`,
              icon.alert("leading"),
            ),
          );
  return pane(
    html`<h2 class="e-pane-title">${t("inbox.title")}</h2>
      <span class="e-grow"></span>
      <glk-segmented
        size="sm"
        overflow="scroll"
        label="${t("inbox.kind")}"
        value="${host.kind}"
        options="${JSON.stringify(options)}"
        onglk-change=${(h: InboxHost, e: CustomEvent<{ value: Kind }>) => {
          h.kind = e.detail.value;
          h.chosen = "";
          h.detail = undefined;
          h.note = "";
          h.input = "";
          if (!h.split) return;
          const first = firstOf(h, h.kind);
          if (first) void h.choose(first);
        }}
      ></glk-segmented>`,
    !host.loaded
      ? html`<glk-status tone="info" size="sm">${t("runs.loading")}</glk-status>`
      : items.length === 0
        ? html`<p class="ah-muted e-pane-list-empty">${host.kind === "approvals" ? t("inbox.no_approvals") : host.kind === "questions" ? t("inbox.no_questions") : t("inbox.no_escalations")}</p>`
        : html`<glk-list bare>${items}</glk-list>`,
    { list: true, label: t("inbox.title"), cls: "e-pane--inbox-list" },
  );
}

/** The decision on a run waiting for an approval: what it wants to do, what it did so far, its arguments */
function approvalBody(host: InboxHost, r: RunRow) {
  const events = host.detail?.run.run_id === r.run_id ? host.detail.events : [];
  const call = waitingCall(r, events);
  const tool = r.current?.tool ?? call?.tool ?? "–";
  return html`<div class="e-stack">
    <glk-status tone="warning">${t("runs.approval_pending", { tool })}</glk-status>
    <dl class="e-kv">
      <dt>${t("runs.k_subject")}</dt>
      <dd>${r.subject || "–"}</dd>
      <dt>${t("inbox.k_turn")}</dt>
      <dd>${t("run.turn_n", { n: Math.max(1, r.turns ?? 1) })}</dd>
      <dt>${t("inbox.k_done")}</dt>
      <dd>${host.detail ? doneSoFar(events) || t("inbox.nothing_yet") : "…"}</dd>
    </dl>
    ${call?.args ? html`<glk-code caption="${t("runs.approval_args", { tool })}" copy wrap max-height="320px" language="json" text="${JSON.stringify(call.args, null, 2)}"></glk-code>` : ""}
    <glk-textarea
      label="${t("inbox.decision_input")}"
      rows="3"
      maxlength="4000"
      hint="${r.mode === "fast_path" ? t("inbox.decision_input_fast") : t("inbox.decision_input_hint")}"
      value="${host.input}"
      onglk-input=${(h: InboxHost, e: Event) => {
        h.input = String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
      }}
    ></glk-textarea>
    <glk-textarea
      label="${t("inbox.decision_note")}"
      rows="2"
      maxlength="500"
      hint="${t("inbox.decision_note_hint")}"
      value="${host.note}"
      onglk-input=${(h: InboxHost, e: Event) => {
        h.note = String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
      }}
    ></glk-textarea>
  </div>`;
}

/** The answer to a run's question: the question, a button per choice or a text, then what the run did so far */
function questionBody(host: InboxHost, r: RunRow) {
  const events = host.detail?.run.run_id === r.run_id ? host.detail.events : [];
  return html`<div class="e-stack">
    ${questionBlock<InboxHost>(r, host.detail?.run.run_id === r.run_id ? questionOf(r, events) : undefined, {
      text: host.note,
      busy: host.busy,
      onText: (h, value) => {
        h.note = value;
      },
      onAnswer: (h, choice) => void h.answer(choice),
    })}
    <dl class="e-kv">
      <dt>${t("runs.k_subject")}</dt>
      <dd>${r.subject || "–"}</dd>
      <dt>${t("inbox.k_turn")}</dt>
      <dd>${t("run.turn_n", { n: Math.max(1, r.turns ?? 1) })}</dd>
      <dt>${t("inbox.k_done")}</dt>
      <dd>${host.detail ? doneSoFar(events) || t("inbox.nothing_yet") : "…"}</dd>
    </dl>
  </div>`;
}

/** The decision on an escalation: its reason, its run, a note, resolve */
function escalationBody(host: InboxHost, e: Escalation) {
  return html`<div class="e-stack">
    <glk-status tone="warning"><b>${t("runs.st_escalated").charAt(0).toUpperCase()}${t("runs.st_escalated").slice(1)}:</b> ${e.reason}</glk-status>
    <dl class="e-kv">
      <dt>${t("runs.k_subject")}</dt>
      <dd>${e.subject || "–"}</dd>
      <dt>${t("inbox.k_open_since")}</dt>
      <dd>${dateTime(e.ts)}</dd>
      ${host.detail ? html`<dt>${t("runs.k_model")}</dt><dd>${host.detail.run.model ? html`<span class="e-mono">${host.detail.run.model}</span>` : t("runs.no_model")}</dd>` : ""}
    </dl>
    <glk-textarea
      label="${t("inbox.resolve_note")}"
      rows="3"
      maxlength="2000"
      placeholder="${t("inbox.resolve_note_ph")}"
      value="${host.note}"
      onglk-input=${(h: InboxHost, ev: Event) => {
        h.note = String((ev.currentTarget as unknown as { value?: unknown }).value ?? "");
      }}
    ></glk-textarea>
    ${e.run_id ? "" : html`<p class="e-hint">${t("inbox.no_run")}</p>`}
  </div>`;
}

function head(host: InboxHost, eyebrow: string, title: string, badge: unknown, runId: string | undefined) {
  return html`<div class="e-pane-id">
      <span class="e-eyebrow">${eyebrow}</span>
      <div class="e-pane-name-row"><h2 class="e-pane-name">${title}</h2>${badge}</div>
    </div>
    ${runId
      ? html`<div class="e-pane-actions">
          ${tip(t("inbox.open_run"), html`<glk-button slot="trigger" aria-label="${t("inbox.open_run")}" variant="tertiary" size="sm icon" onclick=${(h: InboxHost) => openRun(h, runId)}>${icon.expand()}</glk-button>`)}
        </div>`
      : ""}`;
}

/** What the decision's foot holds: deny and approve, the answer to a question without choices, or export and resolve */
function foot(host: InboxHost, slot: string) {
  const { run, esc } = chosenOf(host);
  if (run && asking(run)) {
    const q = host.detail?.run.run_id === run.run_id ? questionOf(run, host.detail.events) : undefined;
    return html`<span class="e-hint e-grow" slot="${slot === "actions" ? "" : slot}">${t("question.first_counts")}</span>
      ${q && q.choices.length === 0
        ? html`<glk-button slot="${slot}" size="${slot ? "" : "sm auto"}" variant="primary" disabled="${host.busy || host.note.trim() === ""}" onclick=${(h: InboxHost) => void h.answer()}
            >${icon.send()} ${t("question.answer_button")}</glk-button
          >`
        : ""}`;
  }
  if (run)
    return html`<span class="e-hint e-grow" slot="${slot === "actions" ? "" : slot}">${t("runs.deny_hint")}</span>
      <glk-button slot="${slot}" size="${slot ? "" : "sm auto"}" variant="tertiary" disabled="${host.busy}" onclick=${(h: InboxHost) => void h.decide("deny")}>${icon.err()} ${t("runs.deny")}</glk-button>
      <glk-button slot="${slot}" size="${slot ? "" : "sm auto"}" variant="primary" disabled="${host.busy}" onclick=${(h: InboxHost) => void h.decide("approve")}>${icon.check()} ${t("runs.approve")}</glk-button>`;
  if (esc)
    return html`${esc.run_id
        ? html`<glk-button
            slot="${slot}"
            size="${slot ? "" : "sm auto"}"
            variant="tertiary"
            onclick=${() =>
              void exportRunFile(esc.run_id ?? "").then(
                () => toast(t("run.exported"), "success"),
                (err: unknown) => toast(message(err), "error"),
              )}
            >${icon.download()} ${t("run.export")}</glk-button
          >`
        : ""}
      <glk-button slot="${slot}" size="${slot ? "" : "sm auto"}" variant="primary" disabled="${host.busy}" onclick=${(h: InboxHost) => void h.resolve()}
        >${icon.check()} ${t("inbox.resolve")}</glk-button
      >`;
  return "";
}

/** The one chosen, as a pane beside the list */
function decisionPane(host: InboxHost) {
  const { run, esc } = chosenOf(host);
  if (run && asking(run))
    return pane(head(host, t("inbox.eyebrow_question", { time: when(run.current?.since) }), `${runNo(run)} · ${run.agent || run.skill}`, statusBadge(run), run.run_id), questionBody(host, run), {
      label: t("inbox.question"),
      foot: html`<div class="ah-rowflex ah-end ah-wrap e-run-foot">${foot(host, "")}</div>`,
    });
  if (run)
    return pane(head(host, t("inbox.eyebrow_approval", { time: when(run.current?.since) }), `${runNo(run)} · ${run.agent || run.skill}`, statusBadge(run), run.run_id), approvalBody(host, run), {
      label: t("inbox.approval"),
      foot: html`<div class="ah-rowflex ah-end ah-wrap e-run-foot">${foot(host, "")}</div>`,
    });
  if (esc)
    return pane(
      head(host, t("inbox.eyebrow_escalation", { id: esc.id, time: when(esc.ts) }), `${typeof esc.run_no === "number" ? `#${esc.run_no}` : t("inbox.esc_no", { id: esc.id })} · ${esc.agent || esc.skill}`, html`<glk-badge variant="warning">${t("runs.st_escalated")}</glk-badge>`, esc.run_id),
      escalationBody(host, esc),
      { label: t("inbox.escalation"), foot: html`<div class="ah-rowflex ah-end ah-wrap e-run-foot">${foot(host, "")}</div>` },
    );
  return pane(null, html`<p class="ah-muted">${t("inbox.choose")}</p>`, { label: t("inbox.title") });
}

/** The one chosen, in a sheet (narrower than 900px) */
function decisionSheet(host: InboxHost) {
  const { run, esc } = chosenOf(host);
  return html`<glk-sheet close-label="${t("common.close")}"
    placement="bottom"
    dismissible
    title="${run ? `${runNo(run)} · ${run.agent || run.skill}` : esc ? t("inbox.esc_no", { id: esc.id }) : ""}"
    open="${Boolean(run || esc)}"
    onglk-close=${(h: InboxHost) => {
      h.chosen = "";
      h.detail = undefined;
    }}
  >
    <span slot="subtitle">${run ? (asking(run) ? t("inbox.question") : t("inbox.approval")) : esc ? t("inbox.escalation") : ""}</span>
    ${run ? (asking(run) ? questionBody(host, run) : approvalBody(host, run)) : esc ? escalationBody(host, esc) : ""} ${foot(host, "actions")}
  </glk-sheet>`;
}

let ticket = 0;

export const InboxView = define<InboxHost>({
  tag: "ah-view-inbox",
  locale: "",
  stamp: {
    value: 0,
    observe: (host, value, last) => {
      if (last !== undefined && value !== last) void host.load();
    },
  },
  kind: "approvals",
  approvals: { value: [] as RunRow[] },
  questions: { value: [] as RunRow[] },
  escalations: { value: [] as Escalation[] },
  loaded: false,
  chosen: "",
  detail: undefined,
  note: "",
  input: "",
  busy: false,
  split: {
    value: true,
    connect: (host, key) => {
      const mq = matchMedia("(min-width: 900px)");
      const set = (): void => {
        (host as unknown as Record<string, boolean>)[key] = mq.matches;
      };
      set();
      mq.addEventListener("change", set);
      void (host as unknown as InboxHost).load();
      return () => mq.removeEventListener("change", set);
    },
  },
  load: (host) => async () => {
    const mine = ++ticket;
    try {
      const [runs, esc] = await Promise.all([api.runsPage({ status: "waiting_approval", limit: 100 }), api.escalations()]);
      if (mine !== ticket) return;
      // The longest waiting first; a run on a question waits in waiting_approval too, with the step question
      const waiting = [...runs.runs].sort((a, b) => (a.current?.since ?? a.ts_start).localeCompare(b.current?.since ?? b.ts_start));
      host.approvals = waiting.filter((r) => !asking(r));
      host.questions = waiting.filter(asking);
      host.escalations = [...esc.escalations].sort((a, b) => a.ts.localeCompare(b.ts));
      // Opened with nothing of the first kind: the next kind that has something shows; later the tab stays where the human put it
      if (!host.loaded && host.approvals.length === 0) host.kind = host.questions.length > 0 ? "questions" : host.escalations.length > 0 ? "escalations" : "approvals";
      host.loaded = true;
      // What was chosen and is gone, unchosen
      const { run, esc: e } = chosenOf(host);
      if (host.chosen && !run && !e) {
        host.chosen = "";
        host.detail = undefined;
      }
      // On a wide screen the first is chosen at once
      if (!host.chosen && host.split) {
        const first = firstOf(host, host.kind);
        if (first) await host.choose(first);
      }
    } catch (err) {
      if (mine === ticket) toast(message(err), "error");
    }
  },
  choose: (host) => async (key: string) => {
    if (host.chosen !== key) {
      host.note = "";
      host.input = "";
    }
    host.chosen = key;
    const { run, esc } = chosenOf(host);
    const runId = run?.run_id ?? esc?.run_id;
    if (!runId) {
      host.detail = undefined;
      return;
    }
    try {
      const d = await api.runDetail(runId);
      if (host.chosen === key) host.detail = d;
    } catch (err) {
      toast(message(err), "error");
    }
  },
  decide: (host) => async (decision) => {
    const { run } = chosenOf(host);
    if (!run || host.busy) return;
    host.busy = true;
    try {
      const note = host.note.trim();
      const input = host.input.trim();
      const res =
        decision === "approve"
          ? await api.approveRun(run.run_id, run.current?.call, note || undefined, input || undefined)
          : await api.denyRun(run.run_id, run.current?.call, note || undefined, input || undefined);
      // A fast path has no model: its input went into the log only, and the toast says so
      const done = decision === "approve" ? t("runs.approved") : t("runs.denied");
      toast(res.input === "recorded_only" ? `${done} ${t("inbox.input_recorded")}` : done, "success");
      const place = keysOf(host).indexOf(host.chosen);
      host.chosen = "";
      host.detail = undefined;
      host.note = "";
      host.input = "";
      host.dispatchEvent(new CustomEvent("waiting-changed", { bubbles: true, composed: true }));
      await host.load();
      focusNext(host, place);
    } catch (err) {
      toast(message(err), "error");
      focusChosen(host);
    } finally {
      host.busy = false;
    }
  },
  answer: (host) => async (choice?: string) => {
    const { run } = chosenOf(host);
    if (!run || host.busy) return;
    const text = host.note.trim();
    if (!choice && !text) return;
    host.busy = true;
    try {
      await api.answerRun(run.run_id, { ...(choice ? { choice } : {}), ...(text ? { answer: text } : {}), ...(run.current?.call ? { callId: run.current.call } : {}) });
      toast(t("question.answered"), "success");
      const place = keysOf(host).indexOf(host.chosen);
      host.chosen = "";
      host.detail = undefined;
      host.note = "";
      host.dispatchEvent(new CustomEvent("waiting-changed", { bubbles: true, composed: true }));
      await host.load();
      focusNext(host, place);
    } catch (err) {
      toast(message(err), "error");
      focusChosen(host);
    } finally {
      host.busy = false;
    }
  },
  resolve: (host) => async () => {
    const { esc } = chosenOf(host);
    if (!esc || host.busy) return;
    host.busy = true;
    try {
      await api.resolveEscalation(esc.id, host.note.trim() || undefined);
      toast(t("esc.resolved", { id: esc.id }), "success");
      const place = keysOf(host).indexOf(host.chosen);
      host.chosen = "";
      host.detail = undefined;
      host.note = "";
      host.dispatchEvent(new CustomEvent("waiting-changed", { bubbles: true, composed: true }));
      await host.load();
      focusNext(host, place);
    } catch (err) {
      toast(message(err), "error");
      focusChosen(host);
    } finally {
      host.busy = false;
    }
  },
  render: (host) => html`<div class="${host.split ? "e-panes e-panes--inbox" : "e-panes e-panes--one"}" data-locale="${host.locale}">
    ${list(host)} ${host.split ? decisionPane(host) : decisionSheet(host)}
  </div>`,
});
