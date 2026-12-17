// Connections: the model
// providers as data — kind, address, key reference, prefix, prices per model
// and a fallback — with a test call that measures answer time and cache; and
// access from outside: Ergando as an MCP server with the command to set it up,
// and named API tokens, each shown once when it is made and revocable one by
// one. Writing providers takes the start token (API_TOKEN) or a token with
// full rights (a box in the sheet of a new token, a badge in the list),
// tokens the start token alone. Webhook subscriptions are here as well.

import { define, html } from "hybrids";
import { backToList, openOnPhone, pageFocus, pane, phonePage, section, tile } from "./panes.js";
import { icon } from "./icons.js";
import { tip, tipFor } from "./tip.js";
import { toast } from "./toast.js";
import { dateTime, locale, t, usd } from "./i18n/index.js";
import { api, ApiError, type AssistantStatus, type CredentialRow, type CredentialType, type DeletePreview, type GroupRow, type Issue, type MasterKeyState, type ProviderRow, type TokenRow } from "./api.js";
import { assistantStatus, modelText } from "./assistant.js";
import { keyIssue, secretEntry, secretField, validRef, valueIssue, valueSheet, type SetTarget } from "./vault.js";

/** The vault a key typed into a provider form goes to */
const PROVIDER_VAULT = "anbindungen";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const valueOf = (e: Event): string => {
  const detail = (e as CustomEvent<{ value?: unknown }>).detail;
  if (detail && typeof detail === "object" && typeof detail.value === "string") return detail.value;
  return String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
};

type Price = { input?: number; output?: number; cache_write?: number; cache_read?: number };
/** A provider document as providers.create and providers.update take it. */
interface ProviderDoc {
  name: string;
  kind: "anthropic" | "openai";
  base_url: string;
  api_key?: string;
  model_prefix?: string;
  prices?: Record<string, Price>;
  models?: Record<string, unknown>;
  fallback?: string;
}
const PRICE_KEYS = ["input", "output", "cache_write", "cache_read"] as const;

function toDoc(row: ProviderRow): ProviderDoc {
  const spec = (row.spec ?? {}) as Partial<ProviderDoc>;
  return {
    name: row.name,
    kind: (spec.kind ?? row.kind) === "openai" ? "openai" : "anthropic",
    base_url: spec.base_url ?? row.base_url,
    ...(spec.api_key ? { api_key: spec.api_key } : {}),
    ...(spec.model_prefix ? { model_prefix: spec.model_prefix } : {}),
    ...(spec.prices ? { prices: structuredClone(spec.prices) } : {}),
    ...(spec.models ? { models: structuredClone(spec.models) } : {}),
    ...(spec.fallback ? { fallback: spec.fallback } : {}),
  };
}

function modal<H extends HTMLElement>(open: boolean, title: string, text: string, action: string, onConfirm: (h: H) => void, onClose: (h: H) => void) {
  return html`<glk-modal close-label="${t("common.close")}" open="${open}" title="${title}" onglk-close=${onClose}>
    <p>${text}</p>
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${onClose}>${t("common.cancel")}</button>
      <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${onConfirm}>${action}</button>
    </div>
  </glk-modal>`;
}

// ---------- Model providers ----------

interface ProvidersHost extends HTMLElement {
  /** Opened from the list on a phone: the opened thing is the page */
  paged: boolean;
  locale: string;
  rows: ProviderRow[];
  /** Whether the assistant can run, and with which model: said under the list */
  assistant: AssistantStatus | null;
  selected: string;
  creating: boolean;
  draft?: ProviderDoc;
  issues: Issue[];
  saving: boolean;
  /** The provider being tested now; "" when none (an answer lands only at the provider it was for) */
  testing: string | null;
  /** The model the test asks; "" the default model */
  testModel: string;
  test?: { ok: boolean; ms: number; model: string; error?: string; usage?: Record<string, number>; cost_usd?: number | null };
  /** How many models models.list names for the provider tested; null when it could not say */
  testModelCount: number | null;
  /** How many agents use each provider ("" is the default one from the environment) */
  users: Record<string, number>;
  newOpen: boolean;
  newName: string;
  newKind: "anthropic" | "openai";
  deleting?: { name: string; token: string };
  /** "Back to the list" asks first: a new provider not created yet holds what was typed into it */
  discarding: boolean;
  /** The entries of the vault, to say when a referenced key was set */
  vaultEntries: CredentialRow[];
  /** Whether they could be read: otherwise the form does not claim an entry has no value */
  vaultKnown: boolean;
  /** The master key as the vault sees it: without one, a typed key cannot go into the vault */
  vaultKey?: MasterKeyState;
  /** A key typed into the form: it goes into the vault on saving, never into the provider */
  secret: string;
  secretTarget?: SetTarget;
  secretValue: string;
  setSecret(): Promise<void>;
  pick(name: string): void;
  change(edit: (d: ProviderDoc) => void): void;
  save(): Promise<void>;
  runTest(): Promise<void>;
  askDelete(): Promise<void>;
  confirmDelete(): Promise<void>;
}

async function loadProviders(host: ProvidersHost): Promise<void> {
  try {
    const [providers, vault, key, agents] = await Promise.all([
      api.providers(),
      api.credentials().catch(() => null),
      api.vaults().then((r) => r.master_key).catch(() => undefined),
      api.agents().catch(() => null),
    ]);
    // Who uses which provider ("3 agents use this provider"); no provider is the default one
    if (agents) {
      const users: Record<string, number> = {};
      for (const a of agents.agents) users[a.provider ?? ""] = (users[a.provider ?? ""] ?? 0) + 1;
      host.users = users;
    }
    host.rows = providers.providers;
    host.vaultEntries = vault?.credentials ?? [];
    host.vaultKnown = vault !== null;
    host.vaultKey = key;
    // The head of the place says how many there are
    host.dispatchEvent(new CustomEvent("place-count", { detail: host.rows.length }));
    if (!host.selected && !host.creating && host.rows[0]) host.pick(host.rows[0].name);
  } catch (err) {
    toast(message(err), "error");
  }
}

function issueAt(host: ProvidersHost, path: string): string {
  return host.issues.find((i) => i.path === path || i.path.startsWith(`${path}.`) || i.path.startsWith(`${path}[`))?.message ?? "";
}

