// External MCP servers (Connections · External MCP servers):
// the servers whose tools agents use, in a list with their state; the one
// picked beside it with its address, how Ergando signs in there, the login of
// an OAuth server, "Test" with the difference to the pinned list and "Pin",
// the pinned tools with their class and description, and the agents that use
// them. "Sign in" opens a one-time link in a tab of its own; the link is for
// this human and never goes to a run. Adding, changing, pinning, signing in
// and deleting take the start token; the server says so to anyone else.

import { define, html } from "hybrids";
import { about, backToList, groupChips, groupMove, inGroup, openOnPhone, pageFocus, pane, phonePage, tile } from "./panes.js";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { toast } from "./toast.js";
import { dateTime, t } from "./i18n/index.js";
import {
  api,
  ApiError,
  isSecretRef,
  type CredentialType,
  type GroupRow,
  type Issue,
  type MasterKeyState,
  type McpAuthDoc,
  type McpLogin,
  type McpLoginOutcome,
  type McpServerDetail,
  type McpServerInput,
  type McpServerRow,
  type McpSkipped,
  type McpTestResult,
  type McpToolClass,
  type McpToolView,
} from "./api.js";
import { groupVault, keyIssue, secretEntry, valueIssue } from "./vault.js";
import { whoText } from "./versions.js";

/** The vault a key typed into the form goes to, as a provider's */
const MCP_VAULT = "anbindungen";
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 30;
/** How often the server is asked whether a login in the other tab is done */
const LOGIN_POLL_MS = 4_000;
/** How long a sign-in link works, from its making and again from its opening (src/mcp-client/login.ts) */
const LOGIN_LINK_MS = 15 * 60_000;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const valueOf = (e: Event): string => {
  const detail = (e as CustomEvent<{ value?: unknown }>).detail;
  if (detail && typeof detail === "object" && typeof detail.value === "string") return detail.value;
  return String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
};

