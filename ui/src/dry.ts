// The dry run's sheet, shared by the sheet from
// an agent's menu and the one beside the form. "Womit?" chooses what the agent
// works on: the newest items of its sources in the inbox, or — for an agent
// with a trigger on a manual source — a task and files, as a run would take
// them. The result shows per item the trigger that takes it,
// its steps and what the tools did (what a changing tool would have done is
// marked as only logged), and what it cost and took: tokens, US dollars and
// the duration, measured on the server.

import { html } from "hybrids";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { fileSize, readBase64 } from "./files.js";
import { locale, num, t, usd } from "./i18n/index.js";
import { isRowLine, localDetail, sayRowLine } from "./row-lines.js";
import type { MessageKey } from "./i18n/index.js";
import { span } from "./runs-table.js";
import { stepLabel, turns } from "./run-sheet.js";
import type { DryFigures, DryInput, DryRun, EventRow, RunFile } from "./api.js";

/** What a manual run may carry, as agents.run and agents.dryrun take it */
const INPUT_MAX_BYTES = 10 * 1024 * 1024;
const INPUT_MAX_FILES = 100;

/** The model's own rows: they make the steps, the list shows what the tools did */
const MODEL_ROWS = new Set(["agent.turn", "agent.thinking"]);

/** What a host of the sheet keeps of "Womit?", and of the dry run on its way */
export interface DryState {
  /** The newest items of its sources, or a task and files */
  dryMode: "items" | "input";
  dryText: string;
  dryFiles: RunFile[];
  dryReading: boolean;
  /** A dry run is on its way */
  dryBusy: boolean;
  /** Why the last dry run or file failed, shown in the sheet (a screen reader hears no toast behind a modal) */
  dryError: string;
}

/** The number of the newest dry run per sheet's host */
const dryTurns = new WeakMap<HTMLElement, number>();

/** What a dry run is for: the agent, "Womit?", and in the mode "input" the task and its files */
function dryKey(host: DryState, name: string): string {
  const input = host.dryMode === "input";
  return JSON.stringify([name, host.dryMode, input ? host.dryText.trim() : "", input ? host.dryFiles.map((f) => [f.name, f.size]) : []]);
}

/**
 * A dry run's turn: its answer shows only while it is the newest one and the sheet still asks
 * for what it was run with — the same agent (`name()` reads the one asked for now), choice and task; only the newest
 * clears the sheet's busy state. A run for another agent, another choice or another task makes an older one stale.
 */
export function dryTurn(host: HTMLElement & DryState, name: () => string): { newest: () => boolean; fits: () => boolean } {
  const n = (dryTurns.get(host) ?? 0) + 1;
  dryTurns.set(host, n);
  const key = dryKey(host, name());
  const newest = (): boolean => dryTurns.get(host) === n;
  return { newest, fits: () => newest() && dryKey(host, name()) === key };
}

/** No dry run on its way counts any more (the sheet closed, "Womit?" changed to a task not given yet) */
export function dryDrop(host: HTMLElement & DryState): void {
  dryTurns.set(host, (dryTurns.get(host) ?? 0) + 1);
  host.dryBusy = false;
}

/** Whether an agent takes a task and files: a trigger on a source of kind manual */
export function takesInput(triggers: ReadonlyArray<{ source: string }>, kinds: Record<string, string>): boolean {
  return triggers.some((tr) => kinds[tr.source] === "manual");
}

/** How the sheet opens: with a task and files for an agent that takes nothing else, else with the newest items */
export function firstMode(triggers: ReadonlyArray<{ source: string }>, kinds: Record<string, string>): DryState["dryMode"] {
  return triggers.length > 0 && triggers.every((tr) => kinds[tr.source] === "manual") ? "input" : "items";
}

/** What the dry run is asked: the task and files in that mode, nothing for the newest items */
export function dryRequest(host: DryState): DryInput | undefined {
  return host.dryMode === "input" ? { text: host.dryText.trim(), files: host.dryFiles } : undefined;
}

