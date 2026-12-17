// Runners (Connections · Runners): the machines agents' sandboxes
// run on, as data like the model providers. The implicit runner `default`
// (RUNNER_URL, or the Docker of this machine) first, then those added here,
// each in the list with its state and how many sandboxes live on it; the one
// picked beside it with what its last look found (version, the network
// allowlist, its load), its address, its token as a reference, its attributes
// and limits, the sandboxes placed on it and the agents that name it. "Test"
// looks at it now with its token. A token typed into the form goes into the
// vault "anbindungen" like a provider's key, never into the runner's document.
// Adding, changing and deleting take the start token or a token with full
// rights; the server says so to anyone else.

import { define, html } from "hybrids";
import { about, backToList, openOnPhone, pageFocus, pane, phonePage, tile } from "./panes.js";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { toast } from "./toast.js";
import { dateTime, locale, num, t } from "./i18n/index.js";
import {
  api,
  ApiError,
  isSecretRef,
  type CredentialRow,
  type CredentialType,
  type EgressHealth,
  type Issue,
  type MasterKeyState,
  type RunnerInput,
  type RunnerRow,
  type RunnerStrategy,
} from "./api.js";
import { keyIssue, secretEntry, secretField, valueIssue, valueSheet, type SetTarget } from "./vault.js";

/** The vault a token typed into the form goes to, as a provider's key */
const RUNNER_VAULT = "anbindungen";
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 64;
/** The implicit runner's name: RUNNER_URL or the Docker of this machine */
const DEFAULT_RUNNER = "default";
/** How often the list looks again while it is shown: the pool looks at every runner as often */
const RELOAD_MS = 20_000;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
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

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** A strategy in words */
export function strategyText(s: RunnerStrategy | ""): string {
  return t(s === "first_fit" ? "runner.strategy_first_fit" : s === "round_robin" ? "runner.strategy_round_robin" : "runner.strategy_least_loaded");
}

type Tone = "ok" | "warn" | "err" | "off";

/** A runner's state in one word and a colour: unreachable or unusable, its image building, not looked at yet, off, or ready */
export function runnerState(r: Pick<RunnerRow, "state" | "enabled">): { tone: Tone; label: string } {
  if (r.state === "down") return { tone: "err", label: t("runner.st_down") };
  if (r.state === "unusable") return { tone: "err", label: t("runner.st_unusable") };
  if (r.state === "starting") return { tone: "warn", label: t("runner.st_starting") };
  if (r.state === "unknown") return { tone: "off", label: t("runner.st_unknown") };
  if (!r.enabled) return { tone: "off", label: t("runner.st_off") };
  return { tone: "ok", label: t("runner.st_ready") };
}

function stateDot(r: RunnerRow) {
  const s = runnerState(r);
  const cls = s.tone === "ok" ? "e-dot e-dot--ok" : s.tone === "err" ? "e-dot e-dot--err" : s.tone === "warn" ? "e-dot e-dot--warn" : "e-dot";
  return html`<span slot="trailing" class="${cls}" title="${s.label}" role="img" aria-label="${s.label}"></span>`;
}

export function runnerBadge(r: Pick<RunnerRow, "state" | "enabled">, small = false) {
  const s = runnerState(r);
  const variant = s.tone === "ok" ? "success" : s.tone === "err" ? "error" : s.tone === "warn" ? "warning" : "";
  return small ? html`<glk-badge size="sm" variant="${variant}">${s.label}</glk-badge>` : html`<glk-badge variant="${variant}">${s.label}</glk-badge>`;
}

/** The network allowlist on a runner in words: enforced, cooperative or off, with why */
function egressText(e: EgressHealth | null): string {
  if (!e) return t("runner.unknown");
  const word = t(e.state === "enforced" ? "runner.egress_enforced" : e.state === "cooperative" ? "runner.egress_cooperative" : "runner.egress_off");
  return e.reason ? `${word} (${e.reason})` : word;
}

/** Bytes as GB with one decimal */
function gb(bytes: number): string {
  return `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(bytes / 1024 ** 3)} GB`;
}

/** A share in percent, 0 to 100 */
function pct(part: number, whole: number): number {
  return whole > 0 ? Math.max(0, Math.min(100, Math.round((part / whole) * 100))) : 0;
}

function meterTone(value: number): string {
  return value >= 90 ? "error" : value >= 75 ? "warning" : "success";
}

/** The runner's place, node and labels in one line */
function attributesText(r: RunnerRow): string {
  const a = r.attributes;
  return [a.location ? t("runner.at_location", { location: a.location }) : "", a.node ? t("runner.at_node", { node: a.node }) : "", ...(a.labels ?? [])].filter(Boolean).join(" · ");
}

