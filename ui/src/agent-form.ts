// The agent form: one page with its sections on the left, the fields in the
// middle and the check on the right. It edits exactly the fields of the data
// model and saves through agents.create and agents.update; on/off, pause and
// lock are state, not content, and stay out of it. agents.validate checks every
// change the way saving would, and its answer stands at the field and in the
// right column.

import { define, html } from "hybrids";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { toast } from "./toast.js";
import { num, t, type MessageKey } from "./i18n/index.js";
import {
  api,
  type AgentInfo,
  type AgentSpec,
  type BundleRow,
  type CredentialRow,
  type DryRun,
  type EgressHealth,
  type Issue,
  type MemoryStoreRow,
  type ModelRow,
  type ProviderRow,
  type GroupRow,
  type RunFile,
  type RunnerRequires,
  type RunnerRow,
  type RunnerStrategy,
  type ToolRow,
  type ValidateResult,
  type VaultRow,
} from "./api.js";
import { dryBody, dryDrop, dryInput, dryRequest, dryStartLabel, dryTurn, firstMode, takeToggle, takenCount, takesInput, type DryState } from "./dry.js";
import { pane, sheetError } from "./panes.js";
import { ALLOW_HOSTS_MAX } from "./egress-rules.js";
import { envNamesOf, hostsProblem, networkOf, networkWord, patternList, sandboxVariables } from "./egress-words.js";
import { classLabel } from "./mcp-servers.js";
import { runnerState, strategyText } from "./runners.js";

export type Section = "base" | "model" | "tools" | "blocks" | "sandbox" | "budget";
const SECTIONS: readonly Section[] = ["base", "model", "tools", "blocks", "sandbox", "budget"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type Model = NonNullable<AgentSpec["model"]>;
type Policy = NonNullable<AgentSpec["policy"]>;
type Budget = NonNullable<AgentSpec["budget"]>;
type SandboxSettings = NonNullable<AgentSpec["sandbox"]>;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A new agent starts switched off: it does nothing until a dry run convinced someone. */
function blank(): AgentSpec {
  return { name: "", description: "", instruction: "", tools: [], skills: [], triggers: [], enabled: false };
}

/** The section a problem belongs to, by the path of its field. */
function sectionOf(path: string): Section | "triggers" | "other" {
  if (/^(name|description|instruction)\b/.test(path)) return "base";
  if (path.startsWith("model")) return "model";
  if (path.startsWith("tools") || path.startsWith("policy")) return "tools";
  // Building blocks: skill bundles, vaults for the sandbox and memory stores
  if (path.startsWith("skills") || path.startsWith("memory") || path.startsWith("vaults")) return "blocks";
  if (path.startsWith("sandbox")) return "sandbox";
  if (path.startsWith("budget")) return "budget";
  if (path.startsWith("triggers")) return "triggers";
  return "other";
}

const LABELS: Array<[RegExp, MessageKey]> = [
  [/^name\b/, "form.name"],
  [/^description\b/, "form.description"],
  [/^instruction\b/, "form.instruction"],
  [/^model\.provider\b/, "form.provider"],
  [/^model\.name\b/, "form.model"],
  [/^model\.effort\b/, "form.effort"],
  [/^model\.thinking\b/, "form.thinking"],
  [/^model\.display\b/, "form.display"],
  [/^model\.max_tokens\b/, "form.max_tokens"],
  [/^model\b/, "form.s_model"],
  [/^tools\b/, "form.tools"],
  [/^policy\.forward_recipients\b/, "form.recipients"],
  [/^policy\.allowed_paths\b/, "form.paths"],
  [/^policy\.notion_targets\b/, "form.notion_targets"],
  // Delegation within a run
  [/^policy\.delegate_to\b/, "form.delegate_to"],
  [/^policy\.max_threads\b/, "form.max_threads"],
  [/^policy\.max_delegations\b/, "form.max_delegations"],
  [/^policy\.max_turns\b/, "form.turns"],
  [/^policy\.max_tokens\b/, "form.run_tokens"],
  [/^policy\.max_parallel\b/, "form.parallel"],
  [/^policy\.network\b/, "form.network"],
  [/^policy\.allow_hosts\b/, "form.allow_hosts"],
  [/^vaults\b/, "form.vaults"],
  [/^sandbox\.cpus\b/, "form.sb_cpus"],
  [/^sandbox\.memory\b/, "form.sb_memory"],
  [/^sandbox\.idle_stop\b/, "form.sb_idle"],
  [/^sandbox\.scope\b/, "form.sb_scope"],
  [/^sandbox\.image\b/, "form.sb_image"],
  [/^sandbox\.runners\b/, "form.sb_runners"],
  [/^sandbox\.requires\.location\b/, "form.sb_location"],
  [/^sandbox\.requires\.node\b/, "form.sb_node"],
  [/^sandbox\.requires\.arch\b/, "form.sb_arch"],
  [/^sandbox\.requires\.labels\b/, "form.sb_labels"],
  [/^sandbox\.strategy\b/, "form.sb_strategy"],
  [/^sandbox\b/, "form.s_sandbox"],
  [/^policy\.approval\b/, "form.approval"],
  [/^policy\.approvers\b/, "form.approvers"],
  [/^policy\.watch_hosts\b/, "form.watch_hosts"],
  [/^policy\.max_wait\b/, "form.max_wait"],
  // Self-scheduled runs
  [/^policy\.max_schedules\b/, "form.max_schedules"],
  [/^policy\.min_schedule_interval\b/, "form.min_schedule_interval"],
  [/^policy\.max_schedule_age\b/, "form.max_schedule_age"],
  [/^skills\b/, "form.skills"],
  [/^memory\b/, "form.memory_read"],
  [/^budget\.max_runs_per_day\b/, "form.runs_day"],
  [/^budget\.max_tokens_per_day\b/, "form.tokens_day"],
];

/** The field a problem names, in the words of the form. */
function fieldLabel(path: string, spec: AgentSpec): string {
  const trig = /^triggers\[(\d+)\]/.exec(path);
  if (trig) return t("form.trigger_issue", { id: spec.triggers[Number(trig[1])]?.id ?? trig[1] ?? "" });
  const hit = LABELS.find(([re]) => re.test(path));
  return hit ? t(hit[1]) : path;
}

/** The value a path points at in the draft, e.g. `policy.max_turns` or `tools[2]`. */
function valueAt(spec: AgentSpec, path: string): unknown {
  let cur: unknown = spec;
  for (const part of path.split(/\.|\[|\]/).filter(Boolean)) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** The server's words, except where the form can say it better in the user's language: an empty required field. */
function issueText(i: Issue, spec: AgentSpec): string {
  const value = valueAt(spec, i.path);
  const requiredText = (i.path === "name" || i.path === "description") && (value === "" || value === undefined);
  return i.code === "missing" || requiredText ? t("form.required") : i.message;
}

/** The part of the document a section edits, as agents.create and agents.update take it. */
function excerpt(d: AgentSpec, s: Section): string {
  const part =
    s === "base"
      ? { name: d.name, description: d.description, instruction: d.instruction ?? "" }
      : s === "model"
        ? d.model ? { model: d.model } : {}
        : s === "tools"
          ? { tools: d.tools, ...(d.policy && Object.keys(d.policy).length > 0 ? { policy: d.policy } : {}) }
          : s === "blocks"
            ? { skills: d.skills ?? [], ...(d.vaults && d.vaults.length > 0 ? { vaults: d.vaults } : {}), ...(d.memory && d.memory.length > 0 ? { memory: d.memory } : {}) }
            : s === "sandbox"
              ? d.sandbox ? { sandbox: d.sandbox } : {}
              : d.budget ? { budget: d.budget } : {};
  return JSON.stringify(part, null, 2);
}

/** "" and NaN mean "not set"; anything else that is not a number goes to the server as it is, which names it. */
/** CPUs as typed: 1,5 or 1.5; "1." while typing is 1 (the field keeps its text until it loses the focus) */
function cpusOf(value: string): number | undefined {
  const text = value.trim().replace(",", ".");
  if (text === "") return undefined;
  if (/^\d*\.?\d*$/.test(text) && /\d/.test(text)) return Number(text);
  return text as unknown as number;
}

function numberOrUnset(value: string): number | undefined {
  const text = value.trim();
  if (text === "") return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : (text as unknown as number);
}

/** Drops keys whose value is undefined, an empty string or an empty list. */
function compact<T extends object>(value: T): T {
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === "" || (Array.isArray(v) && v.length === 0)) delete (value as Record<string, unknown>)[k];
  }
  return value;
}

const valueOf = (e: Event): string => {
  const detail = (e as CustomEvent<{ value?: unknown }>).detail;
  if (detail && typeof detail === "object" && typeof detail.value === "string") return detail.value;
  return String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
};
const listOf = (e: Event): string[] => {
  const detail = (e as CustomEvent<{ value?: unknown }>).detail;
  const v = detail && typeof detail === "object" ? detail.value : undefined;
  return Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : [];
};

