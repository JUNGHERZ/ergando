// Outgoing webhooks (Connections · Webhooks): the subscriptions in a list, the
// one picked beside it with its events, the agents it is for and its deliveries
// in a table — when, what, which run, the answer, how many tries and the
// delivery id a receiver tells doubles apart by. A new subscription shows its
// signing secret this once. Creating, changing, testing and deleting take the
// start token; the server says so to anyone else.

import { define, html } from "hybrids";
import { about, backToList, openOnPhone, pageFocus, pane, phonePage, tile } from "./panes.js";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { toast } from "./toast.js";
import { dateTime, t } from "./i18n/index.js";
import { api, WEBHOOK_EVENTS, type DeliveryRow, type WebhookEvent, type WebhookRow } from "./api.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const valueOf = (e: Event): string => {
  const detail = (e as CustomEvent<{ value?: unknown }>).detail;
  if (detail && typeof detail === "object" && typeof detail.value === "string") return detail.value;
  return String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
};

/** The host of an address, as the list names a subscription */
/** The state of a subscription's newest delivery as a dot in the list: delivered, failed or given up, on its way */
function deliveryDot(r: WebhookRow) {
  const d = r.last_delivery;
  if (!d) return "";
  const bad = d.state === "failed" || d.state === "given_up" || d.state === "cancelled";
  const ok = d.state === "delivered";
  const label = t(ok ? "hooks.last_ok" : bad ? "hooks.last_failed" : "hooks.last_pending", { status: d.status ?? "–" });
  return html`<span slot="trailing" class="${ok ? "e-dot e-dot--ok" : bad ? "e-dot e-dot--err" : "e-dot e-dot--warn"}" title="${label}" role="img" aria-label="${label}"></span>`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** How often the deliveries of the subscription shown are read again: the sender works beside the view */
const DELIVERIES_EVERY_MS = 10_000;

interface Draft {
  url: string;
  events: WebhookEvent[];
  agents: string[];
  description: string;
}

interface HooksHost extends HTMLElement {
  /** Opened from the list on a phone: the opened thing is the page */
  paged: boolean;
  locale: string;
  rows: WebhookRow[];
  /** The agents there are, to pick from */
  agentNames: string[];
  selected: string;
  deliveries: DeliveryRow[];
  testing: boolean;
  saving: boolean;
  newOpen: boolean;
  draft: Draft;
  creating: boolean;
  /** The subscription just made, with its secret: shown this once */
  made?: { host: string; secret: string };
  deleting?: WebhookRow;
  pick(id: string): Promise<void>;
  create(): Promise<void>;
  test(): Promise<void>;
  change(c: { events?: WebhookEvent[]; agents?: string[] }): Promise<void>;
  discard(): Promise<void>;
}

const EMPTY: Draft = { url: "", events: ["run.finished", "run.failed", "run.escalated"], agents: [], description: "" };

const timers = new WeakMap<HTMLElement, ReturnType<typeof setInterval>>();

async function loadRows(host: HooksHost): Promise<void> {
  try {
    host.rows = (await api.webhooks()).webhooks;
    host.dispatchEvent(new CustomEvent("place-count", { detail: host.rows.length }));
    if (!host.rows.some((r) => r.id === host.selected)) {
      host.selected = host.rows[0]?.id ?? "";
      host.deliveries = [];
    }
    if (host.selected) await loadDeliveries(host);
  } catch (err) {
    toast(message(err), "error");
  }
}

async function loadDeliveries(host: HooksHost): Promise<void> {
  const id = host.selected;
  if (!id) return;
  try {
    const rows = (await api.webhookDeliveries(id)).deliveries;
    if (host.selected === id) host.deliveries = rows;
  } catch {
    // the table keeps what it shows until the next read
  }
}

async function loadAgents(host: HooksHost): Promise<void> {
  try {
    host.agentNames = (await api.agents()).agents.map((a) => a.name).sort();
  } catch {
    // picking agents waits for the next look
  }
}

/** The answer of a delivery's last try, as the table shows it */
function answer(d: DeliveryRow) {
  const last = d.attempts[d.attempts.length - 1];
  if (d.state === "cancelled") return html`<glk-badge>${t("hooks.st_cancelled")}</glk-badge>`;
  if (!last) return html`<glk-badge>${t("hooks.st_pending")}</glk-badge>`;
  const text = last.status !== null ? `${last.status} · ${last.ms} ms` : (last.error ?? t("hooks.no_answer")).slice(0, 60);
  const variant = d.state === "delivered" ? "success" : d.state === "failed" ? "error" : "warning";
  return html`<glk-badge variant="${variant}" title="${last.error ?? ""}">${text}</glk-badge>`;
}

function toggled<T extends string>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((x) => x !== value) : [...list, value];
}