interface Draft {
  name: string;
  url: string;
  /** A reference ${vault:…} or ${env:…}; a typed token waits in `secret` */
  token: string;
  description: string;
  node: string;
  location: string;
  labels: string[];
  /** The tenants it serves besides; none: the default tenant only */
  tenants: string[];
  /** It serves every tenant ("*") */
  allTenants: boolean;
  max: string;
  priority: string;
}

/** In a runner's tenants: every tenant */
const ALL_TENANTS = "*";

const EMPTY: Draft = { name: "", url: "", token: "", description: "", node: "", location: "", labels: [], tenants: [], allTenants: false, max: "", priority: "" };

/** The tenants as the form sends them: "*" for every tenant; none: the default tenant only, which the implicit runner must say */
function tenantsToSend(d: Draft, implicit: boolean): string[] {
  if (d.allTenants) return [ALL_TENANTS];
  if (d.tenants.length > 0) return d.tenants;
  // An empty list gives the implicit runner every tenant again
  return implicit ? ["default"] : [];
}

interface Detail {
  placements: Array<{ id: string; agent: string; scope: "agent" | "run"; at: string }>;
  used_by: Array<{ agent: string; triggers: string[] }>;
}

interface RunnersHost extends HTMLElement {
  /** Opened from the list on a phone: the opened thing is the page */
  paged: boolean;
  /**
   * Whether this token manages the runners: in the installation's own tenant, reaching every group. Elsewhere the
   * tab only shows the runners the tenant may use
   */
  manage: boolean;
  locale: string;
  rows: RunnerRow[];
  strategy: RunnerStrategy | "";
  /** Why the runners could not be read */
  loadError: string;
  selected: string;
  detail?: Detail & { name: string };
  /** The last test of a runner, as it came */
  test?: { name: string; ok: boolean; ms: number; detail: string };
  /** The runners a test runs for now */
  testing: string[];
  sheetOpen: boolean;
  /** The sheet changes the runner shown instead of adding one */
  editing: boolean;
  draft: Draft;
  /** A token typed into the form: it goes into the vault on saving, never into the runner's document */
  secret: string;
  issues: Issue[];
  saving: boolean;
  vaultKey?: MasterKeyState;
  vaultEntries: CredentialRow[];
  vaultKnown: boolean;
  /** "Set again" of the token's entry: the sheet that sets its value */
  secretTarget?: SetTarget;
  secretValue: string;
  /** A delete asked for: the server's preview (the sandboxes placed on it) and its token */
  deleting?: { name: string; token: string; sandboxes: Array<{ id: string; agent: string; scope: "agent" | "run" }> };
  pick(name: string): Promise<void>;
  runTest(): Promise<void>;
  save(): Promise<void>;
  setSecret(): Promise<void>;
  setEnabled(on: boolean): Promise<boolean>;
  askDelete(): Promise<void>;
  discard(): Promise<void>;
}

const timers = new WeakMap<HTMLElement, ReturnType<typeof setInterval>>();

async function loadRows(host: RunnersHost): Promise<void> {
  try {
    const res = await api.runners();
    host.rows = res.runners;
    host.strategy = res.strategy;
    host.manage = res.manage !== false;
    host.loadError = "";
    host.dispatchEvent(new CustomEvent("place-count", { detail: host.rows.length }));
    if (!host.rows.some((r) => r.name === host.selected)) {
      host.selected = host.rows[0]?.name ?? "";
      host.detail = undefined;
      host.test = undefined;
    }
    if (host.selected) await loadDetail(host);
  } catch (err) {
    host.loadError = message(err);
  }
}

async function loadDetail(host: RunnersHost): Promise<void> {
  const name = host.selected;
  if (!name) return;
  try {
    const d = await api.runner(name);
    if (host.selected === name) host.detail = { name, placements: d.placements, used_by: d.used_by };
  } catch {
    // the pane keeps what it shows until the next read
  }
}

async function loadVault(host: RunnersHost): Promise<void> {
  const [vault, key] = await Promise.all([api.credentials().catch(() => null), api.vaults().then((r) => r.master_key).catch(() => undefined)]);
  host.vaultEntries = vault?.credentials ?? [];
  host.vaultKnown = vault !== null;
  host.vaultKey = key;
}

function issueAt(host: RunnersHost, field: string): string {
  return host.issues.find((i) => i.path === field || i.path.startsWith(`${field}.`) || i.path.startsWith(`${field}[`))?.message ?? "";
}

