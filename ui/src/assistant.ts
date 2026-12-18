// The assistant in the web UI and "Filter with a sentence" above the
// runs and the agents. The button "Assistent" in a place's head, beside the "?", opens a sheet at the end (on a
// phone the whole screen): the conversation with the assistant — its words as Markdown, a compact row per
// operation it called ("agents.create ✓ rechnungseingang", the object a link), a card per call it only proposed —
// and a field for the next message. Everything goes through the public API: assistant.ask, assistant.conversation,
// and for a proposal the operation's own REST route, which the person runs with a click (a delete in two steps:
// the preview, then the confirmation); what came of it goes back into the conversation. While a message is worked
// on, the sheet reads the conversation every 1.5 seconds, so each step shows as it happens. The sheet remembers
// the open conversation per browser; "New conversation" begins another.
//
// A card runs only while the conversation is free (no message at work), and what came of it is kept in
// the browser until the conversation has it: a card that ran is never offered again, also after a failed report
// or a reload; the report goes again until it gets through. "New conversation" drops whatever was still read for
// the old one. After a click on a card the focus goes to what came of it.
//
// A card may name entries of the vault its document refers to (a source's password, an MCP server's key):
// "Set value" opens the vault's own sheet for that entry, and the value goes from the person straight into the
// vault (credentials.set), never through the assistant. A card that connects outside names the host it reaches,
// large, as a consent page does.
//
// Nothing of a conversation goes through innerHTML: the Markdown is read by markdown.ts and built from Hybrids
// templates, whose values are text, and a link leads only to a chapter of the handbook.

import { define, html } from "hybrids";
import {
  api,
  ApiError,
  type AssistantConversation,
  type AssistantEntry,
  type AssistantSecret,
  type AssistantStatus,
  type AssistantTarget,
  type AssistantWhy,
  type ProposalOutcome,
  type SentenceFilter,
  type SentencePlace,
} from "./api.js";
import { icon } from "./icons.js";
import { tip, tipFor } from "./tip.js";
import { toast } from "./toast.js";
import { dateTime, t, type MessageKey } from "./i18n/index.js";
import { chapterLink, parseMarkdown, type Block, type Inline } from "./markdown.js";
import { chapterHref } from "./handbook.js";
import { valueSheet, type SetTarget } from "./vault.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Where the browser keeps the open conversation */
const STORE_KEY = "ergando.assistant";
/** Where it keeps what came of proposals the conversation has not taken yet: conversation → proposal → outcome */
const OUTCOMES_KEY = "ergando.assistant.outcomes";
/** How often an outcome not reported yet is sent again */
const RETRY_MS = 5000;
/** How often the sheet reads a conversation while a message is worked on */
const POLL_MS = 1500;
/** How long it follows a message whose request broke off (the server gives one five minutes) */
const FOLLOW_MS = 6 * 60_000;
/** The most of a proposal's result the conversation is told */
const RESULT_MAX = 32 * 1024;
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// ---------- Whether the assistant can run here ----------

let statusLoad: Promise<AssistantStatus | null> | null = null;

/** assistant.status, asked once per page (again with `fresh`); null when it could not be asked */
export function assistantStatus(fresh = false): Promise<AssistantStatus | null> {
  if (!statusLoad || fresh) statusLoad = api.assistantStatus().catch(() => null);
  return statusLoad;
}

/** The model in words: "claude-opus-5-5" on the default provider, "lokal · llama3" on another */
export function modelText(m: { provider: string; model: string } | null | undefined): string {
  if (!m) return "";
  return m.provider ? `${m.provider} · ${m.model}` : m.model;
}

// ---------- The conversation the browser keeps ----------

function storedConversation(): string {
  try {
    return localStorage.getItem(STORE_KEY) ?? "";
  } catch {
    return "";
  }
}

function storeConversation(id: string): void {
  try {
    if (id) localStorage.setItem(STORE_KEY, id);
    else localStorage.removeItem(STORE_KEY);
  } catch {
    // the conversation holds for this page only
  }
}

type Unreported = Record<string, Record<string, ProposalOutcome>>;

function storedOutcomes(): Unreported {
  try {
    const v = JSON.parse(localStorage.getItem(OUTCOMES_KEY) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Unreported) : {};
  } catch {
    return {};
  }
}

/** Outcomes kept for this page when the browser keeps none */
let pageOutcomes: Unreported = {};

function outcomesNow(): Unreported {
  const stored = storedOutcomes();
  return Object.keys(stored).length > 0 ? stored : pageOutcomes;
}

function writeOutcomes(all: Unreported): void {
  pageOutcomes = all;
  try {
    if (Object.keys(all).length > 0) localStorage.setItem(OUTCOMES_KEY, JSON.stringify(all));
    else localStorage.removeItem(OUTCOMES_KEY);
  } catch {
    // kept for this page only
  }
}

/** What came of a proposal, kept before it is reported: a reload in between does not offer the card again */
function keepOutcome(conversation: string, outcome: ProposalOutcome): void {
  const all = outcomesNow();
  writeOutcomes({ ...all, [conversation]: { ...(all[conversation] ?? {}), [outcome.proposal]: outcome } });
}

function forgetOutcome(conversation: string, proposal: string): void {
  const all = { ...outcomesNow() };
  const left = { ...(all[conversation] ?? {}) };
  delete left[proposal];
  if (Object.keys(left).length > 0) all[conversation] = left;
  else delete all[conversation];
  writeOutcomes(all);
}

/** A new conversation's id, chosen here so the sheet can read it while its first message runs */
function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Pages served without TLS have no randomUUID; getRandomValues they have
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------- The sheet ----------

