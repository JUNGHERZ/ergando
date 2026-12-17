// The vault: the vaults in a list, the one
// picked beside it with its entries in a table — name, kind, when set, by
// whom, where used — and "Set value" for each. A value is typed once and never
// shown again: no operation gives one back. Archiving deletes a value and
// keeps the entry. Writing takes the start token; the server says so to
// anyone else. A missing or wrong master key is said above the table.
//
// An entry of kind environment_variable is a key for scripts in a
// sandbox: the sandbox of an agent that binds the vault sees its variable with
// a placeholder, and the egress proxy puts the value in for the entry's hosts
// only. The table names the variable and the hosts; the sheet checks the name,
// the hosts and the value as the server does, before it says so.

import { define, html } from "hybrids";
import { about, backToList, groupChips, groupMove, inGroup, openOnPhone, pageFocus, pane, phonePage, tile } from "./panes.js";
import { icon } from "./icons.js";
import { narrowTip, tip, tipFor } from "./tip.js";
import { toast } from "./toast.js";
import { dateTime, t } from "./i18n/index.js";
import { whoText } from "./versions.js";
import { api, ApiError, isSecretRef, vaultRefOf, type CredentialRow, type CredentialType, type EnvFields, type GroupRow, type InjectionLocation, type MasterKeyState, type VaultRow } from "./api.js";
import { ENV_HOSTS_MAX, ENV_VALUE_MIN, envValueProblem, secretNameProblem } from "./egress-rules.js";
import { hostsProblem, patternList } from "./egress-words.js";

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
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A new environment_variable before anything is typed: the value goes into headers only, as the server's default */
const NEW_ENV: EnvFields = { secret_name: "", allowed_hosts: [], injection_location: { header: true, body: false } };

/** Why no value can go into the vault now ("" when one can): no master key, or one that does not fit the values there */
export function keyIssue(key: MasterKeyState | undefined): string {
  if (!key) return "";
  if (key.configured === false) return t("vault.field_no_key");
  if (key.state === "wrong") return t("vault.field_wrong_key");
  return "";
}

/** Why a value cannot go into the vault as typed ("" when it can): what the server refuses as well */
export function valueIssue(value: string, type: CredentialType): string {
  if (value === "") return "";
  if (/[\u0000-\u001f\u007f]/.test(value)) return t("vault.value_control");
  if (type === "static_bearer" && !/^[\x21-\x7e]+$/.test(value)) return t("vault.value_bearer");
  if (type === "environment_variable") {
    const problem = envValueProblem(value);
    if (problem === "chars") return t("vault.value_env_chars");
    if (problem === "short") return t("vault.value_env_short", { min: ENV_VALUE_MIN });
  }
  return "";
}

/** Where the proxy puts an entry's value in, in words */
function whereText(at: InjectionLocation | undefined): string {
  const where = at ?? { header: true, body: false };
  return where.header && where.body ? t("vault.env_where_both") : where.body ? t("vault.env_where_body") : t("vault.env_where_header");
}

/** Where an entry is used, in words */
export function usedIn(used: readonly string[]): string {
  if (used.length === 0) return t("vault.unused");
  return used
    .map((u) => {
      const [kind, name = ""] = u.split(":");
      if (kind === "agent") return t("vault.used_agent", { name });
      if (kind === "mcp_server") return t("vault.used_mcp_server", { name });
      if (kind === "library") return t("vault.used_library", { name });
      if (kind === "runner") return t("vault.used_runner", { name });
      return kind === "source" ? t("vault.used_source", { name }) : kind === "provider" ? t("vault.used_provider", { name }) : u;
    })
    .join(", ");
}

export interface SetTarget {
  vault: string;
  name: string;
  type: CredentialType;
  /** A new entry: its name is still to be typed */
  fresh?: boolean;
  /** An entry named already that has no value yet (an assistant's card): nothing is replaced */
  unset?: boolean;
  /** The group a vault not there yet is made in (an assistant's card for a thing of a group) */
  group?: string;
  /** environment_variable: the variable, its hosts and where the value goes in; the entry's placeholder */
  env?: EnvFields;
  placeholder?: string;
}

interface VaultHost extends HTMLElement {
  /** Opened from the list on a phone: the opened thing is the page */
  paged: boolean;
  locale: string;
  /** Why the vaults could not be read (shown instead of an empty vault) */
  loadError: string;
  key?: MasterKeyState;
  vaults: VaultRow[];
  selected: string;
  entries: CredentialRow[];
  /** The sheet for a new vault */
  vaultOpen: boolean;
  vaultName: string;
  vaultDescription: string;
  /** The groups the token reaches, and the one a new vault goes into */
  groups: GroupRow[];
  vaultGroup: string;
  /** The group the list shows ("" every group) */
  listGroup: string;
  /** The sheet to set a value (of an entry, or a new one) */
  target?: SetTarget;
  value: string;
  entryName: string;
  saving: boolean;
  archiving?: { vault: string; name?: string };
  pick(name: string): Promise<void>;
  /** Moves the chosen vault into another group (groups.move) */
  moveTo(group: string): Promise<void>;
  createVault(): Promise<void>;
  setValue(): Promise<void>;
  archive(): Promise<void>;
}