/** The first problem with a price, as "model · column: reason". */
function priceIssue(host: ProvidersHost): string {
  const i = host.issues.find((x) => x.path === "prices" || x.path.startsWith("prices."));
  if (!i) return "";
  const [, model, key] = i.path.split(".");
  const column = (PRICE_KEYS as readonly string[]).includes(key ?? "") ? t(`conn.p_${key as (typeof PRICE_KEYS)[number]}`) : key;
  return model ? `${model}${column ? ` · ${column}` : ""}: ${i.message}` : i.message;
}

/**
 * One price field. Its own function: an expression directly between table
 * cells is moved out of the table by the HTML parser, and the template's later
 * expressions then land on the wrong elements.
 */
function priceInput(
  host: ProvidersHost,
  model: string,
  price: Price,
  key: (typeof PRICE_KEYS)[number],
  set: (model: string, key: (typeof PRICE_KEYS)[number], v: string) => void,
) {
  const err = host.issues.some((i) => i.path === `prices.${model}.${key}`);
  return html`<glk-input
    label="${t(`conn.p_${key}`)} · ${model}"
    label-hidden
    inputmode="decimal"
    error="${err}"
    value="${price[key] === undefined ? "" : String(price[key])}"
    onglk-input=${(_h: ProvidersHost, e: Event) => set(model, key, valueOf(e))}
  ></glk-input>`;
}

function pricesTable(host: ProvidersHost) {
  const d = host.draft!;
  const prices = Object.entries(d.prices ?? {});
  const setPrice = (model: string, key: (typeof PRICE_KEYS)[number], v: string) =>
    host.change((x) => {
      const p = { ...(x.prices ?? {}) };
      const row = { ...(p[model] ?? {}) } as Price;
      const n = Number(v.replace(",", "."));
      if (v.trim() === "") delete row[key];
      else row[key] = Number.isFinite(n) ? n : (v as unknown as number);
      p[model] = row;
      x.prices = p;
    });
  return html`<glk-table>
      <table>
        <thead>
          <tr>
            <th>${t("conn.p_model")}</th>
            <th class="e-num">${t("conn.p_input")}</th>
            <th class="e-num">${t("conn.p_output")}</th>
            <th class="e-num">${t("conn.p_cache_write")}</th>
            <th class="e-num">${t("conn.p_cache_read")}</th>
            <th class="glass-table__actions" aria-label="${t("conn.p_remove")}"></th>
          </tr>
        </thead>
        <tbody>
          ${prices.map(
            ([model, price]) => html`<tr data-key="${model}">
              <td><span class="e-mono">${model}</span></td>
              <td class="e-num">${priceInput(host, model, price, "input", setPrice)}</td>
              <td class="e-num">${priceInput(host, model, price, "output", setPrice)}</td>
              <td class="e-num">${priceInput(host, model, price, "cache_write", setPrice)}</td>
              <td class="e-num">${priceInput(host, model, price, "cache_read", setPrice)}</td>
              <td class="glass-table__actions">
                ${tip(
                  t("conn.p_remove_model", { model }),
                  html`<glk-button
                    slot="trigger" aria-label="${t("conn.p_remove_model", { model })}"
                    variant="tertiary"
                    size="sm icon"
                    onclick=${(h: ProvidersHost) =>
                      h.change((x) => {
                        const p = { ...(x.prices ?? {}) };
                        delete p[model];
                        if (Object.keys(p).length > 0) x.prices = p;
                        else delete x.prices;
                      })}
                    >${icon.discard()}</glk-button
                  >`,
                  "top",
                )}
              </td>
            </tr>`.key(model),
          )}
        </tbody>
      </table>
      <glk-empty slot="empty" title="${t("conn.p_none")}"></glk-empty>
    </glk-table>
    <div class="ah-rowflex ah-wrap ah-gap-top">
      <glk-input
        label="${t("conn.p_add")}"
        placeholder="claude-opus-5-5"
        onglk-change=${(h: ProvidersHost, e: Event) => {
          const model = valueOf(e).trim();
          if (!model) return;
          h.change((x) => {
            x.prices = { ...(x.prices ?? {}), [model]: x.prices?.[model] ?? {} };
          });
          (e.currentTarget as unknown as { value: string }).value = "";
        }}
      ></glk-input>
    </div>
    <span class="${priceIssue(host) ? "e-hint e-hint--error" : "e-hint"}">${priceIssue(host) || t("conn.p_hint")}</span>`;
}

/** What "Next" in the sheet starts a new provider with */
function newDoc(name: string, kind: ProviderDoc["kind"]): ProviderDoc {
  return { name, kind, base_url: kind === "anthropic" ? "https://api.anthropic.com" : "" };
}

/** A new provider holds more than the sheet gave it: a field changed, a key typed */
function newTouched(host: ProvidersHost): boolean {
  const d = host.draft;
  if (!host.creating || !d) return false;
  return host.secret !== "" || JSON.stringify(d) !== JSON.stringify(newDoc(d.name, d.kind));
}

/** The new provider goes, nothing of it saved; the phone shows the list again */
function endCreating(host: ProvidersHost): void {
  host.discarding = false;
  host.creating = false;
  host.draft = undefined;
  host.issues = [];
  forgetSecret(host);
  host.paged = false;
}

/**
 * The way back to the list on a phone, also while a new provider is open. A new
 * provider not created yet ends with it — after asking, when something was typed into it.
 */
function backFromProvider(host: ProvidersHost): void {
  if (!host.creating) host.paged = false;
  else if (newTouched(host)) host.discarding = true;
  else endCreating(host);
}