/** A reference, also one being typed: it shows as text, a value as a password */
function refLike(raw: string): boolean {
  const v = raw.trim();
  return ["${env:", "${vault:"].some((p) => v.startsWith(p) || (v.length > 0 && p.startsWith(v) && v.startsWith("${")));
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

type Tone = "ok" | "warn" | "err" | "off";

/** What a server's state is, in one word and a colour: off, a login missing or broken, nothing pinned, or ready */
function stateOf(r: McpServerRow): { tone: Tone; label: string } {
  if (!r.enabled) return { tone: "off", label: t("mcp.st_off") };
  const login = r.login;
  if (login && login.state !== "ok") {
    return { tone: login.state === "needs_login" ? "warn" : "err", label: t(login.state === "needs_login" ? "mcp.st_needs_login" : login.state === "wrong_key" ? "mcp.st_wrong_key" : "mcp.st_refresh_failed") };
  }
  if (!r.pinned) return { tone: "warn", label: t("mcp.st_unpinned") };
  return { tone: "ok", label: t("mcp.st_ok") };
}

function stateDot(r: McpServerRow) {
  const s = stateOf(r);
  const cls = s.tone === "ok" ? "e-dot e-dot--ok" : s.tone === "err" ? "e-dot e-dot--err" : s.tone === "warn" ? "e-dot e-dot--warn" : "e-dot";
  return html`<span slot="trailing" class="${cls}" title="${s.label}" role="img" aria-label="${s.label}"></span>`;
}

function stateBadge(r: McpServerRow) {
  const s = stateOf(r);
  const variant = s.tone === "ok" ? "success" : s.tone === "err" ? "error" : s.tone === "warn" ? "warning" : "";
  return html`<glk-badge variant="${variant}">${s.label}</glk-badge>`;
}

function authLabel(auth: McpAuthDoc): string {
  return t(auth.type === "none" ? "mcp.auth_none" : auth.type === "bearer" ? "mcp.auth_bearer" : "mcp.auth_oauth");
}

export function classLabel(c: McpToolClass): string {
  return t(c === "none" ? "mcp.class_none" : c === "idempotent" ? "mcp.class_idempotent" : "mcp.class_at_most_once");
}

function classBadge(c: McpToolClass) {
  return html`<glk-badge size="sm" variant="${c === "none" ? "success" : c === "idempotent" ? "info" : "warning"}">${classLabel(c)}</glk-badge>`;
}

function skipReason(s: McpSkipped): string {
  switch (s.reason) {
    case "limit":
      return t("mcp.skip_limit");
    case "name":
      return t("mcp.skip_name");
    case "schema":
      return t("mcp.skip_schema");
    case "schema_size":
      return t("mcp.skip_schema_size");
    default:
      return t("mcp.skip_duplicate");
  }
}

interface Draft {
  name: string;
  url: string;
  description: string;
  auth: McpAuthDoc["type"];
  /** A reference ${vault:…} or ${env:…}; a typed key waits in `secret` */
  bearer: string;
  scope: string;
  client_id: string;
  client_secret_ref: string;
  /** OAuth: answers without iss allowed */
  iss_optional: boolean;
  timeout: string;
}

const EMPTY: Draft = { name: "", url: "", description: "", auth: "none", bearer: "", scope: "", client_id: "", client_secret_ref: "", iss_optional: false, timeout: "" };

interface McpHost extends HTMLElement {
  /** Opened from the list on a phone: the opened thing is the page */
  paged: boolean;
  locale: string;
  rows: McpServerRow[];
  /** The groups the token reaches, and the one a new server goes into */
  groups: GroupRow[];
  newGroup: string;
  /** The group the list shows ("" every group) */
  listGroup: string;
  selected: string;
  detail?: McpServerDetail;
  /** The last test of the server shown */
  test?: McpTestResult;
  /** The servers a test runs for now: one running test does not hold the button of every other server */
  testing: string[];
  pinning: boolean;
  loggingIn: boolean;
  /**
   * A login started here: the server is asked until it ends, as the server noted it (`last`: the outcome it had
   * before) or as a newer login (`before`), or until its link can no longer work: a link opened in its last minute
   * still works for its own time
   */
  waiting?: { server: string; before: string; last: string; until: number };
  /** The link of a login the browser opened no tab for: a button opens it */
  loginLink: string;
  sheetOpen: boolean;
  /** The sheet changes the server shown instead of adding one */
  editing: boolean;
  draft: Draft;
  /** A key typed into the form: it goes into the vault on saving, never into the server's document */
  secret: string;
  issues: Issue[];
  saving: boolean;
  vaultKey?: MasterKeyState;
  /** A delete asked for: the server's preview of it (who uses the tools now, the login entry it archives) and its token */
  deleting?: { name: string; token: string; used_by: Array<{ agent: string; tools: string[] }>; archives_entry?: string };
  pick(name: string): Promise<void>;
  /** Moves the chosen server into another group (groups.move) */
  moveTo(group: string): Promise<void>;
  runTest(): Promise<void>;
  pin(): Promise<void>;
  login(): Promise<void>;
  save(): Promise<void>;
  setEnabled(on: boolean): Promise<boolean>;
  askDelete(): Promise<void>;
  discard(): Promise<void>;
}

const timers = new WeakMap<HTMLElement, ReturnType<typeof setInterval>>();

async function loadRows(host: McpHost): Promise<void> {
  try {
    const [rows, groups] = await Promise.all([api.mcpServers(), api.groups().catch(() => ({ groups: [] as GroupRow[] }))]);
    host.rows = rows.servers;
    host.groups = groups.groups;
    host.dispatchEvent(new CustomEvent("place-count", { detail: host.rows.length }));
    if (!host.rows.some((r) => r.name === host.selected)) {
      host.selected = host.rows[0]?.name ?? "";
      host.detail = undefined;
      host.test = undefined;
    }
    if (host.selected) await loadDetail(host);
  } catch (err) {
    toast(message(err), "error");
  }
}

async function loadDetail(host: McpHost): Promise<void> {
  const name = host.selected;
  if (!name) return;
  try {
    const d = await api.mcpServer(name);
    if (host.selected === name) host.detail = d;
  } catch {
    // the pane keeps what it shows until the next read
  }
}

/**
 * A login started here: once the server reports how it ended, the page says so — a failure too, with its reason
 * (a denied consent or a wrong iss would otherwise leave "Needs a sign-in" and polling, with no word)
 */
async function checkLogin(host: McpHost): Promise<void> {
  const w = host.waiting;
  if (!w) return;
  if (Date.now() > w.until) {
    host.waiting = undefined;
    host.loginLink = "";
    return;
  }
  try {
    const d = await api.mcpServer(w.server);
    if (host.waiting !== w) return;
    const login = d.server.login;
    const last = d.server.last_login;
    const ended = last && last.at !== w.last ? last : undefined;
    const fresh = login?.state === "ok" && login.logged_in_at && login.logged_in_at !== w.before;
    if (!ended && !fresh) return;
    host.waiting = undefined;
    host.loginLink = "";
    if (ended && !ended.ok) toast(t("mcp.login_failed", { name: w.server, reason: loginProblem(ended) }), "error");
    else toast(t("mcp.login_done", { name: w.server }), "success");
    await loadRows(host);
  } catch {
    // asked again at the next turn
  }
}

/** Why a sign-in through the link failed, as the server noted it; the authorization server's own words in brackets */
const LOGIN_PROBLEM = {
  denied: "mcp.lp_denied",
  iss: "mcp.lp_iss",
  code: "mcp.lp_code",
  changed: "mcp.lp_changed",
  exchange: "mcp.lp_exchange",
  entry: "mcp.lp_entry",
} as const;

function loginProblem(o: McpLoginOutcome): string {
  const said = t(o.problem && o.problem in LOGIN_PROBLEM ? LOGIN_PROBLEM[o.problem as keyof typeof LOGIN_PROBLEM] : "mcp.lp_unknown");
  return o.detail ? `${said} (${o.detail})` : said;
}

async function loadVaultKey(host: McpHost): Promise<void> {
  try {
    host.vaultKey = (await api.vaults()).master_key;
  } catch {
    host.vaultKey = undefined;
  }
}

function issueAt(host: McpHost, field: string): string {
  return host.issues.find((i) => i.path === field || i.path.startsWith(`${field}.`) || i.path.startsWith(`${field}[`))?.message ?? "";
}

function loginFacts(login: McpLogin) {
  return html`<dt>${t("mcp.k_login")}</dt>
    <dd>${login.state === "ok" ? html`<glk-badge size="sm" variant="success">${t("mcp.st_signed_in")}</glk-badge>` : html`<glk-badge size="sm" variant="${login.state === "needs_login" ? "warning" : "error"}">${t(login.state === "needs_login" ? "mcp.st_needs_login" : login.state === "wrong_key" ? "mcp.st_wrong_key" : "mcp.st_refresh_failed")}</glk-badge>`}
      <span class="e-mono e-mono--wrap ah-muted">${login.entry}</span></dd>
    ${login.issuer ? html`<dt>${t("mcp.k_issuer")}</dt><dd><span class="e-mono e-mono--wrap">${login.issuer}</span>${login.registration ? html` · ${t(login.registration === "cimd" ? "mcp.reg_cimd" : login.registration === "dcr" ? "mcp.reg_dcr" : "mcp.reg_manual")}` : ""}</dd>` : ""}
    ${login.scope ? html`<dt>${t("mcp.k_scope")}</dt><dd><span class="e-mono e-mono--wrap">${login.scope}</span></dd>` : ""}
    ${login.expires_at ? html`<dt>${t("mcp.k_valid")}</dt><dd>${dateTime(login.expires_at)}</dd>` : ""}
    ${login.refreshed_at ? html`<dt>${t("mcp.k_renewed")}</dt><dd>${dateTime(login.refreshed_at)}</dd>` : ""}`;
}

/** What needs a human before agents can use the server, as a status line */
function notes(host: McpHost, r: McpServerRow) {
  const login = r.login;
  const out: unknown[] = [];
  // How the last sign-in through a link failed, as the server noted it: the callback's tab said it, this page too
  // (only while the server signs in with OAuth: switched to a key or none, an old failure says nothing)
  const last = r.last_login;
  if (last && !last.ok && r.auth.type === "oauth") {
    out.push(
      html`<glk-status tone="${login?.state === "ok" ? "warning" : "error"}" size="sm">${t("mcp.login_last_failed", { when: dateTime(last.at), reason: loginProblem(last) })}</glk-status>`,
    );
  }
  if (login?.problem) out.push(html`<glk-status tone="error" size="sm">${t(login.problem === "other_type" ? "mcp.problem_other_type" : "mcp.problem_other_server", { entry: login.entry })}</glk-status>`);
  else if (login?.state === "needs_login") out.push(html`<glk-status tone="warning" size="sm">${t("mcp.needs_login_text")}</glk-status>`);
  else if (login?.state === "refresh_failed") out.push(html`<glk-status tone="error" size="sm">${t("mcp.refresh_failed_text", { error: login.error ?? "–" })}</glk-status>`);
  else if (login?.state === "wrong_key") out.push(html`<glk-status tone="error" size="sm">${t("mcp.wrong_key_text")}</glk-status>`);
  if (host.loginLink && host.waiting?.server === r.name) {
    out.push(html`<glk-status tone="info" size="sm">${t("mcp.login_blocked")}</glk-status>
      <div class="ah-rowflex">
        <a class="glass-btn glass-btn--secondary glass-btn--sm" href="${host.loginLink}" target="_blank" rel="noopener noreferrer">${icon.key()} ${t("mcp.login_open")}</a>
      </div>`);
  }
  if (!r.pinned) out.push(html`<glk-status tone="info" size="sm">${t("mcp.unpinned_text")}</glk-status>`);
  return out;
}

function testSection(host: McpHost) {
  const r = host.test;
  if (!r) return "";
  const head = html`<div class="ah-rowflex ah-between">
    <h3 class="e-pane-title">${t("mcp.test_title")}</h3>
    <span class="ah-rowflex">
      <glk-badge variant="${r.ok ? "success" : "error"}">${r.ok ? t("mcp.test_ok") : t("mcp.test_failed")}</glk-badge>
      <span class="ah-muted">${t("mcp.test_ms", { ms: r.duration_ms })}</span>
    </span>
  </div>`;
  // The authorization server sends no iss and the server allows none: a sign-in would fail
  const issNote = r.authorization_server?.note ? html`<glk-status tone="warning" size="sm">${r.authorization_server.note}</glk-status>` : "";
  if (!r.ok) {
    return html`<section class="e-stack-sm" aria-label="${t("mcp.test_title")}">
      ${head}
      <glk-status tone="error" size="sm">${r.error}</glk-status>
      ${r.transport === "sse" ? html`<glk-status tone="warning" size="sm">${t("mcp.test_sse")}</glk-status>` : ""} ${issNote}
    </section>`;
  }
  const { added, changed, removed } = r.diff;
  const same = added.length === 0 && changed.length === 0 && removed.length === 0;
  // One line per kind of change: its name, then the tools as chips
  const group = (label: string, names: string[], variant: string) =>
    names.length > 0
      ? html`<div>
          <span class="ah-muted">${label}</span>
          ${names.map((n) => html`<glk-badge size="sm" variant="${variant}"><span class="e-mono">${n}</span></glk-badge>`)}
        </div>`
      : "";
  return html`<section class="e-stack-sm" aria-label="${t("mcp.test_title")}">
    ${head}
    <dl class="e-kv">
      ${r.server_info ? html`<dt>${t("mcp.k_server")}</dt><dd>${r.server_info.name} ${r.server_info.version}${r.protocol_version ? html` · <span class="e-mono">MCP ${r.protocol_version}</span>` : ""}</dd>` : ""}
      <dt>${t("mcp.k_offers")}</dt>
      <dd>${t("mcp.tools_count", { count: r.tools.length })}</dd>
      <dt>${t("mcp.diff")}</dt>
      <dd>
        ${!r.pinned
          ? t("mcp.diff_first", { count: r.tools.length })
          : same
            ? t("mcp.diff_none")
            : html`<div class="e-mcp-diff">${group(t("mcp.diff_added"), added, "success")}${group(t("mcp.diff_changed"), changed, "warning")}${group(t("mcp.diff_removed"), removed, "error")}</div>`}
      </dd>
      ${r.skipped.length > 0
        ? html`<dt>${t("mcp.skipped")}</dt>
            <dd>
              <ul class="e-plain-list">
                ${r.skipped.map((s) => html`<li><span class="e-mono e-mono--wrap">${s.original}</span> · ${skipReason(s)}</li>`)}
              </ul>
            </dd>`
        : ""}
    </dl>
    ${r.more ? html`<glk-status tone="warning" size="sm">${t("mcp.more")}</glk-status>` : ""} ${issNote}
    ${reviewTools(host, r)}
    <div class="e-mcp-pin">
      <glk-button variant="${!r.pinned || !same ? "primary" : "secondary"}" size="sm auto" disabled="${host.pinning}" onclick=${(h: McpHost) => h.pin()}
        >${icon.check()} ${t("mcp.pin_count", { count: r.tools.length })}</glk-button
      >
      <span class="e-hint">${t("mcp.pin_hint")}</span>
    </div>
  </section>`;
}

/**
 * What a pin would take that the agents do not see yet: the new and the changed tools as the server describes
 * them now, so that a human reads the text before it reaches a model. Everything a model gets, whole: the
 * description with every line in sight, the input schema, which reaches the model as its parameters, as code,
 * and of a changed tool what it was at the last pin beside what it is now — the part that stayed the same once,
 * said so.
 */
function reviewTools(host: McpHost, r: Extract<McpTestResult, { ok: true }>) {
  const added = new Set(r.diff.added);
  const changed = new Set(r.diff.changed);
  const rows = r.tools.filter((x) => added.has(x.original) || changed.has(x.original));
  if (rows.length === 0) return "";
  const server = host.selected ?? "";
  const pinned = new Map((host.detail?.tools ?? []).map((x) => [x.original, x] as const));
  return html`<div class="e-mcp-review">
    <h4 class="e-mcp-sub">${t("mcp.review")}</h4>
    ${rows.map((x) => reviewTool(server, x, changed.has(x.original), pinned.get(x.original), host.detail?.classes[x.name]).key(x.original))}
  </div>`;
}

/** A value as JSON with its keys in one order: the same schema reads the same before and after */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .sort()
        .map((k) => [k, canonical(o[k])]),
    );
  }
  return v;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));