/** What needs a look before sandboxes go to the runner, as status lines */
function notes(host: RunnersHost, r: RunnerRow) {
  const out: unknown[] = [];
  if (r.implicit) out.push(html`<glk-status tone="info" size="sm">${t(r.kind === "local" ? "runner.implicit_local" : "runner.implicit_remote")}</glk-status>`);
  if (r.state === "down") {
    out.push(html`<glk-status tone="error" size="sm">${r.down_since ? t("runner.down_since", { when: dateTime(r.down_since), detail: r.detail ?? "–" }) : (r.detail ?? t("runner.st_down"))}</glk-status>`);
  } else if (r.state === "unusable") out.push(html`<glk-status tone="error" size="sm">${r.detail ?? t("runner.st_unusable")}</glk-status>`);
  else if (r.state === "starting") out.push(html`<glk-status tone="info" size="sm">${t("runner.starting_text")}</glk-status>`);
  if (!r.enabled) out.push(html`<glk-status tone="warning" size="sm">${t("runner.off_text")}</glk-status>`);
  const tested = host.test?.name === r.name ? host.test : undefined;
  if (tested) {
    out.push(
      html`<glk-status tone="${tested.ok ? "success" : "error"}" size="sm" role="status"
        >${tested.ok ? t("runner.test_ok", { ms: num(tested.ms) }) : t("runner.test_failed", { detail: tested.detail || "–" })}</glk-status
      >`,
    );
  }
  return out;
}

/** What the runner reports of its machine: sandboxes, commands, processors, memory and disk */
function loadSection(r: RunnerRow) {
  const l = r.load;
  if (!l) return "";
  const memUsed = l.memory_total_bytes - l.memory_free_bytes;
  const mem = pct(memUsed, l.memory_total_bytes);
  const cpu = pct(l.load1, l.cpus);
  const disk = l.disk_total_bytes ? pct(l.disk_total_bytes - (l.disk_free_bytes ?? 0), l.disk_total_bytes) : null;
  const full = r.max_sandboxes ? pct(Math.max(r.sandboxes, l.sandboxes), r.max_sandboxes) : null;
  return html`<section class="e-stack-sm" aria-label="${t("runner.load")}">
    <h3 class="e-pane-title">${t("runner.load")}</h3>
    <dl class="e-kv e-runner-kv e-runner-load">
      <dt>${t("runner.k_sandboxes")}</dt>
      <dd>
        <span>${t("runner.sandboxes_value", { placed: num(r.sandboxes), running: num(l.running), there: num(l.sandboxes) })}${r.max_sandboxes ? ` · ${t("runner.of_max", { max: num(r.max_sandboxes) })}` : ""}</span>
        ${full === null ? "" : html`<glk-meter size="sm" value="${full}" tone="${meterTone(full)}" label="${t("runner.k_sandboxes")}"></glk-meter>`}
      </dd>
      <dt>${t("runner.k_commands")}</dt>
      <dd>${num(l.commands)}</dd>
      <dt>${t("runner.k_cpu")}</dt>
      <dd>
        <span>${t("runner.cpu_value", { cpus: num(l.cpus), load: new Intl.NumberFormat(locale(), { maximumFractionDigits: 2 }).format(l.load1) })}</span>
        <glk-meter size="sm" value="${cpu}" tone="${meterTone(cpu)}" label="${t("runner.k_cpu")}"></glk-meter>
      </dd>
      <dt>${t("runner.k_memory")}</dt>
      <dd>
        <span>${t("runner.used_of", { used: gb(memUsed), total: gb(l.memory_total_bytes) })}</span>
        <glk-meter size="sm" value="${mem}" tone="${meterTone(mem)}" label="${t("runner.k_memory")}"></glk-meter>
      </dd>
      ${disk === null || !l.disk_total_bytes
        ? ""
        : html`<dt>${t("runner.k_disk")}</dt>
            <dd>
              <span>${t("runner.used_of", { used: gb(l.disk_total_bytes - (l.disk_free_bytes ?? 0)), total: gb(l.disk_total_bytes) })}</span>
              <glk-meter size="sm" value="${disk}" tone="${meterTone(disk)}" label="${t("runner.k_disk")}"></glk-meter>
            </dd>`}
    </dl>
  </section>`;
}

/** The sandboxes placed on the runner and the agents that name it */
function placedSection(host: RunnersHost, r: RunnerRow) {
  const d = host.detail?.name === r.name ? host.detail : undefined;
  if (!d) return "";
  return html`<section class="e-stack-sm" aria-label="${t("runner.placed")}">
      <h3 class="e-pane-title">${t("runner.placed")}</h3>
      ${d.placements.length > 0
        ? html`<div class="e-chips">
            ${d.placements.map(
              (p) => html`<glk-badge title="${t("runner.placed_since", { when: dateTime(p.at) })}"><span class="e-mono">${p.id}</span> · ${p.scope === "run" ? t("runner.scope_run") : p.agent}</glk-badge>`,
            )}
          </div>`
        : html`<span class="e-hint">${t("runner.placed_none")}</span>`}
    </section>
    <section class="e-stack-sm" aria-label="${t("runner.used_by")}">
      <h3 class="e-pane-title">${t("runner.used_by")}</h3>
      ${d.used_by.length > 0
        ? html`<div class="e-chips">
            ${d.used_by.map((u) => html`<glk-badge>${u.agent}${u.triggers.length > 0 ? ` · ${u.triggers.join(", ")}` : ""}</glk-badge>`)}
          </div>`
        : html`<span class="e-hint">${t("runner.used_none")}</span>`}
    </section>`;
}