function providerForm(host: ProvidersHost) {
  const d = host.draft;
  if (!d) {
    return pane(
      html`${host.rows.length ? backToList<ProvidersHost>(t("common.back_list")) : ""}<h2 class="e-pane-title">${t("conn.providers")}</h2>`,
      html`<p class="ah-muted">${host.rows.length ? t("conn.pick_provider") : t("agent.loading")}</p>`,
    );
  }
  const row = host.rows.find((r) => r.name === d.name);
  // The default provider comes from the environment: it shows, it is not edited here
  const fixed = !host.creating && d.name === "";
  const others = host.rows.filter((r) => r.name !== "" && r.name !== d.name && (toDoc(r).kind === d.kind));
  const field = (key: keyof ProviderDoc, label: string, hint: string, placeholder = "") => {
    const err = issueAt(host, key);
    return html`<glk-input
      label="${label}"
      value="${String(d[key] ?? "")}"
      placeholder="${placeholder}"
      readonly="${fixed}"
      hint="${err || hint}"
      error="${Boolean(err)}"
      onglk-input=${(h: ProvidersHost, e: Event) =>
        h.change((x) => {
          const v = valueOf(e).trim();
          if (v) (x as unknown as Record<string, unknown>)[key] = v;
          else delete (x as unknown as Record<string, unknown>)[key];
        })}
    ></glk-input>`;
  };
  const head = html`${backToList<ProvidersHost>(t("common.back_list"), backFromProvider)}${tile(icon.cpu(), d.kind === "openai" ? "k2" : "k1")}
    <div class="e-pane-id">
      <div class="e-pane-name-row">
        <h2 class="e-pane-name">${d.name || t("agents.default_provider")}</h2>
        ${host.creating
          ? html`<glk-badge>${t("blocks.new")}</glk-badge>`
          : row?.ready
            ? html`<glk-badge variant="success">${t("conn.ready")}</glk-badge>`
            : html`<glk-badge variant="error">${t("conn.not_ready")}</glk-badge>`}
        <glk-badge>${d.kind}</glk-badge>
      </div>
      <span class="e-pane-sub">${host.creating ? (d.base_url ?? "") : t("conn.used_by", { count: host.users[d.name] ?? 0 })}</span>
    </div>
    <div class="e-pane-actions">
      ${host.creating
        ? ""
        : html`<glk-button
            variant="secondary"
            size="sm auto"
            disabled="${host.testing === d.name || dirty(host)}"
            title="${dirty(host) ? t("blocks.test_saved_only") : ""}"
            onclick=${(h: ProvidersHost) => h.runTest()}
            >${icon.refresh()} ${t("blocks.run_test")}</glk-button
          >`}
      ${fixed
        ? ""
        : html`<glk-button variant="primary" size="sm auto" disabled="${host.saving}" onclick=${(h: ProvidersHost) => h.save()}
            >${icon.check()} ${host.creating ? t("form.create") : t("blocks.save")}</glk-button
          >`}
      ${fixed || host.creating
        ? ""
        : html`<glk-menu placement="end" onglk-select=${(h: ProvidersHost, e: CustomEvent<{ value: string }>) => e.detail.value === "delete" && void h.askDelete()}>
            <glk-button slot="trigger" id="provider-more" aria-label="${t("blocks.more", { name: d.name })}" variant="tertiary" size="sm icon">${icon.dots()}</glk-button>
            <glk-menu-item value="delete" variant="danger">${icon.discard("icon")}${t("blocks.delete")} …</glk-menu-item>
          </glk-menu>
          ${tipFor("provider-more", t("blocks.more", { name: d.name }))}`}
    </div>`;
  return pane(
    head,
    html`${fixed ? html`<glk-status tone="info" size="sm">${t("conn.default_hint")}</glk-status>` : ""}
      ${row?.error && !host.creating ? html`<glk-status tone="error" size="sm">${row.error}</glk-status>` : ""}
      ${section(
        t("conn.sec_provider"),
        html`<div class="e-grid2">
            ${field("base_url", t("conn.base_url"), t("conn.base_url_hint"), "https://api.anthropic.com")}
            ${fixed
              ? field("api_key", t("conn.api_key"), t("conn.api_key_hint"))
              : secretField<ProvidersHost>({
                  label: t("conn.api_key"),
                  value: d.api_key,
                  typed: host.secret,
                  entries: host.vaultKnown ? host.vaultEntries : null,
                  hint: t("conn.api_key_hint"),
                  error: issueAt(host, "api_key"),
                  keyIssue: keyIssue(host.vaultKey),
                  defaultType: "static_bearer",
                  onTyped: (h, v) => {
                    h.secret = v;
                    h.change((x) => {
                      delete x.api_key;
                    });
                  },
                  onRef: (h, v) => {
                    h.secret = "";
                    h.change((x) => {
                      x.api_key = v;
                    });
                  },
                  onSetAgain: (h, target) => {
                    // The entry keeps its kind (it may be a source's secret as well)
                    h.secretTarget = target;
                    h.secretValue = "";
                  },
                })}
          </div>
          <div class="e-grid2">
            ${field("model_prefix", t("conn.prefix"), t("conn.prefix_hint"))}
            <glk-select
              label="${t("form.fallback")}"
              value="${d.fallback ?? ""}"
              disabled="${fixed}"
              onglk-change=${(h: ProvidersHost, e: Event) =>
                h.change((x) => {
                  const v = valueOf(e);
                  if (v) x.fallback = v;
                  else delete x.fallback;
                })}
            >
              <option value="">${t("form.fallback_none")}</option>
              ${others.map((r) => html`<option value="${r.name}">${r.name}</option>`)}
            </glk-select>
          </div>`,
      )}
      ${fixed ? "" : section(t("conn.prices"), pricesTable(host))}
      ${host.issues
        .filter((i) => !["base_url", "api_key", "model_prefix", "prices", "fallback"].some((k) => i.path === k || i.path.startsWith(`${k}.`)))
        .map((i) => html`<glk-status tone="error" size="sm"><b>${i.path}:</b> ${i.message}</glk-status>`)}`,
    { label: d.name || t("agents.default_provider") },
  );
}

/** The models a test can ask: those of the price table, else the default model */
function testModels(d: ProviderDoc): string[] {
  return Object.keys(d.prices ?? {});
}

/** The form differs from what is saved (a typed key too): a test would check the saved state, not this one */
function dirty(host: ProvidersHost): boolean {
  const row = host.rows.find((r) => r.name === host.draft?.name);
  return !row || host.secret !== "" || JSON.stringify(toDoc(row)) !== JSON.stringify(host.draft);
}

/** A typed key and "Set again" belong to the provider in the form: another one starts without them */
function forgetSecret(host: ProvidersHost): void {
  host.secret = "";
  host.secretTarget = undefined;
  host.secretValue = "";
}

/** The share of the prompt read from the cache in a test ("100 % of the input from the cache") */
function cacheShare(usage: Record<string, number>) {
  const read = usage["cache_read_input_tokens"] ?? 0;
  const total = read + (usage["cache_creation_input_tokens"] ?? 0) + (usage["input_tokens"] ?? 0);
  if (total === 0) return "";
  const value = Math.round((read / total) * 100);
  return html`<div class="e-field">
    <div class="glass-figure-line"><span class="glass-figure-line__value">${t("conn.t_cache_share", { pct: `${value} %` })}</span></div>
    <glk-meter size="sm" tone="success" value="${value}" label="${t("conn.t_cache_share", { pct: `${value} %` })}"></glk-meter>
  </div>`;
}