/** A description as a model reads it: every line, its breaks kept */
function descBlock(label: string, text: string) {
  return html`<div class="e-field e-mcp-part">
    <span class="e-label">${label}</span>
    <p class="e-mcp-text">${text || "–"}</p>
  </div>`;
}

/** JSON as the server gave it, as code; a long one scrolls within its block */
function jsonBlock(label: string, value: unknown) {
  return html`<glk-code class="e-mcp-part" caption="${label}" wrap max-height="320" language="json" text="${JSON.stringify(value ?? {}, null, 2)}"></glk-code>`;
}

/** One tool of the review; `before` is how the last pin has a changed tool (unknown while the pinned list loads) */
function reviewTool(server: string, x: McpToolView, isChanged: boolean, before: McpToolView | undefined, set: McpToolClass | undefined) {
  const was = isChanged ? before : undefined;
  const descSame = was !== undefined && was.description === x.description;
  const schemaSame = was !== undefined && sameJson(was.input_schema, x.input_schema);
  const hintsChanged = was !== undefined && !sameJson(was.annotations ?? {}, x.annotations ?? {});
  const titleChanged = was !== undefined && (was.title ?? "") !== (x.title ?? "");
  return html`<article class="e-mcp-tool" data-tool="${x.original}" aria-label="${`mcp.${server}.${x.name}`}">
    <div class="e-mcp-tool-head">
      <span class="e-mono e-cell-strong">mcp.${server}.${x.name}</span>
      <glk-badge size="sm" variant="${isChanged ? "warning" : "success"}">${t(isChanged ? "mcp.tool_changed" : "mcp.tool_new")}</glk-badge>
      ${classBadge(set ?? x.class)}
      ${x.description_cut || x.schema_cut ? html`<glk-badge size="sm">${t("mcp.cut")}</glk-badge>` : ""}
    </div>
    ${x.original !== x.name || x.title ? html`<span class="e-cell-sub">${[x.title, x.original !== x.name ? x.original : ""].filter(Boolean).join(" · ")}</span>` : ""}
    ${titleChanged ? html`<span class="e-hint">${t("mcp.title_was", { title: was?.title || "–" })}</span>` : ""}
    ${was && !descSame
      ? html`<div class="e-mcp-ba">${descBlock(t("mcp.desc_before"), was.description)}${descBlock(t("mcp.desc_after"), x.description)}</div>`
      : descBlock(descSame ? t("mcp.desc_same") : t("mcp.c_description"), x.description)}
    ${was && !schemaSame
      ? html`<div class="e-mcp-ba">${jsonBlock(t("mcp.schema_before"), was.input_schema)}${jsonBlock(t("mcp.schema_after"), x.input_schema)}</div>`
      : jsonBlock(schemaSame ? t("mcp.schema_same") : t("mcp.c_schema"), x.input_schema)}
    ${hintsChanged
      ? html`<div class="e-mcp-ba">${jsonBlock(t("mcp.hints_before"), was?.annotations ?? {})}${jsonBlock(t("mcp.hints_after"), x.annotations ?? {})}</div>`
      : ""}
  </article>`;
}