async function loadVaults(host: VaultHost): Promise<void> {
  try {
    const [res, groups] = await Promise.all([api.vaults(), api.groups().catch(() => ({ groups: [] as GroupRow[] }))]);
    host.groups = groups.groups;
    host.loadError = "";
    host.key = res.master_key;
    host.vaults = res.vaults;
    host.dispatchEvent(new CustomEvent("place-count", { detail: res.vaults.filter((v) => !v.archived_at).length }));
    if (!res.vaults.some((v) => v.name === host.selected)) host.selected = res.vaults.find((v) => !v.archived_at)?.name ?? res.vaults[0]?.name ?? "";
    await loadEntries(host);
  } catch (err) {
    host.loadError = message(err);
    toast(message(err), "error");
  }
}

async function loadEntries(host: VaultHost): Promise<void> {
  const vault = host.selected;
  if (!vault) {
    host.entries = [];
    return;
  }
  try {
    const rows = (await api.credentials(vault)).credentials;
    if (host.selected === vault) host.entries = rows;
  } catch (err) {
    toast(message(err), "error");
  }
}

/** The master key as the vault sees it: nothing to say, or why values cannot be set or opened */
function keyStatus(host: VaultHost) {
  const k = host.key;
  if (!k) return "";
  // Every key values are sealed under, with how many (0.5.4), else the one most are
  const keys = k.foreign_keys?.length ? k.foreign_keys.map((f) => `${f.key} (${f.entries})`).join(", ") : (k.sealed_with ?? "?");
  if (k.state === "wrong") return html`<glk-status tone="error"><b>${t("vault.key_wrong_title")}</b> ${t("vault.key_wrong", { key: keys })} ${t("vault.key_rekey")}</glk-status>`;
  if (k.state === "missing") return html`<glk-status tone="error"><b>${t("vault.key_missing_title")}</b> ${t("vault.key_missing")}</glk-status>`;
  if (k.configured === false) return html`<glk-status tone="warning">${t("vault.key_none")}</glk-status>`;
  return "";
}

function kindBadge(type: CredentialRow["type"]) {
  return html`<glk-badge><span class="e-mono">${type}</span></glk-badge>`;
}

/** The kind, and of an environment_variable its variable, its hosts and where the value goes in (never the value):
 * one block, which a card on a phone puts at the end as every value */
function kindCell(c: CredentialRow) {
  if (c.type === "mcp_oauth") return oauthCell(c);
  if (c.type !== "environment_variable") return kindBadge(c.type);
  return html`<div class="e-cell e-kind-cell">
    ${kindBadge(c.type)}<span class="e-cell-sub e-mono e-mono--wrap">${c.secret_name ?? ""}</span
    ><span class="e-cell-sub">${(c.allowed_hosts ?? []).join(", ")}</span><span class="e-cell-sub">${whereText(c.injection_location)}</span>
  </div>`;
}

/**
 * An mcp_oauth entry: the login at an external MCP server, which Ergando writes itself. It takes no
 * value here; the row says why in words, and how its login stands — signed in until when, a sign-in needed, a
 * renewal failed — instead of a dead "Set value" with only a tooltip a screen reader does not reach
 */
function oauthCell(c: CredentialRow) {
  const o = c.oauth;
  const state = o?.state ?? "needs_login";
  const variant = state === "ok" ? "success" : state === "needs_login" ? "warning" : "error";
  const label = t(state === "ok" ? "mcp.st_signed_in" : state === "needs_login" ? "mcp.st_needs_login" : state === "wrong_key" ? "mcp.st_wrong_key" : "mcp.st_refresh_failed");
  const more = state === "ok" && o?.expires_at ? t("vault.oauth_until", { when: dateTime(o.expires_at) }) : state === "refresh_failed" && o?.error ? o.error : "";
  return html`<div class="e-cell e-kind-cell">
    ${kindBadge(c.type)}
    <span class="e-cell-sub e-oauth-state"><glk-badge size="sm" variant="${variant}">${label}</glk-badge>${more ? html` <span>${more}</span>` : ""}</span>
    <span class="e-cell-sub">${t("vault.oauth_only")}</span>
  </div>`;
}