interface FormHost extends HTMLElement, DryState {
  locale: string;
  /** The agent being edited; "" for a new one */
  name: string;
  /** The groups the token reaches, the agent's group as the form began and as chosen now */
  groups: GroupRow[];
  startedGroup: string;
  group: string;
  /** The version the form started from; 0 for a new agent */
  started: number;
  draft: AgentSpec;
  /** The CPUs field's text while it has the focus: "1." is no number yet, and the draft must not wipe it */
  sbCpus: string | null;
  loaded: boolean;
  providers: ProviderRow[];
  models: ModelRow[];
  /** The provider `models` belongs to; null while it loads */
  modelsFor: string | null;
  modelsFailed: boolean;
  defaultModel: string;
  tools: ToolRow[];
  bundles: BundleRow[];
  /** Memory stores to bind */
  stores: MemoryStoreRow[];
  /** Vaults to bind for the sandbox, and the variables (secret_name) of their environment_variable entries */
  vaults: VaultRow[];
  envNames: Record<string, string[]>;
  /** The network allowlist of this installation (sandboxes.list): enforced, cooperative in development, or off with why */
  egress: EgressHealth | null;
  /** The runners sandboxes run on and the installation's strategy; null while unknown */
  runnerRows: RunnerRow[] | null;
  runnerStrategy: RunnerStrategy | "";
  /** The Notion sources, as targets of the notion.* tools besides the item's page */
  notionSources: string[];
  /** The saved agents, whose role a thread of agent.delegate may borrow */
  delegates: Array<{ name: string; description: string }>;
  check?: ValidateResult;
  /** Top-level fields the user changed: their problems show at the field */
  touched: string[];
  section: Section;
  saving: boolean;
  /** The dry-run sheet beside the form */
  dryOpen: boolean;
  dryResult?: DryRun;
  /** Hand the items the dry run showed to the agent once it is saved switched on */
  dryTake: boolean;
  /** The kind of each source, read when the sheet opens: a trigger on a manual one takes a task and files */
  dryKinds: Record<string, string>;
  edit(field: string, change: (d: AgentSpec) => void): void;
  jump(s: Section): void;
  /** arm: switch the agent on with the save, after a dry run */
  save(arm?: boolean): Promise<void>;
  /** Opens the sheet; one that works on the newest items runs at once */
  openDry(): Promise<void>;
  runDry(): Promise<void>;
}

/** Whether the form moves a saved agent into another group */
function moved(host: FormHost): boolean {
  return Boolean(host.name) && host.group !== "" && host.group !== host.startedGroup;
}

/** One validation in flight per form; a newer change makes the older answer stale. */
const pending = new WeakMap<FormHost, { timer?: ReturnType<typeof setTimeout>; seq: number }>();

function schedule(host: FormHost, delay = 300): void {
  const state = pending.get(host) ?? { seq: 0 };
  if (state.timer) clearTimeout(state.timer);
  const seq = ++state.seq;
  state.timer = setTimeout(() => {
    api
      .validateAgent(host.draft, host.group || undefined)
      .then((result) => {
        if (pending.get(host)?.seq === seq) host.check = result;
      })
      .catch(() => {
        // The check is a help; saving reports the same problems
      });
  }, delay);
  pending.set(host, state);
}

async function loadModels(host: FormHost, provider: string): Promise<void> {
  host.modelsFor = null;
  host.modelsFailed = false;
  try {
    const { models } = await api.models(provider);
    if ((host.draft.model?.provider ?? "") !== provider) return;
    host.models = models;
  } catch {
    host.models = [];
    host.modelsFailed = true;
  }
  host.modelsFor = provider;
}

async function loadForm(host: FormHost): Promise<void> {
  try {
    const [providers, tools, bundles, stats, one, stores, vaults, entries, sources, agents, groups] = await Promise.all([
      api.providers().catch(() => ({ providers: [] as ProviderRow[] })),
      api.tools(),
      api.bundles().catch(() => [] as BundleRow[]),
      api.stats().catch(() => undefined),
      host.name ? api.agent(host.name) : Promise.resolve(undefined),
      api.memoryStores().catch(() => ({ stores: [] as MemoryStoreRow[] })),
      // The vaults to bind with their variables, and whether this installation has the network allowlist
      api.vaults().catch(() => ({ vaults: [] as VaultRow[] })),
      api.credentials().catch(() => ({ credentials: [] as CredentialRow[] })),
      api.sources().catch(() => ({ sources: [] as Array<{ name: string; kind: string }> })),
      // The agents delegate_to may name
      api.agents().catch(() => ({ agents: [] as AgentInfo[] })),
      // The groups the agent may go into
      api.groups().catch(() => ({ groups: [] as GroupRow[] })),
    ]);
    // Whether this installation has the network allowlist comes beside the form, not before it: sandboxes.list asks
    // the sandbox provider, and a runner or Docker that hangs would keep the form from ever opening
    void api
      .sandboxes()
      .then((sandboxes) => {
        host.egress = sandboxes?.health?.egress ?? null;
      })
      .catch(() => undefined);
    // Where the sandbox may run: beside the form as well, a runner that hangs holds only this part
    void api
      .runners()
      .then((r) => {
        host.runnerRows = r.runners;
        host.runnerStrategy = r.strategy;
      })
      .catch(() => undefined);
    host.providers = providers.providers;
    host.tools = tools.tools;
    host.bundles = bundles;
    host.stores = stores.stores;
    host.vaults = vaults.vaults;
    host.envNames = envNamesOf(entries.credentials);
    host.notionSources = sources.sources.filter((x) => x.kind === "notion").map((x) => x.name);
    host.delegates = agents.agents.map((x) => ({ name: x.name, description: x.description }));
    host.defaultModel = stats?.model ?? "";
    host.draft = one ? structuredClone(one.spec) : blank();
    host.started = one ? one.agent.version : 0;
    host.groups = groups.groups;
    host.startedGroup = one ? (one.agent.group ?? "default") : "";
    host.group = one ? host.startedGroup : (groups.groups[0]?.id ?? "");
    host.loaded = true;
    void loadModels(host, host.draft.model?.provider ?? "");
    schedule(host, 0);
  } catch (err) {
    toast(message(err), "error");
  }
}

/** Changes the model settings; a model block needs a name, so it starts from the default model. */
function setModel(host: FormHost, field: string, patch: Partial<Model>): void {
  host.edit(field, (d) => {
    const next: Model = { ...(d.model ?? { name: host.defaultModel }), ...patch };
    d.model = compact(next);
  });
}

function setPolicy(host: FormHost, field: string, patch: Partial<Policy>): void {
  host.edit(field, (d) => {
    const next = compact({ ...(d.policy ?? {}), ...patch });
    if (Object.keys(next).length > 0) d.policy = next;
    else delete d.policy;
  });
}

function setSandbox(host: FormHost, patch: Partial<SandboxSettings>): void {
  host.edit("sandbox", (d) => {
    const next = compact({ ...(d.sandbox ?? {}), ...patch });
    if (Object.keys(next).length > 0) d.sandbox = next;
    else delete d.sandbox;
  });
}

/** What a runner must have; nothing left removes the requirements */
function setRequires(host: FormHost, patch: Partial<RunnerRequires>): void {
  host.edit("sandbox", (d) => {
    const sb: SandboxSettings = { ...(d.sandbox ?? {}) };
    const req = compact({ ...(sb.requires ?? {}), ...patch });
    if (Object.keys(req).length > 0) sb.requires = req;
    else delete sb.requires;
    const next = compact(sb);
    if (Object.keys(next).length > 0) d.sandbox = next;
    else delete d.sandbox;
  });
}

/** A size like 512m or 2g as people read it: 512 MB, 2 GB */
function sizeText(raw: string | undefined): string {
  const m = /^(\d+(?:\.\d+)?)([kmg])$/i.exec((raw ?? "1g").trim());
  if (!m) return raw ?? "";
  return `${num(Number(m[1]))} ${{ k: "KB", m: "MB", g: "GB" }[m[2]!.toLowerCase() as "k" | "m" | "g"]}`;
}

function setBudget(host: FormHost, patch: Partial<Budget>): void {
  host.edit("budget", (d) => {
    const next = compact({ ...(d.budget ?? {}), ...patch });
    if (Object.keys(next).length > 0) d.budget = next;
    else delete d.budget;
  });
}

function close(host: FormHost): void {
  host.dispatchEvent(new CustomEvent("form-close", { bubbles: true, composed: true }));
}

function issuesAt(host: FormHost, prefix: RegExp): Issue[] {
  return (host.check?.issues ?? []).filter((i) => prefix.test(i.path));
}

/** The problem shown at a field: only once the user changed that part, or after a try to save. */
function fieldError(host: FormHost, top: string, prefix: RegExp): string {
  if (!host.touched.includes(top) && !host.touched.includes("*")) return "";
  const first = issuesAt(host, prefix)[0];
  return first ? issueText(first, host.draft) : "";
}

function navSub(host: FormHost, s: Section): string {
  const d = host.draft;
  if (s === "base") return t("form.sub_base");
  if (s === "model") return d.model?.name ?? (host.defaultModel || t("form.sub_default_model"));
  if (s === "tools") return t("form.sub_tools", { count: d.tools.length });
  // The vaults for the sandbox beside the bundles, when the agent binds one
  if (s === "blocks") return [t("form.sub_blocks", { count: d.skills?.length ?? 0 }), ...(d.vaults?.length ? [t("form.sub_vaults", { count: d.vaults.length })] : [])].join(" · ");
  if (s === "sandbox") return t("form.sub_sandbox", { cpus: num(d.sandbox?.cpus ?? 1), memory: sizeText(d.sandbox?.memory) });
  return d.budget?.max_runs_per_day !== undefined ? t("form.sub_budget", { runs: num(d.budget.max_runs_per_day) }) : t("form.sub_no_budget");
}

const SECTION_ICON = { base: icon.edit, model: icon.cpu, tools: icon.shield, blocks: icon.blocks, sandbox: icon.box, budget: icon.coin } as const;