function toolsTable(host: McpHost) {
  const d = host.detail;
  const tools = d?.tools ?? [];
  const r = host.test?.ok ? host.test : undefined;
  return html`<section class="e-stack-sm" aria-label="${t("mcp.tools")}">
    <div class="ah-rowflex ah-between e-mcp-head">
      <h3 class="e-pane-title">${t("mcp.tools")}</h3>
      <span class="e-hint">${t("mcp.class_hint")}</span>
    </div>
    <glk-table list-below="600px">
      <table>
        <thead>
          <tr>
            <th>${t("mcp.c_tool")}</th>
            <th>${t("mcp.c_class")}</th>
            <th>${t("mcp.c_description")}</th>
          </tr>
        </thead>
        <tbody>
          ${tools.map(
            (x) => html`<tr data-key="${x.tool}">
              <td>
                <div class="e-cell">
                  <span class="e-mono">${x.tool}</span>
                  ${x.original !== x.name || x.title ? html`<span class="e-cell-sub">${[x.title, x.original !== x.name ? x.original : ""].filter(Boolean).join(" · ")}</span>` : ""}
                  ${r?.diff.changed.includes(x.original) ? html`<span><glk-badge size="sm" variant="warning">${t("mcp.row_changed")}</glk-badge></span>` : ""}
                  ${r?.diff.removed.includes(x.original) ? html`<span><glk-badge size="sm" variant="error">${t("mcp.row_gone")}</glk-badge></span>` : ""}
                </div>
              </td>
              <td>
                <div class="e-cell">
                  <span>${classBadge(x.class)}</span>
                  ${d?.classes[x.name] ? html`<span class="e-cell-sub">${t("mcp.class_set")}</span>` : ""}
                </div>
              </td>
              <td class="e-mcp-desc">
                ${x.description ? html`<ah-about text="${x.description}"></ah-about>` : html`<span class="ah-muted">–</span>`}
                ${x.description_cut || x.schema_cut ? html`<glk-badge size="sm">${t("mcp.cut")}</glk-badge>` : ""}
              </td>
            </tr>`.key(x.tool),
          )}
        </tbody>
      </table>
      <glk-empty slot="empty" title="${t("mcp.no_tools")}"></glk-empty>
    </glk-table>
  </section>`;
}