/** What "Set value" starts from: the entry keeps its kind, an environment_variable its variable and hosts */
function targetOf(c: CredentialRow): SetTarget {
  if (c.type === "environment_variable") {
    return {
      vault: c.vault,
      name: c.name,
      type: "environment_variable",
      env: { secret_name: c.secret_name ?? "", allowed_hosts: c.allowed_hosts ?? [], injection_location: c.injection_location ?? NEW_ENV.injection_location },
      ...(c.placeholder ? { placeholder: c.placeholder } : {}),
    };
  }
  return { vault: c.vault, name: c.name, type: c.type === "static_bearer" ? "static_bearer" : "secret" };
}

function entryRow(host: VaultHost, c: CredentialRow) {
  const archived = Boolean(c.archived_at);
  return html`<tr data-key="${c.name}">
    <td><span class="${`e-mono e-wrap-name ${archived ? "ah-muted" : "e-cell-strong"}`}">${c.name}</span></td>
    <td>${archived ? html`<glk-badge>${t("vault.archived")}</glk-badge>` : kindCell(c)}</td>
    <td class="ah-muted">${c.set && c.set_at && !archived ? dateTime(c.set_at) : "–"}${c.wrong_key ? html` <glk-badge variant="error">${t("vault.wrong_key_badge")}</glk-badge>` : ""}</td>
    <td class="ah-muted">${archived ? `${dateTime(c.archived_at)} · ${whoText(c.archived_by)}` : whoText(c.set_by) || "–"}</td>
    <td>${usedIn(c.used_in)}</td>
    <td class="glass-table__actions">
      ${archived
        ? html`<span class="e-hint">${t("vault.value_gone")}</span>`
        : html`<div class="e-row-actions">${c.type === "mcp_oauth"
              ? // Its login writes it (the kind cell says so): no button that does nothing
                ""
              : narrowTip(
                  t("vault.set_value_of", { name: c.name }),
                  html`<glk-button
                    slot="trigger"
                    variant="tertiary"
                    size="sm auto"
                    aria-label="${t("vault.set_value_of", { name: c.name })}"
                    disabled="${Boolean(keyIssue(host.key))}"
                    onclick=${(h: VaultHost) => {
                      h.target = targetOf(c);
                      h.value = "";
                    }}
                    >${icon.key()}<span class="e-wide-only">${t("vault.set_value")}</span></glk-button
                  >`,
                  "top",
                )}
            ${tip(
              t("vault.archive_entry", { name: c.name }),
              html`<glk-button
                slot="trigger" aria-label="${t("vault.archive_entry", { name: c.name })}"
                variant="tertiary"
                size="sm icon"
                onclick=${(h: VaultHost) => {
                  h.archiving = { vault: c.vault, name: c.name };
                }}
                >${icon.discard()}</glk-button
              >`,
              "top",
            )}</div>`}
    </td>
  </tr>`.key(c.name);
}

function detail(host: VaultHost) {
  const vault = host.vaults.find((v) => v.name === host.selected);
  if (!vault && host.loadError) return pane(null, html`<glk-status tone="error">${t("vault.load_failed", { error: host.loadError })}</glk-status>`, { label: t("vault.title") });
  if (!vault) {
    return pane(
      null,
      html`<div class="e-stack">
        ${keyStatus(host)}
        <glk-empty title="${t("vault.none")}" text="${t("vault.none_text")}"
          >${icon.lock()}<glk-button slot="action" variant="primary" onclick=${(h: VaultHost) => openVault(h)}>${icon.plus()} ${t("vault.new")}</glk-button>
        </glk-empty>
      </div>`,
      { label: t("vault.title") },
    );
  }
  const archived = Boolean(vault.archived_at);
  const users = [...new Set(host.entries.flatMap((c) => c.used_in))];
  // Who uses it under its name ("used in …"); its description below the first row, two lines until
  // "Show more", as a skill bundle's
  return pane(
    html`${backToList<VaultHost>(t("common.back_list"))}${tile(icon.lock(), "k3")}
      <div class="e-cell e-hook-title">
        <div class="ah-rowflex">
          <h2 class="e-pane-title">${vault.name}</h2>
          ${archived ? html`<glk-badge>${t("vault.archived")}</glk-badge>` : ""}
        </div>
        <span class="e-cell-sub">${users.length ? t("vault.used_by", { list: usedIn(users) }) : t("vault.unused_vault")}</span>
      </div>
      ${archived
        ? ""
        : html`<glk-button
              variant="secondary"
              size="sm auto"
              disabled="${Boolean(keyIssue(host.key))}"
              onclick=${(h: VaultHost) => {
                h.target = { vault: vault.name, name: "", type: "secret", fresh: true };
                h.value = "";
                h.entryName = "";
              }}
              >${icon.plus()} ${t("vault.entry")}</glk-button
            >
            <glk-menu
              placement="end"
              onglk-select=${(h: VaultHost, e: CustomEvent<{ value: string }>) => {
                if (e.detail.value === "archive") h.archiving = { vault: vault.name };
              }}
            >
              <glk-button slot="trigger" id="vault-more" aria-label="${t("vault.more", { name: vault.name })}" variant="tertiary" size="sm icon">${icon.dots()}</glk-button>
              <glk-menu-item value="archive" variant="danger">${icon.discard("icon")}${t("vault.archive")} …</glk-menu-item>
            </glk-menu>
            ${tipFor("vault-more", t("vault.more", { name: vault.name }))}`}
      ${about(vault.description)}`,
    html`<div class="e-stack">
      ${archived ? "" : groupMove<VaultHost>(host.groups, vault.group, (h, g) => void h.moveTo(g))}
      ${keyStatus(host)}
      <glk-status tone="info">${t("vault.never_shown")}</glk-status>
      <glk-table list-below="760px">
        <table>
          <thead>
            <tr>
              <th>${t("vault.c_name")}</th>
              <th>${t("vault.c_kind")}</th>
              <th>${t("vault.c_set")}</th>
              <th>${t("vault.c_changed")}</th>
              <th>${t("vault.c_used")}</th>
              <th class="glass-table__actions" aria-label="${t("vault.c_actions")}"></th>
            </tr>
          </thead>
          <tbody>
            ${host.entries.map((c) => entryRow(host, c))}
          </tbody>
        </table>
        <glk-empty slot="empty" title="${t("vault.no_entries")}"></glk-empty>
      </glk-table>
      <span class="e-hint">${t("vault.ref_note_a")} <span class="e-mono">${"${vault:"}${vault.name}/&lt;…&gt;}</span>. ${t("vault.ref_note_b")}</span>
    </div>`,
    { label: vault.name, cls: "e-pane--wrap-head" },
  );
}