function detail(host: RunnersHost) {
  const r = host.rows.find((x) => x.name === host.selected);
  if (!r) {
    return pane(
      null,
      host.loadError
        ? html`<glk-empty title="${t("runner.none")}" text="${host.loadError}">${icon.box()}</glk-empty>`
        : html`<p class="ah-muted">${t("agent.loading")}</p>`,
      { label: t("runner.title") },
    );
  }
  const a = r.attributes;
  const kv = (k: string, v: unknown) => html`<dt>${k}</dt><dd>${v}</dd>`;
  return pane(
    html`${backToList<RunnersHost>(t("common.back_list"))}${tile(icon.box(), r.implicit ? "k1" : "k3")}
      <div class="e-cell e-hook-title">
        <div class="ah-rowflex">
          <h2 class="e-pane-title">${r.name}</h2>
          ${runnerBadge(r)}
        </div>
        <span class="e-cell-sub e-mono e-clip" title="${r.url ?? ""}">${r.url ?? (r.kind === "local" || host.manage ? t("runner.local") : "")}</span>
      </div>
      ${host.manage
        ? html`<glk-button variant="primary" size="sm auto" disabled="${host.testing.includes(r.name)}" onclick=${(h: RunnersHost) => h.runTest()}
              >${icon.refresh()} ${t("runner.test")}</glk-button
            >
            ${tip(
              t("runner.edit"),
              html`<glk-button slot="trigger" aria-label="${t("runner.edit")}" variant="tertiary" size="sm icon" onclick=${(h: RunnersHost) => openSheet(h, r)}>${icon.edit()}</glk-button>`,
            )}
            ${r.implicit
              ? ""
              : tip(
                  t("runner.delete"),
                  html`<glk-button slot="trigger" aria-label="${t("runner.delete")}" variant="tertiary" size="sm icon" onclick=${(h: RunnersHost) => void h.askDelete()}
                    >${icon.discard()}</glk-button
                  >`,
                )}`
        : ""}
      ${about(r.description)}`,
    html`<div class="e-stack">
      ${notes(host, r)} ${loadSection(r)}
      <dl class="e-kv e-runner-kv">
        ${host.manage ? kv(t("runner.k_url"), r.url ? html`<span class="e-mono e-mono--wrap">${r.url}</span>` : t("runner.local")) : ""}
        ${host.manage && r.kind === "runner" ? kv(t("runner.k_token"), html`<span class="e-mono e-mono--wrap">${r.token ?? "RUNNER_TOKEN"}</span>`) : ""}
        ${host.manage && r.tenants?.length
          ? kv(
              t("runner.k_tenants"),
              r.tenants.includes(ALL_TENANTS) ? t("runner.all_tenants") : html`<span class="e-chips">${r.tenants.map((x) => html`<glk-badge size="sm">${x}</glk-badge>`)}</span>`,
            )
          : ""}
        ${r.version ? kv(t("runner.k_version"), r.version) : ""}
        ${kv(t("runner.k_arch"), r.arch ?? t("runner.unknown"))}
        ${kv(t("runner.k_egress"), egressText(r.egress))}
        ${kv(t("runner.k_public"), r.public === null ? t("runner.unknown") : r.public ? t("runner.yes") : t("runner.no"))}
        ${kv(t("runner.k_location"), a.location ?? "–")} ${kv(t("runner.k_node"), a.node ?? "–")}
        ${kv(t("runner.k_labels"), a.labels?.length ? html`<span class="e-chips">${a.labels.map((l) => html`<glk-badge size="sm">${l}</glk-badge>`)}</span>` : "–")}
        ${host.manage ? kv(t("runner.k_max"), r.max_sandboxes ? num(r.max_sandboxes) : t("runner.max_none")) : ""}
        ${host.manage ? kv(t("runner.k_priority"), num(r.priority)) : ""}
        ${r.checked_at ? kv(t("runner.k_checked"), dateTime(r.checked_at)) : ""}
      </dl>
      <glk-toggle
        label="${t("runner.k_enabled")}"
        checked="${r.enabled}"
        disabled="${host.saving || !host.manage}"
        onglk-change=${(h: RunnersHost, e: CustomEvent<{ checked: boolean }>) => {
          const toggle = e.currentTarget as HTMLElement & { checked: boolean };
          // The switch is the user's until the server answers: a refused change puts it back
          void h.setEnabled(e.detail.checked).then((ok) => {
            if (!ok) toggle.checked = !e.detail.checked;
          });
        }}
      ></glk-toggle>
      ${placedSection(host, r)}
    </div>`,
    { label: r.name, cls: "e-pane--wrap-head" },
  );
}