function usedBySection(host: McpHost) {
  const used = host.detail?.used_by ?? [];
  return html`<section class="e-stack-sm" aria-label="${t("mcp.used_by")}">
    <h3 class="e-pane-title">${t("mcp.used_by")}</h3>
    ${used.length > 0
      ? html`<div class="e-chips">
          ${used.map((u) => html`<glk-badge title="${u.tools.join(", ")}">${u.agent} · ${t("mcp.tools_count", { count: u.tools.length })}</glk-badge>`)}
        </div>`
      : html`<span class="e-hint">${t("mcp.used_none")}</span>`}
  </section>`;
}

function detail(host: McpHost) {
  const r = host.rows.find((x) => x.name === host.selected);
  if (!r) {
    return pane(
      null,
      html`<glk-empty title="${t("mcp.none")}" text="${t("mcp.none_text")}"
        >${icon.plug()}<glk-button slot="action" variant="primary" onclick=${(h: McpHost) => openSheet(h, null)}>${icon.plus()} ${t("mcp.new")}</glk-button>
      </glk-empty>`,
      { label: t("mcp.title") },
    );
  }
  const oauth = r.auth.type === "oauth";
  const needsLogin = oauth && r.login?.state !== "ok";
  return pane(
    html`${backToList<McpHost>(t("common.back_list"))}${tile(icon.plug(), "k3")}
      <div class="e-cell e-hook-title">
        <div class="ah-rowflex">
          <h2 class="e-pane-title">${r.name}</h2>
          ${stateBadge(r)}
        </div>
        <span class="e-cell-sub e-mono e-clip" title="${r.url}">${r.url}</span>
      </div>
      ${oauth
        ? html`<glk-button variant="${needsLogin ? "primary" : "secondary"}" size="sm auto" disabled="${host.loggingIn}" onclick=${(h: McpHost) => h.login()}
            >${icon.key()} ${needsLogin ? t("mcp.login") : t("mcp.login_again")}</glk-button
          >`
        : ""}
      <glk-button variant="${needsLogin ? "secondary" : "primary"}" size="sm auto" disabled="${host.testing.includes(r.name)}" onclick=${(h: McpHost) => h.runTest()}
        >${icon.refresh()} ${t("mcp.test")}</glk-button
      >
      ${tip(
        t("mcp.edit"),
        html`<glk-button slot="trigger" aria-label="${t("mcp.edit")}" variant="tertiary" size="sm icon" onclick=${(h: McpHost) => openSheet(h, r)}>${icon.edit()}</glk-button>`,
      )}
      ${tip(
        t("mcp.delete"),
        html`<glk-button
          slot="trigger"
          aria-label="${t("mcp.delete")}"
          variant="tertiary"
          size="sm icon"
          onclick=${(h: McpHost) => void h.askDelete()}
          >${icon.discard()}</glk-button
        >`,
      )}
      ${about(r.description)}`,
    html`<div class="e-stack">
      ${groupMove<McpHost>(host.groups, r.group, (h, g) => void h.moveTo(g))}
      ${notes(host, r)}
      <dl class="e-kv">
        <dt>${t("mcp.k_url")}</dt>
        <dd><span class="e-mono e-mono--wrap">${r.url}</span></dd>
        <dt>${t("mcp.k_auth")}</dt>
        <dd>
          ${authLabel(r.auth)}${r.auth.type === "bearer" ? html` · <span class="e-mono e-mono--wrap">${r.auth.bearer}</span>` : ""}${r.auth.type === "oauth" && r.auth.iss_optional ? ` · ${t("mcp.iss_optional_on")}` : ""}
        </dd>
        ${r.login ? loginFacts(r.login) : ""}
        <dt>${t("mcp.k_timeout")}</dt>
        <dd>${r.timeout_s} s</dd>
        <dt>${t("mcp.k_pinned")}</dt>
        <dd>${r.pinned ? t("mcp.pinned_value", { count: r.pinned.tools, when: dateTime(r.pinned.at), who: whoText(r.pinned.by) }) : t("mcp.not_pinned")}</dd>
        ${r.pinned?.server_info
          ? html`<dt>${t("mcp.k_server")}</dt>
              <dd>${r.pinned.server_info.name} ${r.pinned.server_info.version}${r.pinned.protocol_version ? html` · <span class="e-mono">MCP ${r.pinned.protocol_version}</span>` : ""}</dd>`
          : ""}
      </dl>
      <glk-toggle
        label="${t("mcp.k_enabled")}"
        checked="${r.enabled}"
        disabled="${host.saving}"
        onglk-change=${(h: McpHost, e: CustomEvent<{ checked: boolean }>) => {
          const toggle = e.currentTarget as HTMLElement & { checked: boolean };
          // The switch is the user's until the server answers: a refused change puts it back
          void h.setEnabled(e.detail.checked).then((ok) => {
            if (!ok) toggle.checked = !e.detail.checked;
          });
        }}
      ></glk-toggle>
      ${testSection(host)} ${toolsTable(host)} ${usedBySection(host)}
    </div>`,
    { label: r.name, cls: "e-pane--wrap-head" },
  );
}

/** The group of the server in the sheet: a new one's as chosen, a saved one's own; undefined: the default */
function serverGroup(host: McpHost): string | undefined {
  if (host.editing) return host.rows.find((r) => r.name === host.draft.name)?.group;
  return host.groups.length > 1 ? host.newGroup || host.groups[0]?.id : undefined;
}

function openSheet(host: McpHost, r: McpServerRow | null): void {
  host.issues = [];
  host.secret = "";
  host.newGroup = "";
  host.editing = r !== null;
  if (!r) host.draft = { ...EMPTY };
  else {
    const a = r.auth;
    host.draft = {
      name: r.name,
      url: r.url,
      description: r.description ?? "",
      auth: a.type,
      bearer: a.type === "bearer" ? a.bearer : "",
      scope: a.type === "oauth" ? (a.scope ?? "") : "",
      client_id: a.type === "oauth" ? (a.client_id ?? "") : "",
      client_secret_ref: a.type === "oauth" ? (a.client_secret_ref ?? "") : "",
      iss_optional: a.type === "oauth" && a.iss_optional === true,
      timeout: String(r.timeout_s),
    };
  }
  host.sheetOpen = true;
  void loadVaultKey(host);
}