/** The sheet's button that runs it: "Start dry run" before the first result, then "Again" */
export function dryStartLabel(r: DryRun | null | undefined): string {
  return r ? t("dry.again") : t("dry.start");
}

/** A file into the task's list: the same name replaces the earlier one, as a run keys files by name */
async function addFile<H extends HTMLElement & DryState>(host: H, picker: HTMLElement & { reset(): void }, file: File): Promise<void> {
  const others = host.dryFiles.filter((f) => f.name !== file.name);
  // Said in the sheet: behind its modal the toast is not heard
  if (others.reduce((n, f) => n + f.size, 0) + file.size > INPUT_MAX_BYTES || others.length >= INPUT_MAX_FILES) {
    host.dryError = t(others.length >= INPUT_MAX_FILES ? "run.too_many" : "run.too_big");
    picker.reset();
    return;
  }
  host.dryReading = true;
  host.dryError = "";
  try {
    host.dryFiles = [...others, { name: file.name, size: file.size, type: file.type, base64: await readBase64(file) }];
  } catch (err) {
    host.dryError = err instanceof Error ? err.message : String(err);
  } finally {
    host.dryReading = false;
    picker.reset();
  }
}

/**
 * "Womit?": the choice, and in the mode "input" the task and the
 * files. Only for an agent that takes them; `changed` runs after a new choice.
 */
export function dryInput<H extends HTMLElement & DryState>(host: H, opts: { manual: boolean; busy: boolean; changed: (h: H) => void }) {
  if (!opts.manual) return "";
  const options = [
    { value: "items", label: t("dry.with_items") },
    { value: "input", label: t("dry.with_input") },
  ];
  const total = host.dryFiles.reduce((n, f) => n + f.size, 0);
  return html`<div class="e-field">
      <span class="e-label">${t("dry.with")}</span>
      <glk-segmented
        full
        droplet
        overflow="scroll"
        label="${t("dry.with")}"
        value="${host.dryMode}"
        options="${JSON.stringify(options)}"
        onglk-change=${(h: H, e: CustomEvent<{ value: string }>) => {
          h.dryMode = e.detail.value === "input" ? "input" : "items";
          opts.changed(h);
        }}
      ></glk-segmented>
    </div>
    ${host.dryMode === "input"
      ? html`<glk-textarea
            label="${t("run.text")}"
            placeholder="${t("run.text_ph")}"
            rows="3"
            value="${host.dryText}"
            oninput=${(h: H, e: Event) => {
              h.dryText = (e.target as HTMLTextAreaElement).value;
            }}
          ></glk-textarea>
          <glk-file-picker
            label="${t("run.drop")}"
            hint="${t("run.drop_hint")}"
            choose-label="${t("run.choose")}"
            state="${host.dryReading ? "busy" : ""}"
            disabled="${opts.busy}"
            onglk-change=${(h: H, e: CustomEvent<{ file: File }>) => addFile(h, e.target as HTMLElement & { reset(): void }, e.detail.file)}
          ></glk-file-picker>
          ${host.dryFiles.length > 0
            ? html`<glk-list>
                  ${host.dryFiles.map(
                    (f) => html`<glk-list-item title="${f.name}" subtitle="${fileSize(f.size)}"
                      >${icon.file("leading")}${tip(
                        t("run.remove", { name: f.name }),
                        html`<glk-pill
                          slot="trigger"
                          size="sm"
                          label="${t("run.remove", { name: f.name })}"
                          onclick=${(h: H) => {
                            h.dryFiles = h.dryFiles.filter((x) => x.name !== f.name);
                          }}
                          >${icon.discard()}</glk-pill
                        >`,
                        "top",
                        "trailing",
                      )}</glk-list-item
                    >`.key(f.name),
                  )}
                </glk-list>
                <span class="e-cell-sub">${t("run.files", { count: host.dryFiles.length, size: fileSize(total) })}</span>`
            : ""}
          <span class="e-hint">${t("dry.input_hint")}</span>`
      : ""}`;
}