function providerAside(host: ProvidersHost) {
  if (!host.draft || host.creating) return html`<div></div>`;
  const r = host.test;
  const usage = r?.usage ?? {};
  const models = testModels(host.draft);
  const changed = dirty(host);
  return pane(
    html`<h2 class="e-pane-title">${t("blocks.test")}</h2>
      <span class="e-grow"></span>
      ${r ? html`<glk-badge variant="${r.ok ? "success" : "error"}">${r.ok ? t("blocks.test_ok") : t("blocks.test_failed")}</glk-badge>` : ""}`,
    html`<p class="ah-muted">${changed ? t("blocks.test_saved_only") : t("conn.test_hint")}</p>
      ${r
        ? r.ok
          ? html`<dl class="e-kv">
              <dt>${t("conn.t_model")}</dt>
              <dd><span class="e-mono">${r.model}</span></dd>
              <dt>${t("conn.t_ms")}</dt>
              <dd>${r.ms} ms</dd>
              <dt>${t("conn.t_cache")}</dt>
              <dd>${t("conn.t_cache_value", { read: usage["cache_read_input_tokens"] ?? 0, write: usage["cache_creation_input_tokens"] ?? 0 })}</dd>
              <dt>${t("runs.k_cost")}</dt>
              <dd>${r.cost_usd === null || r.cost_usd === undefined ? "–" : usd(r.cost_usd, 6)}</dd>
              ${host.testModelCount !== null ? html`<dt>${t("conn.t_models")}</dt><dd>${t("conn.t_models_value", { count: host.testModelCount })}</dd>` : ""}
            </dl>
            ${cacheShare(usage)}
            <glk-code copy caption="${t("conn.t_answer")}" max-height="220px" text="${JSON.stringify(r, null, 2)}"></glk-code>`
          : html`<glk-status tone="error" size="sm">${r.error ?? t("blocks.test_failed")}</glk-status>`
        : ""}
      ${models.length > 0
        ? html`<glk-select
            label="${t("conn.t_model")}"
            value="${host.testModel || models[0]}"
            onglk-change=${(h: ProvidersHost, e: Event) => {
              h.testModel = valueOf(e);
            }}
          >
            ${models.map((m) => html`<option value="${m}">${m}</option>`)}
          </glk-select>`
        : ""}
      <span class="e-hint">${t("conn.test_cost")}</span>`,
    { label: t("blocks.test") },
  );
}

function newProviderSheet(host: ProvidersHost) {
  // A name in use would save over that provider (and its key): the sheet does not go on with it
  const taken = host.rows.some((r) => r.name === host.newName);
  return html`<glk-sheet close-label="${t("common.close")}"
    placement="end"
    dismissible
    title="${t("conn.new")}"
    open="${host.newOpen}"
    onglk-close=${(h: ProvidersHost) => {
      h.newOpen = false;
    }}
  >
    <span slot="subtitle">${t("conn.new_sub")}</span>
    <div class="e-stack">
      <glk-segmented
        full
        droplet
        overflow="scroll"
        label="${t("conn.kind")}"
        value="${host.newKind}"
        options="${JSON.stringify([
          { value: "anthropic", label: t("conn.kind_anthropic") },
          { value: "openai", label: t("conn.kind_openai") },
        ])}"
        onglk-change=${(h: ProvidersHost, e: CustomEvent<{ value: "anthropic" | "openai" }>) => {
          h.newKind = e.detail.value;
        }}
      ></glk-segmented>
      <span class="e-hint">${host.newKind === "openai" ? t("conn.kind_openai_hint") : t("conn.kind_anthropic_hint")}</span>
      <glk-input
        label="${t("form.name")}"
        value="${host.newName}"
        hint="${taken ? t("conn.name_taken") : t("form.name_hint")}"
        error="${taken}"
        onglk-input=${(h: ProvidersHost, e: Event) => {
          h.newName = valueOf(e).trim();
        }}
      ></glk-input>
    </div>
    <glk-button
      slot="actions"
      variant="tertiary"
      onclick=${(h: ProvidersHost) => {
        h.newOpen = false;
      }}
      >${t("common.cancel")}</glk-button
    >
    <glk-button
      slot="actions"
      variant="primary"
      disabled="${!host.newName || taken}"
      onclick=${(h: ProvidersHost) => {
        forgetSecret(h);
        h.creating = true;
        h.selected = "";
        h.issues = [];
        h.test = undefined;
        h.draft = newDoc(h.newName, h.newKind);
        h.newOpen = false;
        // On a phone the new provider is the page, with its way back; once created it stays the page
        h.paged = true;
      }}
      >${t("blocks.next")}</glk-button
    >
  </glk-sheet>`;
}

/** Under the providers: the model the assistant takes, or why it cannot run */
function assistantLine(s: AssistantStatus | null | undefined) {
  if (!s) return "";
  if (!s.available) return html`<glk-status class="e-conn-assistant" tone="warning" size="sm">${t("conn.assistant_off", { reason: s.reason })}</glk-status>`;
  return html`<p class="ah-muted e-pane-note e-conn-assistant">${icon.spark()} ${t("conn.assistant_on", { model: modelText(s) || s.model })}</p>`;
}