function edit(host: McpHost, change: Partial<Draft>): void {
  host.draft = { ...host.draft, ...change };
}

function sheet(host: McpHost) {
  const d = host.draft;
  const nameBad = !host.editing && d.name !== "" && (!NAME_RE.test(d.name) || d.name.length > NAME_MAX);
  const taken = !host.editing && host.rows.some((r) => r.name === d.name);
  const asRef = refLike(d.bearer) || (host.secret === "" && d.bearer !== "");
  const entry = `\${vault:${groupVault(MCP_VAULT, serverGroup(host))}/mcp-${d.name || "<name>"}}`;
  const ready = d.name !== "" && !nameBad && !taken && d.url.trim() !== "" && (d.auth !== "bearer" || host.secret.trim() !== "" || isSecretRef(d.bearer));
  return html`<glk-sheet close-label="${t("common.close")}"
    placement="end"
    dismissible
    title="${host.editing ? t("mcp.edit") : t("mcp.new")}"
    open="${host.sheetOpen}"
    onglk-close=${(h: McpHost) => {
      h.sheetOpen = false;
      h.secret = "";
    }}
  >
    ${host.editing ? html`<span slot="subtitle">${d.name}</span>` : ""}
    <div class="e-stack">
      ${host.editing
        ? ""
        : html`<glk-input
            label="${t("mcp.f_name")}"
            placeholder="notion"
            value="${d.name}"
            maxlength="${NAME_MAX}"
            hint="${issueAt(host, "name") || (taken ? t("mcp.f_name_taken") : nameBad ? t("mcp.f_name_bad") : t("mcp.f_name_hint"))}"
            error="${Boolean(issueAt(host, "name")) || taken || nameBad}"
            onglk-input=${(h: McpHost, e: Event) => edit(h, { name: valueOf(e).trim().toLowerCase() })}
          ></glk-input>`}
      ${!host.editing && host.groups.length > 1
        ? html`<div class="e-field">
            <glk-select
              label="${t("groups.label")}"
              value="${host.newGroup || host.groups[0]?.id || ""}"
              onglk-change=${(h: McpHost, e: Event) => {
                h.newGroup = valueOf(e);
              }}
            >
              ${host.groups.map((g) => html`<option value="${g.id}">${g.name}</option>`)}
            </glk-select>
            <span class="e-hint">${t("groups.form_hint")}</span>
          </div>`
        : ""}
      <glk-input
        label="${t("mcp.f_url")}"
        placeholder="https://mcp.example.com/mcp"
        value="${d.url}"
        hint="${issueAt(host, "url") || t("mcp.f_url_hint")}"
        error="${Boolean(issueAt(host, "url"))}"
        onglk-input=${(h: McpHost, e: Event) => edit(h, { url: valueOf(e).trim() })}
      ></glk-input>
      <glk-input
        label="${t("mcp.f_description")}"
        value="${d.description}"
        hint="${issueAt(host, "description")}"
        error="${Boolean(issueAt(host, "description"))}"
        onglk-input=${(h: McpHost, e: Event) => edit(h, { description: valueOf(e) })}
      ></glk-input>
      <div class="e-field">
        <span class="e-label">${t("mcp.f_auth")}</span>
        <glk-segmented
          full
          size="sm"
          overflow="scroll"
          label="${t("mcp.f_auth")}"
          value="${d.auth}"
          options="${JSON.stringify([
            { value: "none", label: t("mcp.auth_none") },
            { value: "bearer", label: t("mcp.auth_bearer") },
            { value: "oauth", label: t("mcp.auth_oauth") },
          ])}"
          onglk-change=${(h: McpHost, e: CustomEvent<{ value: McpAuthDoc["type"] }>) => edit(h, { auth: e.detail.value })}
        ></glk-segmented>
      </div>
      ${d.auth === "bearer"
        ? html`<glk-input
            label="${t("mcp.f_bearer")}"
            type="${asRef ? "text" : "password"}"
            reveal
            reveal-label="${t("vault.show_input")}"
            autocomplete="new-password"
            value="${asRef ? d.bearer : host.secret}"
            hint="${issueAt(host, "bearer") || (host.secret && !asRef ? keyIssue(host.vaultKey) || valueIssue(host.secret.trim(), "static_bearer" as CredentialType) : "") || t("mcp.f_bearer_hint")}"
            error="${Boolean(issueAt(host, "bearer"))}"
            onglk-input=${(h: McpHost, e: Event) => {
              const v = valueOf(e);
              if (refLike(v)) {
                h.secret = "";
                edit(h, { bearer: v.trim() });
              } else {
                h.secret = v;
                edit(h, { bearer: "" });
              }
            }}
          ></glk-input>`
        : ""}
      ${d.auth === "oauth"
        ? html`<glk-status tone="info" size="sm">${t("mcp.f_oauth_hint", { entry })}</glk-status>
            <glk-input
              label="${t("mcp.f_scope")}"
              value="${d.scope}"
              hint="${issueAt(host, "scope") || t("mcp.f_scope_hint")}"
              error="${Boolean(issueAt(host, "scope"))}"
              onglk-input=${(h: McpHost, e: Event) => edit(h, { scope: valueOf(e) })}
            ></glk-input>
            <div class="e-grid2">
              <glk-input
                label="${t("mcp.f_client_id")}"
                value="${d.client_id}"
                hint="${issueAt(host, "client_id") || t("mcp.f_client_id_hint")}"
                error="${Boolean(issueAt(host, "client_id"))}"
                onglk-input=${(h: McpHost, e: Event) => edit(h, { client_id: valueOf(e).trim() })}
              ></glk-input>
              <glk-input
                label="${t("mcp.f_client_secret")}"
                placeholder="\${vault:anbindungen/…}"
                value="${d.client_secret_ref}"
                hint="${issueAt(host, "client_secret_ref") || t("mcp.f_client_secret_hint")}"
                error="${Boolean(issueAt(host, "client_secret_ref"))}"
                onglk-input=${(h: McpHost, e: Event) => edit(h, { client_secret_ref: valueOf(e).trim() })}
              ></glk-input>
            </div>
            <div class="e-field">
              <glk-checkbox
                label="${t("mcp.f_iss_optional")}"
                checked="${d.iss_optional}"
                onglk-change=${(h: McpHost, e: CustomEvent<{ checked: boolean }>) => edit(h, { iss_optional: e.detail.checked })}
              ></glk-checkbox>
              <span class="e-hint">${t("mcp.f_iss_optional_hint")}</span>
            </div>`
        : ""}
      <glk-input
        label="${t("mcp.f_timeout")}"
        type="number"
        inputmode="numeric"
        placeholder="60"
        value="${d.timeout}"
        hint="${issueAt(host, "timeout") || t("mcp.f_timeout_hint")}"
        error="${Boolean(issueAt(host, "timeout"))}"
        onglk-input=${(h: McpHost, e: Event) => edit(h, { timeout: valueOf(e).trim() })}
      ></glk-input>
      ${host.issues
        .filter((i) => !["name", "url", "description", "bearer", "scope", "client_id", "client_secret_ref", "timeout"].some((f) => i.path === f || i.path.startsWith(`${f}.`)))
        .map((i) => html`<glk-status tone="error" size="sm" role="alert">${i.path ? `${i.path}: ` : ""}${i.message}</glk-status>`)}
    </div>
    <glk-button slot="actions" variant="primary" disabled="${!ready || host.saving}" onclick=${(h: McpHost) => h.save()}
      >${host.editing ? html`${icon.save()} ${t("mcp.save")}` : html`${icon.plus()} ${t("mcp.create")}`}</glk-button
    >
  </glk-sheet>`;
}