export interface AssistantSheet extends HTMLElement {
  locale: string;
  open: boolean;
  /**
   * Its content is in the document from opening until the sheet has slid out (glk-closed): a closed sheet holds no
   * field or button that a page's own controls could be mistaken for
   */
  shown: boolean;
  /** Where the person is when they ask, as the model reads it: "agents/rechnungseingang", "runs/list" */
  place: string;
  status: AssistantStatus | null;
  conversation: AssistantConversation | null;
  /** The conversation could not be read */
  loadError: string;
  /** The message being written */
  draft: string;
  /** A message on its way, shown until the conversation has it, and how many entries the conversation had then */
  sending: string;
  sentAt: number;
  error: string;
  /** The proposal being run, and a delete's preview waiting for its confirmation */
  running: string;
  confirm: { id: string; token: string; hint: string; preview: string } | null;
  /** What came of proposals of the open conversation that it has not taken yet: their cards ran */
  unreported: Record<string, ProposalOutcome> | null;
  /** The entry of the vault whose value a card sets: the vault's sheet "Set value" opens over the conversation */
  secretTarget: SetTarget | null;
  secretValue: string;
  secretSaving: boolean;
  /** Whether the entries the cards name have a value, as "<vault>/<entry>": read once per entry, then as set here */
  secretsSet: Record<string, boolean> | null;
  openSecret(secret: AssistantSecret): void;
  setSecret(): Promise<void>;
  show(place: string): void;
  send(): Promise<void>;
  fresh(): void;
  decide(id: string, how: "run" | "confirm" | "cancel" | "dismiss"): Promise<void>;
}

/** Each sheet's latest read: an answer to an older one is dropped */
const reads = new WeakMap<HTMLElement, number>();
/** Each sheet's generation: "New conversation" begins another, and whatever still reads or follows the old one stops */
const generations = new WeakMap<HTMLElement, number>();
const generation = (host: HTMLElement): number => generations.get(host) ?? 0;