export const ConnProviders = define<ProvidersHost>({
  tag: "ah-conn-providers",
  paged: { value: false, observe: pageFocus },
  locale: "",
  rows: {
    value: [] as ProviderRow[],
    connect: (host) => {
      void loadProviders(host as ProvidersHost);
    },
  },
  assistant: {
    value: null as AssistantStatus | null,
    connect: (host) => {
      void assistantStatus(true).then((s) => {
        (host as ProvidersHost).assistant = s;
      });
    },
  },
  selected: "",
  creating: false,
  draft: undefined,
  issues: { value: [] as Issue[] },
  saving: false,
  testing: null,
  testModel: "",
  test: undefined,
  testModelCount: null,
  users: { value: {} as Record<string, number> },
  newOpen: false,
  newName: "",
  newKind: { value: "anthropic" as "anthropic" | "openai" },
  deleting: undefined,
  discarding: false,
  vaultEntries: { value: [] as CredentialRow[] },
  vaultKnown: false,
  vaultKey: undefined,
  secret: "",
  secretTarget: undefined,
  secretValue: "",
  setSecret: (host) => async () => {
    const tg = host.secretTarget;
    if (!tg || host.saving) return;
    host.saving = true;
    try {
      await api.setCredential(tg.vault, tg.name, tg.type as CredentialType, host.secretValue);
      host.secretValue = "";
      host.secretTarget = undefined;
      toast(t("vault.value_set", { ref: `${tg.vault}/${tg.name}` }), "success");
      await loadProviders(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  pick: (host) => (name: string) => {
    const row = host.rows.find((r) => r.name === name);
    if (!row) return;
    forgetSecret(host);
    host.selected = name;
    host.creating = false;
    host.issues = [];
    host.test = undefined;
    host.testModel = "";
    host.draft = toDoc(row);
  },
  change: (host) => (edit: (d: ProviderDoc) => void) => {
    if (!host.draft) return;
    const next = structuredClone(host.draft);
    edit(next);
    host.draft = next;
  },
  save: (host) => async () => {
    const d0 = host.draft;
    if (!d0 || host.saving) return;
    host.saving = true;
    try {
      // A key typed into the form goes into the vault: the provider is saved with the
      // reference first, the value follows, so a provider the server refuses leaves nothing in the vault
      let d = d0;
      // A key has no spaces around it (a copied one often has)
      const typed = host.secret.trim();
      if (!validRef(d.api_key)) {
        host.issues = [{ code: "custom", path: "api_key", message: t("vault.ref_invalid") }];
        return;
      }
      const why = typed ? keyIssue(host.vaultKey) || valueIssue(typed, "static_bearer") : "";
      if (why) {
        host.issues = [{ code: "custom", path: "api_key", message: why }];
        return;
      }
      const entry = typed ? await secretEntry(PROVIDER_VAULT, d.name, "schluessel", `provider:${d.name}`) : "";
      if (entry) d = { ...d, api_key: `\${vault:${PROVIDER_VAULT}/${entry}}` };
      let saved = "";
      if (host.creating) {
        await api.createProvider(d);
        saved = t("conn.done_created", { name: d.name });
      } else {
        const res = await api.updateProvider(d.name, d);
        saved = res.changed || entry ? t("conn.done_saved", { name: d.name }) : "";
        if (!saved) toast(t("form.nothing_changed"), "warning");
      }
      host.issues = [];
      host.creating = false;
      host.selected = d.name;
      if (entry) {
        // The provider names the entry now; without its value it says so, and "Set again" puts one in
        try {
          await api.setCredential(PROVIDER_VAULT, entry, "static_bearer", typed);
        } catch (err) {
          saved = "";
          toast(t("vault.saved_without_value", { name: d.name, error: message(err) }), "error");
        }
      }
      if (saved) toast(saved, "success");
      host.secret = "";
      await loadProviders(host);
      host.pick(d.name);
    } catch (err) {
      host.issues = err instanceof ApiError ? err.issues : [];
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  runTest: (host) => async () => {
    const d = host.draft;
    if (!d || host.testing === d.name) return;
    const name = d.name;
    // A model of the price table: a provider without Claude models is not asked for one
    const model = host.testModel || testModels(d)[0];
    host.testing = name;
    try {
      const res = await api.testProvider(name, model);
      if (host.draft?.name === name && !host.creating) {
        host.test = res;
        host.testModelCount = null;
        // What models.list names for it; a provider without the list says nothing
        if (res.ok) {
          const count = await api
            .models(name)
            .then((m) => m.models.length)
            .catch(() => null);
          if (host.draft?.name === name) host.testModelCount = count;
        }
      }
    } catch (err) {
      if (host.draft?.name === name) toast(message(err), "error");
    } finally {
      if (host.testing === name) host.testing = null;
    }
  },
  askDelete: (host) => async () => {
    const d = host.draft;
    if (!d) return;
    try {
      const preview = (await api.deleteProvider(d.name)) as DeletePreview;
      host.deleting = { name: d.name, token: preview.confirm_token };
    } catch (err) {
      toast(message(err), "error");
    }
  },
  confirmDelete: (host) => async () => {
    const del = host.deleting;
    if (!del) return;
    host.deleting = undefined;
    try {
      await api.deleteProvider(del.name, del.token);
      toast(t("conn.done_deleted", { name: del.name }), "success");
      host.selected = "";
      host.draft = undefined;
      forgetSecret(host);
      // On a phone back to the list: the provider whose page it was is gone
      host.paged = false;
      await loadProviders(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  // A new provider is a page like any other: "Next" opens it, its way back ends it
  render: (host) => html`<div class="e-panes" data-locale="${host.locale}" data-page="${phonePage(host, host.rows.length)}" onclick=${openOnPhone}>
    ${pane(
      html`<h2 class="e-pane-title">${t("conn.providers")}</h2>
        <span class="e-grow"></span>
        ${tip(
          t("conn.new"),
          html`<glk-button
            slot="trigger" aria-label="${t("conn.new")}"
            variant="tertiary"
            size="sm icon"
            onclick=${(h: ProvidersHost) => {
              h.newOpen = true;
              h.newName = "";
              h.newKind = "anthropic";
            }}
            >${icon.plus()}</glk-button
          >`,
        )}`,
      html`<glk-list bare>
        ${host.rows.map(
          (r) => html`<glk-list-item
            interactive
            selected="${!host.creating && host.selected === r.name}"
            title="${r.name || t("agents.default_provider")}"
            subtitle="${r.ready ? `${r.kind} · ${r.base_url}` : `${r.kind} · ${t("conn.not_ready")}`}"
            onclick=${(h: ProvidersHost) => h.pick(r.name)}
            >${tile(icon.cpu(), toDoc(r).kind === "openai" ? "k2" : "k1", "leading")}</glk-list-item
          >`,
        )}
      </glk-list>
      ${assistantLine(host.assistant)}`,
      { list: true, label: t("conn.providers") },
    )}
    ${providerForm(host)} ${providerAside(host)} ${newProviderSheet(host)}
    ${valueSheet<ProvidersHost>({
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
    ${modal<ProvidersHost>(
      Boolean(host.deleting),
      t("conn.delete_title", { name: host.deleting?.name ?? "" }),
      t("conn.delete_text"),
      t("blocks.delete"),
      (h) => void h.confirmDelete(),
      (h) => {
        h.deleting = undefined;
      },
    )}
    ${modal<ProvidersHost>(
      host.discarding,
      t("form.discard_new_title", { name: host.draft?.name ?? "" }),
      t("form.discard_new_text"),
      t("form.discard"),
      (h) => endCreating(h),
      (h) => {
        h.discarding = false;
      },
    )}
  </div>`,
});

// ---------- MCP and API tokens ----------

interface AccessHost extends HTMLElement {
  locale: string;
  /** How many operations the catalog has, each a REST route and an MCP tool (from /api/openapi.json) */
  operations: number;
  /** The MCP address for OAuth (claude.ai, Claude Code without a token); null: OAuth is off; undefined: not known yet */
  oauth: string | null | undefined;
  tokens: TokenRow[];
  newOpen: boolean;
  newName: string;
  /** The box for full rights in the sheet of a new token; off at first */
  newFull: boolean;
  /** The token just made: shown this once */
  made?: { name: string; token: string; full: boolean };
  creating: boolean;
  revoking?: TokenRow;
  /** The groups of the tenant, and those the new token is limited to (none: every group) */
  groups: GroupRow[];
  /** The token reaches only some groups: it manages neither groups nor tokens */
  groupsLimited: boolean;
  newGroups: string[];
  /** The sheet of a group: a new one, or a new name for one */
  groupSheet: "" | "new" | "rename";
  groupId: string;
  groupName: string;
  groupBusy: boolean;
  /** A group to delete, with the confirm token of its preview */
  groupDeleting?: { row: GroupRow; token: string };
  create(): Promise<void>;
  revoke(): Promise<void>;
  saveGroup(): Promise<void>;
  askDeleteGroup(row: GroupRow): Promise<void>;
  deleteGroup(): Promise<void>;
}

async function loadGroups(host: AccessHost): Promise<void> {
  try {
    const res = await api.groups();
    host.groups = res.groups;
    host.groupsLimited = res.limited;
  } catch {
    host.groups = [];
  }
}

/** The name of a group, by its id */
function groupName(host: AccessHost, id: string): string {
  return host.groups.find((g) => g.id === id)?.name ?? id;
}

/** The groups a token is limited to */
function groupBadges(host: AccessHost, tk: TokenRow) {
  return (tk.scope?.groups ?? []).map((g) => html`<glk-badge size="sm" variant="primary">${groupName(host, g)}</glk-badge>`);
}

/** The groups of the tenant: made, renamed and deleted by a token that reaches all of them */
function groupsPane(host: AccessHost) {
  return pane(
    html`<h2 class="e-pane-title">${t("groups.title")}</h2>
      <span class="e-grow"></span>
      <glk-button
        variant="secondary"
        size="sm auto"
        onclick=${(h: AccessHost) => {
          h.groupSheet = "new";
          h.groupId = "";
          h.groupName = "";
        }}
        >${icon.plus()} ${t("groups.new")}</glk-button
      >`,
    html`<glk-table>
        <table>
          <thead>
            <tr>
              <th>${t("groups.name")}</th>
              <th>${t("groups.id")}</th>
              <th class="glass-table__actions" aria-label="${t("groups.c_actions")}"></th>
            </tr>
          </thead>
          <tbody>
            ${host.groups.map(
              (g) => html`<tr data-key="${g.id}">
                <td>
                  <span class="e-cell-line"><strong>${g.name}</strong>${g.default ? html`<glk-badge size="sm">${t("groups.default")}</glk-badge>` : ""}</span>
                </td>
                <td class="ah-muted e-mono">${g.id}</td>
                <td class="glass-table__actions">
                  ${tip(
                    t("groups.rename_label", { name: g.name }),
                    html`<glk-button
                      slot="trigger"
                      aria-label="${t("groups.rename_label", { name: g.name })}"
                      variant="tertiary"
                      size="sm icon"
                      onclick=${(h: AccessHost) => {
                        h.groupSheet = "rename";
                        h.groupId = g.id;
                        h.groupName = g.name;
                      }}
                      >${icon.edit()}</glk-button
                    >`,
                    "top",
                  )}
                  ${g.default
                    ? ""
                    : tip(
                        t("groups.delete_label", { name: g.name }),
                        html`<glk-button
                          slot="trigger"
                          aria-label="${t("groups.delete_label", { name: g.name })}"
                          variant="tertiary"
                          size="sm icon"
                          onclick=${(h: AccessHost) => void h.askDeleteGroup(g)}
                          >${icon.discard()}</glk-button
                        >`,
                        "top",
                      )}
                </td>
              </tr>`.key(g.id),
            )}
          </tbody>
        </table>
      </glk-table>
      <glk-status tone="info" size="sm">${t("groups.hint")}</glk-status>`,
    { label: t("groups.title") },
  );
}

function groupSheet(host: AccessHost) {
  // There only while it is open: its fields would stand beside the token sheet's "Name"
  if (host.groupSheet === "") return "";
  const renaming = host.groupSheet === "rename";
  return html`<glk-sheet
    close-label="${t("common.close")}"
    placement="end"
    dismissible
    title="${renaming ? t("groups.rename_title", { name: groupName(host, host.groupId) }) : t("groups.new")}"
    open
    onglk-close=${(h: AccessHost) => {
      h.groupSheet = "";
    }}
  >
    <div class="e-stack">
      ${renaming
        ? ""
        : html`<glk-input
            label="${t("groups.id")}"
            placeholder="${t("groups.id_ph")}"
            value="${host.groupId}"
            hint="${t("groups.id_hint")}"
            onglk-input=${(h: AccessHost, e: Event) => {
              h.groupId = valueOf(e).trim();
            }}
          ></glk-input>`}
      <glk-input
        label="${t("groups.name")}"
        placeholder="${t("groups.name_ph")}"
        value="${host.groupName}"
        onglk-input=${(h: AccessHost, e: Event) => {
          h.groupName = valueOf(e).trim();
        }}
      ></glk-input>
    </div>
    <glk-button slot="actions" variant="primary" disabled="${!host.groupName || (!renaming && !host.groupId) || host.groupBusy}" onclick=${(h: AccessHost) => h.saveGroup()}
      >${icon.check()} ${renaming ? t("groups.save_name") : t("groups.create")}</glk-button
    >
  </glk-sheet>`;
}

/** The mark of a token or an OAuth access with full rights: it may do what the start token may, except managing tokens */
function fullBadge(tk: TokenRow) {
  return tk.scope?.rights === "full" ? html`<glk-badge size="sm" variant="warning">${t("conn.badge_full")}</glk-badge>` : "";
}

async function loadTokens(host: AccessHost): Promise<void> {
  try {
    host.tokens = (await api.tokens()).tokens;
    // The head of the place says how many there are
    host.dispatchEvent(new CustomEvent("place-count", { detail: host.tokens.length }));
  } catch (err) {
    // A token limited to groups manages no tokens: the list stays empty without an alarm
    if (err instanceof ApiError && err.status === 403) return;
    toast(message(err), "error");
  }
}

export const ConnAccess = define<AccessHost>({
  tag: "ah-conn-access",
  locale: "",
  operations: {
    value: 0,
    connect: (host) => {
      // Every operation of the catalog is a REST route and an MCP tool at once (the parity test makes sure)
      api
        .operationCount()
        .then((n) => {
          (host as AccessHost).operations = n;
        })
        .catch(() => undefined);
    },
  },
  oauth: {
    value: undefined,
    connect: (host) => {
      // The address the server's metadata names (ERGANDO_PUBLIC_URL), without the language: the UI adds its own
      api
        .oauthResource("en")
        .then((resource) => {
          (host as AccessHost).oauth = resource ? resource.replace(/\?.*$/, "") : null;
        })
        .catch(() => {
          (host as AccessHost).oauth = null;
        });
    },
  },
  tokens: {
    value: [] as TokenRow[],
    connect: (host) => {
      void loadTokens(host as AccessHost);
    },
  },
  newOpen: false,
  newName: "",
  newFull: false,
  made: undefined,
  creating: false,
  revoking: undefined,
  groups: {
    value: [] as GroupRow[],
    connect: (host) => {
      void loadGroups(host as AccessHost);
    },
  },
  newGroups: { value: [] as string[] },
  groupsLimited: false,
  groupSheet: "",
  groupId: "",
  groupName: "",
  groupBusy: false,
  groupDeleting: undefined,
  saveGroup: (host) => async () => {
    if (host.groupBusy) return;
    host.groupBusy = true;
    try {
      if (host.groupSheet === "rename") {
        const res = await api.renameGroup(host.groupId, host.groupName);
        toast(t("groups.renamed", { name: res.group.name }), "success");
      } else {
        const res = await api.createGroup(host.groupId, host.groupName);
        toast(t("groups.created", { name: res.group.name }), "success");
      }
      host.groupSheet = "";
      await loadGroups(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.groupBusy = false;
    }
  },
  askDeleteGroup: (host) => async (row: GroupRow) => {
    try {
      // The preview refuses a group that is not empty or that a token names, and says why
      const res = await api.deleteGroup(row.id);
      if (res.confirm_token) host.groupDeleting = { row, token: res.confirm_token };
    } catch (err) {
      toast(message(err), "error");
    }
  },
  deleteGroup: (host) => async () => {
    const del = host.groupDeleting;
    if (!del) return;
    host.groupDeleting = undefined;
    try {
      await api.deleteGroup(del.row.id, del.token);
      toast(t("groups.deleted", { name: del.row.name }), "success");
      await loadGroups(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  create: (host) => async () => {
    if (!host.newName || host.creating) return;
    host.creating = true;
    try {
      const res = await api.createToken(host.newName, host.newFull ? "full" : "standard", host.newGroups);
      host.made = { name: res.name, token: res.token, full: res.scope?.rights === "full" };
      await loadTokens(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.creating = false;
    }
  },
  revoke: (host) => async () => {
    const tk = host.revoking;
    if (!tk) return;
    host.revoking = undefined;
    try {
      await api.revokeToken(tk.id);
      toast(t(tk.kind === "oauth" ? "conn.oauth_revoked_done" : "conn.revoked_done", { name: tk.name }), "success");
      await loadTokens(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  render: (host) => {
    // ?lang= gives the tool titles the language of this UI; quoted, because zsh reads ? as a pattern.
    // With OAuth the address is the public one its metadata names: there clients sign in
    const url = `${host.oauth ?? `${location.origin}/mcp`}?lang=${locale()}`;
    const signIn = `claude mcp add --transport http ergando "${url}"`;
    const command = `${signIn} \\\n  --header "Authorization: Bearer $ERGANDO_TOKEN"`;
    return html`<div class="e-panes e-panes--even" data-locale="${host.locale}">
      ${pane(
        html`<h2 class="e-pane-title">${t("conn.mcp")}</h2>
          <span class="e-grow"></span>
          <glk-badge variant="success">${t("conn.ready")}</glk-badge>`,
        html`<p class="ah-muted">${t("conn.mcp_text")}</p>
          <glk-code inline copy caption="${t("conn.mcp_url")}" text="${url}"></glk-code>
          ${host.oauth === null
            ? html`<glk-status tone="warning" size="sm">${t("conn.oauth_off")}</glk-status>
                <glk-code copy caption="${t("conn.mcp_claude")}" text="${command}"></glk-code>`
            : html`<section class="e-sec" aria-label="${t("conn.oauth_claude_ai")}">
                  <h3 class="e-sec-title">${t("conn.oauth_claude_ai")}</h3>
                  <ol class="e-steps">
                    <li>${t("conn.oauth_claude_ai_1")}</li>
                    <li>${t("conn.oauth_claude_ai_2")}</li>
                    <li>${t("conn.oauth_claude_ai_3")}</li>
                  </ol>
                </section>
                <section class="e-sec" aria-label="${t("conn.mcp_claude")}">
                  <h3 class="e-sec-title">${t("conn.mcp_claude")}</h3>
                  <glk-code copy caption="${t("conn.oauth_claude_code")}" text="${signIn}"></glk-code>
                  <p class="ah-muted">${t("conn.oauth_claude_code_auth")}</p>
                  <glk-code copy caption="${t("conn.oauth_with_token")}" text="${command}"></glk-code>
                </section>`}
          <dl class="e-kv">
            <dt>${t("conn.mcp_parity")}</dt>
            <dd>${host.operations > 0 ? t("conn.mcp_parity_text", { count: host.operations }) : "…"}</dd>
            <dt>${t("conn.mcp_lang")}</dt>
            <dd>${t("conn.mcp_lang_text")}</dd>
            <dt>${t("conn.mcp_described")}</dt>
            <dd><span class="e-mono">/api/openapi.json</span> · <span class="e-mono">docs/MCP.md</span></dd>
          </dl>
          <glk-status tone="info" size="sm">${t("conn.mcp_hint")}</glk-status>`,
        { label: t("conn.mcp") },
      )}
      ${pane(
        html`<h2 class="e-pane-title">${t("conn.tokens")}</h2>
          <span class="e-grow"></span>
          ${host.groupsLimited
            ? ""
            : html`<glk-button
            variant="secondary"
            size="sm auto"
            onclick=${(h: AccessHost) => {
              h.newOpen = true;
              h.newName = "";
              h.newFull = false;
              h.newGroups = [];
              h.made = undefined;
            }}
            >${icon.plus()} ${t("conn.token_new")}</glk-button
          >`}`,
        host.groupsLimited
          ? html`<glk-status tone="info" size="sm">${t("conn.tokens_group_limited")}</glk-status>`
          : html`<glk-table>
          <table>
            <thead>
              <tr>
                <th>${t("conn.t_name")}</th>
                <th>${t("conn.t_created")}</th>
                <th>${t("conn.t_used")}</th>
                <th class="glass-table__actions" aria-label="${t("conn.revoke")}"></th>
              </tr>
            </thead>
            <tbody>
              ${host.tokens.map(
                (tk) => html`<tr data-key="${tk.id}">
                  <td>
                    ${tk.kind === "oauth"
                      ? html`<div class="e-cell">
                          <span class="e-cell-line"><strong>${tk.name}</strong><glk-badge size="sm" variant="primary">OAuth</glk-badge>${fullBadge(tk)}</span>
                          <span class="e-cell-sub">${tk.client_host ?? ""}${tk.client_verified ? ` · ${t("conn.oauth_checked")}` : ""}</span>
                        </div>`
                      : html`<div class="e-cell">
                          <span class="e-cell-line"><strong>${tk.name}</strong>${fullBadge(tk)}${groupBadges(host, tk)}</span>
                          <span class="e-cell-sub e-mono">${tk.prefix}…</span>
                        </div>`}
                  </td>
                  <td class="ah-muted">${dateTime(tk.created_at)}</td>
                  <td class="ah-muted">${tk.revoked_at
                    ? t("conn.revoked", { date: dateTime(tk.revoked_at) })
                    : tk.expires_at && Date.parse(tk.expires_at) <= Date.now()
                      ? t("conn.oauth_expired", { date: dateTime(tk.expires_at) })
                      : tk.last_used_at
                        ? `${dateTime(tk.last_used_at)}${tk.last_used_via ? ` · ${tk.last_used_via === "mcp" ? "MCP" : tk.last_used_via === "ui" ? t("conn.via_ui") : "REST"}` : ""}`
                        : t("conn.never_used")}</td>
                  <td class="glass-table__actions">
                    ${tk.revoked_at
                      ? ""
                      : tip(
                          t(tk.kind === "oauth" ? "conn.oauth_revoke_label" : "conn.revoke_label", { name: tk.name }),
                          html`<glk-button
                            slot="trigger" aria-label="${t(tk.kind === "oauth" ? "conn.oauth_revoke_label" : "conn.revoke_label", { name: tk.name })}"
                            variant="tertiary"
                            size="sm icon"
                            onclick=${(h: AccessHost) => {
                              h.revoking = tk;
                            }}
                            >${icon.discard()}</glk-button
                          >`,
                          "top",
                        )}
                  </td>
                </tr>`.key(tk.id),
              )}
            </tbody>
          </table>
          <glk-empty slot="empty" title="${t("conn.no_tokens")}"></glk-empty>
        </glk-table>
        <glk-status tone="info" size="sm">${t("conn.tokens_hint")}</glk-status>`,
        { label: t("conn.tokens") },
      )}
      <glk-sheet close-label="${t("common.close")}"
        placement="end"
        dismissible
        title="${t("conn.token_new")}"
        open="${host.newOpen}"
        onglk-close=${(h: AccessHost) => {
          h.newOpen = false;
          h.made = undefined;
        }}
      >
        ${host.made
          ? html`<div class="e-stack">
              <glk-status tone="warning">${t("conn.token_once")}</glk-status>
              ${host.made.full ? html`<glk-status tone="warning">${t("conn.token_made_full")}</glk-status>` : ""}
              <glk-code inline copy caption="${host.made.name}" text="${host.made.token}"></glk-code>
            </div>`
          : html`<div class="e-stack">
              <glk-input
                label="${t("form.name")}"
                placeholder="Claude Code"
                value="${host.newName}"
                hint="${t("conn.token_name_hint")}"
                onglk-input=${(h: AccessHost, e: Event) => {
                  h.newName = valueOf(e).trim();
                }}
              ></glk-input>
              <div class="e-field">
                <glk-checkbox
                  label="${t("conn.token_full")}"
                  checked="${host.newFull}"
                  onglk-change=${(h: AccessHost, e: CustomEvent<{ checked: boolean }>) => {
                    h.newFull = e.detail.checked;
                  }}
                ></glk-checkbox>
                <span class="e-hint">${t("conn.token_full_hint")}</span>
              </div>
              ${host.newFull ? html`<glk-status tone="warning" size="sm">${t("conn.token_full_warning")}</glk-status>` : ""}
              ${host.groups.length > 1
                ? html`<fieldset class="e-field e-fieldset">
                    <legend class="e-label">${t("conn.token_groups")}</legend>
                    ${host.groups.map(
                      (g) => html`<glk-checkbox
                        label="${g.name}"
                        checked="${host.newGroups.includes(g.id)}"
                        onglk-change=${(h: AccessHost, e: CustomEvent<{ checked: boolean }>) => {
                          h.newGroups = e.detail.checked ? [...h.newGroups.filter((x) => x !== g.id), g.id] : h.newGroups.filter((x) => x !== g.id);
                        }}
                      ></glk-checkbox>`,
                    )}
                    <span class="e-hint">${t("conn.token_groups_hint")}</span>
                  </fieldset>`
                : ""}
            </div>`}
        ${host.made
          ? html`<glk-button
              slot="actions"
              variant="primary"
              onclick=${(h: AccessHost) => {
                h.newOpen = false;
                h.made = undefined;
              }}
              >${icon.check()} ${t("conn.token_copied")}</glk-button
            >`
          : html`<glk-button slot="actions" variant="primary" disabled="${!host.newName || host.creating}" onclick=${(h: AccessHost) => h.create()}
              >${icon.key()} ${t("conn.token_make")}</glk-button
            >`}
      </glk-sheet>
      ${host.groupsLimited ? "" : html`${groupsPane(host)}${groupSheet(host)}`}
      ${modal<AccessHost>(
        Boolean(host.groupDeleting),
        t("groups.delete_title", { name: host.groupDeleting?.row.name ?? "" }),
        t("groups.delete_text"),
        t("blocks.delete"),
        (h) => void h.deleteGroup(),
        (h) => {
          h.groupDeleting = undefined;
        },
      )}
      ${modal<AccessHost>(
        Boolean(host.revoking),
        t(host.revoking?.kind === "oauth" ? "conn.oauth_revoke_title" : "conn.revoke_title", { name: host.revoking?.name ?? "" }),
        t(host.revoking?.kind === "oauth" ? "conn.oauth_revoke_text" : "conn.revoke_text"),
        t("conn.revoke"),
        (h) => void h.revoke(),
        (h) => {
          h.revoking = undefined;
        },
      )}
    </div>`;
  },
});