function openVault(host: VaultHost): void {
  host.vaultOpen = true;
  host.vaultName = "";
  host.vaultDescription = "";
  host.vaultGroup = "";
}

function vaultSheet(host: VaultHost) {
  const bad = host.vaultName !== "" && !NAME_RE.test(host.vaultName);
  return html`<glk-sheet close-label="${t("common.close")}"
    placement="end"
    dismissible
    title="${t("vault.new")}"
    open="${host.vaultOpen}"
    onglk-close=${(h: VaultHost) => {
      h.vaultOpen = false;
    }}
  >
    <div class="e-stack">
      <glk-input
        label="${t("vault.name")}"
        placeholder="${t("vault.name_ph")}"
        value="${host.vaultName}"
        hint="${bad ? t("vault.name_rule") : t("vault.name_hint")}"
        error="${bad}"
        onglk-input=${(h: VaultHost, e: Event) => {
          h.vaultName = valueOf(e).trim();
        }}
      ></glk-input>
      <glk-input
        label="${t("vault.description")}"
        value="${host.vaultDescription}"
        onglk-input=${(h: VaultHost, e: Event) => {
          h.vaultDescription = valueOf(e);
        }}
      ></glk-input>
      ${host.groups.length > 1
        ? html`<div class="e-field">
            <glk-select
              label="${t("groups.label")}"
              value="${host.vaultGroup || host.groups[0]?.id || ""}"
              onglk-change=${(h: VaultHost, e: Event) => {
                h.vaultGroup = valueOf(e);
              }}
            >
              ${host.groups.map((g) => html`<option value="${g.id}">${g.name}</option>`)}
            </glk-select>
            <span class="e-hint">${t("groups.form_hint")}</span>
          </div>`
        : ""}
    </div>
    <glk-button slot="actions" variant="primary" disabled="${!host.vaultName || bad || host.saving}" onclick=${(h: VaultHost) => h.createVault()}
      >${icon.plus()} ${t("vault.create")}</glk-button
    >
  </glk-sheet>`;
}

/** What a vault reference or one being typed looks like: `${env:` or `${vault:`, or the start of one */
function refLike(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const v = raw.trim();
  return ["${env:", "${vault:"].some((p) => v.startsWith(p) || (v.length > 0 && p.startsWith(v) && v.startsWith("${")));
}

/** What the vault says of an entry a form names: set when, without a value, archived, sealed under another key */
function entryState(row: CredentialRow | undefined, known: boolean): string {
  if (!known) return t("vault.in_vault_unknown");
  if (!row) return t("vault.in_vault_unset");
  if (row.archived_at) return t("vault.in_vault_archived");
  if (row.wrong_key) return t("vault.in_vault_wrong_key");
  if (!row.set || !row.set_at) return t("vault.in_vault_unset");
  return t("vault.in_vault", { when: dateTime(row.set_at) });
}

/**
 * A secret field of a form: a reference
 * to the vault shows as such with a lock, what the vault says of it below it,
 * and "Set again"; anything typed is a value for the vault, kept apart from the
 * document until saving puts it in the vault and the reference in the
 * document. An ${env:…} reference stays a reference. Without a master key a
 * value cannot go into the vault: the field says so.
 */