type DryItem = DryRun["items"][number];

/** An item's turns as steps (e.g. "Read, File, Forward, Done"); without a model each call is a step */
function steps(it: DryItem) {
  const rows: EventRow[] = it.events.map((e) => ({ ...e, ts: "" }));
  const modelTurns = turns(rows).filter((x) => x.n > 0);
  const calls = rows.filter((e) => e.tool.includes(".") && !MODEL_ROWS.has(e.tool) && e.tool !== "agent.finish");
  const labels = modelTurns.length > 0 ? modelTurns.map(stepLabel) : calls.map((e, i) => stepLabel({ n: i + 1, items: [{ e, i }] }));
  if (labels.length === 0) return "";
  const end = it.status === "escalated" ? "escalated" : it.status === "error" ? "error" : it.status === "skipped" ? "skipped" : "ok";
  const items = [...labels.slice(-7), t(`run.end_${end}` as MessageKey)].map((label) => ({ label, state: "done" }));
  return html`<glk-steps class="e-run-steps" label="${t("dry.steps")}" done-label="${t("run.step_done")}" steps="${JSON.stringify(items)}"></glk-steps>`;
}

/** A row's badge: what a changing tool would have done is only logged; anything else ran (it changes nothing); the model's answer has none */
function badge(e: DryItem["events"][number]) {
  if (e.simulated === true) return html`<glk-badge slot="trailing" variant="primary">${t("dry.logged")}</glk-badge>`;
  if (e.status === "escalated") return html`<glk-badge slot="trailing" variant="warning">${t("runs.st_escalated")}</glk-badge>`;
  if (e.status !== "ok") return html`<glk-badge slot="trailing" variant="warning">${e.status}</glk-badge>`;
  if (e.tool === "agent.finish") return "";
  return html`<glk-badge slot="trailing">${t("dry.ran")}</glk-badge>`;
}

/** The cost as the sheet says it: without a model, unknown, or in US dollars */
function costText(f: DryFigures): string {
  if (f.turns === 0) return t("runs.no_model");
  return f.cost_usd === null ? "–" : usd(f.cost_usd);
}

/** A duration as the sheet says it: under a second counts as one */
const took = (ms: number): string => span(Math.max(1000, ms));

/** One item's figures in a line, when several items share the totals */
function figureLine(f: DryFigures): string {
  return t("dry.figures", { turns: t("dry.turns", { count: f.turns }), tokens: num(f.tokens_in + f.tokens_out), cost: costText(f), duration: took(f.duration_ms) });
}

function figure(value: string, label: string) {
  return html`<div class="glass-figure-line"><span class="glass-figure-line__value">${value}</span><span class="glass-figure-line__label">${label}</span></div>`;
}

/** The totals: tokens, cost and duration, each with what it is made of below */
function totals(r: DryRun) {
  const f = r.totals;
  if (!f || f.items === 0) return "";
  const tokens = f.tokens_in + f.tokens_out;
  return html`<div class="e-run-costs e-dry-totals">
    <div class="e-stack-xs">
      ${figure(tokens > 0 ? num(tokens) : "–", t("run.tokens"))}
      ${tokens > 0 ? html`<span class="e-hint">${t("runs.tokens_split", { in: num(f.tokens_in), out: num(f.tokens_out) })}</span>` : ""}
    </div>
    <div class="e-stack-xs">
      ${figure(costText(f), t("run.cost"))}
      <span class="e-hint">${f.turns > 0 && f.cost_usd === null ? t("dry.price_unknown") : t("dry.turns", { count: f.turns })}</span>
    </div>
    <div class="e-stack-xs">
      ${figure(took(f.duration_ms), t("dry.duration_label"))}
      <span class="e-hint">${t("dry.items", { count: f.items })}</span>
    </div>
  </div>`;
}

/**
 * The result: per item its subject and trigger, its steps and
 * what the agent would do, then the totals; below a choice of input a line
 * sets it apart (`after`).
 */