function openSheet(host: RunnersHost, r: RunnerRow | null): void {
  host.issues = [];
  host.secret = "";
  host.editing = r !== null;
  host.draft = r
    ? {
        name: r.name,
        url: r.url ?? "",
        token: r.token ?? "",
        description: r.description ?? "",
        node: r.attributes.node ?? "",
        location: r.attributes.location ?? "",
        labels: [...(r.attributes.labels ?? [])],
        tenants: (r.tenants ?? []).filter((x) => x !== ALL_TENANTS),
        allTenants: (r.tenants ?? []).includes(ALL_TENANTS),
        max: r.max_sandboxes ? String(r.max_sandboxes) : "",
        priority: r.priority !== 100 ? String(r.priority) : "",
      }
    : { ...EMPTY, labels: [], tenants: [] };
  host.sheetOpen = true;
  void loadVault(host);
}

function edit(host: RunnersHost, change: Partial<Draft>): void {
  host.draft = { ...host.draft, ...change };
}

function sheet(host: RunnersHost) {
  const d = host.draft;
  const implicit = host.editing && (host.rows.find((r) => r.name === d.name)?.implicit ?? false);
  const nameBad = !host.editing && d.name !== "" && (!NAME_RE.test(d.name) || d.name.length > NAME_MAX || d.name === DEFAULT_RUNNER);
  const taken = !host.editing && host.rows.some((r) => r.name === d.name);
  const ready = implicit || (d.name !== "" && !nameBad && !taken && d.url.trim() !== "" && (host.secret.trim() !== "" || isSecretRef(d.token)));
  const number = (field: "max" | "priority", path: string, label: string, placeholder: string, hint: string) =>
    html`<glk-input
      label="${label}"
      type="number"
      inputmode="numeric"
      placeholder="${placeholder}"
      value="${d[field]}"
      hint="${issueAt(host, path) || hint}"
      error="${Boolean(issueAt(host, path))}"
      onglk-input=${(h: RunnersHost, e: Event) => edit(h, { [field]: valueOf(e).trim() })}
    ></glk-input>`;
  const attr = (field: "node" | "location", label: string, placeholder: string, hint: string) =>
    html`<glk-input
      label="${label}"
      placeholder="${placeholder}"
      value="${d[field]}"
      hint="${issueAt(host, field) || hint}"
      error="${Boolean(issueAt(host, field))}"
      onglk-input=${(h: RunnersHost, e: Event) => edit(h, { [field]: valueOf(e).trim().toLowerCase() })}
    ></glk-input>`;
  return html`<glk-sheet close-label="${t("common.close")}"
    placement="end"
    dismissible
    title="${host.editing ? t("runner.edit") : t("runner.new")}"
    open="${host.sheetOpen}"
    onglk-close=${(h: RunnersHost) => {
      h.sheetOpen = false;
      h.secret = "";
    }}
  >
    ${host.editing ? html`<span slot="subtitle">${d.name}</span>` : ""}
    <div class="e-stack">
      ${host.editing
        ? ""
        : html`<glk-input
            label="${t("runner.f_name")}"
            placeholder="${t("runner.f_name_ph")}"
            value="${d.name}"
            maxlength="${NAME_MAX}"
            hint="${issueAt(host, "name") || (taken ? t("runner.f_name_taken") : nameBad ? t("runner.f_name_bad") : t("runner.f_name_hint"))}"
            error="${Boolean(issueAt(host, "name")) || taken || nameBad}"
            onglk-input=${(h: RunnersHost, e: Event) => edit(h, { name: valueOf(e).trim().toLowerCase() })}
          ></glk-input>`}
      ${implicit
        ? html`<glk-status tone="info" size="sm">${t("runner.f_implicit")}</glk-status>`
        : html`<glk-input
              label="${t("runner.f_url")}"
              placeholder="https://runner.example.com"
              value="${d.url}"
              hint="${issueAt(host, "url") || t("runner.f_url_hint")}"
              error="${Boolean(issueAt(host, "url"))}"
              onglk-input=${(h: RunnersHost, e: Event) => edit(h, { url: valueOf(e).trim() })}
            ></glk-input>
            ${secretField<RunnersHost>({
              label: t("runner.f_token"),
              value: d.token,
              typed: host.secret,
              entries: host.vaultKnown ? host.vaultEntries : null,
              hint: t("runner.f_token_hint"),
              error: issueAt(host, "token"),
              keyIssue: keyIssue(host.vaultKey),
              defaultType: "static_bearer",
              onTyped: (h, v) => {
                h.secret = v;
                edit(h, { token: "" });
              },
              onRef: (h, v) => {
                h.secret = "";
                edit(h, { token: v });
              },
              onSetAgain: (h, target) => {
                h.secretTarget = target;
                h.secretValue = "";
              },
            })}`}
      <glk-input
        label="${t("runner.f_description")}"
        value="${d.description}"
        hint="${issueAt(host, "description")}"
        error="${Boolean(issueAt(host, "description"))}"
        onglk-input=${(h: RunnersHost, e: Event) => edit(h, { description: valueOf(e) })}
      ></glk-input>
      <div class="e-grid2">
        ${attr("location", t("runner.k_location"), t("runner.f_location_ph"), t("runner.f_location_hint"))} ${attr("node", t("runner.k_node"), "node1", t("runner.f_node_hint"))}
      </div>
      <glk-chip-field
        label="${t("runner.k_labels")}"
        multiple
        free
        placeholder="${t("runner.f_labels_ph")}"
        options="${d.labels.map((l) => ({ value: l, label: l }))}"
        value="${d.labels}"
        hint="${issueAt(host, "labels") || t("runner.f_labels_hint")}"
        error="${Boolean(issueAt(host, "labels"))}"
        onglk-change=${(h: RunnersHost, e: Event) => edit(h, { labels: [...new Set(listOf(e).map((l) => l.trim().toLowerCase()).filter(Boolean))] })}
      ></glk-chip-field>
      <div class="e-field">
        <glk-toggle
          label="${t("runner.f_all_tenants")}"
          label-position="start"
          full
          checked="${d.allTenants}"
          onglk-change=${(h: RunnersHost, e: CustomEvent<{ checked: boolean }>) => edit(h, { allTenants: e.detail.checked })}
        ></glk-toggle>
        <span class="${d.allTenants && issueAt(host, "tenants") ? "e-hint e-hint--error" : "e-hint"}">${(d.allTenants && issueAt(host, "tenants")) || t("runner.f_all_tenants_hint")}</span>
      </div>
      ${d.allTenants
        ? ""
        : html`<glk-chip-field
            label="${t("runner.k_tenants")}"
            multiple
            free
            placeholder="${t("runner.f_tenants_ph")}"
            options="${d.tenants.map((x) => ({ value: x, label: x }))}"
            value="${d.tenants}"
            hint="${issueAt(host, "tenants") || t("runner.f_tenants_hint")}"
            error="${Boolean(issueAt(host, "tenants"))}"
            onglk-change=${(h: RunnersHost, e: Event) => edit(h, { tenants: [...new Set(listOf(e).map((x) => x.trim().toLowerCase()).filter((x) => x !== "" && x !== ALL_TENANTS))] })}
          ></glk-chip-field>`}
      <div class="e-grid2">
        ${number("max", "max_sandboxes", t("runner.k_max"), "", t("runner.f_max_hint"))} ${number("priority", "priority", t("runner.k_priority"), "100", t("runner.f_priority_hint"))}
      </div>
      ${host.issues
        .filter((i) => !["name", "url", "token", "description", "node", "location", "labels", "tenants", "max_sandboxes", "priority"].some((f) => i.path === f || i.path.startsWith(`${f}.`) || i.path.startsWith(`${f}[`)))
        .map((i) => html`<glk-status tone="error" size="sm" role="alert">${i.path ? `${i.path}: ` : ""}${i.message}</glk-status>`)}
    </div>
    <glk-button slot="actions" variant="primary" disabled="${!ready || host.saving}" onclick=${(h: RunnersHost) => h.save()}
      >${host.editing ? html`${icon.save()} ${t("runner.save")}` : html`${icon.plus()} ${t("runner.create")}`}</glk-button
    >
  </glk-sheet>`;
}

export const ConnRunners = define<RunnersHost>({
  tag: "ah-conn-runners",
  paged: { value: false, observe: pageFocus },
  locale: "",
  rows: {
    value: [] as RunnerRow[],
    connect: (host) => {
      const h = host as RunnersHost;
      void loadRows(h);
      // The states and loads change: looked at again while the list is shown
      timers.set(
        host,
        setInterval(() => void loadRows(h), RELOAD_MS),
      );
      return () => {
        clearInterval(timers.get(host));
        timers.delete(host);
      };
    },
  },
  strategy: "",
  loadError: "",
  selected: "",
  detail: undefined,
  test: undefined,
  testing: { value: [] as string[] },
  // Until the list says so, a token is not taken to manage runners: no "New runner" for a token that may not
  manage: false,
  sheetOpen: false,
  editing: false,
  draft: { value: { ...EMPTY } as Draft },
  secret: "",
  issues: { value: [] as Issue[] },
  saving: false,
  vaultKey: undefined,
  vaultEntries: { value: [] as CredentialRow[] },
  vaultKnown: false,
  secretTarget: undefined,
  secretValue: "",
  deleting: undefined,
  pick: (host) => async (name: string) => {
    if (host.selected !== name) host.detail = undefined;
    host.selected = name;
    await loadDetail(host);
  },
  runTest: (host) => async () => {
    const name = host.selected;
    if (!name || host.testing.includes(name)) return;
    host.testing = [...host.testing, name];
    try {
      const res = await api.testRunner(name);
      host.rows = host.rows.map((r) => (r.name === name ? res.runner : r));
      host.test = { name, ok: res.ok, ms: res.ms, detail: res.runner.detail ?? runnerState(res.runner).label };
      if (!res.ok) toast(t("runner.test_failed", { detail: host.test.detail }), "error");
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.testing = host.testing.filter((n) => n !== name);
    }
  },
  save: (host) => async () => {
    if (host.saving) return;
    const d = host.draft;
    const row = host.rows.find((r) => r.name === d.name);
    const implicit = host.editing && (row?.implicit ?? false);
    host.saving = true;
    try {
      // A token has no spaces around it (a copied one often has)
      const typed = implicit ? "" : host.secret.trim();
      if (!implicit && !typed && !isSecretRef(d.token)) {
        host.issues = [{ code: "custom", path: "token", message: t("runner.f_token_missing") }];
        return;
      }
      const why = typed ? keyIssue(host.vaultKey) || valueIssue(typed, "static_bearer") : "";
      if (why) {
        host.issues = [{ code: "custom", path: "token", message: why }];
        return;
      }
      // A token typed into the form goes into the vault: the runner is saved with the reference first, the value
      // follows, so a runner the server refuses leaves nothing in the vault (as a provider's key)
      const entry = typed ? await secretEntry(RUNNER_VAULT, d.name, "token", `runner:${d.name}`) : "";
      const token = entry ? `\${vault:${RUNNER_VAULT}/${entry}}` : d.token;
      const max = d.max === "" ? undefined : Number(d.max);
      const priority = d.priority === "" ? undefined : Number(d.priority);
      let done = "";
      if (host.editing) {
        const change: RunnerInput & { expected_rev?: number } = {
          description: d.description.trim(),
          node: d.node,
          location: d.location,
          labels: d.labels,
          // "*" for every tenant; emptied, the default tenant only (the implicit runner: said as such)
          tenants: tenantsToSend(d, implicit),
          // Emptied, the limit goes and the priority is the default again
          max_sandboxes: max ?? 0,
          priority: priority ?? 100,
          ...(implicit ? {} : { url: d.url, token }),
          ...(row ? { expected_rev: row.rev } : {}),
        };
        await api.updateRunner(d.name, change);
        done = t("runner.saved", { name: d.name });
      } else {
        await api.createRunner({
          name: d.name,
          url: d.url,
          token,
          ...(d.description.trim() ? { description: d.description.trim() } : {}),
          ...(d.node ? { node: d.node } : {}),
          ...(d.location ? { location: d.location } : {}),
          ...(d.labels.length > 0 ? { labels: d.labels } : {}),
          ...(tenantsToSend(d, false).length > 0 ? { tenants: tenantsToSend(d, false) } : {}),
          ...(max !== undefined ? { max_sandboxes: max } : {}),
          ...(priority !== undefined ? { priority } : {}),
        });
        done = t("runner.created", { name: d.name });
      }
      if (entry) {
        try {
          await api.setCredential(RUNNER_VAULT, entry, "static_bearer", typed);
        } catch (err) {
          done = "";
          toast(t("vault.saved_without_value", { name: d.name, error: message(err) }), "error");
        }
      }
      if (done) toast(done, "success");
      host.issues = [];
      host.secret = "";
      host.sheetOpen = false;
      host.selected = d.name;
      host.test = undefined;
      await loadRows(host);
    } catch (err) {
      host.issues = err instanceof ApiError ? err.issues : [];
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  setSecret: (host) => async () => {
    const tg = host.secretTarget;
    if (!tg || host.saving) return;
    host.saving = true;
    try {
      await api.setCredential(tg.vault, tg.name, tg.type as CredentialType, host.secretValue);
      host.secretValue = "";
      host.secretTarget = undefined;
      toast(t("vault.value_set", { ref: `${tg.vault}/${tg.name}` }), "success");
      await loadVault(host);
      await loadRows(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  setEnabled: (host) => async (on: boolean) => {
    const r = host.rows.find((x) => x.name === host.selected);
    if (!r || r.enabled === on) return true;
    let ok = true;
    try {
      await api.updateRunner(r.name, { enabled: on, expected_rev: r.rev });
      toast(t(on ? "runner.switched_on" : "runner.switched_off", { name: r.name }), "success");
    } catch (err) {
      ok = false;
      toast(message(err), "error");
    }
    await loadRows(host);
    return ok;
  },
  askDelete: (host) => async () => {
    const name = host.selected;
    if (!name) return;
    // The server says what the delete takes now: the sandboxes placed on it; one an agent or trigger names, it refuses
    try {
      const res = await api.deleteRunner(name);
      if (!res.done) host.deleting = { name, token: res.confirm_token, sandboxes: res.preview.sandboxes };
    } catch (err) {
      toast(message(err), "error");
    }
  },
  discard: (host) => async () => {
    const del = host.deleting;
    if (!del) return;
    host.deleting = undefined;
    try {
      const res = await api.deleteRunner(del.name, del.token);
      // One toast: a second would take the first one's place at once
      const stranded = res.done ? res.stranded : [];
      if (stranded.length > 0) toast(t("runner.deleted_stranded", { name: del.name, list: stranded.join(", ") }), "warning", 8000);
      else toast(t("runner.deleted", { name: del.name }), "success");
      // On a phone back to the list: the runner whose page it was is gone
      host.paged = false;
      await loadRows(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  render: (host) => html`<div class="e-panes e-panes--two" data-locale="${host.locale}" data-page="${phonePage(host, host.rows.length)}" onclick=${openOnPhone}>
    ${pane(
      html`<h2 class="e-pane-title">${t("runner.list_title")}</h2>
        <span class="e-grow"></span>
        ${host.manage
          ? tip(t("runner.new"), html`<glk-button slot="trigger" aria-label="${t("runner.new")}" variant="tertiary" size="sm icon" onclick=${(h: RunnersHost) => openSheet(h, null)}>${icon.plus()}</glk-button>`)
          : ""}`,
      html`<glk-list bare>
          ${host.rows.map(
            (r) => html`<glk-list-item
              interactive
              selected="${host.selected === r.name}"
              title="${r.name}"
              subtitle="${[r.url ? hostOf(r.url) : r.kind === "local" || host.manage ? t("runner.local_short") : "", attributesText(r), t("runner.count_sandboxes", { count: r.sandboxes })].filter(Boolean).join(" · ")}"
              onclick=${(h: RunnersHost) => h.pick(r.name)}
              >${tile(icon.box(), r.implicit ? "k1" : "k3", "leading")}${stateDot(r)}</glk-list-item
            >`.key(r.name),
          )}
        </glk-list>
        ${host.strategy ? html`<p class="ah-muted e-pane-note e-runner-strategy">${t("runner.strategy_line", { strategy: strategyText(host.strategy) })}</p>` : ""}`,
      { list: true, label: t("runner.title") },
    )}
    ${detail(host)} ${host.manage ? sheet(host) : ""}
    ${valueSheet<RunnersHost>({
      target: host.secretTarget,
      value: host.secretValue,
      name: "",
      saving: host.saving,
      onValue: (h, v) => {
        h.secretValue = v;
      },
      onName: () => undefined,
      onType: () => undefined,
      onSave: (h) => void h.setSecret(),
      onClose: (h) => {
        h.secretTarget = undefined;
        h.secretValue = "";
      },
    })}
    <glk-modal close-label="${t("common.close")}"
      open="${Boolean(host.deleting)}"
      title="${t("runner.delete_title", { name: host.deleting?.name ?? "" })}"
      onglk-close=${(h: RunnersHost) => {
        h.deleting = undefined;
      }}
    >
      <p>${t("runner.delete_text")}</p>
      ${host.deleting?.sandboxes.some((s) => s.scope === "agent")
        ? html`<p>${t("runner.delete_stranded", { list: host.deleting.sandboxes.filter((s) => s.scope === "agent").map((s) => s.id).join(", ") })}</p>`
        : ""}
      <div slot="actions">
        <button
          class="glass-modal__action"
          type="button"
          onclick=${(h: RunnersHost) => {
            h.deleting = undefined;
          }}
        >
          ${t("common.cancel")}
        </button>
        <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${(h: RunnersHost) => void h.discard()}>${t("runner.delete")}</button>
      </div>
    </glk-modal>
  </div>`,
});