export function secretField<H extends HTMLElement>(opts: {
  label: string;
  /** The field's value in the document */
  value: unknown;
  /** What was typed and waits for saving */
  typed: string;
  /** The entries of the vault, or null when they could not be read */
  entries: readonly CredentialRow[] | null;
  hint: string;
  error: string;
  /** Why no value can go into the vault now ("" when one can), see keyIssue */
  keyIssue: string;
  /** The kind of a new entry, when the field names one the vault does not have yet */
  defaultType: CredentialType;
  onTyped: (h: H, v: string) => void;
  onRef: (h: H, v: string) => void;
  onSetAgain: (h: H, target: SetTarget) => void;
}) {
  const ref = vaultRefOf(opts.value);
  if (ref) {
    const row = opts.entries?.find((c) => c.vault === ref.vault && c.name === ref.name);
    // A source or connection uses only secret and static_bearer: another kind (a key for scripts in a sandbox) it
    // cannot use, and setting it here would make it a secret and take the sandbox its key; the field
    // offers an entry of its own instead, under a free name beside it when it saves
    const usable = !row || row.type === "secret" || row.type === "static_bearer";
    // The reference in the field with a lock, what the vault says of it below: beside another field the field is too
    // narrow for the reference and GlassKit's reason together
    return html`<div class="glass-input-group">
      <label class="glass-label">${opts.label}</label>
      <div class="glass-input-wrap glass-input-wrap--suffix">
        <input class="glass-input e-mono" type="text" value="${String(opts.value)}" readonly aria-label="${opts.label}" title="${String(opts.value)}" />
        <span class="glass-input-wrap__suffix">${icon.lock()}</span>
      </div>
      <span class="${opts.error || !usable ? "glass-hint glass-hint--error" : "glass-hint"}"
        >${opts.error || (usable ? entryState(row, opts.entries !== null) : t("vault.field_kind_unusable", { kind: row.type }))}</span
      >
      <div class="ah-rowflex">
        ${usable
          ? html`<glk-button
              variant="tertiary"
              size="sm auto"
              disabled="${Boolean(opts.keyIssue)}"
              title="${opts.keyIssue}"
              onclick=${(h: H) =>
                opts.onSetAgain(h, {
                  vault: ref.vault,
                  name: ref.name,
                  // An entry keeps its kind; one the vault does not have yet gets the field's
                  type: row ? (row.type === "static_bearer" ? "static_bearer" : "secret") : opts.defaultType,
                })}
              >${icon.key()} ${t("vault.set_again")}</glk-button
            >`
          : html`<glk-button variant="tertiary" size="sm auto" onclick=${(h: H) => opts.onTyped(h, "")}
              >${icon.key()} ${t("vault.own_entry")}</glk-button
            >`}
      </div>
    </div>`;
  }
  // A reference (also one being typed) shows as text; a value as a password
  const asRef = refLike(opts.value);
  return html`<glk-input
    label="${opts.label}"
    type="${asRef ? "text" : "password"}"
    reveal
    reveal-label="${t("vault.show_input")}"
    autocomplete="new-password"
    value="${asRef ? String(opts.value) : opts.typed}"
    hint="${opts.error || (opts.keyIssue && !asRef ? opts.keyIssue : opts.hint)}"
    error="${Boolean(opts.error)}"
    onglk-input=${(h: H, e: Event) => {
      const v = valueOf(e);
      // A reference stays a reference (in the document, trimmed); anything else is a value for the vault, kept apart
      if (refLike(v)) opts.onRef(h, v.trim());
      else opts.onTyped(h, v);
    }}
  ></glk-input>`;
}

/** Whether a value in a document is a reference the server takes (a field must not be saved with anything else) */
export function validRef(value: unknown): boolean {
  return value === undefined || value === "" || isSecretRef(value);
}

/**
 * The vault entry a value typed into a form goes to (the vault is created when
 * it is not there): the thing's own entry, named after it. One that anything
 * else uses, or that stands unused (left from a deleted source, set over the
 * API), is never taken over: the value gets a free name beside it; nor is one
 * of a kind the form does not set (a key for scripts in a sandbox), which the
 * form's kind would replace. The form saves its document with
 * the reference first and sets the value after, so a document the server
 * refuses leaves nothing in the vault.
 */
export async function secretEntry(vault: string, thing: string, suffix: string, owner: string, group?: string): Promise<string> {
  await api.createVault(vault, undefined, group).catch((err: unknown) => {
    // There already: fine
    if (!(err instanceof ApiError && err.status === 409)) throw err;
  });
  const entries = (await api.credentials(vault)).credentials;
  for (let i = 1; ; i++) {
    const name = entryName(thing, i === 1 ? suffix : `${suffix}-${i}`);
    const row = entries.find((c) => c.name === name);
    if (!row || (row.used_in.length === 1 && row.used_in[0] === owner && (row.type === "secret" || row.type === "static_bearer"))) return name;
  }
}