/** Chips that each switch on and off (GlassKit's interactive badges, several picked at once; the badge's button says whether it is pressed) */
function toggles<V extends string>(label: string, options: readonly V[], picked: readonly V[], flip: (h: HooksHost, v: V) => void, mono = false) {
  return html`<div class="e-chips" role="group" aria-label="${label}">
    ${options.map(
      (o) => html`<glk-badge interactive selected="${picked.includes(o)}" onglk-click=${(h: HooksHost) => flip(h, o)}
        >${mono ? html`<span class="e-mono">${o}</span>` : o}</glk-badge
      >`,
    )}
  </div>`;
}

function detail(host: HooksHost) {
  const hook = host.rows.find((r) => r.id === host.selected);
  if (!hook) {
    return pane(
      null,
      html`<glk-empty title="${t("hooks.none")}" text="${t("hooks.none_text")}"
        >${icon.webhook()}<glk-button slot="action" variant="primary" onclick=${(h: HooksHost) => openNew(h)}>${icon.plus()} ${t("hooks.new")}</glk-button>
      </glk-empty>`,
      { label: t("hooks.title") },
    );
  }
  const agentOptions = [...new Set([...host.agentNames, ...hook.agents])];
  // Its description below the first row, two lines until "Show more", as a skill bundle's: in the title's row it
  // would push the badge and the address into a column beside the actions
  return pane(
    html`${backToList<HooksHost>(t("common.back_list"))}${tile(icon.webhook(), "k2")}
      <div class="e-cell e-hook-title">
        <div class="ah-rowflex">
          <h2 class="e-pane-title">${hostOf(hook.url)}</h2>
          <glk-badge variant="success">${t("hooks.active")}</glk-badge>
        </div>
        <span class="e-cell-sub e-mono e-clip" title="${hook.url}">${hook.url}</span>
      </div>
      <glk-button variant="secondary" size="sm auto" disabled="${host.testing}" onclick=${(h: HooksHost) => h.test()}>${icon.send()} ${t("hooks.send_test")}</glk-button>
      ${tip(
        t("hooks.delete"),
        html`<glk-button
          slot="trigger" aria-label="${t("hooks.delete")}"
          variant="tertiary"
          size="sm icon"
          onclick=${(h: HooksHost) => {
            h.deleting = hook;
          }}
          >${icon.discard()}</glk-button
        >`,
      )}
      ${about(hook.description)}`,
    html`<div class="e-stack">
      <div class="e-grid2">
        <div class="e-field">
          <span class="e-label">${t("hooks.events")}</span>
          ${toggles<WebhookEvent>(
            t("hooks.events"),
            WEBHOOK_EVENTS,
            hook.events,
            (h, v) => {
              const next = toggled(hook.events, v);
              if (next.length === 0) toast(t("hooks.one_event"), "warning");
              else void h.change({ events: next });
            },
            true,
          )}
        </div>
        <div class="e-field">
          <span class="e-label">${t("hooks.agents")}</span>
          ${agentOptions.length > 0
            ? toggles<string>(t("hooks.agents"), agentOptions, hook.agents, (h, v) => {
                // Taking away the last agent would widen the subscription to every agent: that is a button of its own
                const next = toggled(hook.agents, v);
                if (next.length === 0) toast(t("hooks.one_agent"), "warning");
                else void h.change({ agents: next });
              })
            : ""}
          <span class="e-hint">${hook.agents.length === 0 ? t("hooks.all_agents") : t("hooks.only_these", { count: hook.agents.length })}</span>
          ${hook.agents.length > 0
            ? html`<div class="ah-rowflex">
                <glk-button variant="tertiary" size="sm auto" onclick=${(h: HooksHost) => void h.change({ agents: [] })}>${t("hooks.for_all_agents")}</glk-button>
              </div>`
            : ""}
        </div>
      </div>
      <div class="ah-rowflex ah-between">
        <h3 class="e-pane-title">${t("hooks.deliveries")}</h3>
        <span class="e-hint">${t("hooks.deliveries_note")}</span>
      </div>
      <glk-table>
        <table>
          <thead>
            <tr>
              <th>${t("hooks.c_time")}</th>
              <th>${t("hooks.c_event")}</th>
              <th>${t("hooks.c_run")}</th>
              <th>${t("hooks.c_answer")}</th>
              <th class="glass-table__num">${t("hooks.c_tries")}</th>
              <th>${t("hooks.c_id")}</th>
            </tr>
          </thead>
          <tbody>
            ${host.deliveries.map(
              (d) => html`<tr data-key="${d.id}">
                <td class="ah-muted">${dateTime(d.created_at)}</td>
                <td><span class="e-mono">${d.event}</span></td>
                <td>${d.run_id ? html`<span class="e-mono" title="${d.run_id}">…${d.run_id.slice(-8)}</span>` : t("hooks.ping")}</td>
                <td>${answer(d)}</td>
                <td class="glass-table__num">${d.attempts.length}</td>
                <td><span class="e-mono ah-muted" title="${d.id}">…${d.id.slice(-8)}</span></td>
              </tr>`.key(d.id),
            )}
          </tbody>
        </table>
        <glk-empty slot="empty" title="${t("hooks.no_deliveries")}"></glk-empty>
      </glk-table>
      <glk-status tone="info" size="sm">${t("hooks.signed")}</glk-status>
    </div>`,
    { label: hostOf(hook.url), cls: "e-pane--wrap-head" },
  );
}