export function dryBody(r: DryRun, after = false) {
  const several = r.items.filter((i) => i.figures).length > 1;
  return html`<div class="${after ? "e-dry e-dry--after" : "e-dry"}">
    ${r.items.length === 0
      ? html`<p class="ah-muted">${t("dry.none")}</p>`
      : r.items.map((it) => {
          // What the tools did; the model's turns are the steps above, its answer stays in the list
          const calls = it.events.filter((e) => !MODEL_ROWS.has(e.tool));
          return html`<section class="e-dry-item">
            <div class="e-dry-head">
              <strong>${it.item.subject || it.item.id}</strong>
              ${it.trigger
                ? html`<glk-badge>${it.mode === "fast_path" ? t("dry.fast_path") : t("dry.agent")}</glk-badge>`
                : html`<glk-badge variant="warning">${t("dry.no_trigger")}</glk-badge>`}
            </div>
            <span class="e-cell-sub">${it.item.from} · ${it.item.source}${it.trigger ? ` · ${t("dry.trigger", { id: it.trigger })}` : ""}</span>
            ${several && it.figures ? html`<span class="e-cell-sub">${figureLine(it.figures)}</span>` : ""}
            ${it.trigger ? steps(it) : ""}
            ${calls.length > 0
              ? html`<glk-list bare collapsible header="${t("dry.would")}">
                  ${calls.map((e) => {
                    const would = e.simulated === true;
                    const finish = e.tool === "agent.finish";
                    return html`<glk-list-item
                      class="${finish ? "" : "e-tool-row"}"
                      title="${finish ? t("run.model_done") : e.tool}"
                      subtitle="${would ? wouldLine(e) : localDetail(locale(), e)}"
                      wrap
                      >${finish ? icon.cpu("leading") : icon.term("leading")}${badge(e)}</glk-list-item
                    >`;
                  })}
                </glk-list>`
              : ""}
          </section>`;
        })}
    ${totals(r)}
    ${r.skipped.length > 0 ? html`<glk-status tone="info" size="sm">${t("dry.skipped", { list: r.skipped.map((s) => s.source).join(", ") })}</glk-status>` : ""}
    <glk-status tone="success" size="sm">${t("dry.untouched")}</glk-status>
  </div>`;
}

/**
 * What a dry run's call would do, without the "(dry run)" its row begins with: the inner line in the UI's language
 * (since 0.11.7), else the log's words without the German mark
 */
function wouldLine(e: Pick<EventRow, "detail" | "line">): string {
  const inner = isRowLine(e.line) && e.line.code === "dry" ? e.line.params?.["what"] : undefined;
  const said = inner !== undefined ? sayRowLine(locale(), inner) : null;
  if (said !== null) {
    // The rest after the words (none for most calls) as the row has it
    const full = localDetail(locale(), e);
    const head = sayRowLine(locale(), e.line) ?? "";
    return full.startsWith(head) ? said + full.slice(head.length) : said;
  }
  return localDetail(locale(), e).replace(/^\((Trockenlauf|dry run)\)\s*/, "");
}

/** How many items a trigger took: those the switch below hands to the agent */
export function takenCount(r: DryRun): number {
  return r.items.filter((i) => i.trigger !== null).length;
}

/**
 * The switch under a dry run of an agent that is about to be switched on: with
 * it on, the items shown go to the agent for real afterwards (agents.backfill).
 */
export function takeToggle<H extends HTMLElement>(r: DryRun | null | undefined, on: boolean, set: (host: H, on: boolean) => void) {
  const n = r ? takenCount(r) : 0;
  if (!r?.since || n === 0) return "";
  return html`<glk-toggle
    label="${t("dry.take", { count: n })}"
    label-position="start"
    full
    checked="${on}"
    onglk-change=${(h: H, e: CustomEvent<{ checked: boolean }>) => set(h, e.detail.checked)}
  ></glk-toggle>`;
}