/**
 * The vault the secrets a form takes go to for a thing of a group: the base name in the default group,
 * base-<group> in another, as the server names it (src/core/groups.ts groupVault)
 */
export function groupVault(base: string, group: string | undefined): string {
  return !group || group === "default" ? base : `${base}-${group}`.slice(0, 64).replace(/-+$/, "");
}

/** A vault entry's name for a thing's secret: its name and a suffix, within the rules for names */
export function entryName(thing: string, suffix: string): string {
  return `${thing.slice(0, 63 - suffix.length).replace(/-+$/, "")}-${suffix}`;
}

/** What is wrong with an environment_variable's fields as typed, field by field, as the server would refuse it */
function envProblems(env: EnvFields, twin: string): { name: string; hosts: string; ok: boolean } {
  const problem = env.secret_name ? secretNameProblem(env.secret_name) : null;
  const name =
    problem === "format"
      ? t("vault.secret_name_format")
      : problem === "reserved"
        ? t("vault.secret_name_reserved", { name: env.secret_name })
        : twin
          ? t("vault.secret_name_taken", { other: twin, name: env.secret_name })
          : "";
  const hosts = hostsProblem(env.allowed_hosts, ENV_HOSTS_MAX);
  const ok = env.secret_name !== "" && !name && env.allowed_hosts.length > 0 && !hosts && (env.injection_location.header || env.injection_location.body);
  return { name, hosts, ok };
}

/** The variable, its hosts and where the value goes in: checked as the server checks them */
function envFields<H extends HTMLElement>(env: EnvFields, twin: string, onEnv: ((h: H, env: EnvFields) => void) | undefined) {
  const problems = envProblems(env, twin);
  const where = env.injection_location.header && env.injection_location.body ? "both" : env.injection_location.body ? "body" : "header";
  return html`<glk-input
      label="${t("vault.secret_name")}"
      placeholder="${t("vault.secret_name_ph")}"
      autocomplete="off"
      value="${env.secret_name}"
      hint="${problems.name || t("vault.secret_name_hint")}"
      error="${Boolean(problems.name)}"
      onglk-input=${(h: H, e: Event) => onEnv?.(h, { ...env, secret_name: valueOf(e).trim() })}
    ></glk-input>
    <glk-chip-field
      label="${t("vault.hosts")}"
      multiple
      free
      placeholder="${t("form.allow_hosts_ph")}"
      options="${env.allowed_hosts.map((x) => ({ value: x, label: x }))}"
      value="${env.allowed_hosts}"
      hint="${problems.hosts || t("vault.hosts_hint")}"
      error="${Boolean(problems.hosts)}"
      onglk-change=${(h: H, e: Event) => onEnv?.(h, { ...env, allowed_hosts: patternList(listOf(e)) })}
    ></glk-chip-field>
    <div class="e-field">
      <span class="e-label">${t("vault.inject")}</span>
      <glk-segmented
        full
        droplet
        overflow="scroll"
        label="${t("vault.inject")}"
        value="${where}"
        options="${JSON.stringify([
          { value: "header", label: t("vault.inject_header") },
          { value: "body", label: t("vault.inject_body") },
          { value: "both", label: t("vault.inject_both") },
        ])}"
        onglk-change=${(h: H, e: CustomEvent<{ value: string }>) =>
          onEnv?.(h, { ...env, injection_location: { header: e.detail.value !== "body", body: e.detail.value !== "header" } })}
      ></glk-segmented>
      <span class="e-hint">${t("vault.inject_hint")}</span>
    </div>`;
}

