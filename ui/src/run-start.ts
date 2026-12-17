// "Start a run": a sheet for a manual run, from
// an agent's page (the agent given) or from the head of the overview and the
// runs (the agent chosen here). An agent with a trigger on a source of kind
// manual takes a task and files (agents.run); any other runs a pass of its
// sources. A pass of all sources stays in "Live" ("Run now").

import { define, html } from "hybrids";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { toast } from "./toast.js";
import { fileSize, readBase64 } from "./files.js";
import { t } from "./i18n/index.js";
import { sheetError } from "./panes.js";
import { api, type AgentInfo, type RunFile } from "./api.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const valueOf = (e: Event): string => {
  const detail = (e as CustomEvent<{ value?: unknown }>).detail;
  if (detail && typeof detail === "object" && typeof detail.value === "string") return detail.value;
  return String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
};

/** What a manual run may carry, as agents.run takes it */
const RUN_MAX_BYTES = 10 * 1024 * 1024;
const RUN_MAX_FILES = 100;

interface RunStartHost extends HTMLElement {
  locale: string;
  open: boolean;
  /** The agent the sheet is for; "" lets the sheet ask */
  agent: string;
  /** The agents that may run now, with whether each takes a task and files, and the reason of a lock */
  choices: Array<{ name: string; manual: boolean; sandbox: boolean; locked: string | null }>;
  loaded: boolean;
  chosen: string;
  text: string;
  files: RunFile[];
  reading: boolean;
  busy: boolean;
  /** Why loading, a file or the start failed: said in the sheet, where a screen reader hears it behind the modal */
  error: string;
  load(): Promise<void>;
  addFile(picker: HTMLElement & { reset(): void }, file: File): Promise<void>;
  start(): Promise<void>;
}

function close(host: RunStartHost): void {
  host.dispatchEvent(new CustomEvent("run-start-close", { bubbles: true, composed: true }));
}

/**
 * The agents that may start now: on, not paused; a trigger on a manual source takes a task and files. A lock does
 * not stop a run, as agents.run and the runner have it: nothing of it reaches a model, a
 * trigger's fast path still acts, anything else escalates to a person; the sheet says so.
 */
async function choicesOf(): Promise<RunStartHost["choices"]> {
  const [agents, sources] = await Promise.all([api.agents(), api.sources()]);
  const kinds = new Map(sources.sources.filter((s) => s.enabled).map((s) => [s.name, s.kind]));
  return agents.agents
    .filter((a: AgentInfo) => a.enabled && !a.pausedReason)
    .map((a: AgentInfo) => ({
      name: a.name,
      manual: a.triggers.some((tr) => tr.enabled && kinds.get(tr.source) === "manual"),
      sandbox: a.tools.some((tool) => tool.startsWith("sandbox.")),
      locked: a.restricted,
    }))
    .sort((a, b) => Number(b.manual) - Number(a.manual) || a.name.localeCompare(b.name));
}