export const ConnMcp = define<McpHost>({
  tag: "ah-conn-mcp",
  paged: { value: false, observe: pageFocus },
  locale: "",
  rows: {
    value: [] as McpServerRow[],
    connect: (host) => {
      const h = host as McpHost;
      void loadRows(h);
      // A login in another tab: asked about until it is done or its link expired
      timers.set(
        host,
        setInterval(() => void checkLogin(h), LOGIN_POLL_MS),
      );
      // Back in this window: a login started here is asked about; else the servers are read again, so a sign-in
      // finished or failed elsewhere (a link opened late, another tab) shows
      const onFocus = (): void => void (h.waiting ? checkLogin(h) : loadRows(h));
      window.addEventListener("focus", onFocus);
      return () => {
        clearInterval(timers.get(host));
        timers.delete(host);
        window.removeEventListener("focus", onFocus);
      };
    },
  },
  selected: "",
  detail: undefined,
  test: undefined,
  testing: { value: [] as string[] },
  pinning: false,
  loggingIn: false,
  waiting: undefined,
  loginLink: "",
  sheetOpen: false,
  groups: { value: [] as GroupRow[] },
  listGroup: "",
  newGroup: "",
  editing: false,
  draft: { value: { ...EMPTY } as Draft },
  secret: "",
  issues: { value: [] as Issue[] },
  saving: false,
  vaultKey: undefined,
  deleting: undefined,
  moveTo: (host) => async (group: string) => {
    const name = host.selected;
    if (!name) return;
    try {
      await api.moveToGroup(group, "mcp_server", name);
      toast(t("groups.moved", { name, group: host.groups.find((g) => g.id === group)?.name ?? group }), "success");
    } catch (err) {
      toast(message(err), "error");
    }
    await loadRows(host);
  },
  pick: (host) => async (name: string) => {
    if (host.selected !== name) {
      host.test = undefined;
      host.detail = undefined;
    }
    host.selected = name;
    await loadDetail(host);
  },
  runTest: (host) => async () => {
    const name = host.selected;
    if (!name || host.testing.includes(name)) return;
    host.testing = [...host.testing, name];
    try {
      const res = await api.testMcpServer(name);
      if (host.selected === name) host.test = res;
      if (!res.ok) toast(t("mcp.test_failed_toast", { error: res.error }), "error");
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.testing = host.testing.filter((n) => n !== name);
    }
  },
  pin: (host) => async () => {
    const name = host.selected;
    const tested = host.test;
    if (!name || !tested?.ok || host.pinning) return;
    host.pinning = true;
    try {
      const res = await api.pinMcpServer(name, tested.live_hash);
      toast(t("mcp.pinned_toast", { count: res.pinned }), "success");
      if (res.affected.length > 0) {
        toast(t("mcp.pinned_affected", { list: res.affected.map((a) => `${a.agent} (${a.tools.join(", ")})`).join("; ") }), "warning");
      }
      // What was pinned is the list now: a test shows only what changes after this
      host.test = undefined;
      await loadRows(host);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        toast(t("mcp.pin_changed"), "warning");
        host.pinning = false;
        await host.runTest();
        return;
      }
      toast(message(err), "error");
    } finally {
      host.pinning = false;
    }
  },
  login: (host) => async () => {
    const r = host.rows.find((x) => x.name === host.selected);
    if (!r || host.loggingIn) return;
    host.loggingIn = true;
    host.loginLink = "";
    // A tab of its own, opened within the click (a browser blocks one opened after an answer), without a way back
    // to this page; it goes to the link once the server has made it
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    try {
      const res = await api.loginMcpServer(r.name);
      // The outcome the server has before this sign-in, read now (the list may be older): a new one ends the wait
      const now = await api.mcpServer(r.name).then((d) => d.server, () => r);
      // The link works 15 minutes, and opened in its last one another 15
      const until = (Date.parse(res.expires_at) || Date.now() + LOGIN_LINK_MS) + LOGIN_LINK_MS;
      host.waiting = { server: r.name, before: now.login?.logged_in_at ?? "", last: now.last_login?.at ?? "", until };
      if (tab && !tab.closed) {
        tab.location.href = res.link;
        toast(t("mcp.login_opened"), "success", 6000);
      } else host.loginLink = res.link;
    } catch (err) {
      tab?.close();
      toast(message(err), "error");
    } finally {
      host.loggingIn = false;
    }
  },
  save: (host) => async () => {
    if (host.saving) return;
    const d = host.draft;
    host.saving = true;
    try {
      const typed = host.secret.trim();
      if (d.auth === "bearer" && typed) {
        const why = keyIssue(host.vaultKey) || valueIssue(typed, "static_bearer");
        if (why) {
          host.issues = [{ code: "custom", path: "bearer", message: why }];
          return;
        }
      }
      // A key typed into the form goes into the vault: the server is saved with the reference first, the value
      // follows, so a server the core refuses leaves nothing in the vault (as a provider's key)
      // The vault of the server's group
      const group = serverGroup(host);
      const vault = groupVault(MCP_VAULT, group);
      const entry = d.auth === "bearer" && typed ? await secretEntry(vault, d.name, "schluessel", `mcp_server:${d.name}`, group) : "";
      const bearer = entry ? `\${vault:${vault}/${entry}}` : d.bearer;
      const timeout = d.timeout === "" ? undefined : Number(d.timeout);
      const body: McpServerInput = {
        description: d.description.trim(),
        url: d.url,
        auth: d.auth,
        ...(d.auth === "bearer" ? { bearer } : {}),
        ...(d.auth === "oauth" ? { scope: d.scope.trim(), client_id: d.client_id, client_secret_ref: d.client_secret_ref, iss_optional: d.iss_optional } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
      };
      let done = "";
      if (host.editing) {
        const rev = host.rows.find((r) => r.name === d.name)?.rev;
        await api.updateMcpServer(d.name, { ...body, ...(rev ? { expected_rev: rev } : {}) });
        done = t("mcp.saved", { name: d.name });
      } else {
        if (!body.description) delete body.description;
        await api.createMcpServer({ ...body, name: d.name, url: d.url, ...(group ? { group } : {}) });
        done = t("mcp.created", { name: d.name });
      }
      if (entry) {
        try {
          await api.setCredential(vault, entry, "static_bearer", typed);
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
  setEnabled: (host) => async (on: boolean) => {
    const r = host.rows.find((x) => x.name === host.selected);
    if (!r || r.enabled === on) return true;
    let ok = true;
    try {
      await api.updateMcpServer(r.name, { enabled: on, expected_rev: r.rev });
      toast(t(on ? "mcp.switched_on" : "mcp.switched_off", { name: r.name }), "success");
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
    // The server says what the delete takes now, not the list's "used by" from when it loaded, and the dialog
    // confirms the preview it shows: the agents whose tools name its tools, the login it archives
    try {
      const res = await api.deleteMcpServer(name);
      if ("confirm_token" in res) {
        host.deleting = { name, token: res.confirm_token, used_by: res.preview.used_by ?? [], ...(res.preview.archives_entry ? { archives_entry: res.preview.archives_entry } : {}) };
      }
    } catch (err) {
      toast(message(err), "error");
    }
  },
  discard: (host) => async () => {
    const del = host.deleting;
    if (!del) return;
    host.deleting = undefined;
    try {
      await api.deleteMcpServer(del.name, del.token);
      toast(t("mcp.deleted", { name: del.name }), "success");
      // On a phone back to the list: the server whose page it was is gone
      host.paged = false;
      await loadRows(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  render: (host) => html`<div class="e-panes e-panes--two" data-locale="${host.locale}" data-page="${phonePage(host, host.rows.length)}" onclick=${openOnPhone}>
    ${pane(
      html`<h2 class="e-pane-title">${t("mcp.list_title")}</h2>
        <span class="e-grow"></span>
        ${tip(t("mcp.new"), html`<glk-button slot="trigger" aria-label="${t("mcp.new")}" variant="tertiary" size="sm icon" onclick=${(h: McpHost) => openSheet(h, null)}>${icon.plus()}</glk-button>`)}`,
      html`${groupChips<McpHost>(host.groups, host.rows, host.listGroup, (h, g) => {
          h.listGroup = g;
        })}<glk-list bare>
        ${host.rows.filter(inGroup(host.listGroup)).map(
          (r) => html`<glk-list-item
            interactive
            selected="${host.selected === r.name}"
            title="${r.name}"
            subtitle="${`${host.groups.length > 1 ? `${host.groups.find((g) => g.id === (r.group ?? "default"))?.name ?? r.group ?? ""} · ` : ""}${hostOf(r.url)} · ${authLabel(r.auth)} · ${r.pinned ? t("mcp.tools_count", { count: r.pinned.tools }) : t("mcp.st_unpinned")}`}"
            onclick=${(h: McpHost) => h.pick(r.name)}
            >${tile(icon.plug(), "k3", "leading")}${stateDot(r)}</glk-list-item
          >`.key(r.name),
        )}
      </glk-list>`,
      { list: true, label: t("mcp.title") },
    )}
    ${detail(host)} ${sheet(host)}
    <glk-modal close-label="${t("common.close")}"
      open="${Boolean(host.deleting)}"
      title="${t("mcp.delete_title", { name: host.deleting?.name ?? "" })}"
      onglk-close=${(h: McpHost) => {
        h.deleting = undefined;
      }}
    >
      <p>${t("mcp.delete_text")}</p>
      ${host.deleting?.used_by.length
        ? html`<p>${t("mcp.delete_used", { list: host.deleting.used_by.map((u) => `${u.agent} (${u.tools.join(", ")})`).join(", ") })}</p>`
        : ""}
      ${host.deleting?.archives_entry ? html`<p>${t("mcp.delete_login", { entry: host.deleting.archives_entry })}</p>` : ""}
      <div slot="actions">
        <button
          class="glass-modal__action"
          type="button"
          onclick=${(h: McpHost) => {
            h.deleting = undefined;
          }}
        >
          ${t("common.cancel")}
        </button>
        <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${(h: McpHost) => void h.discard()}>${t("mcp.delete")}</button>
      </div>
    </glk-modal>
  </div>`,
});