/** The sheet "Set value": the value is typed here and nowhere else; after saving, nobody shows it again */
export function valueSheet<H extends HTMLElement>(opts: {
  target: SetTarget | undefined;
  value: string;
  name: string;
  saving: boolean;
  /** For a new entry: whether its vault has one of that name already (it would be replaced) */
  taken?: (name: string) => boolean;
  /** The vault view offers the kind environment_variable; the forms of sources and providers do not */
  envKinds?: boolean;
  /** Which other entry of the vault has this variable already ("" when none): a vault holds a variable once */
  twinOf?: (secretName: string, self: string) => string;
  onEnv?: (h: H, env: EnvFields) => void;
  onValue: (h: H, v: string) => void;
  onName: (h: H, v: string) => void;
  onType: (h: H, v: CredentialType) => void;
  onSave: (h: H) => void;
  onClose: (h: H) => void;
}) {
  const tg = opts.target;
  const bad = Boolean(tg?.fresh) && opts.name !== "" && !NAME_RE.test(opts.name);
  const taken = Boolean(tg?.fresh) && opts.name !== "" && !bad && Boolean(opts.taken?.(opts.name));
  const wrongValue = tg ? valueIssue(opts.value, tg.type) : "";
  const env = tg?.type === "environment_variable" ? (tg.env ?? NEW_ENV) : undefined;
  const envOk = !env || envProblems(env, opts.twinOf?.(env.secret_name, tg?.fresh ? opts.name : (tg?.name ?? "")) ?? "").ok;
  const ready = Boolean(tg) && opts.value !== "" && !wrongValue && envOk && (!tg?.fresh || (opts.name !== "" && !bad && !taken));
  const kinds = opts.envKinds ? (["secret", "static_bearer", "environment_variable"] as const) : (["secret", "static_bearer"] as const);
  return html`<glk-sheet close-label="${t("common.close")}" placement="end" dismissible title="${tg?.fresh ? t("vault.new_entry") : t("vault.set_value")}" open="${Boolean(tg)}" onglk-close=${opts.onClose}>
    <span slot="subtitle">${tg ? `${tg.vault} / ${tg.fresh ? opts.name || "…" : tg.name}` : ""}</span>
    ${tg
      ? html`<div class="e-stack">
          ${tg.fresh
            ? html`<glk-input
                  label="${t("vault.entry_name")}"
                  placeholder="${t("vault.entry_ph")}"
                  value="${opts.name}"
                  hint="${bad ? t("vault.name_rule") : taken ? t("vault.entry_taken") : env ? t("vault.entry_name_hint_env") : t("vault.entry_name_hint")}"
                  error="${bad || taken}"
                  onglk-input=${(h: H, e: Event) => opts.onName(h, valueOf(e).trim())}
                ></glk-input>
                <div class="e-field">
                  <span class="e-label">${t("vault.c_kind")}</span>
                  <glk-segmented
                    full
                    droplet
                    overflow="wrap"
                    label="${t("vault.c_kind")}"
                    value="${tg.type}"
                    options="${JSON.stringify(kinds.map((k) => ({ value: k, label: k })))}"
                    onglk-change=${(h: H, e: CustomEvent<{ value: string }>) => opts.onType(h, kinds.find((k) => k === e.detail.value) ?? "secret")}
                  ></glk-segmented>
                  <span class="e-hint">${tg.type === "secret" ? t("vault.kind_secret") : tg.type === "static_bearer" ? t("vault.kind_bearer") : t("vault.kind_env")}</span>
                </div>`
            : html`<div class="ah-rowflex">${kindBadge(tg.type)}</div>`}
          ${env ? envFields(env, opts.twinOf?.(env.secret_name, tg.fresh ? opts.name : tg.name) ?? "", opts.onEnv) : ""}
          <glk-input
            label="${t("vault.new_value")}"
            type="password"
            reveal
            reveal-label="${t("vault.show_input")}"
            autocomplete="new-password"
            value="${opts.value}"
            hint="${wrongValue || (env ? t("vault.value_env_hint", { min: ENV_VALUE_MIN }) : t("vault.value_hint"))}"
            error="${Boolean(wrongValue)}"
            onglk-input=${(h: H, e: Event) => opts.onValue(h, valueOf(e))}
          ></glk-input>
          ${tg.fresh || tg.unset ? "" : html`<glk-status tone="info" size="sm">${env ? t("vault.replaces_env") : t("vault.replaces")}</glk-status>`}
          ${!tg.fresh && env && tg.placeholder ? html`<span class="e-hint">${t("vault.placeholder_is")} <span class="e-mono">${tg.placeholder}</span></span>` : ""}
        </div>`
      : ""}
    <glk-button slot="actions" variant="tertiary" onclick=${opts.onClose}>${t("common.cancel")}</glk-button>
    <glk-button slot="actions" variant="primary" disabled="${!ready || opts.saving}" onclick=${opts.onSave}>${icon.check()} ${t("vault.set")}</glk-button>
  </glk-sheet>`;
}