export const RunStart = define<RunStartHost>({
  tag: "ah-run-start",
  locale: "",
  open: {
    value: false,
    observe: (host: RunStartHost, value: boolean) => {
      // Each opening starts empty, with what may run now
      if (!value) return;
      host.text = "";
      host.files = [];
      host.error = "";
      host.chosen = host.agent;
      void host.load();
    },
  },
  agent: "",
  choices: { value: [] as RunStartHost["choices"] },
  loaded: false,
  chosen: "",
  text: "",
  files: { value: [] as RunFile[] },
  reading: false,
  busy: false,
  error: "",
  load: (host) => async () => {
    host.loaded = false;
    try {
      host.choices = await choicesOf();
      // Without a given agent the first that takes a task is proposed
      if (!host.chosen) host.chosen = host.choices.find((c) => c.manual)?.name ?? host.choices[0]?.name ?? "";
    } catch (err) {
      host.error = message(err);
    } finally {
      host.loaded = true;
    }
  },
  addFile: (host) => async (picker: HTMLElement & { reset(): void }, file: File) => {
    const others = host.files.filter((f) => f.name !== file.name);
    if (others.reduce((n, f) => n + f.size, 0) + file.size > RUN_MAX_BYTES || others.length >= RUN_MAX_FILES) {
      host.error = t(others.length >= RUN_MAX_FILES ? "run.too_many" : "run.too_big");
      picker.reset();
      return;
    }
    host.reading = true;
    host.error = "";
    try {
      const base64 = await readBase64(file);
      // A file of the same name replaces the earlier one, as agents.run keys files by name
      host.files = [...others, { name: file.name, size: file.size, type: file.type, base64 }];
    } catch (err) {
      host.error = message(err);
    } finally {
      host.reading = false;
      picker.reset();
    }
  },
  start: (host) => async () => {
    const name = host.chosen;
    const choice = host.choices.find((c) => c.name === name);
    if (!name || !choice || host.busy) return;
    host.busy = true;
    host.error = "";
    try {
      const text = host.text.trim();
      if (choice.manual && (text !== "" || host.files.length > 0)) await api.runAgentWith(name, { text, files: host.files });
      else await api.runAgent(name);
      host.files = [];
      toast(t("agents.queued", { name }), "success");
      host.dispatchEvent(new CustomEvent("run-started", { bubbles: true, composed: true, detail: { name } }));
      close(host);
    } catch (err) {
      // The sheet stays open to try again: its alert says why
      host.error = message(err);
    } finally {
      host.busy = false;
    }
  },
  render: (host) => {
    const { choices, chosen, files, reading, busy, loaded } = host;
    const choice = choices.find((c) => c.name === chosen);
    const total = files.reduce((n, f) => n + f.size, 0);
    return html`<glk-sheet close-label="${t("common.close")}"
      placement="end"
      dismissible
      title="${t("run.title")}"
      open="${host.open}"
      data-locale="${host.locale}"
      onglk-close=${(h: RunStartHost) => close(h)}
    >
      <span slot="subtitle">${host.agent ? `${host.agent}${choice?.manual ? ` · ${t("run.manual")}` : ""}` : t("run.pick_sub")}</span>
      <div class="e-stack">
        ${host.agent
          ? ""
          : html`<glk-select
              label="${t("run.agent")}"
              value="${chosen}"
              disabled="${!loaded || choices.length === 0}"
              onglk-change=${(h: RunStartHost, e: Event) => {
                h.chosen = valueOf(e);
              }}
            >
              ${choices.map((c) => html`<option value="${c.name}">${c.manual ? `${c.name} · ${t("run.manual")}` : c.name}</option>`)}
            </glk-select>`}
        ${loaded && choice?.locked ? html`<glk-status tone="warning" size="sm">${t("run.locked", { reason: choice.locked })}</glk-status>` : ""}
        ${!loaded
          ? html`<p class="ah-muted">${t("agent.loading")}</p>`
          : choices.length === 0 || !choice
            ? html`<glk-status tone="info" size="sm">${host.agent ? t("run.agent_off") : t("run.none")}</glk-status>`
            : choice.manual
              ? html`<glk-textarea
                    label="${t("run.text")}"
                    placeholder="${t("run.text_ph")}"
                    rows="3"
                    value="${host.text}"
                    oninput=${(h: RunStartHost, e: Event) => {
                      h.text = (e.target as HTMLTextAreaElement).value;
                    }}
                  ></glk-textarea>
                  <glk-file-picker
                    label="${t("run.drop")}"
                    hint="${t("run.drop_hint")}"
                    choose-label="${t("run.choose")}"
                    state="${reading ? "busy" : ""}"
                    disabled="${busy}"
                    onglk-change=${(h: RunStartHost, e: CustomEvent<{ file: File }>) => h.addFile(e.target as HTMLElement & { reset(): void }, e.detail.file)}
                  ></glk-file-picker>
                  ${files.length > 0
                    ? html`<glk-list>
                          ${files.map(
                            (f) => html`<glk-list-item title="${f.name}" subtitle="${fileSize(f.size)}"
                              >${icon.file("leading")}${tip(
                                t("run.remove", { name: f.name }),
                                html`<glk-pill
                                  slot="trigger"
                                  size="sm"
                                  label="${t("run.remove", { name: f.name })}"
                                  onclick=${(h: RunStartHost) => {
                                    h.files = h.files.filter((x) => x.name !== f.name);
                                  }}
                                  >${icon.discard()}</glk-pill
                                >`,
                                "top",
                                "trailing",
                              )}</glk-list-item
                            >`.key(f.name),
                          )}
                        </glk-list>
                        <span class="e-cell-sub">${t("run.files", { count: files.length, size: fileSize(total) })}</span>`
                    : ""}
                  <glk-status tone="info" size="sm">${choice.sandbox ? t("run.where_sandbox") : t("run.where")}</glk-status>`
              : html`<glk-status tone="info" size="sm">${t("run.no_manual")}</glk-status>`}
        ${sheetError(host.error)}
      </div>
      <glk-button slot="actions" variant="tertiary" onclick=${(h: RunStartHost) => close(h)}>${t("common.cancel")}</glk-button>
      <glk-button slot="actions" variant="primary" disabled="${busy || reading || !loaded || !choice}" onclick=${(h: RunStartHost) => h.start()}
        >${icon.play()} ${t("run.start")}</glk-button
      >
    </glk-sheet>`;
  },
});