async function read(host: AssistantSheet, id: string): Promise<AssistantConversation | null> {
  const mine = (reads.get(host) ?? 0) + 1;
  const gen = generation(host);
  reads.set(host, mine);
  try {
    const { conversation } = await api.assistantConversation(id);
    if (reads.get(host) !== mine || generation(host) !== gen) return null;
    // A conversation begun meanwhile ("New conversation") is not replaced by the old one
    if (host.conversation && host.conversation.id !== id) return null;
    host.conversation = conversation;
    host.loadError = "";
    return conversation;
  } catch (err) {
    if (reads.get(host) !== mine || generation(host) !== gen) return null;
    if (err instanceof ApiError && err.status === 404) {
      // Gone (30 days without a message) or another token's: a new one begins with the next message
      if (storedConversation() === id) storeConversation("");
      if (!host.conversation || host.conversation.id === id) host.conversation = null;
      return null;
    }
    host.loadError = message(err);
    return null;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads the conversation every 1.5 seconds until `stop` is called; each step shows as it happens */
function poll(host: AssistantSheet, id: string): () => void {
  let on = true;
  const gen = generation(host);
  void (async () => {
    while (on && generation(host) === gen) {
      await sleep(POLL_MS);
      if (on && host.isConnected && generation(host) === gen) await read(host, id);
    }
  })();
  return () => {
    on = false;
  };
}

/** A message whose request broke off (a proxy gave up on it) may still be worked on: followed until it is done */
async function follow(host: AssistantSheet, id: string): Promise<void> {
  const until = Date.now() + FOLLOW_MS;
  const gen = generation(host);
  for (;;) {
    const conv = await read(host, id);
    if (!conv || !conv.busy || Date.now() > until || !host.isConnected) return;
    await sleep(POLL_MS);
    if (generation(host) !== gen) return;
  }
}

/** The assistant changed something (a row of an operation that worked since `from`): the frame loads its place again */
function changedSince(host: AssistantSheet, from: number): void {
  const entries = host.conversation?.entries ?? [];
  if (entries.slice(from).some((e) => e.kind === "tool" && e.ok)) host.dispatchEvent(new CustomEvent("assistant-changed", { bubbles: true, composed: true }));
}

/** Keeps the newest entry in view after the conversation changed */
function toEnd(host: AssistantSheet): void {
  requestAnimationFrame(() => host.querySelector(".e-as-end")?.scrollIntoView({ block: "end" }));
}

/** A message is at work on the conversation (or on its way): its cards wait */
function atWork(host: AssistantSheet): boolean {
  return host.sending !== "" || Boolean(host.conversation?.busy);
}

/** The outcomes kept for the open conversation, as far as it has not taken them yet */
function syncUnreported(host: AssistantSheet): void {
  const conv = host.conversation;
  const kept = conv ? (outcomesNow()[conv.id] ?? {}) : {};
  const open: Record<string, ProposalOutcome> = {};
  for (const [id, o] of Object.entries(kept)) {
    const e = conv?.entries.find((x) => x.kind === "proposal" && x.id === id);
    // Taken (the card shows what came of it), or no card of it is left: forgotten
    if (conv && (!e || (e.kind === "proposal" && e.state !== "proposed"))) forgetOutcome(conv.id, id);
    else open[id] = o;
  }
  const next = Object.keys(open).length > 0 ? open : null;
  if (JSON.stringify(next) !== JSON.stringify(host.unreported)) host.unreported = next;
  if (next) retryOutcomes(host);
}

/** The entries of the vault the cards name, "<vault>/<entry>", with the card's secret */
function cardSecrets(conv: AssistantConversation | null): AssistantSecret[] {
  return (conv?.entries ?? []).flatMap((e) => (e.kind === "proposal" && e.state !== "dismissed" && e.state !== "failed" ? (e.secrets ?? []) : []));
}

/** Entries of the vault being read whether they have a value: each once per sheet */
const secretReads = new WeakMap<HTMLElement, Set<string>>();

/** Whether the entries the cards name have a value: read once per entry, so a card says "Value set" */
function syncSecrets(host: AssistantSheet): void {
  const known = host.secretsSet ?? {};
  const asked = secretReads.get(host) ?? new Set<string>();
  secretReads.set(host, asked);
  const vaults = [...new Set(cardSecrets(host.conversation).filter((x) => !(`${x.vault}/${x.entry}` in known) && !asked.has(`${x.vault}/${x.entry}`)).map((x) => x.vault))];
  for (const vault of vaults) {
    const refs = cardSecrets(host.conversation)
      .filter((x) => x.vault === vault)
      .map((x) => `${x.vault}/${x.entry}`);
    for (const ref of refs) asked.add(ref);
    void api
      .credentials(vault)
      .then((r) => {
        const set: Record<string, boolean> = {};
        for (const ref of refs) set[ref] = r.credentials.some((c) => `${c.vault}/${c.name}` === ref && c.set && !c.archived_at);
        // What was set here meanwhile stands
        host.secretsSet = { ...set, ...(host.secretsSet ?? {}) };
      })
      .catch(() => {
        // Not known (and not asked again): the card offers "Set value" without saying whether there is one
      });
  }
}

/**
 * What came of a proposal, into the conversation (no model is asked; it reads it with the next message). It is kept
 * in the browser first and forgotten once the conversation has it; a report that does not get through goes again
 */
async function report(host: AssistantSheet, conversation: string, outcome: ProposalOutcome, again = false): Promise<void> {
  keepOutcome(conversation, outcome);
  if (host.conversation?.id === conversation) syncUnreported(host);
  try {
    const res = await api.assistantAsk({ conversation, outcome });
    forgetOutcome(conversation, outcome.proposal);
    if (host.conversation?.id === conversation) host.conversation = res.conversation;
    return;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      // The conversation is gone (or the card): nothing to report to
      forgetOutcome(conversation, outcome.proposal);
      if (host.conversation?.id === conversation) await read(host, conversation);
      return;
    }
    if (err instanceof ApiError && err.status === 409) {
      // Decided already (a report that got through before): the conversation says what came of it
      const conv = await read(host, conversation);
      const e = conv?.entries.find((x) => x.kind === "proposal" && x.id === outcome.proposal);
      if (e?.kind === "proposal" && e.state !== "proposed") {
        forgetOutcome(conversation, outcome.proposal);
        return;
      }
    }
    if (!again) toast(t("assist.report_later", { reason: message(err) }), "warning");
    if (host.conversation?.id === conversation) syncUnreported(host);
  }
}

/** Sheets that send kept outcomes again now and then */
const retrying = new WeakSet<HTMLElement>();

/** Sends what came of proposals again until the conversation has it, once it is free (no message at work) */
function retryOutcomes(host: AssistantSheet): void {
  if (retrying.has(host)) return;
  retrying.add(host);
  void (async () => {
    try {
      for (let i = 0; i < 360 && host.isConnected; i++) {
        await sleep(RETRY_MS);
        const conv = host.conversation;
        const open = conv ? Object.values(outcomesNow()[conv.id] ?? {}) : [];
        if (!conv || open.length === 0) return;
        if (atWork(host)) {
          // Read again: the message may have ended without this sheet following it
          if (host.sending === "") await read(host, conv.id);
          continue;
        }
        for (const o of open) await report(host, conv.id, o, true);
      }
    } finally {
      retrying.delete(host);
    }
  })();
}

/** Puts the focus on an element of a card once it is drawn: what came of a click, or the step after it */
function focusSoon(host: HTMLElement, selector: string): void {
  let tries = 0;
  const go = (): void => {
    const el = host.querySelector<HTMLElement>(selector);
    if (el) el.focus();
    else if (++tries < 10) requestAnimationFrame(go);
  };
  requestAnimationFrame(go);
}

/** A result as the conversation is told it: whole up to 32 KB, else its start */
function resultOf(res: unknown): unknown {
  const text = JSON.stringify(res ?? null);
  return text.length <= RESULT_MAX ? res : `${text.slice(0, RESULT_MAX)} …`;
}

/** The object an entry names, opened by the frame (an agent, a run, a source, a bundle, a store, a chapter) */
function openTarget(host: HTMLElement, target: AssistantTarget): void {
  host.dispatchEvent(new CustomEvent("assistant-open", { bubbles: true, composed: true, detail: target }));
}

/** A plain click on a link opens it here; with a modifier key (a new tab, a window) the browser takes it */
function plainClick(e: Event): boolean {
  const m = e as MouseEvent;
  return !(m.button > 0 || m.metaKey || m.ctrlKey || m.shiftKey || m.altKey);
}

// ---------- The assistant's words: Markdown as Hybrids templates ----------

function inlines(nodes: readonly Inline[]): unknown[] {
  return nodes.map((n) => {
    switch (n.t) {
      case "text":
        return n.v;
      case "code":
        return html`<code>${n.v}</code>`;
      case "strong":
        return html`<strong>${inlines(n.c)}</strong>`;
      case "em":
        return html`<em>${inlines(n.c)}</em>`;
      case "link": {
        // Only a link to a chapter of the handbook leads somewhere; any other address stays its text
        const to = chapterLink(n.href, "");
        if (!to) return inlines(n.c);
        return html`<a
          class="e-hb-link"
          href="${chapterHref(to.chapter, to.section)}"
          onclick=${(h: HTMLElement, e: Event) => {
            if (!plainClick(e)) return;
            e.preventDefault();
            openTarget(h, { kind: "chapter", name: to.section ? `${to.chapter}#${to.section}` : to.chapter });
          }}
          >${inlines(n.c)}</a
        >`;
      }
    }
  });
}

function blocks(list: readonly Block[], tight = false): unknown[] {
  return list.map((b) => {
    switch (b.t) {
      case "heading":
        return html`<h4>${inlines(b.c)}</h4>`;
      case "paragraph":
        return tight ? inlines(b.c) : html`<p>${inlines(b.c)}</p>`;
      case "list": {
        const items = b.items.map((item) => html`<li>${blocks(item, b.tight)}</li>`);
        return b.ordered ? html`<ol start="${b.start}">${items}</ol>` : html`<ul>${items}</ul>`;
      }
      case "table":
        return html`<glk-table class="e-hb-table" list-below="380px">
          <table>
            <thead>
              <tr>
                ${b.head.map((c) => html`<th>${inlines(c)}</th>`)}
              </tr>
            </thead>
            <tbody>
              ${b.rows.map((r) => html`<tr>${r.map((c) => html`<td><span class="e-hb-cell">${inlines(c)}</span></td>`)}</tr>`)}
            </tbody>
          </table>
        </glk-table>`;
      case "code":
        return html`<glk-code
          class="e-as-code"
          caption="${b.lang ? b.lang.toUpperCase() : t("assist.code")}"
          copy
          copy-label="${t("hb.copy")}"
          copied-label="${t("hb.copied")}"
          language="${b.lang.toLowerCase()}"
          max-height="320px"
          text="${b.text}"
        ></glk-code>`;
      case "quote":
        return html`<blockquote>${blocks(b.c)}</blockquote>`;
      case "rule":
        return html`<hr />`;
    }
  });
}

// ---------- The entries ----------

function targetLink(target: AssistantTarget | undefined) {
  if (!target) return "";
  const label = target.kind === "run" ? t("assist.run_link", { id: target.name.slice(0, 13) }) : target.name;
  return html`<a
    class="e-as-target"
    href="#"
    title="${t(`assist.open_${target.kind}` as MessageKey, { name: target.name })}"
    onclick=${(h: HTMLElement, e: Event) => {
      e.preventDefault();
      openTarget(h, target);
    }}
    >${label}</a
  >`;
}

function toolRow(e: Extract<AssistantEntry, { kind: "tool" }>) {
  const why = e.ok ? "" : e.refused ? t("assist.refused") : (e.error ?? `HTTP ${e.status}`);
  return html`<div class="${e.ok ? "e-as-tool" : "e-as-tool e-as-tool--err"}" data-op="${e.op}">
    ${e.ok ? icon.ok() : icon.err()}
    <span class="e-mono e-as-op">${e.op}</span>
    <span class="e-sr">${e.ok ? t("assist.tool_ok") : t("assist.tool_failed")}</span>
    ${targetLink(e.target)} ${why ? html`<span class="e-as-why">${why}</span>` : ""}
  </div>`;
}

/** Why a change needs the click, in a line: "lifts the lock", "widens tools: mail.forward" */
function whyText(w: AssistantWhy): string {
  const text =
    w.code === "switches_on"
      ? w.trigger !== undefined
        ? t("assist.why_switches_on_trigger", { trigger: w.trigger })
        : t("assist.why_switches_on")
      : w.code === "widens"
        ? t("assist.why_widens", { field: w.field ?? "" })
        : w.code === "changes_live"
          ? t("assist.why_changes_live", { field: w.field ?? "" })
          : w.code === "secret" && w.field !== undefined
            ? t("assist.why_secret_in", { field: w.field })
            : t(`assist.why_${w.code}` as MessageKey);
  const of = w.trigger !== undefined && w.code !== "switches_on" ? ` (${t("assist.why_of_trigger", { trigger: w.trigger })})` : "";
  const items = w.items && w.items.length > 0 ? `: ${w.items.join(", ")}` : "";
  return `${text}${of}${items}`;
}

function stateBadge(state: Extract<AssistantEntry, { kind: "proposal" }>["state"]) {
  if (state === "proposed") return html`<glk-badge variant="warning">${t("assist.state_proposed")}</glk-badge>`;
  if (state === "done") return html`<glk-badge variant="success">${t("assist.state_done")}</glk-badge>`;
  if (state === "failed") return html`<glk-badge variant="error">${t("assist.state_failed")}</glk-badge>`;
  return html`<glk-badge>${t("assist.state_dismissed")}</glk-badge>`;
}

function proposalCard(host: AssistantSheet, e: Extract<AssistantEntry, { kind: "proposal" }>) {
  const busy = host.running === e.id;
  // A message at work: the card waits for its answer (the model may still change its mind)
  const waits = atWork(host);
  const confirm = host.confirm && host.confirm.id === e.id ? host.confirm : null;
  // It ran here, and the conversation has not taken what came of it yet: never offered again
  const kept = e.state === "proposed" ? host.unreported?.[e.id] : undefined;
  const state = kept ? kept.state : e.state;
  const outcome = kept ? (kept.state === "failed" ? (kept.error ?? "") : "") : (e.outcome ?? "");
  let actions: unknown = "";
  if (kept) {
    actions = html`${kept.state === "failed" && outcome ? html`<p class="e-as-outcome e-as-outcome--err">${outcome}</p>` : ""}
      <p class="e-as-outcome e-as-outcome--line" tabindex="-1">${t("assist.outcome_pending")}</p>`;
  } else if (e.state === "proposed" && confirm) {
    // A delete's second step: what the preview says, then the confirmation
    actions = html`<div class="e-as-confirm" tabindex="-1">
      <p class="e-as-hint">${confirm.hint || t("assist.preview_hint")}</p>
      <glk-code class="e-as-args" caption="${t("assist.preview")}" language="json" max-height="200px" text="${confirm.preview}"></glk-code>
      <div class="e-as-actions">
        <glk-button variant="primary" size="sm auto" disabled="${busy || waits}" onclick=${(h: AssistantSheet) => void h.decide(e.id, "confirm")}
          >${icon.discard()} ${t("assist.confirm_delete")}</glk-button
        >
        <glk-button variant="tertiary" size="sm auto" disabled="${busy}" onclick=${(h: AssistantSheet) => void h.decide(e.id, "cancel")}>${t("common.cancel")}</glk-button>
      </div>
    </div>`;
  } else if (e.state === "proposed") {
    actions = html`<div class="e-as-actions">
        <glk-button class="e-as-run" variant="primary" size="sm auto" disabled="${busy || waits || host.running !== ""}" onclick=${(h: AssistantSheet) => void h.decide(e.id, "run")}
          >${e.destructive ? icon.discard() : icon.play()} ${e.destructive ? t("assist.run_delete") : t("assist.run")}</glk-button
        >
        <glk-button variant="tertiary" size="sm auto" disabled="${busy || waits}" onclick=${(h: AssistantSheet) => void h.decide(e.id, "dismiss")}>${t("assist.dismiss")}</glk-button>
      </div>
      ${waits ? html`<p class="e-as-hint">${t("assist.wait_answer")}</p>` : ""}`;
  } else if (e.state === "failed") {
    actions = html`<p class="e-as-outcome e-as-outcome--err e-as-outcome--line" tabindex="-1">${outcome || t("assist.state_failed")}</p>`;
  } else if (e.state === "done") {
    // What the operation answered (a new run's id, the agent deleted): the start of it, as the model read it
    actions = html`<p class="e-as-outcome e-as-outcome--line" tabindex="-1">${t("assist.outcome_done")}</p>
      ${outcome ? html`<glk-code class="e-as-args" caption="${t("assist.result")}" language="json" max-height="120px" wrap text="${outcome}"></glk-code>` : ""}`;
  } else {
    actions = html`<p class="e-as-outcome e-as-outcome--line" tabindex="-1">${t("assist.outcome_dismissed")}</p>`;
  }
  const why = e.why ?? [];
  // The entries of the vault the person sets here: while the card waits or after it ran, not once it was set aside
  const secrets = state === "proposed" || state === "done" ? (e.secrets ?? []) : [];
  return html`<glk-card class="e-as-card" data-id="${e.id}" data-op="${e.op}" data-state="${state}">
    <div class="e-as-card-head">
      <span class="e-as-eyebrow">${e.destructive ? t("assist.proposal_delete") : t("assist.proposal")}</span>
      ${stateBadge(state)}
    </div>
    <div class="e-as-card-title"><span class="e-mono">${e.op}</span> ${targetLink(e.target)}</div>
    ${why.length > 0
      ? html`<div class="e-as-reasons">
          <p class="e-as-reasons-title">${t("assist.why_title")}</p>
          <ul>
            ${why.map((w) => html`<li>${whyText(w)}</li>`)}
          </ul>
        </div>`
      : ""}
    ${e.reach ? reachBlock(e.op, e.reach) : ""} ${secrets.map((x) => secretBlock(host, x))}
    <glk-code class="e-as-args" caption="${t("assist.args")}" language="json" max-height="200px" wrap text="${e.args}"></glk-code>
    ${actions}
  </glk-card>`;
}

/** Where the card's operation connects to: the host large, as a consent page shows it, the address below */
function reachBlock(op: string, reach: { url: string; host: string }) {
  return html`<div class="e-as-reach">
    <span class="e-as-reach-label">${icon.globe()} ${t("assist.reach_title")}</span>
    <span class="e-as-reach-host">${reach.host}</span>
    <span class="e-as-reach-url e-mono">${reach.url}</span>
    ${op === "mcp_servers.create" ? html`<span class="e-hint">${t("assist.reach_login")}</span>` : ""}
  </div>`;
}

/** An entry of the vault the card's document names: its value goes from the person into the vault, here */
function secretBlock(host: AssistantSheet, secret: AssistantSecret) {
  const ref = `${secret.vault}/${secret.entry}`;
  const set = host.secretsSet?.[ref];
  return html`<div class="e-as-secret" data-ref="${ref}">
    <div class="e-as-secret-text">
      <span class="e-as-secret-title">${icon.key()} ${t("assist.secret_title")}</span>
      <span class="e-mono e-as-secret-ref">${ref}</span>
      <span class="e-hint">${t("assist.secret_hint", { field: secret.field })}</span>
      ${set === true
        ? html`<span class="e-as-secret-state e-as-secret-state--set">${icon.ok()} ${t("assist.secret_set")}</span>`
        : set === false
          ? html`<span class="e-as-secret-state">${t("assist.secret_unset")}</span>`
          : ""}
    </div>
    <glk-button class="e-as-set-value" variant="secondary" size="sm auto" onclick=${(h: AssistantSheet) => h.openSecret(secret)}
      >${icon.key()} ${set === true ? t("assist.secret_again") : t("vault.set_value")}</glk-button
    >
  </div>`;
}

function noticeText(e: Extract<AssistantEntry, { kind: "notice" }>): string {
  switch (e.code) {
    case "model_failed":
      return t("assist.n_model_failed", { reason: e.reason ?? "" });
    case "tool_limit":
      return t("assist.n_tool_limit");
    case "deadline":
      return t("assist.n_deadline");
    case "cut":
      return t("assist.n_cut");
    case "full":
      return t("assist.n_full");
    case "refused":
      return t("assist.n_refused");
  }
}

function entry(host: AssistantSheet, e: AssistantEntry) {
  switch (e.kind) {
    case "user":
      return html`<div class="e-as-user"><p>${e.text}</p></div>`;
    case "assistant":
      return html`<article class="glass-prose e-as-text">${blocks(parseMarkdown(e.text))}</article>`;
    case "tool":
      return toolRow(e);
    case "proposal":
      return proposalCard(host, e);
    case "notice":
      return html`<glk-status class="e-as-notice" tone="${e.code === "model_failed" ? "error" : "warning"}" size="sm">${noticeText(e)}</glk-status>`;
  }
}

function log(host: AssistantSheet) {
  const conv = host.conversation;
  const entries = conv?.entries ?? [];
  // The message on its way, until the conversation has it
  const pending = host.sending !== "" && !entries.slice(host.sentAt).some((e) => e.kind === "user");
  const working = host.sending !== "" || Boolean(conv?.busy);
  if (entries.length === 0 && !pending) {
    return html`<div class="e-as-empty">
      <span class="e-ico e-as-mark" aria-hidden="true">${icon.spark()}</span>
      <p>${t("assist.empty")}</p>
      <ul class="e-as-examples" aria-label="${t("assist.examples")}">
        ${(["assist.example_create", "assist.example_runs", "assist.example_how"] as const).map(
          // Sentences, not chips: they wrap on a phone (a badge is a pill of one line)
          (key) =>
            html`<li>
              <button
                type="button"
                class="e-as-example"
                onclick=${(h: AssistantSheet) => {
                  h.draft = t(key);
                  requestAnimationFrame(() => (h.querySelector(".e-as-input") as HTMLElement | null)?.focus());
                }}
              >
                ${t(key)}
              </button>
            </li>`,
        )}
      </ul>
    </div>`;
  }
  return html`<div class="e-as-log" role="log" aria-live="polite" aria-label="${t("assist.log")}">
    ${entries.map((e) => entry(host, e).key(e.id))}
    ${pending ? html`<div class="e-as-user e-as-user--pending"><p>${host.sending}</p></div>` : ""}
    ${working ? html`<glk-status class="e-as-working" tone="info" size="sm">${t("assist.working")}</glk-status>` : ""}
    ${host.error ? html`<glk-status class="e-as-notice" tone="error" size="sm">${host.error}</glk-status>` : ""}
    <span class="e-as-end"></span>
  </div>`;
}

function composer(host: AssistantSheet) {
  const sending = host.sending !== "" || Boolean(host.conversation?.busy);
  return html`<div slot="actions" class="e-as-composer">
    <glk-textarea
      class="e-as-input"
      label="${t("assist.message")}"
      label-hidden
      rows="2"
      maxlength="8000"
      placeholder="${t("assist.placeholder")}"
      hint="${t("assist.hint")}"
      value="${host.draft}"
      onglk-input=${(h: AssistantSheet, e: Event) => {
        h.draft = String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
      }}
      onkeydown=${(h: AssistantSheet, e: KeyboardEvent) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
          e.preventDefault();
          void h.send();
        }
      }}
      ><glk-button
        slot="actions"
        id="assistant-send"
        class="e-as-send"
        aria-label="${t("assist.send")}"
        variant="primary"
        size="sm icon"
        disabled="${sending || host.draft.trim() === ""}"
        onclick=${(h: AssistantSheet) => void h.send()}
        >${icon.send()}</glk-button
      ></glk-textarea
    >${tipFor("assistant-send", t("assist.send"), "top")}
  </div>`;
}

export const AssistantSheetView = define<AssistantSheet>({
  tag: "ah-assistant-sheet",
  locale: "",
  open: {
    value: false,
    observe: (host, value) => {
      if (value) host.shown = true;
    },
  },
  shown: false,
  place: "",
  status: { value: null as AssistantStatus | null },
  conversation: {
    value: null as AssistantConversation | null,
    observe: (host) => {
      toEnd(host);
      syncUnreported(host);
      syncSecrets(host);
    },
  },
  loadError: "",
  draft: "",
  sending: "",
  sentAt: 0,
  error: "",
  running: "",
  confirm: { value: null as { id: string; token: string; hint: string; preview: string } | null },
  unreported: { value: null as Record<string, ProposalOutcome> | null },
  secretTarget: { value: null as SetTarget | null },
  secretValue: "",
  secretSaving: false,
  secretsSet: { value: null as Record<string, boolean> | null },
  openSecret: (host) => (secret: AssistantSecret) => {
    host.secretValue = "";
    host.secretTarget = {
      vault: secret.vault,
      name: secret.entry,
      type: secret.type,
      unset: host.secretsSet?.[`${secret.vault}/${secret.entry}`] !== true,
      ...(secret.group ? { group: secret.group } : {}),
    };
  },
  setSecret: (host) => async () => {
    const tg = host.secretTarget;
    if (!tg || host.secretSaving || host.secretValue === "") return;
    host.secretSaving = true;
    try {
      // The vault is made when it is not there yet, as the forms do (ui/src/vault.ts secretEntry)
      await api.createVault(tg.vault, undefined, tg.group).catch((err: unknown) => {
        if (!(err instanceof ApiError && err.status === 409)) throw err;
      });
      await api.setCredential(tg.vault, tg.name, tg.type, host.secretValue);
      const ref = `${tg.vault}/${tg.name}`;
      host.secretsSet = { ...(host.secretsSet ?? {}), [ref]: true };
      host.secretValue = "";
      host.secretTarget = null;
      toast(t("vault.value_set", { ref }), "success");
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.secretSaving = false;
    }
  },
  show: (host) => (place: string) => {
    host.place = place;
    host.open = true;
    // Whether the cards' entries have a value is read again: it may have been set elsewhere meanwhile
    host.secretsSet = null;
    secretReads.delete(host);
    syncSecrets(host);
    void assistantStatus().then((s) => {
      host.status = s;
    });
    const id = host.conversation?.id ?? storedConversation();
    if (id) {
      void read(host, id).then(async (conv) => {
        if (conv?.busy) await follow(host, id);
      });
    }
    toEnd(host);
  },
  fresh: (host) => () => {
    storeConversation("");
    reads.set(host, (reads.get(host) ?? 0) + 1);
    // What still reads or follows the old conversation stops: it does not come back into the sheet
    generations.set(host, generation(host) + 1);
    host.conversation = null;
    host.error = "";
    host.confirm = null;
    host.loadError = "";
    requestAnimationFrame(() => (host.querySelector(".e-as-input") as HTMLElement | null)?.focus());
  },
  send: (host) => async () => {
    const text = host.draft.trim();
    if (!text || host.sending || host.conversation?.busy) return;
    const gen = generation(host);
    const id = host.conversation?.id ?? (storedConversation() || newId());
    storeConversation(id);
    host.sentAt = host.conversation?.id === id ? host.conversation.entries.length : 0;
    host.sending = text;
    host.draft = "";
    host.error = "";
    toEnd(host);
    const stop = poll(host, id);
    try {
      const res = await api.assistantAsk({ conversation: id, message: text, place: host.place, tz: ZONE });
      stop();
      reads.set(host, (reads.get(host) ?? 0) + 1);
      if (generation(host) === gen && (!host.conversation || host.conversation.id === id)) host.conversation = res.conversation;
    } catch (err) {
      stop();
      // The model failed (502) or none can run (503): the conversation keeps a notice, the field the words
      if (err instanceof ApiError && err.status < 500 && err.status !== 409 && err.status !== 408) host.draft = text;
      if (err instanceof ApiError && err.status === 503) {
        host.draft = text;
        statusLoad = null;
      }
      const lost = !(err instanceof ApiError) || err.status === 504 || err.status === 524 || err.status === 408;
      const why = lost ? "" : message(err);
      await follow(host, id);
      // A failed model leaves its notice in the conversation: its words once, not again under the field
      const conv = host.conversation;
      const noted = err instanceof ApiError && err.status === 502 && conv?.id === id && conv.entries.slice(host.sentAt).some((e) => e.kind === "notice" && e.code === "model_failed");
      host.error = noted ? "" : why;
    } finally {
      host.sending = "";
      changedSince(host, host.sentAt);
    }
  },
  decide: (host) => async (id, how) => {
    const conv = host.conversation;
    const e = conv?.entries.find((x): x is Extract<AssistantEntry, { kind: "proposal" }> => x.kind === "proposal" && x.id === id);
    if (!conv || !e || e.state !== "proposed" || host.unreported?.[id]) return;
    const card = `.e-as-card[data-id="${CSS.escape(id)}"]`;
    if (how === "cancel") {
      host.confirm = null;
      focusSoon(host, `${card} .e-as-run`);
      return;
    }
    // While a message is at work its cards wait: the model may still be at them, and the click would be lost
    if (atWork(host) || host.running) return;
    host.running = id;
    let outcome: ProposalOutcome;
    try {
      if (how === "dismiss") {
        host.confirm = null;
        outcome = { proposal: id, state: "dismissed" };
      } else if (how === "run") {
        const res = await api.proposal(e.route);
        // A delete answers with its preview first: it waits for the confirmation
        if (res.done === false && typeof res.confirm_token === "string") {
          host.confirm = { id, token: res.confirm_token, hint: typeof res.hint === "string" ? res.hint : "", preview: JSON.stringify(res.preview ?? {}, null, 2) };
          focusSoon(host, `${card} .e-as-confirm`);
          return;
        }
        outcome = { proposal: id, state: "done", result: resultOf(res) };
      } else {
        const c = host.confirm;
        if (!c || c.id !== id) return;
        const res = await api.proposal(e.route, c.token);
        host.confirm = null;
        outcome = { proposal: id, state: "done", result: resultOf(res) };
      }
      // The frame loads again what it shows: the agent is gone, the run started
      if (outcome.state === "done") host.dispatchEvent(new CustomEvent("assistant-changed", { bubbles: true, composed: true }));
    } catch (err) {
      host.confirm = null;
      outcome = { proposal: id, state: "failed", error: message(err) };
    } finally {
      host.running = "";
    }
    // Kept until the conversation has it: the card is not offered again, also if the report does not get through
    await report(host, conv.id, outcome);
    focusSoon(host, `${card} .e-as-outcome--line`);
  },
  render: (host) => {
    const conv = host.conversation;
    const model = modelText(conv?.model ?? (host.status?.available ? host.status : null));
    return html`<glk-sheet
      class="e-as-sheet"
      close-label="${t("common.close")}"
      placement="end"
      dismissible
      initial-focus="panel"
      title="${t("assist.title")}"
      open="${host.open}"
      onglk-close=${(h: AssistantSheet) => {
        h.open = false;
      }}
      onglk-closed=${(h: AssistantSheet) => {
        if (h.open) return;
        h.shown = false;
        h.secretTarget = null;
        h.secretValue = "";
      }}
    >
      <span slot="eyebrow">${conv ? t("assist.eyebrow_since", { time: dateTime(conv.created_at) }) : t("assist.eyebrow")}</span>
      ${model ? html`<span slot="subtitle" class="e-as-model">${t("assist.model", { model })}</span>` : ""}
      ${host.shown ? content(host) : ""}
    </glk-sheet>
    ${host.shown
      ? valueSheet<AssistantSheet>({
          target: host.secretTarget ?? undefined,
          value: host.secretValue,
          name: "",
          saving: host.secretSaving,
          onValue: (h, v) => {
            h.secretValue = v;
          },
          onName: () => undefined,
          onType: () => undefined,
          onSave: (h) => void h.setSecret(),
          onClose: (h) => {
            h.secretTarget = null;
            h.secretValue = "";
          },
        })
      : ""}`;
  },
});

/** What the open sheet shows: "New conversation" in its head, notices, the conversation and the field */
function content(host: AssistantSheet) {
  const conv = host.conversation;
  return html`${tip(
      t("assist.new"),
      html`<glk-button
        slot="trigger"
        aria-label="${t("assist.new")}"
        variant="tertiary"
        size="sm icon"
        disabled="${!conv || host.sending !== ""}"
        onclick=${(h: AssistantSheet) => h.fresh()}
        >${icon.plus()}</glk-button
      >`,
      "bottom",
      "trailing",
    )}
    ${host.status && !host.status.available ? html`<glk-status tone="warning" size="sm">${t("assist.off", { reason: host.status.reason })}</glk-status>` : ""}
    ${host.loadError ? html`<glk-status tone="warning" size="sm">${host.loadError}</glk-status>` : ""} ${log(host)} ${composer(host)}`;
}

// ---------- "Filter with a sentence" ----------

/** A sentence's filter as a list holds it: what assistant.filter made of it, and the sentence */
export interface AppliedSentence extends SentenceFilter {
  sentence: string;
}

interface SentenceHost extends HTMLElement {
  locale: string;
  place: SentencePlace;
  value: string;
  busy: boolean;
}

/** The sentence as a filter (assistant.filter); the place that shows the list takes it from the event */
async function applySentence(host: SentenceHost): Promise<void> {
  const sentence = host.value.trim();
  if (!sentence || host.busy) return;
  host.busy = true;
  try {
    const res = await api.assistantFilter(host.place, sentence, ZONE);
    const applied: AppliedSentence = { place: res.place, filter: res.filter, explanation: res.explanation, sentence };
    host.dispatchEvent(new CustomEvent<AppliedSentence>("sentence-filter", { bubbles: true, composed: true, detail: applied }));
  } catch (err) {
    toast(message(err), "error");
  } finally {
    host.busy = false;
  }
}

export const SentenceFilterView = define<SentenceHost>({
  tag: "ah-sentence-filter",
  locale: "",
  place: "runs" as SentencePlace,
  value: "",
  busy: false,
  render: (host) =>
    // The field keeps the focus while the sentence is read (a disabled one would lose it): it is only marked busy
    html`<glk-search
        class="${host.busy ? "e-sentence-field e-busy" : "e-sentence-field"}"
        label="${t("sentence.label")}"
        placeholder="${t("sentence.placeholder")}"
        value="${host.value}"
        aria-busy="${host.busy ? "true" : "false"}"
        onglk-input=${(h: SentenceHost, e: CustomEvent<{ value: string }>) => {
          h.value = e.detail.value;
        }}
        onkeydown=${(h: SentenceHost, e: KeyboardEvent) => {
          if (e.key !== "Enter" || e.isComposing) return;
          e.preventDefault();
          void applySentence(h);
        }}
      ></glk-search
      ><span class="e-sr" role="status">${host.busy ? t("sentence.busy") : ""}</span>`,
});

/**
 * A run's status and outcome as runs.list takes them, in the words of the runs table; waiting_approval and waiting
 * without a step are worded for both of what they hold (an approval or an answer, asleep or a batch)
 */
const RUN_WORDS: Record<string, MessageKey> = {
  queued: "runs.st_queued",
  running: "runs.st_running",
  waiting_approval: "sentence.waiting_you",
  waiting: "sentence.waiting_asleep",
  succeeded: "runs.st_ok",
  failed: "runs.st_error",
  cancelled: "runs.st_cancelled",
  escalated: "runs.st_escalated",
  skipped: "runs.st_skipped",
  interrupted: "runs.st_interrupted",
  none: "sentence.outcome_none",
};
/** What a run waits for or is at (runs.list's step), in the words of the runs table */
const STEP_WORDS: Record<string, MessageKey> = {
  question: "runs.st_asking",
  approval: "runs.st_waiting",
  batch: "runs.st_batch",
  wait: "runs.st_sleeping",
  model: "sentence.step_model",
  tool: "sentence.step_tool",
};
const AGENT_STATES = new Set(["active", "paused", "off", "locked"]);

/** A filter field's value in words for its chip: "Agent: rechnungseingang", "Status: Fehler", "Zustand: Pausiert" */
function chipText(place: SentencePlace, key: string, value: string): string {
  const label = t(`sentence.f_${place}_${key}` as MessageKey);
  if (key === "since" || key === "until") {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return `${label}: ${dateTime(value)}`;
  }
  if (key === "status" || key === "outcome") {
    const words = value.split(",").map((v) => (RUN_WORDS[v.trim()] ? t(RUN_WORDS[v.trim()]!) : v.trim()));
    return `${label}: ${words.join(", ")}`;
  }
  if (key === "step" && STEP_WORDS[value]) return `${label}: ${t(STEP_WORDS[value])}`;
  if (key === "state" && AGENT_STATES.has(value)) return `${label}: ${t(`agents.f_${value}` as MessageKey)}`;
  return `${label}: ${value}`;
}

/**
 * The filter of a sentence as chips that take a field away (sort and direction show in the table's own order), and
 * the line that explains it: for the bar above a list. `change` gets the filter without the field, or null. A chip
 * is a plain button (action), not a toggle: a click takes its field away.
 */
export function sentenceChips<H extends HTMLElement>(sentence: AppliedSentence | null | undefined, change: (host: H, next: AppliedSentence | null) => void) {
  if (!sentence) return "";
  const shown = Object.entries(sentence.filter).filter(([k]) => k !== "sort" && k !== "direction");
  return shown.map(
    ([key, value]) =>
      html`<glk-badge
        class="e-sentence-chip"
        interactive
        action
        selected
        data-key="${key}"
        onglk-click=${(h: H) => {
          const rest = Object.fromEntries(Object.entries(sentence.filter).filter(([k]) => k !== key));
          const left = Object.keys(rest).filter((k) => k !== "sort" && k !== "direction");
          change(h, left.length > 0 ? { ...sentence, filter: rest } : null);
        }}
        >${chipText(sentence.place, key, value)} <span aria-hidden="true">×</span><span class="e-sr">${t("runs.status_filter_clear")}</span></glk-badge
      >`,
  );
}

/** The line that says what the sentence's filter shows, with a way to take it all away */
export function sentenceNote<H extends HTMLElement>(sentence: AppliedSentence | null | undefined, change: (host: H, next: AppliedSentence | null) => void) {
  if (!sentence) return "";
  return html`<p class="e-sentence-note">
    <span class="e-ico" aria-hidden="true">${icon.spark()}</span><span class="e-sentence-text">${sentence.explanation}</span>
    <glk-button
      variant="tertiary"
      size="sm auto"
      onclick=${(h: H) => {
        change(h, null);
      }}
      >${t("sentence.clear")}</glk-button
    >
  </p>`;
}

/** The filter of a sentence as runs.list takes it, without the order (the table keeps its own) */
export function sentenceQuery(sentence: SentenceFilter | null | undefined): Record<string, string> {
  if (!sentence) return {};
  return Object.fromEntries(Object.entries(sentence.filter).filter(([k]) => k !== "sort" && k !== "direction"));
}