export const BlocksVault = define<VaultHost>({
  tag: "ah-blocks-vault",
  paged: { value: false, observe: pageFocus },
  locale: "",
  loadError: "",
  key: undefined,
  vaults: {
    value: [] as VaultRow[],
    connect: (host) => {
      void loadVaults(host as VaultHost);
    },
  },
  selected: "",
  entries: { value: [] as CredentialRow[] },
  vaultOpen: false,
  groups: { value: [] as GroupRow[] },
  listGroup: "",
  vaultGroup: "",
  vaultName: "",
  vaultDescription: "",
  target: undefined,
  value: "",
  entryName: "",
  saving: false,
  archiving: undefined,
  moveTo: (host) => async (group: string) => {
    const name = host.selected;
    if (!name) return;
    try {
      await api.moveToGroup(group, "vault", name);
      toast(t("groups.moved", { name, group: host.groups.find((g) => g.id === group)?.name ?? group }), "success");
    } catch (err) {
      toast(message(err), "error");
    }
    await loadVaults(host);
  },
  pick: (host) => async (name: string) => {
    host.selected = name;
    host.entries = [];
    await loadEntries(host);
  },
  createVault: (host) => async () => {
    if (host.saving) return;
    host.saving = true;
    try {
      await api.createVault(host.vaultName, host.vaultDescription.trim() || undefined, host.groups.length > 1 ? host.vaultGroup || host.groups[0]?.id : undefined);
      host.selected = host.vaultName;
      host.vaultOpen = false;
      toast(t("vault.created", { name: host.vaultName }), "success");
      await loadVaults(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  setValue: (host) => async () => {
    const tg = host.target;
    if (!tg || host.saving) return;
    const name = tg.fresh ? host.entryName : tg.name;
    host.saving = true;
    try {
      await api.setCredential(tg.vault, name, tg.type, host.value, undefined, tg.type === "environment_variable" ? (tg.env ?? NEW_ENV) : undefined);
      // The value leaves the page with the sheet: nothing keeps it
      host.value = "";
      host.target = undefined;
      toast(t("vault.value_set", { ref: `${tg.vault}/${name}` }), "success");
      await loadVaults(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  archive: (host) => async () => {
    const a = host.archiving;
    if (!a) return;
    host.archiving = undefined;
    try {
      if (a.name) await api.archiveCredential(a.vault, a.name);
      else await api.archiveVault(a.vault);
      toast(a.name ? t("vault.entry_archived", { ref: `${a.vault}/${a.name}` }) : t("vault.vault_archived", { name: a.vault }), "success");
      await loadVaults(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  render: (host) => html`<div class="e-panes e-panes--two" data-locale="${host.locale}" data-page="${phonePage(host, host.vaults.length)}" onclick=${openOnPhone}>
    ${pane(
      html`<h2 class="e-pane-title">${t("vault.title")}</h2>
        <span class="e-grow"></span>
        ${tip(t("vault.new"), html`<glk-button slot="trigger" aria-label="${t("vault.new")}" variant="tertiary" size="sm icon" onclick=${(h: VaultHost) => openVault(h)}>${icon.plus()}</glk-button>`)}`,
      html`${groupChips<VaultHost>(host.groups, host.vaults, host.listGroup, (h, g) => {
          h.listGroup = g;
        })}<glk-list bare>
        ${host.vaults.filter(inGroup(host.listGroup)).map(
          (v) => html`<glk-list-item
            interactive
            selected="${host.selected === v.name}"
            title="${v.name}"
            subtitle="${`${host.groups.length > 1 ? `${host.groups.find((g) => g.id === (v.group ?? "default"))?.name ?? v.group ?? ""} · ` : ""}${v.archived_at ? t("vault.archived") : t("vault.entries_sub", { count: v.entries, set: v.set })}`}"
            onclick=${(h: VaultHost) => h.pick(v.name)}
            >${tile(icon.lock(), v.archived_at ? "k5" : "k3", "leading")}</glk-list-item
          >`.key(v.name),
        )}
      </glk-list>`,
      { list: true, label: t("vault.title") },
    )}
    ${detail(host)} ${vaultSheet(host)}
    ${valueSheet<VaultHost>({
      target: host.target,
      value: host.value,
      name: host.entryName,
      saving: host.saving,
      taken: (name) => host.entries.some((c) => c.name === name),
      envKinds: true,
      twinOf: (secretName, self) =>
        host.entries.find((c) => c.type === "environment_variable" && !c.archived_at && c.secret_name === secretName && c.name !== self)?.name ?? "",
      onEnv: (h, env) => {
        if (h.target) h.target = { ...h.target, env };
      },
      onValue: (h, v) => {
        h.value = v;
      },
      onName: (h, v) => {
        h.entryName = v;
      },
      onType: (h, v) => {
        if (h.target) h.target = { ...h.target, type: v };
      },
      onSave: (h) => void h.setValue(),
      onClose: (h) => {
        h.target = undefined;
        h.value = "";
      },
    })}
    <glk-modal close-label="${t("common.close")}"
      open="${Boolean(host.archiving)}"
      title="${host.archiving?.name ? t("vault.archive_entry_title", { ref: `${host.archiving.vault}/${host.archiving.name}` }) : t("vault.archive_title", { name: host.archiving?.vault ?? "" })}"
      onglk-close=${(h: VaultHost) => {
        h.archiving = undefined;
      }}
    >
      <p>${host.archiving?.name ? t("vault.archive_entry_text") : t("vault.archive_text")}</p>
      <div slot="actions">
        <button
          class="glass-modal__action"
          type="button"
          onclick=${(h: VaultHost) => {
            h.archiving = undefined;
          }}
        >
          ${t("common.cancel")}
        </button>
        <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${(h: VaultHost) => void h.archive()}>${t("vault.archive")}</button>
      </div>
    </glk-modal>
  </div>`,
});