function openNew(host: HooksHost): void {
  host.newOpen = true;
  host.made = undefined;
  host.draft = { ...EMPTY, events: [...EMPTY.events], agents: [] };
}

function newSheet(host: HooksHost) {
  const d = host.draft;
  return html`<glk-sheet close-label="${t("common.close")}"
    placement="end"
    dismissible
    title="${host.made ? t("hooks.made_title") : t("hooks.new")}"
    open="${host.newOpen}"
    onglk-close=${(h: HooksHost) => {
      h.newOpen = false;
      h.made = undefined;
    }}
  >
    ${host.made
      ? html`<span slot="subtitle">${host.made.host}</span>
          <div class="e-stack">
            <glk-status tone="warning">${t("hooks.secret_once")}</glk-status>
            <glk-code inline copy caption="${t("hooks.secret")}" text="${host.made.secret}"></glk-code>
            <glk-status tone="info" size="sm">${t("hooks.https_only")}</glk-status>
          </div>
          <glk-button
            slot="actions"
            variant="primary"
            onclick=${(h: HooksHost) => {
              h.newOpen = false;
              h.made = undefined;
            }}
            >${icon.check()} ${t("hooks.copied")}</glk-button
          >`
      : html`<div class="e-stack">
            <glk-input
              label="${t("hooks.url")}"
              placeholder="https://hooks.example.com/ergando"
              value="${d.url}"
              hint="${t("hooks.url_hint")}"
              onglk-input=${(h: HooksHost, e: Event) => {
                h.draft = { ...h.draft, url: valueOf(e).trim() };
              }}
            ></glk-input>
            <div class="e-field">
              <span class="e-label">${t("hooks.events")}</span>
              ${WEBHOOK_EVENTS.map(
                (e) => html`<glk-checkbox
                  class="e-mono-label"
                  label="${e}"
                  checked="${d.events.includes(e)}"
                  onglk-change=${(h: HooksHost) => {
                    h.draft = { ...h.draft, events: toggled(h.draft.events, e) };
                  }}
                ></glk-checkbox>`,
              )}
            </div>
            ${host.agentNames.length > 0
              ? html`<div class="e-field">
                  <span class="e-label">${t("hooks.agents")}</span>
                  ${host.agentNames.map(
                    (a) => html`<glk-checkbox
                      label="${a}"
                      checked="${d.agents.includes(a)}"
                      onglk-change=${(h: HooksHost) => {
                        h.draft = { ...h.draft, agents: toggled(h.draft.agents, a) };
                      }}
                    ></glk-checkbox>`,
                  )}
                  <span class="e-hint">${t("hooks.agents_hint")}</span>
                </div>`
              : ""}
            <glk-input
              label="${t("hooks.description")}"
              placeholder="n8n"
              value="${d.description}"
              onglk-input=${(h: HooksHost, e: Event) => {
                h.draft = { ...h.draft, description: valueOf(e) };
              }}
            ></glk-input>
          </div>
          <glk-button slot="actions" variant="primary" disabled="${!d.url || d.events.length === 0 || host.creating}" onclick=${(h: HooksHost) => h.create()}
            >${icon.plus()} ${t("hooks.create")}</glk-button
          >`}
  </glk-sheet>`;
}