function nav(host: FormHost) {
  const issues = host.check?.issues ?? [];
  return pane(
    html`<h2 class="e-pane-title">${t("form.sections")}</h2>`,
    html`<glk-list bare>
      ${SECTIONS.map((s) => {
        const count = issues.filter((i) => sectionOf(i.path) === s).length;
        return html`<glk-list-item
          interactive
          wrap
          selected="${host.section === s}"
          title="${t(`form.s_${s}`)}"
          subtitle="${navSub(host, s)}"
          onclick=${(h: FormHost) => h.jump(s)}
          >${SECTION_ICON[s]("leading")}${count > 0 ? html`<glk-badge slot="trailing" variant="error">${count}</glk-badge>` : ""}</glk-list-item
        >`;
      })}
    </glk-list>`,
    { list: true, label: t("form.sections"), cls: "e-pane--side" },
  );
}

function baseSection(host: FormHost) {
  const d = host.draft;
  return html`<section id="sec-base" class="e-sec">
    <h3 class="e-sec-title">${t("form.s_base")}</h3>
    <div class="e-grid2">
      <glk-input
        label="${t("form.name")}"
        value="${d.name}"
        readonly="${Boolean(host.name)}"
        required
        hint="${fieldError(host, "name", /^name\b/) || (host.name ? t("form.name_fixed") : t("form.name_hint"))}"
        error="${Boolean(fieldError(host, "name", /^name\b/))}"
        onglk-input=${(h: FormHost, e: Event) => h.edit("name", (x) => { x.name = valueOf(e).trim(); })}
      ></glk-input>
      <glk-input
        label="${t("form.description")}"
        value="${d.description}"
        required
        maxlength="500"
        hint="${fieldError(host, "description", /^description\b/)}"
        error="${Boolean(fieldError(host, "description", /^description\b/))}"
        onglk-input=${(h: FormHost, e: Event) => h.edit("description", (x) => { x.description = valueOf(e); })}
      ></glk-input>
    </div>
    <glk-textarea
      label="${t("form.instruction")}"
      rows="6"
      counter
      maxlength="20000"
      value="${d.instruction ?? ""}"
      hint="${fieldError(host, "instruction", /^instruction\b/) || t("form.instruction_hint")}"
      onglk-input=${(h: FormHost, e: Event) => h.edit("instruction", (x) => { x.instruction = valueOf(e); })}
    ></glk-textarea>
    ${host.groups.length > 1
      ? html`<div class="e-field">
          <glk-select
            label="${t("groups.label")}"
            value="${host.group}"
            onglk-change=${(h: FormHost, e: Event) => {
              h.group = valueOf(e);
              schedule(h, 0);
            }}
          >
            ${host.groups.map((g) => html`<option value="${g.id}">${g.name}</option>`)}
          </glk-select>
          <span class="e-hint">${host.name ? t("groups.move_hint") : t("groups.form_hint")}</span>
        </div>`
      : ""}
  </section>`;
}

function modelSection(host: FormHost) {
  const m = host.draft.model;
  const provider = m?.provider ?? "";
  const providerRow = host.providers.find((p) => p.name === provider);
  const info = host.modelsFor === provider ? host.models.find((x) => x.id === (m?.name ?? host.defaultModel)) : undefined;
  const levels = info?.capabilities?.effortLevels?.length ? info.capabilities.effortLevels : [...EFFORTS];
  const effortOptions = [{ value: "", label: t("form.effort_default") }, ...levels.map((l) => ({ value: l, label: t(`form.effort_${l as (typeof EFFORTS)[number]}`) }))];
  const thinkingOn = m?.thinking !== "off";
  const thinkingError = fieldError(host, "model", /^model\.thinking\b/);
  const modelError = fieldError(host, "model", /^model\.(name|provider)\b/) || fieldError(host, "model", /^model$/);
  const ids = host.models.map((x) => x.id);
  const currentName = m?.name ?? "";
  return html`<section id="sec-model" class="e-sec">
    <div class="e-sec-row">
      <h3 class="e-sec-title">${t("form.s_model")}</h3>
      ${m
        ? html`<glk-button variant="tertiary" size="sm auto" onclick=${(h: FormHost) => h.edit("model", (x) => { delete x.model; })}>${t("form.reset_model")}</glk-button>`
        : ""}
    </div>
    <div class="e-grid2">
      <glk-select
        label="${t("form.provider")}"
        value="${provider}"
        onglk-change=${(h: FormHost, e: Event) => {
          const next = valueOf(e);
          setModel(h, "model", { provider: next || undefined });
          void loadModels(h, next);
        }}
      >
        <option value="">${t("agents.default_provider")}</option>
        ${host.providers.filter((p) => p.name !== "").map((p) => html`<option value="${p.name}">${p.name}</option>`)}
      </glk-select>
      ${host.modelsFailed || (host.modelsFor === provider && ids.length === 0)
        ? html`<glk-input
            label="${t("form.model")}"
            value="${currentName}"
            placeholder="${host.defaultModel}"
            hint="${modelError || t("form.model_free_hint")}"
            error="${Boolean(modelError)}"
            onglk-input=${(h: FormHost, e: Event) => setModel(h, "model", { name: valueOf(e).trim() || h.defaultModel })}
          ></glk-input>`
        : html`<glk-select
            label="${t("form.model")}"
            value="${currentName || host.defaultModel}"
            onglk-change=${(h: FormHost, e: Event) => setModel(h, "model", { name: valueOf(e) })}
          >
            ${[...new Set([...(currentName ? [currentName] : host.defaultModel ? [host.defaultModel] : []), ...ids])].map(
              (id) => html`<option value="${id}">${id}</option>`,
            )}
          </glk-select>`}
    </div>
    ${!host.modelsFailed && !modelError ? html`<span class="e-hint">${t("form.model_hint")}</span>` : ""}
    <div class="e-field">
      <span class="e-label">${t("form.effort")}</span>
      <glk-segmented
        full
        droplet
        overflow="scroll"
        label="${t("form.effort")}"
        value="${m?.effort ?? ""}"
        options="${JSON.stringify(effortOptions)}"
        onglk-change=${(h: FormHost, e: CustomEvent<{ value: string }>) => setModel(h, "model", { effort: e.detail.value || undefined })}
      ></glk-segmented>
      <span class="e-hint">${fieldError(host, "model", /^model\.effort\b/) || t("form.effort_hint")}</span>
    </div>
    <div class="e-grid2">
      <div class="e-field">
        <glk-toggle
          label="${t("form.thinking")}"
          label-position="start"
          full
          checked="${thinkingOn}"
          onglk-change=${(h: FormHost, e: CustomEvent<{ checked: boolean }>) => setModel(h, "model", { thinking: e.detail.checked ? undefined : "off" })}
        ></glk-toggle>
        <span class="${thinkingError ? "e-hint e-hint--error" : "e-hint"}">${thinkingError || (thinkingOn ? t("form.thinking_on") : t("form.thinking_off"))}</span>
      </div>
      <glk-select
        label="${t("form.display")}"
        value="${m?.display ?? "summarized"}"
        disabled="${!thinkingOn}"
        onglk-change=${(h: FormHost, e: Event) => setModel(h, "model", { display: valueOf(e) === "omitted" ? "omitted" : undefined })}
      >
        <option value="summarized">${t("form.display_summarized")}</option>
        <option value="omitted">${t("form.display_omitted")}</option>
      </glk-select>
    </div>
    <div class="e-grid2">
      <glk-input
        label="${t("form.max_tokens")}"
        type="number"
        min="1"
        max="200000"
        inputmode="numeric"
        placeholder="64000"
        value="${m?.max_tokens !== undefined ? String(m.max_tokens) : ""}"
        hint="${fieldError(host, "model", /^model\.max_tokens\b/) || t("form.max_tokens_hint")}"
        error="${Boolean(fieldError(host, "model", /^model\.max_tokens\b/))}"
        onglk-input=${(h: FormHost, e: Event) => setModel(h, "model", { max_tokens: numberOrUnset(valueOf(e)) })}
      ></glk-input>
      <div class="e-field">
        <span class="e-label">${t("form.fallback")}</span>
        <span>${providerRow?.fallback || t("form.fallback_none")}</span>
        <span class="e-hint">${t("form.fallback_hint")}</span>
      </div>
    </div>
  </section>`;
}

/**
 * The tools of external MCP servers by server: each server's pinned tools in a field of their
 * own below Ergando's own. A draft's MCP tool of a server the list does not know (deleted, or a tool no longer
 * pinned of one it knows by name only) stays in the first field, where saving names it as unknown.
 */