export const ConnHooks = define<HooksHost>({
  tag: "ah-conn-hooks",
  paged: { value: false, observe: pageFocus },
  locale: "",
  rows: {
    value: [] as WebhookRow[],
    connect: (host) => {
      const h = host as HooksHost;
      void loadRows(h);
      void loadAgents(h);
      // The sender posts beside the view: the table of the one shown follows
      timers.set(
        host,
        setInterval(() => void loadDeliveries(h), DELIVERIES_EVERY_MS),
      );
      return () => {
        clearInterval(timers.get(host));
        timers.delete(host);
      };
    },
  },
  agentNames: { value: [] as string[] },
  selected: "",
  deliveries: { value: [] as DeliveryRow[] },
  testing: false,
  saving: false,
  newOpen: false,
  draft: { value: { ...EMPTY } as Draft },
  creating: false,
  made: undefined,
  deleting: undefined,
  pick: (host) => async (id: string) => {
    host.selected = id;
    host.deliveries = [];
    await loadDeliveries(host);
  },
  create: (host) => async () => {
    if (host.creating) return;
    host.creating = true;
    try {
      const d = host.draft;
      const res = await api.createWebhook({ url: d.url, events: d.events, agents: d.agents, ...(d.description.trim() ? { description: d.description.trim() } : {}) });
      host.made = { host: hostOf(res.webhook.url), secret: res.secret };
      host.selected = res.webhook.id;
      await loadRows(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.creating = false;
    }
  },
  test: (host) => async () => {
    const id = host.selected;
    if (!id || host.testing) return;
    host.testing = true;
    try {
      const res = await api.testWebhook(id);
      if (res.ok) toast(t("hooks.test_ok", { status: res.status ?? 0, ms: res.ms }), "success");
      else toast(t("hooks.test_fail", { error: res.error ?? `HTTP ${res.status ?? "–"}` }), "error");
      await loadDeliveries(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.testing = false;
    }
  },
  change: (host) => async (c) => {
    const id = host.selected;
    if (!id || host.saving) return;
    host.saving = true;
    try {
      const res = await api.updateWebhook(id, c);
      host.rows = host.rows.map((r) => (r.id === id ? res.webhook : r));
      toast(t("hooks.saved"), "success");
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  discard: (host) => async () => {
    const hook = host.deleting;
    if (!hook) return;
    host.deleting = undefined;
    try {
      await api.deleteWebhook(hook.id);
      toast(t("hooks.deleted"), "success");
      await loadRows(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  render: (host) => html`<div class="e-panes e-panes--two" data-locale="${host.locale}" data-page="${phonePage(host, host.rows.length)}" onclick=${openOnPhone}>
    ${pane(
      html`<h2 class="e-pane-title">${t("hooks.title")}</h2>
        <span class="e-grow"></span>
        ${tip(t("hooks.new"), html`<glk-button slot="trigger" aria-label="${t("hooks.new")}" variant="tertiary" size="sm icon" onclick=${(h: HooksHost) => openNew(h)}>${icon.plus()}</glk-button>`)}`,
      html`<glk-list bare>
        ${host.rows.map(
          (r) => html`<glk-list-item
            interactive
            selected="${host.selected === r.id}"
            title="${hostOf(r.url)}"
            subtitle="${`${r.description ? `${r.description} · ` : ""}${r.events.join(" · ")} · ${r.agents.length === 0 ? t("hooks.all_agents") : r.agents.join(", ")}`}"
            onclick=${(h: HooksHost) => h.pick(r.id)}
            >${tile(icon.webhook(), "k2", "leading")}${deliveryDot(r)}</glk-list-item
          >`.key(r.id),
        )}
      </glk-list>`,
      { list: true, label: t("hooks.title") },
    )}
    ${detail(host)} ${newSheet(host)}
    <glk-modal close-label="${t("common.close")}"
      open="${Boolean(host.deleting)}"
      title="${t("hooks.delete_title", { host: host.deleting ? hostOf(host.deleting.url) : "" })}"
      onglk-close=${(h: HooksHost) => {
        h.deleting = undefined;
      }}
    >
      <p>${t("hooks.delete_text")}</p>
      <div slot="actions">
        <button
          class="glass-modal__action"
          type="button"
          onclick=${(h: HooksHost) => {
            h.deleting = undefined;
          }}
        >
          ${t("common.cancel")}
        </button>
        <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${(h: HooksHost) => void h.discard()}>${t("hooks.delete")}</button>
      </div>
    </glk-modal>
  </div>`,
});