function mcpGroups(tools: readonly ToolRow[]): Map<string, ToolRow[]> {
  const groups = new Map<string, ToolRow[]>();
  for (const x of tools) {
    if (!x.mcp) continue;
    const list = groups.get(x.mcp.server) ?? [];
    list.push(x);
    groups.set(x.mcp.server, list);
  }
  return new Map([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

/** The server field a tool of the draft stands in, or null for the field of Ergando's own tools */
function groupOf(tool: string, groups: ReadonlyMap<string, ToolRow[]>): string | null {
  const m = /^mcp\.([a-z0-9-]+)\./.exec(tool);
  return m && groups.has(m[1]!) ? m[1]! : null;
}

/**
 * What the server says a tool does: the model's description of an MCP tool begins with a paragraph that names
 * the server and calls its answers data (src/mcp-client/tools.ts, modelDescription); the field names the server
 * already, so the option shows the server's own text after it.
 */
function ownDescription(tool: ToolRow): string {
  const at = tool.description.indexOf("\n\n");
  return at < 0 ? "" : tool.description.slice(at + 2);
}

/** The draft's tools with one field's values put in place of what that field held */
function withGroup(tools: readonly string[], group: string | null, values: readonly string[], groups: ReadonlyMap<string, ToolRow[]>): string[] {
  return [...tools.filter((x) => groupOf(x, groups) !== group), ...values];
}

/**
 * Where the notion.* tools may read and write: the item's page, or any page of a Notion source's
 * database. Shown once the agent has a notion.* tool, or names targets already; without any, the item's page.
 */
function notionTargets(host: FormHost) {
  const p = host.draft.policy ?? {};
  if (!(host.draft.tools ?? []).some((tool) => tool.startsWith("notion.")) && p.notion_targets === undefined) return "";
  const error = fieldError(host, "policy", /^policy\.notion_targets\b/);
  const chosen = p.notion_targets ?? ["item"];
  const options = [
    { value: "item", label: t("form.notion_item"), detail: t("form.notion_item_detail") },
    ...[...new Set([...host.notionSources, ...chosen.filter((x) => x !== "item")])].map((name) => ({ value: name, label: name, detail: t("form.notion_source_detail") })),
  ];
  return html`<glk-chip-field
    label="${t("form.notion_targets")}"
    multiple
    placeholder="${t("form.notion_targets_ph")}"
    options="${options}"
    value="${chosen}"
    hint="${error || t("form.notion_targets_hint")}"
    error="${Boolean(error)}"
    onglk-change=${(h: FormHost, e: Event) => {
      const next = listOf(e);
      // Only the item's page is the default: the document names targets only when they differ from it
      setPolicy(h, "policy", { notion_targets: next.length === 1 && next[0] === "item" ? undefined : next });
    }}
  ></glk-chip-field>`;
}

/** The agent.delegate tool, and the policy fields that belong to it */
const DELEGATE = "agent.delegate";

/** Tools whose description speaks to the model at length: the list shows a short hint of the form instead */
const TOOL_HINTS: Readonly<Record<string, MessageKey>> = { [DELEGATE]: "form.tool_delegate" };

/**
 * Delegation within a run: the agents whose role a thread may borrow (saved agents or this one, as the
 * server checks), how many threads run at once and how many a run may begin. Shown once the agent has agent.delegate,
 * or sets one of them already (so it can go again).
 */
function delegation(host: FormHost) {
  const p = host.draft.policy ?? {};
  if (!(host.draft.tools ?? []).includes(DELEGATE) && p.delegate_to === undefined && p.max_threads === undefined && p.max_delegations === undefined) return "";
  const toError = fieldError(host, "policy", /^policy\.delegate_to\b/);
  const threadsError = fieldError(host, "policy", /^policy\.max_threads\b/);
  const delegationsError = fieldError(host, "policy", /^policy\.max_delegations\b/);
  const chosen = p.delegate_to ?? [];
  const self = host.draft.name.trim();
  const about = new Map(host.delegates.map((x) => [x.name, x.description] as const));
  const options = [...new Set([...(self ? [self] : []), ...host.delegates.map((x) => x.name), ...chosen])].map((name) => {
    const detail = name === self ? t("form.delegate_self") : (about.get(name) ?? "");
    return detail ? { value: name, label: name, detail } : { value: name, label: name };
  });
  return html`<div class="e-grid3">
    <glk-chip-field
      label="${t("form.delegate_to")}"
      multiple
      placeholder="${t("form.delegate_to_ph")}"
      options="${options}"
      value="${chosen}"
      hint="${toError || t("form.delegate_to_hint")}"
      error="${Boolean(toError)}"
      onglk-change=${(h: FormHost, e: Event) => setPolicy(h, "policy", { delegate_to: listOf(e) })}
    ></glk-chip-field>
    <glk-input
      label="${t("form.max_threads")}"
      type="number"
      min="1"
      max="8"
      inputmode="numeric"
      placeholder="3"
      value="${p.max_threads !== undefined ? String(p.max_threads) : ""}"
      hint="${threadsError || t("form.max_threads_hint")}"
      error="${Boolean(threadsError)}"
      onglk-input=${(h: FormHost, e: Event) => setPolicy(h, "policy", { max_threads: numberOrUnset(valueOf(e)) })}
    ></glk-input>
    <glk-input
      label="${t("form.max_delegations")}"
      type="number"
      min="1"
      max="50"
      inputmode="numeric"
      placeholder="10"
      value="${p.max_delegations !== undefined ? String(p.max_delegations) : ""}"
      hint="${delegationsError || t("form.max_delegations_hint")}"
      error="${Boolean(delegationsError)}"
      onglk-input=${(h: FormHost, e: Event) => setPolicy(h, "policy", { max_delegations: numberOrUnset(valueOf(e)) })}
    ></glk-input>
  </div>`;
}

function toolsSection(host: FormHost) {
  const d = host.draft;
  const p = d.policy ?? {};
  const groups = mcpGroups(host.tools);
  const toolOptions = host.tools.filter((x) => !x.mcp).map((x) => ({ value: x.name, label: x.name, detail: TOOL_HINTS[x.name] ? t(TOOL_HINTS[x.name]!) : x.description }));
  const toolsError = fieldError(host, "tools", /^tools\b/);
  const recipientsError = fieldError(host, "policy", /^policy\.forward_recipients\b/);
  const pathsError = fieldError(host, "policy", /^policy\.allowed_paths\b/);
  const mcpOf = new Map(host.tools.filter((x) => x.mcp).map((x) => [x.name, x.mcp!] as const));
  // "Approval needed for" offers the agent's tools: its own first, then those of each MCP server together; never
  // human.ask, which waits for a human already
  const approvalOptions = [...(d.tools ?? [])]
    .filter((tool) => tool !== "human.ask")
    .sort((a, b) => (groupOf(a, groups) ?? "").localeCompare(groupOf(b, groups) ?? "") || a.localeCompare(b))
    .map((tool) => {
      const m = mcpOf.get(tool);
      return m ? { value: tool, label: tool, detail: t("form.mcp_detail", { server: m.server, class: classLabel(m.class) }) } : { value: tool, label: tool };
    });
  return html`<section id="sec-tools" class="e-sec">
    <h3 class="e-sec-title">${t("form.s_tools")}</h3>
    <glk-chip-field
      label="${t("form.tools")}"
      multiple
      placeholder="${t("form.tools_ph")}"
      options="${toolOptions}"
      value="${(d.tools ?? []).filter((x) => groupOf(x, groups) === null)}"
      hint="${toolsError || t("form.tools_hint")}"
      error="${Boolean(toolsError)}"
      onglk-change=${(h: FormHost, e: Event) => h.edit("tools", (x) => { x.tools = withGroup(x.tools ?? [], null, listOf(e), groups); })}
    ></glk-chip-field>
    ${[...groups.entries()].map(
      ([server, rows]) => html`<glk-chip-field
        class="e-mcp-tools"
        label="${t("form.mcp_tools", { server })}"
        multiple
        placeholder="${t("form.mcp_tools_ph", { server })}"
        options="${rows.map((x) => ({ value: x.name, label: x.name, detail: [classLabel(x.mcp!.class), ownDescription(x)].filter(Boolean).join(" · ") }))}"
        value="${(d.tools ?? []).filter((x) => groupOf(x, groups) === server)}"
        hint="${t("form.mcp_tools_hint")}"
        onglk-change=${(h: FormHost, e: Event) => h.edit("tools", (x) => { x.tools = withGroup(x.tools ?? [], server, listOf(e), groups); })}
      ></glk-chip-field>`.key(server),
    )}
    <div class="e-grid2">
      <glk-chip-field
        label="${t("form.recipients")}"
        multiple
        free
        placeholder="${t("form.recipients_ph")}"
        options="${(p.forward_recipients ?? []).map((r) => ({ value: r, label: r }))}"
        value="${p.forward_recipients ?? []}"
        hint="${recipientsError || t("form.recipients_hint")}"
        error="${Boolean(recipientsError)}"
        onglk-change=${(h: FormHost, e: Event) => setPolicy(h, "policy", { forward_recipients: listOf(e) })}
      ></glk-chip-field>
      <glk-chip-field
        label="${t("form.paths")}"
        multiple
        free
        placeholder="${t("form.paths_ph")}"
        options="${(p.allowed_paths ?? []).map((r) => ({ value: r, label: r }))}"
        value="${p.allowed_paths ?? []}"
        hint="${pathsError || t("form.paths_hint")}"
        error="${Boolean(pathsError)}"
        onglk-change=${(h: FormHost, e: Event) => setPolicy(h, "policy", { allowed_paths: listOf(e) })}
      ></glk-chip-field>
    </div>
    <div class="e-grid2">
      <glk-chip-field
        label="${t("form.approval")}"
        multiple
        placeholder="${t("form.approval_ph")}"
        options="${approvalOptions}"
        value="${p.approval ?? []}"
        hint="${fieldError(host, "policy", /^policy\.approval\b/) || t("form.approval_hint")}"
        error="${Boolean(fieldError(host, "policy", /^policy\.approval\b/))}"
        onglk-change=${(h: FormHost, e: Event) => setPolicy(h, "policy", { approval: listOf(e) })}
      ></glk-chip-field>
      <glk-chip-field
        label="${t("form.approvers")}"
        multiple
        free
        placeholder="${t("form.recipients_ph")}"
        options="${(p.approvers ?? []).map((r) => ({ value: r, label: r }))}"
        value="${p.approvers ?? []}"
        hint="${fieldError(host, "policy", /^policy\.approvers\b/) || t("form.approvers_hint")}"
        error="${Boolean(fieldError(host, "policy", /^policy\.approvers\b/))}"
        onglk-change=${(h: FormHost, e: Event) => setPolicy(h, "policy", { approvers: listOf(e) })}
      ></glk-chip-field>
    </div>
    ${(host.draft.tools ?? []).some((tool) => tool.startsWith("wait.") || tool === "human.ask")
      ? html`<div class="e-grid2">
          ${(host.draft.tools ?? []).some((tool) => tool.startsWith("wait."))
            ? html`<glk-chip-field
            label="${t("form.watch_hosts")}"
            multiple
            free
            placeholder="status.example.com"
            options="${(p.watch_hosts ?? []).map((r) => ({ value: r, label: r }))}"
            value="${p.watch_hosts ?? []}"
            hint="${fieldError(host, "policy", /^policy\.watch_hosts\b/) || t("form.watch_hosts_hint")}"
            error="${Boolean(fieldError(host, "policy", /^policy\.watch_hosts\b/))}"
            onglk-change=${(h: FormHost, e: Event) => setPolicy(h, "policy", { watch_hosts: listOf(e) })}
          ></glk-chip-field>`
            : ""}
          <glk-input
            label="${t("form.max_wait")}"
            placeholder="7d"
            value="${p.max_wait ?? ""}"
            hint="${fieldError(host, "policy", /^policy\.max_wait\b/) || t("form.max_wait_hint")}"
            error="${Boolean(fieldError(host, "policy", /^policy\.max_wait\b/))}"
            onglk-input=${(h: FormHost, e: Event) => {
              const v = String((e.currentTarget as unknown as { value?: unknown }).value ?? "").trim();
              setPolicy(h, "policy", { max_wait: v || undefined });
            }}
          ></glk-input>
        </div>`
      : ""}
    ${notionTargets(host)} ${delegation(host)}
    ${(host.draft.tools ?? []).some((tool) => tool.startsWith("schedule."))
      ? html`<div class="e-grid3">
          <glk-input
            label="${t("form.max_schedules")}"
            type="number"
            min="0"
            max="100"
            inputmode="numeric"
            placeholder="5"
            value="${p.max_schedules !== undefined ? String(p.max_schedules) : ""}"
            hint="${fieldError(host, "policy", /^policy\.max_schedules\b/) || t("form.max_schedules_hint")}"
            error="${Boolean(fieldError(host, "policy", /^policy\.max_schedules\b/))}"
            onglk-input=${(h: FormHost, e: Event) => setPolicy(h, "policy", { max_schedules: numberOrUnset(valueOf(e)) })}
          ></glk-input>
          <glk-input
            label="${t("form.min_schedule_interval")}"
            placeholder="15m"
            value="${p.min_schedule_interval ?? ""}"
            hint="${fieldError(host, "policy", /^policy\.min_schedule_interval\b/) || t("form.min_schedule_interval_hint")}"
            error="${Boolean(fieldError(host, "policy", /^policy\.min_schedule_interval\b/))}"
            onglk-input=${(h: FormHost, e: Event) => setPolicy(h, "policy", { min_schedule_interval: valueOf(e).trim() || undefined })}
          ></glk-input>
          <glk-input
            label="${t("form.max_schedule_age")}"
            placeholder="30d"
            value="${p.max_schedule_age ?? ""}"
            hint="${fieldError(host, "policy", /^policy\.max_schedule_age\b/) || t("form.max_schedule_age_hint")}"
            error="${Boolean(fieldError(host, "policy", /^policy\.max_schedule_age\b/))}"
            onglk-input=${(h: FormHost, e: Event) => setPolicy(h, "policy", { max_schedule_age: valueOf(e).trim() || undefined })}
          ></glk-input>
        </div>`
      : ""}
    <div class="e-grid3">
      <glk-input
        label="${t("form.turns")}"
        type="number"
        min="1"
        max="100"
        inputmode="numeric"
        placeholder="8"
        value="${p.max_turns !== undefined ? String(p.max_turns) : ""}"
        hint="${fieldError(host, "policy", /^policy\.max_turns\b/) || t("form.turns_hint")}"
        error="${Boolean(fieldError(host, "policy", /^policy\.max_turns\b/))}"
        onglk-input=${(h: FormHost, e: Event) => setPolicy(h, "policy", { max_turns: numberOrUnset(valueOf(e)) })}
      ></glk-input>
      <glk-input
        label="${t("form.parallel")}"
        type="number"
        min="1"
        max="64"
        inputmode="numeric"
        placeholder="1"
        value="${p.max_parallel !== undefined ? String(p.max_parallel) : ""}"
        hint="${fieldError(host, "policy", /^policy\.max_parallel\b/) || t("form.parallel_hint")}"
        error="${Boolean(fieldError(host, "policy", /^policy\.max_parallel\b/))}"
        onglk-input=${(h: FormHost, e: Event) => setPolicy(h, "policy", { max_parallel: numberOrUnset(valueOf(e)) })}
      ></glk-input>
      <div class="e-field">
        <glk-select
          label="${t("form.network")}"
          value="${networkOf(p.network)}"
          onglk-change=${(h: FormHost, e: Event) => {
            const v = valueOf(e);
            setPolicy(h, "policy", { network: v === "public" || v === "allowlist" ? v : undefined });
          }}
        >
          <option value="none">${t("form.net_none")}</option>
          <option value="allowlist">${t("form.net_allowlist")}</option>
          <option value="public">${t("form.net_public")}</option>
        </glk-select>
        <span class="e-hint${fieldError(host, "policy", /^policy\.network\b/) ? " e-hint--error" : ""}">${fieldError(host, "policy", /^policy\.network\b/) || t("form.network_hint")}</span>
      </div>
    </div>
    ${networkFields(host)}
    <div class="e-grid3">
      <glk-input
        label="${t("form.run_tokens")}"
        type="number"
        min="1000"
        inputmode="numeric"
        value="${p.max_tokens !== undefined ? String(p.max_tokens) : ""}"
        hint="${fieldError(host, "policy", /^policy\.max_tokens\b/) || t("form.run_tokens_hint")}"
        error="${Boolean(fieldError(host, "policy", /^policy\.max_tokens\b/))}"
        onglk-input=${(h: FormHost, e: Event) => setPolicy(h, "policy", { max_tokens: numberOrUnset(valueOf(e)) })}
      ></glk-input>
    </div>
  </section>`;
}

/**
 * Under the network: with the allowlist the hosts the sandbox reaches, checked as the server checks them,
 * and what this installation makes of the allowlist (cooperative in development, off with why); with a network at
 * all, that saving it takes the start token. Hosts left from an earlier allowlist stay visible, so they can go.
 */
function networkFields(host: FormHost) {
  const p = host.draft.policy ?? {};
  const network = networkOf(p.network);
  const hosts = p.allow_hosts ?? [];
  const error = hostsProblem(hosts, ALLOW_HOSTS_MAX) || fieldError(host, "policy", /^policy\.allow_hosts\b/);
  const egress = host.egress;
  if (network === "none" && hosts.length === 0) return "";
  return html`<div class="e-field">
    ${network === "allowlist" || hosts.length > 0
      ? html`<glk-chip-field
          label="${t("form.allow_hosts")}"
          multiple
          free
          placeholder="${t("form.allow_hosts_ph")}"
          options="${hosts.map((r) => ({ value: r, label: r }))}"
          value="${hosts}"
          hint="${error || (network === "allowlist" ? t("form.allow_hosts_hint") : t("form.allow_hosts_unused", { network: networkWord(p.network) }))}"
          error="${Boolean(error)}"
          onglk-change=${(h: FormHost, e: Event) => setPolicy(h, "policy", { allow_hosts: patternList(listOf(e)) })}
        ></glk-chip-field>`
      : ""}
    ${network === "allowlist" && egress?.state === "cooperative" ? html`<glk-status tone="info" size="sm">${t("form.egress_cooperative")}</glk-status>` : ""}
    ${network === "allowlist" && egress?.state === "off" ? html`<glk-status tone="warning" size="sm">${t("form.egress_off", { reason: egress.reason ?? "" })}</glk-status>` : ""}
    ${network !== "none" ? html`<span class="e-hint">${t("form.net_token")}</span>` : ""}
  </div>`;
}

function blocksSection(host: FormHost) {
  const d = host.draft;
  // A bundle its library withdrew says so: an agent that binds it holds its runs until it is released again
  const options = host.bundles.map((b) => ({ value: b.name, label: b.name, detail: b.origin?.withdrawn ? `${t("blocks.withdrawn")} · ${b.description}` : b.description }));
  const withdrawn = host.bundles.filter((b) => (d.skills ?? []).includes(b.name) && b.origin?.withdrawn);
  const error = fieldError(host, "skills", /^skills\b/);
  return html`<section id="sec-blocks" class="e-sec">
    <h3 class="e-sec-title">${t("form.s_blocks")}</h3>
    <glk-chip-field
      label="${t("form.skills")}"
      multiple
      placeholder="${t("form.skills_ph")}"
      options="${options}"
      value="${d.skills ?? []}"
      hint="${error || (host.bundles.length === 0 ? t("form.skills_none") : t("form.skills_hint"))}"
      error="${Boolean(error)}"
      onglk-change=${(h: FormHost, e: Event) => h.edit("skills", (x) => { x.skills = listOf(e); })}
    ></glk-chip-field>
    ${vaultFields(host)}
    ${withdrawn.map(
      (b) =>
        html`<glk-status tone="warning" size="sm"
          >${t("form.skill_withdrawn", { name: b.name, library: b.origin?.library ?? "", reason: b.origin?.withdrawn?.reason ?? "" })}</glk-status
        >`,
    )}
    ${memoryFields(host)}
  </section>`;
}

/**
 * The vaults whose entries of kind environment_variable the sandbox gets: each option says which variables
 * it brings, the field says which a sandbox sees (names only; the first vault wins a name) and that binding takes
 * the start token. An archived or unknown vault stays as a chip, so it can go; the check names it.
 */
function vaultFields(host: FormHost) {
  const bound = host.draft.vaults ?? [];
  if (host.vaults.length === 0 && bound.length === 0) return html`<span class="e-hint">${t("form.vaults_none")}</span>`;
  const vars = (name: string): string => (host.envNames[name] ?? []).join(", ");
  const options = [
    ...host.vaults.filter((v) => !v.archived_at || bound.includes(v.name)).map((v) => ({ value: v.name, label: v.name, detail: vars(v.name) || v.description || "" })),
    ...bound.filter((b) => !host.vaults.some((v) => v.name === b)).map((b) => ({ value: b, label: b })),
  ];
  const error = fieldError(host, "vaults", /^vaults\b/);
  const names = sandboxVariables(bound, host.envNames);
  const empty = bound.filter((b) => (host.envNames[b] ?? []).length === 0);
  return html`<div class="e-field">
    <glk-chip-field
      label="${t("form.vaults")}"
      multiple
      placeholder="${t("form.vaults_ph")}"
      options="${options}"
      value="${bound}"
      hint="${error || t("form.vaults_hint")}"
      error="${Boolean(error)}"
      onglk-change=${(h: FormHost, e: Event) =>
        h.edit("vaults", (x) => {
          const list = listOf(e);
          if (list.length > 0) x.vaults = list;
          else delete x.vaults;
        })}
    ></glk-chip-field>
    ${names.length > 0 ? html`<span class="e-hint">${t("form.vault_vars", { list: names.join(", ") })}</span>` : ""}
    ${empty.map((vault) => html`<span class="e-hint">${t("form.vault_no_vars", { vault })}</span>`)}
    ${bound.length > 0 ? html`<span class="e-hint">${t("form.net_token")}</span>` : ""}
  </div>`;
}

/**
 * The memory stores the agent binds: to read, and to read and
 * write. A store in both lists is bound to write. Without the tools memory.* or
 * a sandbox the agent cannot use them: the form says so and adds the tools.
 */
function memoryFields(host: FormHost) {
  const d = host.draft;
  const bound = d.memory ?? [];
  const writes = bound.filter((b) => b.access === "write").map((b) => b.store);
  const reads = bound.filter((b) => b.access !== "write").map((b) => b.store);
  const options = host.stores.map((s) => ({ value: s.name, label: s.name, detail: s.description }));
  const error = fieldError(host, "memory", /^memory\b/);
  const set = (h: FormHost, read: string[], write: string[]): void =>
    h.edit("memory", (x) => {
      const list = [...write.map((store) => ({ store, access: "write" as const })), ...read.filter((s) => !write.includes(s)).map((store) => ({ store, access: "read" as const }))];
      if (list.length > 0) x.memory = list;
      else delete x.memory;
    });
  const tools = d.tools ?? [];
  const sandbox = tools.some((x) => x.startsWith("sandbox."));
  const missing = [
    ...(bound.length > 0 && !tools.includes("memory.list") ? ["memory.list"] : []),
    ...(bound.length > 0 && !tools.includes("memory.read") ? ["memory.read"] : []),
    ...(writes.length > 0 && !tools.includes("memory.write") ? ["memory.write"] : []),
  ];
  if (host.stores.length === 0 && bound.length === 0) return html`<span class="e-hint">${t("form.memory_none")}</span>`;
  return html`<div class="e-grid2">
      <glk-chip-field
        label="${t("form.memory_read")}"
        multiple
        placeholder="${t("form.memory_ph")}"
        options="${options}"
        value="${reads}"
        hint="${error || t("form.memory_read_hint")}"
        error="${Boolean(error)}"
        onglk-change=${(h: FormHost, e: Event) => set(h, listOf(e), writes)}
      ></glk-chip-field>
      <glk-chip-field
        label="${t("form.memory_write")}"
        multiple
        placeholder="${t("form.memory_ph")}"
        options="${options}"
        value="${writes}"
        hint="${t("form.memory_write_hint")}"
        onglk-change=${(h: FormHost, e: Event) => set(h, reads, listOf(e))}
      ></glk-chip-field>
    </div>
    ${missing.length > 0
      ? html`<glk-status tone="info" size="sm"
          >${t(sandbox ? "form.memory_tools_sandbox" : "form.memory_tools", { list: missing.join(", ") })}
          <glk-button
            slot="action"
            variant="tertiary"
            size="sm auto"
            onclick=${(h: FormHost) =>
              h.edit("tools", (x) => {
                x.tools = [...new Set([...(x.tools ?? []), ...missing])];
              })}
            >${icon.plus()} ${t("form.memory_add_tools")}</glk-button
          ></glk-status
        >`
      : ""}`;
}

function sandboxSection(host: FormHost) {
  const sb = host.draft.sandbox ?? {};
  const uses = (host.draft.tools ?? []).some((tool) => tool.startsWith("sandbox."));
  const err = (re: RegExp): string => fieldError(host, "sandbox", re);
  const scopeOptions = [
    { value: "agent", label: t("form.sb_scope_agent") },
    { value: "run", label: t("form.sb_scope_run") },
  ];
  return html`<section id="sec-sandbox" class="e-sec">
    <h3 class="e-sec-title">${t("form.s_sandbox")}</h3>
    ${uses ? "" : html`<glk-status tone="info" size="sm">${t("form.sb_no_tool")}</glk-status>`}
    <div class="e-grid3">
      <glk-input
        label="${t("form.sb_cpus")}"
        inputmode="decimal"
        placeholder="1"
        value="${host.sbCpus ?? (sb.cpus !== undefined ? String(sb.cpus) : "")}"
        hint="${err(/^sandbox\.cpus\b/) || t("form.sb_cpus_hint")}"
        error="${Boolean(err(/^sandbox\.cpus\b/))}"
        onglk-input=${(h: FormHost, e: Event) => {
          const raw = valueOf(e);
          h.sbCpus = raw;
          setSandbox(h, { cpus: cpusOf(raw) });
        }}
        onfocusout=${(h: FormHost) => {
          h.sbCpus = null;
        }}
      ></glk-input>
      <glk-input
        label="${t("form.sb_memory")}"
        placeholder="1g"
        value="${sb.memory ?? ""}"
        hint="${err(/^sandbox\.memory\b/) || t("form.sb_memory_hint")}"
        error="${Boolean(err(/^sandbox\.memory\b/))}"
        onglk-input=${(h: FormHost, e: Event) => setSandbox(h, { memory: valueOf(e).trim() || undefined })}
      ></glk-input>
      <glk-input
        label="${t("form.sb_idle")}"
        placeholder="10m"
        value="${sb.idle_stop ?? ""}"
        hint="${err(/^sandbox\.idle_stop\b/) || t("form.sb_idle_hint")}"
        error="${Boolean(err(/^sandbox\.idle_stop\b/))}"
        onglk-input=${(h: FormHost, e: Event) => setSandbox(h, { idle_stop: valueOf(e).trim() || undefined })}
      ></glk-input>
    </div>
    <div class="e-field">
      <span class="e-label">${t("form.sb_scope")}</span>
      <glk-segmented
        droplet
        overflow="scroll"
        label="${t("form.sb_scope")}"
        value="${sb.scope ?? "agent"}"
        options="${JSON.stringify(scopeOptions)}"
        onglk-change=${(h: FormHost, e: CustomEvent<{ value: string }>) => setSandbox(h, { scope: e.detail.value === "run" ? "run" : undefined })}
      ></glk-segmented>
      <span class="e-hint">${err(/^sandbox\.scope\b/) || t("form.sb_scope_hint")}</span>
    </div>
    <glk-input
      label="${t("form.sb_image")}"
      placeholder="${t("form.sb_image_ph")}"
      value="${sb.image ?? ""}"
      hint="${err(/^sandbox\.image\b/) || t("form.sb_image_hint")}"
      error="${Boolean(err(/^sandbox\.image\b/))}"
      onglk-input=${(h: FormHost, e: Event) => setSandbox(h, { image: valueOf(e).trim() || undefined })}
    ></glk-input>
    ${placementFields(host)}
  </section>`;
}

const STRATEGIES: readonly RunnerStrategy[] = ["least_loaded", "first_fit", "round_robin"];

/**
 * Where the sandbox runs: the runners it may use (none: any; one: that one; several: one of them by the
 * strategy), what a runner must have, and how one is chosen. Shown once there is more than the implicit runner, or
 * the agent says where already; agents.validate notes a placement no runner can serve.
 */
function placementFields(host: FormHost) {
  const sb = host.draft.sandbox ?? {};
  const rows = host.runnerRows ?? [];
  const says = sb.runners !== undefined || sb.requires !== undefined || sb.strategy !== undefined;
  if (rows.length <= 1 && !says) return "";
  const err = (re: RegExp): string => fieldError(host, "sandbox", re);
  const req = sb.requires ?? {};
  const chosen = sb.runners ?? [];
  const runnerOptions = [...new Set([...rows.map((r) => r.name), ...chosen])].map((name) => {
    const r = rows.find((x) => x.name === name);
    const where = r ? [r.attributes.location, r.attributes.node, r.arch].filter(Boolean).join(" · ") : "";
    return { value: name, label: name, detail: r ? [runnerState(r).label, where].filter(Boolean).join(" · ") : t("form.sb_runner_unknown") };
  });
  const labels = [...new Set([...rows.flatMap((r) => r.attributes.labels ?? []), ...(req.labels ?? [])])];
  const archs = [...new Set(["amd64", "arm64", ...rows.flatMap((r) => (r.arch ? [r.arch] : [])), ...(req.arch ? [req.arch] : [])])];
  const runnersError = err(/^sandbox\.runners\b/);
  const labelsError = err(/^sandbox\.requires\.labels\b/);
  // Labels and the strategy each have a row of their own: half a row would cut the strategy's words off
  const attr = (field: "location" | "node", label: MessageKey, hint: MessageKey, placeholder: string) => {
    const error = err(new RegExp(`^sandbox\\.requires\\.${field}\\b`));
    return html`<glk-input
      label="${t(label)}"
      placeholder="${placeholder}"
      value="${req[field] ?? ""}"
      hint="${error || t(hint)}"
      error="${Boolean(error)}"
      onglk-input=${(h: FormHost, e: Event) => setRequires(h, { [field]: valueOf(e).trim().toLowerCase() || undefined })}
    ></glk-input>`;
  };
  return html`<h4 class="e-sec-sub">${t("form.sb_where")}</h4>
    <glk-chip-field
      label="${t("form.sb_runners")}"
      multiple
      placeholder="${t("form.sb_runners_ph")}"
      options="${runnerOptions}"
      value="${chosen}"
      hint="${runnersError || t("form.sb_runners_hint")}"
      error="${Boolean(runnersError)}"
      onglk-change=${(h: FormHost, e: Event) => setSandbox(h, { runners: listOf(e) })}
    ></glk-chip-field>
    <div class="e-grid3">
      ${attr("location", "form.sb_location", "form.sb_location_hint", t("form.sb_location_ph"))} ${attr("node", "form.sb_node", "form.sb_node_hint", "node1")}
      <glk-select label="${t("form.sb_arch")}" value="${req.arch ?? ""}" onglk-change=${(h: FormHost, e: Event) => setRequires(h, { arch: valueOf(e) || undefined })}>
        <option value="">${t("form.sb_arch_any")}</option>
        ${archs.map((a) => html`<option value="${a}">${a}</option>`)}
      </glk-select>
    </div>
    <glk-chip-field
      label="${t("form.sb_labels")}"
      multiple
      free
      placeholder="${t("form.sb_labels_ph")}"
      options="${labels.map((l) => ({ value: l, label: l }))}"
      value="${req.labels ?? []}"
      hint="${labelsError || t("form.sb_labels_hint")}"
      error="${Boolean(labelsError)}"
      onglk-change=${(h: FormHost, e: Event) => setRequires(h, { labels: [...new Set(listOf(e).map((l) => l.trim().toLowerCase()).filter(Boolean))] })}
    ></glk-chip-field>
    <div class="e-field">
      <glk-select
        label="${t("form.sb_strategy")}"
        value="${sb.strategy ?? ""}"
        onglk-change=${(h: FormHost, e: Event) => {
          const v = valueOf(e);
          setSandbox(h, { strategy: STRATEGIES.find((x) => x === v) });
        }}
      >
        <option value="">${t("form.sb_strategy_default", { strategy: strategyText(host.runnerStrategy) })}</option>
        ${STRATEGIES.map((x) => html`<option value="${x}">${strategyText(x)}</option>`)}
      </glk-select>
      <span class="e-hint">${err(/^sandbox\.strategy\b/) || t("form.sb_strategy_hint")}</span>
    </div>`;
}

function budgetSection(host: FormHost) {
  const b = host.draft.budget ?? {};
  return html`<section id="sec-budget" class="e-sec">
    <h3 class="e-sec-title">${t("form.s_budget")}</h3>
    <div class="e-grid2">
      <glk-input
        label="${t("form.runs_day")}"
        type="number"
        min="1"
        inputmode="numeric"
        value="${b.max_runs_per_day !== undefined ? String(b.max_runs_per_day) : ""}"
        hint="${fieldError(host, "budget", /^budget\.max_runs_per_day\b/)}"
        error="${Boolean(fieldError(host, "budget", /^budget\.max_runs_per_day\b/))}"
        onglk-input=${(h: FormHost, e: Event) => setBudget(h, { max_runs_per_day: numberOrUnset(valueOf(e)) })}
      ></glk-input>
      <glk-input
        label="${t("form.tokens_day")}"
        type="number"
        min="1"
        inputmode="numeric"
        value="${b.max_tokens_per_day !== undefined ? String(b.max_tokens_per_day) : ""}"
        hint="${fieldError(host, "budget", /^budget\.max_tokens_per_day\b/)}"
        error="${Boolean(fieldError(host, "budget", /^budget\.max_tokens_per_day\b/))}"
        onglk-input=${(h: FormHost, e: Event) => setBudget(h, { max_tokens_per_day: numberOrUnset(valueOf(e)) })}
      ></glk-input>
    </div>
    <span class="e-hint">${t("form.budget_hint")}</span>
  </section>`;
}

/** Should the sheet's button switch the agent on? Yes for a new agent and for one that is off or paused. */
function arming(host: FormHost): boolean {
  return !host.name || host.draft.enabled === false || Boolean(host.draft.paused_reason);
}

function drySheet(host: FormHost) {
  const arm = arming(host);
  const label = arm ? t("form.save_arm") : host.name ? t("form.save_as", { version: host.started + 1 }) : t("form.create");
  const manual = takesInput(host.draft.triggers, host.dryKinds);
  return html`<glk-sheet close-label="${t("common.close")}"
    class="e-dry-sheet"
    placement="end"
    dismissible
    title="${t("dry.title")}"
    open="${host.dryOpen}"
    onglk-close=${(h: FormHost) => {
      // A dry run still on its way belongs to this sheet: its answer is not shown when it opens again
      h.dryOpen = false;
      dryDrop(h);
    }}
  >
    <span slot="subtitle">${host.draft.name} · ${t("form.dry_draft", { version: host.dryResult?.version ?? host.started + 1 })}</span>
    <glk-badge slot="trailing" variant="success">${t("dry.safe")}</glk-badge>
    <div class="e-stack">
      ${dryInput<FormHost>(host, {
        // "Womit?" for a draft with a trigger on a manual source
        manual,
        busy: host.dryBusy,
        changed: (h) => {
          h.dryResult = undefined;
          h.dryError = "";
          // The newest items at once; for a task and files the sheet waits for them, and an answer on its way is not theirs
          if (h.dryMode === "items") void h.runDry();
          else dryDrop(h);
        },
      })}
      ${host.dryBusy ? html`<glk-status tone="info" size="sm">${t(host.dryMode === "input" ? "dry.running_input" : "dry.running")}</glk-status>` : ""}
      ${sheetError(host.dryError)}
      ${host.dryResult && !host.dryBusy ? dryBody(host.dryResult, manual) : ""}
      ${arm && !host.dryBusy
        ? takeToggle<FormHost>(host.dryResult, host.dryTake, (h, on) => {
            h.dryTake = on;
          })
        : ""}
    </div>
    <glk-button slot="actions" variant="${host.dryResult ? "tertiary" : "secondary"}" disabled="${host.dryBusy || host.dryReading}" onclick=${(h: FormHost) => h.runDry()}
      >${icon.refresh()} ${dryStartLabel(host.dryResult)}</glk-button
    >
    <glk-button slot="actions" variant="primary" disabled="${host.dryBusy || host.saving || (host.check !== undefined && !host.check.valid)}" onclick=${(h: FormHost) => h.save(arm)}
      >${arm ? icon.play() : icon.check()} ${label}</glk-button
    >
  </glk-sheet>`;
}

function checkPane(host: FormHost) {
  const c = host.check;
  const d = host.draft;
  const issues = c?.issues ?? [];
  const badge = !c
    ? html`<glk-badge>${t("form.checking")}</glk-badge>`
    : c.valid
      ? html`<glk-badge variant="success">${t("form.valid")}</glk-badge>`
      : html`<glk-badge variant="error">${t("form.issues", { count: c.issues_total ?? issues.length })}</glk-badge>`;
  const next = c?.next_version ?? (c?.current_version !== null && c?.current_version !== undefined ? c.current_version + 1 : 1);
  return pane(
    html`<h2 class="e-pane-title">${t("form.check")}</h2>
      <span class="e-grow"></span>
      ${badge}`,
    html`<div class="e-stack-sm e-check-list">
      ${issues.map(
        (i) => html`<glk-status tone="error" size="sm"
          ><b>${fieldLabel(i.path, d)}:</b> ${issueText(i, d)}${sectionOf(i.path) === "triggers" ? ` ${t("form.on_triggers_tab")}` : ""}</glk-status
        >`,
      )}
      ${c?.valid ? html`<glk-status tone="success" size="sm">${t("form.all_valid")}</glk-status>` : ""}
      ${(c?.valid ? (c.notes ?? []) : []).map(
        // What saving allows but will not work as meant: hints, in the language the server was asked in
        (n) => html`<glk-status tone="warning" size="sm"><b>${fieldLabel(n.path, d)}:</b> ${n.message}</glk-status>`,
      )}
      ${c?.valid && (d.triggers.length > 0 || (d.skills?.length ?? 0) > 0)
        ? html`<glk-status tone="success" size="sm">${t("form.narrowing", { triggers: d.triggers.length, skills: d.skills?.length ?? 0 })}</glk-status>`
        : ""}
      ${host.name
        ? c?.changed === false
          ? html`<glk-status tone="info" size="sm">${t("form.unchanged", { current: host.started })}</glk-status>`
          : html`<glk-status tone="info" size="sm">${t("form.will_save", { next, current: host.started })}</glk-status>`
        : c?.in_trash
          ? html`<glk-status tone="warning" size="sm">${t("form.will_create_trash", { version: next })}</glk-status>`
          : html`<glk-status tone="info" size="sm">${t("form.will_create")}</glk-status>`}
    </div>
    <glk-code
      caption="${t("form.json_caption", { op: host.name ? "agents.update" : "agents.create" })}"
      copy
      wrap
      max-height="260px"
      language="json"
      text="${excerpt(d, host.section)}"
    ></glk-code>`,
    { label: t("form.check"), cls: "e-pane--side" },
  );
}

export const AgentForm = define<FormHost>({
  tag: "ah-agent-form",
  locale: "",
  name: "",
  started: 0,
  draft: { value: blank() as AgentSpec },
  sbCpus: { value: null },
  loaded: {
    value: false,
    connect: (host) => {
      void loadForm(host as FormHost);
    },
  },
  providers: { value: [] as ProviderRow[] },
  groups: { value: [] as GroupRow[] },
  startedGroup: "",
  group: "",
  models: { value: [] as ModelRow[] },
  modelsFor: { value: null as string | null },
  modelsFailed: false,
  defaultModel: "",
  tools: { value: [] as ToolRow[] },
  bundles: { value: [] as BundleRow[] },
  stores: { value: [] as MemoryStoreRow[] },
  vaults: { value: [] as VaultRow[] },
  envNames: { value: {} as Record<string, string[]> },
  egress: { value: null as EgressHealth | null },
  runnerRows: { value: null as RunnerRow[] | null },
  runnerStrategy: "",
  notionSources: { value: [] as string[] },
  delegates: { value: [] as Array<{ name: string; description: string }> },
  check: undefined,
  touched: { value: [] as string[] },
  section: { value: "base" as Section },
  saving: false,
  dryOpen: false,
  dryBusy: false,
  dryError: "",
  dryResult: undefined,
  dryTake: true,
  dryMode: "items",
  dryText: "",
  dryFiles: { value: [] as RunFile[] },
  dryReading: false,
  dryKinds: { value: {} as Record<string, string> },
  edit: (host) => (field: string, change: (d: AgentSpec) => void) => {
    const next = structuredClone(host.draft);
    change(next);
    host.draft = next;
    if (!host.touched.includes(field)) host.touched = [...host.touched, field];
    // The JSON on the right follows the part being edited
    const section = sectionOf(field);
    if (section !== "triggers" && section !== "other") host.section = section;
    schedule(host);
  },
  jump: (host) => (s: Section) => {
    host.section = s;
    host.querySelector(`#sec-${s}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  },
  save: (host) => async (arm = false) => {
    if (host.saving) return;
    host.touched = [...host.touched, "*"];
    if (host.check && !host.check.valid) {
      toast(t("form.fix_first"), "warning");
      return;
    }
    // Switching on with the save: on, and a pause lifted, as agents.enable does; a lock stays
    const doc: AgentSpec = arm ? { ...host.draft, enabled: true } : host.draft;
    if (arm) delete doc.paused_reason;
    // Saved from the dry run's sheet: the items it showed go to the agent too, if the switch says so
    const take = arm && host.dryOpen && host.dryTake && host.dryResult && takenCount(host.dryResult) > 0 ? host.dryResult.since : undefined;
    const handOver = async (name: string): Promise<void> => {
      if (!take) return;
      const res = await api.backfillAgent(name, take);
      toast(res.runs > 0 ? t("dry.taken", { count: res.runs, name }) : t("dry.taken_none", { name }), res.runs > 0 ? "success" : "warning");
    };
    host.saving = true;
    try {
      if (host.name) {
        // Into another group first: groups.move checks that what the agent uses lies there; the group is
        // no part of the document, so moving alone makes no new version
        const moving = moved(host);
        const movedText = t("groups.moved", { name: host.name, group: host.groups.find((g) => g.id === host.group)?.name ?? host.group });
        if (moving) {
          await api.moveToGroup(host.group, "agent", host.name);
          host.startedGroup = host.group;
        }
        if (moving && !arm && host.check?.changed === false) {
          toast(movedText, "success");
          host.dryOpen = false;
          host.dispatchEvent(new CustomEvent("form-saved", { bubbles: true, composed: true, detail: { name: host.name } }));
          return;
        }
        const res = await api.updateAgent(host.name, doc, host.started);
        toast(
          arm ? t("form.saved_armed", { version: res.agent.version }) : res.changed ? t("form.saved", { version: res.agent.version }) : moving ? movedText : t("form.nothing_changed"),
          arm || res.changed || moving ? "success" : "warning",
        );
        host.dryOpen = false;
        await handOver(res.agent.name);
        host.dispatchEvent(new CustomEvent("form-saved", { bubbles: true, composed: true, detail: { name: res.agent.name } }));
      } else {
        const res = await api.createAgent(doc, host.groups.length > 1 && host.group ? host.group : undefined);
        toast(t(arm ? "form.created_armed" : "form.created", { name: res.agent.name }), "success");
        host.dryOpen = false;
        await handOver(res.agent.name);
        host.dispatchEvent(new CustomEvent("form-saved", { bubbles: true, composed: true, detail: { name: res.agent.name } }));
      }
    } catch (err) {
      // Saved from the dry run's sheet: its alert says why, behind its modal the toast is not heard
      if (host.dryOpen) host.dryError = message(err);
      else toast(message(err), "error");
      schedule(host, 0);
    } finally {
      host.saving = false;
    }
  },
  openDry: (host) => async () => {
    if (!host.draft.name) return;
    host.dryResult = undefined;
    host.dryError = "";
    host.dryText = "";
    host.dryFiles = [];
    // Which sources are manual: a draft that takes only a task and files waits for them
    try {
      host.dryKinds = Object.fromEntries((await api.sources()).sources.map((s) => [s.name, s.kind]));
    } catch {
      host.dryKinds = {};
    }
    host.dryMode = firstMode(host.draft.triggers, host.dryKinds);
    host.dryOpen = true;
    if (host.dryMode === "items") await host.runDry();
    else dryDrop(host);
  },
  runDry: (host) => async () => {
    const name = host.draft.name;
    if (!name) return;
    host.dryOpen = true;
    // Only the newest dry run shows, and only while "Womit?" and the task are still what it ran with
    const turn = dryTurn(host, () => (host.dryOpen ? host.draft.name : ""));
    host.dryBusy = true;
    host.dryError = "";
    try {
      // In the group chosen in the form, as its check (schedule) validates the draft
      const result = await api.dryRunDraft(name, host.draft, dryRequest(host), host.group || undefined);
      if (turn.fits()) {
        host.dryResult = result;
        host.dryTake = true;
      }
    } catch (err) {
      // In the sheet, which stays open to try again: behind its modal a screen reader hears no toast
      if (turn.fits()) host.dryError = message(err);
    } finally {
      if (turn.newest()) host.dryBusy = false;
    }
  },
  render: (host) => {
    if (!host.loaded) return html`<p class="ah-muted" data-locale="${host.locale}">${t("agent.loading")}</p>`;
    const c = host.check;
    // Another group alone is a change the button saves, without a new version
    const moving = moved(host);
    const blocked = host.saving || (c !== undefined && !c.valid) || (Boolean(host.name) && c?.changed === false && !moving);
    // On a phone "Save" alone for "Save as v3" and "No change" (ergando.css, .e-label-phone): "Discard", the dry run
    // and the save button stay in one row at 360px
    const label = host.name
      ? html`<span class="e-label-full"
            >${c?.changed === false ? (moving ? t("groups.move_save") : t("form.no_change")) : t("form.save_as", { version: host.started + 1 })}</span
          ><span class="e-label-phone">${t("form.save_short")}</span>`
      : t("form.create");
    const head = html`${tip(t("agent.back"), html`<glk-button slot="trigger" aria-label="${t("agent.back")}" variant="tertiary" size="sm icon" onclick=${close}>${icon.left()}</glk-button>`)}
      <div class="e-pane-id">
        <div class="e-pane-name-row">
          <h2 class="e-pane-name">${host.name || t("form.title_new")}</h2>
          ${host.name ? html`<glk-badge>v${host.started}</glk-badge><glk-badge variant="warning">${t("form.draft")}</glk-badge>` : ""}
        </div>
        <span class="e-pane-sub">${host.name ? t("form.title_edit") : t("form.new_sub")}</span>
      </div>
      <div class="e-pane-actions">
        <glk-button variant="tertiary" size="sm auto" onclick=${close}>${t("form.discard")}</glk-button>
        ${tip(
          t("agents.a_dryrun"),
          html`<glk-button
            slot="trigger"
            aria-label="${t("agents.a_dryrun")}"
            variant="secondary"
            size="sm icon"
            disabled="${host.dryBusy || !host.draft.name || (c !== undefined && !c.valid)}"
            onclick=${(h: FormHost) => h.openDry()}
            >${icon.flask()}</glk-button
          >`,
        )}
        <glk-button variant="primary" size="sm auto" disabled="${blocked}" onclick=${(h: FormHost) => h.save()}>${icon.check()} ${label}</glk-button>
      </div>`;
    return html`<div class="e-panes e-panes--form" data-locale="${host.locale}">
      ${nav(host)}
      ${pane(head, html`${baseSection(host)}${modelSection(host)}${toolsSection(host)}${blocksSection(host)}${sandboxSection(host)}${budgetSection(host)}`, { label: host.name || t("form.title_new"), cls: "e-pane--main" })}
      ${checkPane(host)}
      ${drySheet(host)}
    </div>`;
  },
});
