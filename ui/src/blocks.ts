// The building blocks: what agents bind. Sources are the connections their
// triggers listen on, with a test that builds the source and changes nothing;
// a source shows what it did (its last fetch, its mark, today's figures, its
// newest items with the runs they got) and its test step by step. Skill bundles
// are read in a tree with each file as code, and change only through a new
// version. The vault and memory join them here.

import { define, html } from "hybrids";
import { icon, sourceIcon } from "./icons.js";
import { tip, tipFor } from "./tip.js";
import { about, backToList, groupChips, inGroup, kindTone, openOnPhone, pageFocus, pane, phonePage, section, sheetError, tile } from "./panes.js";
import { toast } from "./toast.js";
import { dateOnly, dateTime, dec, locale, shortTime, t } from "./i18n/index.js";
import { fileSize, readBase64 } from "./files.js";
import { originText, whenText } from "./versions.js";
import type { SaveOrigin } from "./api.js";
import {
  api,
  ApiError,
  download,
  type AgentInfo,
  type BundleCheck,
  type BundleCheckName,
  type BundleDetail,
  type BundleNarrowing,
  type BundleOrigin,
  type BundleRow,
  type CredentialRow,
  type CredentialType,
  type DeletePreview,
  type GroupRow,
  type Issue,
  type LibraryAction,
  type LibraryDetail,
  type LibraryDoc,
  type LibraryEntry,
  type LibraryProperty,
  type LibraryRow,
  type MasterKeyState,
  type SourceDoc,
  type SourceInfo,
  type SourceItem,
  type SourceTest,
  type SourceTestStep,
  type SourceWatch,
} from "./api.js";
import { runState, type RunState } from "./run-state.js";
import { stateWord } from "./question.js";
import { groupVault, keyIssue, secretEntry, secretField, validRef, valueIssue, valueSheet } from "./vault.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const issuesOf = (err: unknown): Issue[] => (err instanceof ApiError ? err.issues : []);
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

/** The largest bundle version, as the registry allows */
const BUNDLE_MAX_BYTES = 10 * 1024 * 1024;
/** The number of the newest load per view and kind: an answer to an older one is dropped */
const loads = new WeakMap<HTMLElement, Record<string, number>>();
function ticket(host: HTMLElement, kind: string): () => boolean {
  const all = loads.get(host) ?? {};
  const n = (all[kind] ?? 0) + 1;
  all[kind] = n;
  loads.set(host, all);
  return () => loads.get(host)?.[kind] === n;
}

/** The vault a password typed into a source form goes to */
const SOURCE_VAULT = "quellen";

const KINDS = ["imap", "fake", "webhook", "cron", "manual", "smtp", "mailverse", "notion"] as const;
type Kind = (typeof KINDS)[number];

/** The parameter of a kind that holds its secret, typed into the form it goes into the vault */
const SECRET_PARAM: Partial<Record<string, { key: string; suffix: string }>> = {
  imap: { key: "password", suffix: "passwort" },
  mailverse: { key: "signing_secret", suffix: "secret" },
  notion: { key: "token", suffix: "token" },
};

/** A signing secret of Mailverse as Mailverse hands it out (the server checks the same) */
const MAILVERSE_SECRET_RE = /^whsec_[A-Za-z0-9_-]{20,200}$/;

/** A new source of a kind starts from the kind's defaults. */
function defaults(kind: string): Record<string, unknown> {
  if (kind === "imap") return { host: "", port: 993, tls: true, user: "", folders: ["INBOX"] };
  if (kind === "fake") return { folder: "INBOX" };
  if (kind === "cron") return { schedule: "0 7 * * 1-5", timezone: "Europe/Berlin" };
  if (kind === "notion") return { database: "", start: "now" };
  return {};
}

function confirmModal<H extends HTMLElement>(open: boolean, title: string, text: string, onConfirm: (h: H) => void, onClose: (h: H) => void, action = t("blocks.delete")) {
  return html`<glk-modal close-label="${t("common.close")}" open="${open}" title="${title}" onglk-close=${onClose}>
    <p>${text}</p>
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${onClose}>${t("common.cancel")}</button>
      <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${onConfirm}>${action}</button>
    </div>
  </glk-modal>`;
}

// ---------- Sources ----------

interface SourcesHost extends HTMLElement {
  /** Opened from the list on a phone: the opened thing is the page */
  paged: boolean;
  locale: string;
  sources: SourceInfo[];
  kinds: Array<{ kind: string; description: string }>;
  agents: AgentInfo[];
  /** The source in the form; "" for none */
  selected: string;
  /** Mail that comes in by itself: the default domain of addresses, whether the SMTP receiver listens */
  inbound: { domain: string | null; listening: boolean };
  /** True while the form holds a source not saved yet */
  creating: boolean;
  draft?: SourceDoc;
  issues: Issue[];
  /** The last test of the source in the form, step by step */
  test?: SourceTest;
  /** The source being tested now; null when none (an answer lands only at the source it was for) */
  testing: string | null;
  /** sources.get of the source in the form: its mark and today's figures */
  detail?: SourceInfo;
  /** sources.items of the source in the form: its newest items and what became of them; undefined while loading */
  items?: SourceItem[];
  /** Reads the source in the form anew; `quiet`: a read in the background, which shows no error */
  loadDetail(quiet?: boolean): Promise<void>;
  saving: boolean;
  newOpen: boolean;
  newKind: string;
  newName: string;
  /** The groups the token reaches, and the one a new source goes into */
  groups: GroupRow[];
  newGroup: string;
  /** The group the list shows ("" every group) */
  listGroup: string;
  /** Moves the source in the form into another group (groups.move) */
  moveTo(group: string): Promise<void>;
  deleting?: { name: string; token: string };
  /** "Back to the list" asks first: a new source not created yet holds what was typed into it */
  discarding: boolean;
  /** The entries of the vault, to say when a referenced one was set */
  vaultEntries: CredentialRow[];
  /** Whether they could be read: otherwise the form does not claim an entry has no value */
  vaultKnown: boolean;
  /** The master key as the vault sees it: without one, a typed password cannot go into the vault */
  vaultKey?: MasterKeyState;
  /** A password typed into the form: it goes into the vault on saving, never into the source */
  secret: string;
  /** A Notion source's filter as typed: the draft holds it parsed, or the text while it is no JSON */
  filterText?: string;
  /** "Set again" for the entry the source names */
  secretTarget?: { vault: string; name: string; type: CredentialType };
  secretValue: string;
  setSecret(): Promise<void>;
  pick(name: string): void;
  change(edit: (p: Record<string, unknown>, d: SourceDoc) => void): void;
  save(): Promise<void>;
  runTest(): Promise<void>;
  /** The date older mails are collected from (sources.backfill) */
  backfillSince: string;
  /** The date field for older mails shows once asked for */
  backfillOpen: boolean;
  backfill(): Promise<void>;
  askDelete(): Promise<void>;
  confirmDelete(): Promise<void>;
}

async function loadSources(host: SourcesHost): Promise<void> {
  const current = ticket(host, "sources");
  try {
    const [s, k, a, v, key, g] = await Promise.all([
      api.sources(),
      api.kinds(),
      api.agents().catch(() => ({ agents: [] as AgentInfo[] })),
      api.credentials().catch(() => null),
      api.vaults().then((r) => r.master_key).catch(() => undefined),
      api.groups().catch(() => ({ groups: [] as GroupRow[] })),
    ]);
    host.groups = g.groups;
    if (current()) host.sources = s.sources;
    host.inbound = s.inbound;
    host.vaultEntries = v?.credentials ?? [];
    host.vaultKnown = v !== null;
    host.vaultKey = key;
    // The head of the place says how many there are
    host.dispatchEvent(new CustomEvent("place-count", { detail: s.sources.length }));
    host.kinds = k.kinds;
    host.agents = a.agents;
    if (!host.selected && !host.creating && s.sources[0]) host.pick(s.sources[0].name);
  } catch (err) {
    toast(message(err), "error");
  }
}

/** How often an open view of the sources reads anew what they did: the list and the source in the form */
const REFRESH_MS = 30_000;

async function refreshActivity(host: SourcesHost): Promise<void> {
  const current = ticket(host, "sources");
  try {
    const s = await api.sources();
    if (!current()) return;
    host.sources = s.sources;
    host.inbound = s.inbound;
    await host.loadDetail(true);
  } catch {
    // The next round tries again; what shows stays
  }
}

function fieldIssue(host: SourcesHost, key: string): string {
  return host.issues.find((i) => i.path === `params.${key}` || i.path.startsWith(`params.${key}[`) || i.path === key)?.message ?? "";
}

function sourceStatus(s: SourceInfo | undefined) {
  if (!s) return html`<glk-badge>${t("blocks.new")}</glk-badge>`;
  if (!s.enabled) return html`<glk-badge>${t("blocks.s_off")}</glk-badge>`;
  if (s.error || s.fetch?.ok === false) return html`<glk-badge variant="error">${t("blocks.s_error")}</glk-badge>`;
  return html`<glk-badge variant="success">${t("blocks.s_ready")}</glk-badge>`;
}

// ---------- What a source did ----------

/** The browser's time zone: "today" of a source goes by it */
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const isMailbox = (kind: string): boolean => kind === "imap" || kind === "fake";
/** Mail that comes in by itself: over Ergando's SMTP receiver or posted by Mailverse */
const isPushMail = (kind: string): boolean => kind === "smtp" || kind === "mailverse";

function sameDay(iso: string, daysBack = 0): boolean {
  const d = new Date(Date.now() - daysBack * 86_400_000);
  return new Date(iso).toDateString() === d.toDateString();
}

/** A time in a list row: today's alone, an older one with its date */
function brief(iso: string): string {
  return sameDay(iso) ? shortTime(iso) : dateTime(iso);
}

/** When something happened: today and yesterday by word, before with its date (e.g. "heute, 08:05") */
function when(iso: string): string {
  if (sameDay(iso)) return t("blocks.today_at", { time: shortTime(iso) });
  if (sameDay(iso, 1)) return t("blocks.yesterday_at", { time: shortTime(iso) });
  return dateTime(iso);
}

/** A duration: milliseconds below a second, else seconds with one decimal (e.g. "0,8 s") */
function duration(ms: number): string {
  return ms < 1000 ? t("blocks.ms", { ms }) : t("blocks.seconds", { s: dec(ms / 1000) });
}

/**
 * What a source did, for its row in the list: a mailbox's last fetch; where items come by themselves, the
 * newest. Its last two words stay on one line when the row wraps ("letzte Abholung 09:44").
 */
function activity(s: SourceInfo): string {
  return happened(s).replace(/ (?=\S+$)/, " ");
}

function happened(s: SourceInfo): string {
  const f = s.fetch;
  if (f && !f.ok) return t("blocks.fetch_failed_at", { time: brief(f.at) });
  if (isMailbox(s.kind)) return f ? t("blocks.fetched_at", { time: brief(f.at) }) : t("blocks.not_fetched");
  if (s.kind === "notion") return f ? t("blocks.looked_at", { time: brief(f.at) }) : t("blocks.not_looked");
  const last = s.last_item_at;
  if (s.kind === "webhook") return last ? t("blocks.last_event_at", { time: brief(last) }) : t("blocks.no_event");
  if (isPushMail(s.kind)) return last ? t("blocks.last_mail_at", { time: brief(last) }) : t("blocks.no_mail");
  if (s.kind === "cron") return last ? t("blocks.last_occurrence_at", { time: brief(last) }) : t("blocks.no_occurrence");
  return last ? t("blocks.last_input_at", { time: brief(last) }) : t("blocks.no_input");
}

/** The state of a source as a dot at the end of its row: ready, failing, off */
function stateDot(s: SourceInfo) {
  const [cls, label] = !s.enabled
    ? ["e-dot", t("blocks.s_off")]
    : s.error || s.fetch?.ok === false
      ? ["e-dot e-dot--error", t("blocks.s_error")]
      : ["e-dot e-dot--ok", t("blocks.s_ready")];
  return html`<span slot="trailing" class="${cls}" role="img" aria-label="${label}" title="${label}"></span>`;
}

/** Why the last fetch failed, over the form: the source's own words, or that the database failed */
function fetchProblem(s: SourceInfo | undefined) {
  const f = s?.fetch;
  if (!f || f.ok || !s.enabled) return "";
  const text = f.stage === "store" || !f.error ? t("blocks.fetch_failed_store", { time: when(f.at) }) : t("blocks.fetch_failed", { time: when(f.at), error: f.error });
  return html`<glk-status tone="error" size="sm">${text}</glk-status>`;
}

/** How an IMAP mailbox learns of new mail, for its row under the fields */
function watchText(w: SourceWatch): string {
  const time = when(w.since);
  if (w.mode === "idle") return t("blocks.k_watch_idle", { time });
  const reason =
    w.reason === "failed"
      ? t("blocks.k_watch_failed", { error: w.error ?? "", next: w.retry_at ? shortTime(w.retry_at) : "–" })
      : w.reason === "auth_failed"
        ? t("blocks.k_watch_auth_failed", { error: w.error ?? "" })
        : t(`blocks.k_watch_${w.reason ?? "stopped"}`);
  return t("blocks.k_watch_polling", { time, reason });
}

/** Where the source stands and what came in today (the rows "Mark" and "Today"), under its fields */
function standing(host: SourcesHost) {
  const d = host.detail;
  if (host.creating || !d || d.name !== host.draft?.name) return "";
  const rows: Array<[string, unknown]> = [];
  const m = d.mark;
  if (isMailbox(d.kind)) {
    rows.push([t("blocks.k_mark"), m?.kind === "mailbox" ? html`<span class="e-mono e-mono--wrap">${m.folder} · UIDVALIDITY ${m.uidvalidity} · UID ${m.last_uid}</span>` : t("blocks.k_mark_none")]);
    if (m?.kind === "mailbox" && m.backfill) {
      rows.push([t("blocks.k_backfill"), t("blocks.k_backfill_value", { date: dateOnly(m.backfill.since), after: m.backfill.after, upto: m.backfill.upto })]);
    }
    // How an IMAP mailbox learns of new mail: waiting in IDLE, or at the poll interval and why
    if (d.watch) rows.push([t("blocks.k_watch"), watchText(d.watch)]);
    // Its passes after refused sign-ins: how often, since when, and when they sign in again
    const w = d.sign_in;
    if (w) {
      const next = w.retry_at ? shortTime(w.retry_at) : t("blocks.k_sign_in_next_pass");
      rows.push([t("blocks.k_sign_in"), t("blocks.k_sign_in_wait", { count: w.refused, since: when(w.since), next })]);
    }
    const f = d.fetch;
    if (f?.ok_at) {
      const brought = [when(f.ok_at), t("blocks.n_new", { count: f.fresh ?? f.items }), ...(f.duplicates ? [t("blocks.n_duplicates", { count: f.duplicates })] : [])];
      rows.push([t("blocks.k_last_fetch"), brought.map(unit).join(" · ")]);
    }
  }
  if (d.kind === "notion") {
    // The pages in the filter at the last look: delivered, and still to deliver
    rows.push([
      t("blocks.k_in_filter"),
      m?.kind === "notion"
        ? [t("blocks.n_pages", { count: m.in_filter }), t("blocks.n_delivered", { count: m.delivered }), t("blocks.n_waiting", { count: m.waiting })].map(unit).join(" · ")
        : t("blocks.k_in_filter_none"),
    ]);
    if (m?.kind === "notion") rows.push([t("blocks.k_last_look"), when(m.checked_at)]);
  }
  if (m?.kind === "schedule") {
    rows.push([t("blocks.k_position"), t("blocks.k_position_value", { time: dateTime(m.position) })]);
    if (m.next) rows.push([t("blocks.k_next"), dateTime(m.next)]);
  }
  if (d.today) {
    const { items, duplicates } = d.today;
    const count = isMailbox(d.kind)
      ? t("blocks.today_mails", { count: items })
      : isPushMail(d.kind)
        ? t("blocks.today_arrived", { count: items })
        : d.kind === "webhook"
          ? t("blocks.today_events", { count: items })
          : d.kind === "notion"
            ? t("blocks.today_pages", { count: items })
            : t("blocks.today_items", { count: items });
    // Where the same item can come twice, the row counts the duplicates also when there were none
    const twice = isMailbox(d.kind) || isPushMail(d.kind) || d.kind === "webhook" || duplicates > 0 ? [t("blocks.n_duplicates", { count: duplicates })] : [];
    rows.push([t("blocks.k_today"), [count, ...twice].map(unit).join(" · ")]);
  }
  return html`<dl class="e-kv e-src-kv">${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`;
}

const RUN_VARIANT: Record<RunState, string> = {
  queued: "",
  running: "primary",
  waiting: "warning",
  sleeping: "",
  ok: "success",
  escalated: "warning",
  skipped: "",
  error: "error",
  interrupted: "error",
  cancelled: "",
};

/**
 * A run an item got, as a chip that opens it in the runs: a plain button (action, no toggle), named by its text and
 * described by its state (the title reaches the badge's button)
 */
function runChip(r: SourceItem["runs"][number]) {
  const state = runState(r);
  const no = r.no ?? "–";
  return html`<glk-badge
    interactive
    action
    variant="${RUN_VARIANT[state]}"
    title="${r.joined ? t("blocks.run_joined") : stateWord(r)}"
    data-run="${r.run_id}"
    onglk-click=${(h: SourcesHost) => {
      h.dispatchEvent(new CustomEvent("open-run", { bubbles: true, composed: true, detail: r.run_id }));
    }}
    ><span class="e-chip-text">${t("blocks.run_chip", { no, agent: r.agent })}</span></glk-badge
  >`;
}

/** One arrival in "Latest events": what it was, when, and what became of it */
function itemRow(it: SourceItem, kind: string) {
  // A webhook's subject is "[webhook:<name>] <event>": the source shows already
  const title = it.kind === "webhook" ? it.subject.replace(/^\[webhook:[^\]]*\]\s*/, "") : it.subject;
  const bits = [when(it.at)];
  if (it.kind === "email" && it.from) bits.push(it.from);
  // A mail over SMTP or Mailverse: what the sender check found
  const a = it.sender_auth;
  if (a && it.outcome !== "duplicate") bits.push(t(`blocks.auth_${a.result}`, { dmarc: a.dmarc, spf: a.spf, dkim: a.dkim }));
  if (it.outcome === "duplicate") bits.push(it.kind === "webhook" ? t("blocks.o_same_key") : it.kind === "email" ? t("blocks.o_same_message") : t("blocks.o_seen_before"));
  if (it.outcome === "no_run") bits.push(t("blocks.o_no_run_why"));
  if (it.outcome === "pending") bits.push(t("blocks.o_pending_why"));
  const badge =
    it.outcome === "run"
      ? html`<glk-badge slot="trailing" variant="success">${t("blocks.o_run")}</glk-badge>`
      : it.outcome === "pending"
        ? html`<glk-badge slot="trailing" variant="warning">${t("blocks.o_pending")}</glk-badge>`
        : html`<glk-badge slot="trailing">${t(it.outcome === "duplicate" ? "blocks.o_duplicate" : "blocks.o_no_run")}</glk-badge>`;
  return html`<glk-list-item wrap title="${title || "–"}" subtitle="${bits.join(" · ")}" data-item="${it.item_id}"
    >${sourceIcon(kind, "leading")}${badge}${it.runs.length > 0 ? html`<div slot="extra" class="e-src-runs">${it.runs.map(runChip)}</div>` : ""}</glk-list-item
  >`;
}

/**
 * The newest items of the source and what became of each ("Latest events"). Narrower than 420 px (a
 * phone) each row's badge stands under its text: at its end it would leave the text about 120 px at 390 px
 */
function latestItems(host: SourcesHost) {
  const d = host.draft;
  if (host.creating || !d || host.items === undefined) return "";
  return section(
    t("blocks.sec_items"),
    host.items.length === 0
      ? html`<p class="ah-muted">${t("blocks.items_none")}</p>`
      : html`<glk-list bare stack-below="420px" class="e-src-items">${host.items.map((it) => itemRow(it, d.kind))}</glk-list>`,
  );
}

/** A short phrase that does not break inside ("0 doppelt", "120 ms"): a row breaks between phrases */
function unit(text: string): string {
  return text.replace(/ /g, " ");
}

/** What one step of a test found, as a row: its name, what it found, and how long it took */
function stepRow(s: SourceTestStep, kind: string): [string, string, string] {
  const ms = unit(duration(s.ms));
  if (!s.ok) return [t(`blocks.step_${s.step}`), t("blocks.test_failed"), ms];
  switch (s.step) {
    case "connect": {
      if (s.bot) return [t("blocks.step_connect"), t("blocks.t_connect_bot", { bot: s.bot }), ms];
      // An IMAP server: whether it offers IDLE (waiting for news) and CONDSTORE (no search of an unchanged folder)
      if (s.idle === undefined && s.condstore === undefined) return [t("blocks.step_connect"), t("blocks.t_connect"), ms];
      const offers = s.idle ? (s.condstore ? "both" : "idle") : s.condstore ? "condstore" : "none";
      return [t("blocks.step_connect"), `${t("blocks.t_connect")} · ${t(`blocks.t_offers_${offers}`)}`, ms];
    }
    case "access":
      return [t("blocks.t_access"), t("blocks.t_access_value", { title: s.title || s.data_source || "–", count: s.properties ?? 0 }), ms];
    case "folder": {
      // A number stays with its word: "4 Mails", "UIDVALIDITY 771"
      const found = t("blocks.t_folder_value", { folder: s.folder ?? "", count: s.exists ?? 0, uidvalidity: s.uidvalidity ?? "–" }).replace(/ (?=\d)|(?<=\d) /g, " ");
      return [t("blocks.t_folder"), found, ms];
    }
    case "schedule":
      return [t("blocks.t_next"), s.next ? dateTime(s.next) : t("blocks.t_unknown"), ms];
    case "queue":
      return [t("blocks.t_queue"), t("blocks.t_waiting", { count: s.waiting ?? 0 }), ms];
    case "ready":
      return [t("blocks.t_ready"), t("blocks.t_takes_posts", { path: s.url ?? s.path ?? "" }), ms];
    case "listen": {
      // A number stays with its word: "Port 2525"
      const found = t(s.starttls ? "blocks.t_listens_tls" : "blocks.t_listens", { address: s.address ?? "–", port: s.port ?? "–" }).replace(/ (?=\d)/g, "\u00a0");
      return [t("blocks.t_listen"), found, ms];
    }
    default: {
      const n = s.new_items;
      let found: string;
      if (kind === "cron") found = n ? (s.missed ? t("blocks.t_due_missed", { missed: s.missed }) : t("blocks.t_due")) : t("blocks.t_none_due");
      else if (kind === "notion") found = notionFound(s);
      else if (s.reset) found = t("blocks.t_reset");
      else if (n === null || n === undefined) found = t("blocks.t_unknown");
      else if (s.mark === null) found = s.start === "all" ? t("blocks.t_no_mark_all", { count: n }) : t("blocks.t_no_mark_now");
      // More waits than a pass takes (max_emails): both figures, since 0.6.13
      else if (s.waiting !== undefined && s.waiting > n) found = t("blocks.t_new_mails_capped", { waiting: s.waiting, next: n });
      else found = t("blocks.t_new_mails", { count: n });
      return [t("blocks.t_found"), found, ms];
    }
  }
}

/** What a Notion source's test counted: the pages in the filter, and what the next look delivers */
function notionFound(s: SourceTestStep): string {
  const n = s.new_items ?? 0;
  const matching = s.matching ?? 0;
  const found =
    s.mark === null && s.start !== "all"
      ? t("blocks.t_notion_start_now", { count: matching })
      : s.waiting !== undefined && s.waiting > n
        ? t("blocks.t_notion_capped", { matching, waiting: s.waiting, next: n })
        : t("blocks.t_notion_new", { count: n, matching });
  // More than one look reads: the rest of the set was not counted
  return s.complete === false ? `${found} ${t("blocks.t_notion_partial")}` : found;
}

/**
 * The test of a source: its steps, then a row per step with what it found and how long it
 * took, the whole duration below them, that nothing changed, and the answer as JSON.
 */
function testResult(test: SourceTest, kind: string) {
  const steps = test.steps ?? [];
  const rows = steps.map((s) => stepRow(s, kind));
  if (test.ms !== undefined) rows.push([t("blocks.t_duration"), "", unit(duration(test.ms))]);
  rows.push([t("blocks.t_changed"), t("blocks.t_nothing"), ""]);
  const progress = steps.map((s) => ({ label: t(`blocks.step_${s.step}`), state: s.ok ? "done" : "current" }));
  return html`${progress.length > 0
      ? html`<glk-steps class="e-src-steps" label="${t("blocks.t_steps")}" done-label="${t("blocks.t_done")}" steps="${JSON.stringify(progress)}"></glk-steps>`
      : ""}
    <dl class="e-kv e-src-kv e-src-test">${rows.map(([k, v, ms]) => html`<dt>${k}</dt><dd>${v}</dd><dd class="e-src-ms">${ms}</dd>`)}</dl>
    <glk-code caption="${t("blocks.test_answer")}" copy wrap max-height="320px" language="json" text="${JSON.stringify(test, null, 2)}"></glk-code>`;
}

/**
 * The secret of a source: a mailbox's password, Mailverse's signing secret,
 * the token of a Notion source; typed, it goes into the vault on saving
 */
function passwordField(host: SourcesHost, key = "password", label = t("blocks.p_password"), hint = t("blocks.p_password_hint")) {
  return secretField<SourcesHost>({
    label,
    value: (host.draft?.params ?? {})[key],
    typed: host.secret,
    entries: host.vaultKnown ? host.vaultEntries : null,
    hint,
    error: fieldIssue(host, key),
    keyIssue: keyIssue(host.vaultKey),
    defaultType: "secret",
    onTyped: (h, v) => {
      h.secret = v;
      h.change((x) => {
        delete x[key];
      });
    },
    onRef: (h, v) => {
      h.secret = "";
      h.change((x) => {
        x[key] = v;
      });
    },
    onSetAgain: (h, target) => {
      h.secretTarget = target;
      h.secretValue = "";
    },
  });
}

function paramFields(host: SourcesHost) {
  const d = host.draft!;
  const p = (d.params ?? {}) as Record<string, unknown>;
  const text = (key: string, label: string, hint = "", extra: Record<string, string> = {}) => {
    const err = fieldIssue(host, key);
    return html`<glk-input
      label="${label}"
      value="${p[key] === undefined ? "" : String(p[key])}"
      type="${extra.type ?? "text"}"
      placeholder="${extra.placeholder ?? ""}"
      hint="${err || hint}"
      error="${Boolean(err)}"
      onglk-input=${(h: SourcesHost, e: Event) =>
        h.change((x) => {
          const v = valueOf(e);
          // An emptied field is no value: the default applies (a time zone, a folder)
          if (v.trim() === "") delete x[key];
          else if (extra.type === "number") x[key] = Number.isFinite(Number(v)) ? Number(v) : v;
          else x[key] = v;
        })}
    ></glk-input>`;
  };
  const kind = d.kind as Kind;
  if (kind === "imap") {
    const err = fieldIssue(host, "folders");
    return html`${section(
      t("blocks.sec_connection"),
      html`<div class="e-grid2">${text("host", t("blocks.p_host"))}${text("port", t("blocks.p_port"), "", { type: "number", placeholder: "993" })}</div>
      <div class="e-grid2">${text("user", t("blocks.p_user"))}${passwordField(host)}</div>
      <glk-toggle
        label="${t("blocks.p_tls")}"
        label-position="start"
        full
        checked="${p["tls"] !== false}"
        onglk-change=${(h: SourcesHost, e: CustomEvent<{ checked: boolean }>) => h.change((x) => { x["tls"] = e.detail.checked; })}
      ></glk-toggle>
      ${p["tls"] === false
        ? html`<glk-toggle
              label="${t("blocks.p_starttls")}"
              label-position="start"
              full
              checked="${p["starttls"] !== false}"
              onglk-change=${(h: SourcesHost, e: CustomEvent<{ checked: boolean }>) =>
                h.change((x) => {
                  // On is the default: only an explicit "off" is written
                  if (e.detail.checked) delete x["starttls"];
                  else x["starttls"] = false;
                })}
            ></glk-toggle>
            ${p["starttls"] === false ? html`<glk-status tone="warning" size="sm">${t("blocks.p_starttls_off")}</glk-status>` : ""}`
        : ""}
      <glk-toggle
        label="${t("blocks.p_tls_verify")}"
        label-position="start"
        full
        checked="${p["tls_verify"] !== false}"
        onglk-change=${(h: SourcesHost, e: CustomEvent<{ checked: boolean }>) =>
          h.change((x) => {
            // On is the default: only an explicit "off" is written
            if (e.detail.checked) delete x["tls_verify"];
            else x["tls_verify"] = false;
          })}
      ></glk-toggle>
      ${p["tls_verify"] === false ? html`<glk-status tone="warning" size="sm">${t("blocks.p_tls_verify_off")}</glk-status>` : ""}`,
    )}
    ${section(
      t("blocks.sec_collect"),
      html`<div class="e-grid2">
        <glk-chip-field
          label="${t("blocks.p_folders")}"
          multiple
          free
          placeholder="${t("blocks.p_folder_ph")}"
          options="${((p["folders"] as string[] | undefined) ?? []).map((f) => ({ value: f, label: f }))}"
          value="${(p["folders"] as string[] | undefined) ?? []}"
          hint="${err}"
          error="${Boolean(err)}"
          onglk-change=${(h: SourcesHost, e: Event) => h.change((x) => { x["folders"] = listOf(e); })}
        ></glk-chip-field>
        ${text("max_emails", t("blocks.p_max_emails"), t("blocks.p_max_emails_hint"), { type: "number", placeholder: "25" })}
      </div>
      <glk-toggle
        label="${t("blocks.p_idle")}"
        label-position="start"
        full
        checked="${p["idle"] !== false}"
        onglk-change=${(h: SourcesHost, e: CustomEvent<{ checked: boolean }>) =>
          h.change((x) => {
            // On is the default (where the server offers IDLE): only an explicit "off" is written
            if (e.detail.checked) delete x["idle"];
            else x["idle"] = false;
          })}
      ></glk-toggle>
      ${p["idle"] === false ? html`<glk-status tone="info" size="sm">${t("blocks.p_idle_off")}</glk-status>` : ""}
      ${backfillBox(host)} ${standing(host)}`,
    )}`;
  }
  if (kind === "fake") return section(t("blocks.sec_collect"), html`${text("folder", t("blocks.p_folder"), t("blocks.p_fake_hint"))}${backfillBox(host)} ${standing(host)}`);
  if (kind === "notion") return notionFields(host, text);
  if (kind === "cron") {
    const err = fieldIssue(host, "text");
    return section(
      t("blocks.sec_schedule"),
      html`<div class="e-grid2">${text("schedule", t("blocks.p_schedule"), t("blocks.p_schedule_hint"))}${text("timezone", t("blocks.p_timezone"), "", { placeholder: "Europe/Berlin" })}</div>
      <glk-textarea
        label="${t("blocks.p_text")}"
        rows="3"
        value="${String(p["text"] ?? "")}"
        hint="${err || t("blocks.p_text_hint")}"
        onglk-input=${(h: SourcesHost, e: Event) =>
          h.change((x) => {
            const v = valueOf(e);
            if (v) x["text"] = v;
            else delete x["text"];
          })}
      ></glk-textarea>
      ${standing(host)}`,
    );
  }
  if (kind === "smtp") {
    // The address as the server builds it: the local part (the source's name by default) at the domain (the
    // server's ERGANDO_INBOUND_DOMAIN by default); a +tag reaches the same source
    const local = String(p["local_part"] ?? "").trim().toLowerCase() || d.name.toLowerCase();
    const domain = String(p["domain"] ?? "").trim().toLowerCase() || host.inbound.domain || "";
    const address = local && domain ? `${local}@${domain}` : "";
    return section(
      t("blocks.sec_address"),
      html`${address
          ? html`<glk-code inline copy caption="${t("blocks.smtp_address")}" text="${address}"></glk-code>`
          : html`<glk-status tone="warning" size="sm">${t("blocks.smtp_no_domain")}</glk-status>`}
        <div class="e-grid2">
          ${text("local_part", t("blocks.p_local_part"), t("blocks.p_local_part_hint"), { placeholder: d.name })}
          ${text("domain", t("blocks.p_domain"), t("blocks.p_domain_hint"), { placeholder: host.inbound.domain ?? "in.example.com" })}
        </div>
        <glk-status tone="${host.inbound.listening ? "info" : "warning"}" size="sm">${host.inbound.listening ? t("blocks.smtp_hint") : t("blocks.smtp_off")}</glk-status>
        ${standing(host)}`,
    );
  }
  if (kind === "mailverse") {
    // The address the server names for the source: with ERGANDO_PUBLIC_URL the one Mailverse reaches;
    // this browser's own only where the server knows none (not set, or the source not created yet), and said so
    const row = host.sources.find((s) => s.name === d.name);
    const served = row?.endpoint?.url;
    const url = served ?? `${location.origin}${row?.endpoint?.path ?? `/trigger/mailverse/${d.name}`}`;
    return section(
      t("blocks.sec_address"),
      html`<glk-code inline copy caption="${t("blocks.mailverse_url")}" text="${url}"></glk-code>
        ${served
          ? ""
          : html`<glk-status tone="${row ? "warning" : "info"}" size="sm">${t(row ? "blocks.mailverse_url_origin" : "blocks.mailverse_url_unsaved")}</glk-status>`}
        ${passwordField(host, "signing_secret", t("blocks.p_signing_secret"), t("blocks.p_signing_secret_hint"))}
        <glk-status tone="info" size="sm">${t("blocks.mailverse_hint")}</glk-status>
        ${standing(host)}`,
    );
  }
  if (kind === "webhook") {
    return section(
      t("blocks.sec_address"),
      html`<glk-code inline copy caption="${t("blocks.webhook_url")}" text="${`${location.origin}/trigger/webhook/${d.name}`}"></glk-code>
        <glk-code inline copy wrap caption="${t("blocks.webhook_headers")}" text="${t("blocks.webhook_headers_text")}"></glk-code>
        <glk-status tone="info" size="sm">${t("blocks.webhook_hint")}</glk-status>
        ${text("signal_key", t("blocks.p_signal_key"), t("blocks.p_signal_key_hint"), { placeholder: "order.id" })} ${standing(host)}`,
    );
  }
  return html`<glk-status tone="info" size="sm">${t("blocks.manual_hint")}</glk-status>${standing(host)}`;
}

/**
 * A Notion source: the integration's token through the vault like a mailbox's password, the
 * database as its link or ID, the filter as Notion's JSON, where it begins and how many pages one look delivers
 */
function notionFields(host: SourcesHost, text: (key: string, label: string, hint?: string, extra?: Record<string, string>) => unknown) {
  const p = (host.draft?.params ?? {}) as Record<string, unknown>;
  const raw = p["filter"];
  // Typed text that is no JSON stays as typed; a saved filter shows formatted
  const shown = host.filterText ?? (raw === undefined ? "" : typeof raw === "string" ? raw : JSON.stringify(raw, null, 2));
  const filterError = fieldIssue(host, "filter") || (typeof raw === "string" ? t("blocks.p_filter_invalid") : "");
  const start = p["start"] === "all" ? "all" : "now";
  return html`${section(
      t("blocks.sec_connection"),
      html`${passwordField(host, "token", t("blocks.p_token"), t("blocks.p_token_hint"))}
      ${text("database", t("blocks.p_database"), t("blocks.p_database_hint"), { placeholder: "https://www.notion.so/…" })}`,
    )}
    ${section(
      t("blocks.sec_collect"),
      html`<glk-textarea
          label="${t("blocks.p_filter")}"
          rows="5"
          value="${shown}"
          placeholder='{"property": "Status", "status": {"equals": "Ready"}}'
          hint="${t("blocks.p_filter_hint")}"
          onglk-input=${(h: SourcesHost, e: Event) => {
            const v = valueOf(e);
            h.filterText = v;
            h.change((x) => {
              if (v.trim() === "") {
                delete x["filter"];
                return;
              }
              let parsed: unknown;
              try {
                parsed = JSON.parse(v);
              } catch {
                parsed = undefined;
              }
              // Only an object is a filter; anything else stays text, which saving refuses
              x["filter"] = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : v;
            });
          }}
        ></glk-textarea>
        ${filterError ? html`<glk-status tone="error" size="sm">${filterError}</glk-status>` : ""}
        <div class="e-grid2">
          <div class="e-field">
            <glk-select
              label="${t("blocks.p_start")}"
              value="${start}"
              onglk-change=${(h: SourcesHost, e: Event) =>
                h.change((x) => {
                  x["start"] = valueOf(e) === "all" ? "all" : "now";
                })}
            >
              <option value="now">${t("blocks.p_start_now")}</option>
              <option value="all">${t("blocks.p_start_all")}</option>
            </glk-select>
            <span class="e-hint">${t("blocks.p_start_hint")}</span>
          </div>
          ${text("max_pages", t("blocks.p_max_pages"), t("blocks.p_max_pages_hint"), { type: "number", placeholder: "10" })}
        </div>
        ${standing(host)}`,
    )}`;
}

/** Older mails on request, as a note under "Collecting": the date shows once asked for */
function backfillBox(host: SourcesHost) {
  if (host.creating) return "";
  const changed = sourceDirty(host);
  if (!host.backfillOpen) {
    return html`<glk-status tone="info" size="sm"
      >${t("blocks.backfill_hint")}
      <glk-button
        slot="action"
        variant="tertiary"
        size="sm auto"
        disabled="${changed}"
        onclick=${(h: SourcesHost) => {
          h.backfillOpen = true;
        }}
        >${t("blocks.backfill_open")}</glk-button
      ></glk-status
    >`;
  }
  return html`<div class="e-backfill">
    <glk-input
      label="${t("blocks.backfill_since")}"
      type="date"
      value="${host.backfillSince}"
      hint="${t("blocks.backfill_hint")}"
      onglk-input=${(h: SourcesHost, e: Event) => {
        h.backfillSince = valueOf(e);
      }}
    ></glk-input>
    <div class="e-pane-actions e-backfill-actions">
      <glk-button
        variant="tertiary"
        size="sm auto"
        onclick=${(h: SourcesHost) => {
          h.backfillOpen = false;
        }}
        >${t("common.cancel")}</glk-button
      >
      <glk-button variant="secondary" size="sm auto" disabled="${!host.backfillSince || changed}" onclick=${(h: SourcesHost) => h.backfill()}
        >${icon.history()} ${t("blocks.backfill_run")}</glk-button
      >
    </div>
  </div>`;
}

/** "New source": the sheet that asks for the kind and the name */
function openNew(host: SourcesHost): void {
  host.newOpen = true;
  host.newKind = "";
  host.newName = "";
  host.newGroup = "";
}

/** A new source holds more than the sheet gave it: a field changed, a password typed */
function newTouched(host: SourcesHost): boolean {
  const d = host.draft;
  if (!host.creating || !d) return false;
  return host.secret !== "" || JSON.stringify(d) !== JSON.stringify({ name: d.name, kind: d.kind, enabled: true, params: defaults(d.kind) });
}

/** The new source goes, nothing of it saved; the phone shows the list again */
function endCreating(host: SourcesHost): void {
  host.discarding = false;
  host.creating = false;
  host.draft = undefined;
  host.issues = [];
  forgetSecret(host);
  host.paged = false;
}

/**
 * The way back to the list on a phone, also while a new source is open. A new
 * source not created yet ends with it — after asking, when something was typed into it.
 */
function backFromSource(host: SourcesHost): void {
  if (!host.creating) host.paged = false;
  else if (newTouched(host)) host.discarding = true;
  else endCreating(host);
}

function sourceForm(host: SourcesHost) {
  const d = host.draft;
  if (!d) {
    // No source yet: below 901px this is all the phone shows (the list with its "+" gives way), so it offers one
    return host.sources.length
      ? pane(html`${backToList<SourcesHost>(t("common.back_list"))}<h2 class="e-pane-title">${t("blocks.tab_sources")}</h2>`, html`<p class="ah-muted">${t("blocks.pick_source")}</p>`)
      : pane(
          null,
          html`<glk-empty title="${t("blocks.no_sources_title")}" text="${t("blocks.no_sources")}"
            >${icon.mail()}<glk-button slot="action" variant="primary" onclick=${(h: SourcesHost) => openNew(h)}>${icon.plus()} ${t("blocks.new_source")}</glk-button>
          </glk-empty>`,
          { label: t("blocks.tab_sources") },
        );
  }
  const row = host.sources.find((s) => s.name === d.name);
  const general = host.issues.filter((i) => !i.path.startsWith("params."));
  const listeners = host.agents.filter((a) => a.triggers.some((tr) => tr.source === d.name)).length;
  const head = html`${backToList<SourcesHost>(t("common.back_list"), backFromSource)}${tile(sourceIcon(d.kind, ""), kindTone(d.kind))}
    <div class="e-pane-id">
      <div class="e-pane-name-row">
        <h2 class="e-pane-name">${d.name}</h2>
        ${host.creating ? html`<glk-badge>${t("blocks.new")}</glk-badge>` : sourceStatus(row)}
        <glk-badge>${d.kind}</glk-badge>
      </div>
      <span class="e-pane-sub"
        >${host.creating ? t("blocks.new_source_sub") : listeners === 0 ? t("blocks.listeners_none") : t("blocks.listeners", { count: listeners })}</span
      >
    </div>
    <span class="e-grow"></span>
    <div class="e-pane-actions">
      ${host.creating
        ? ""
        : html`<glk-button
            variant="secondary"
            size="sm auto"
            disabled="${host.testing === d.name || sourceDirty(host)}"
            title="${sourceDirty(host) ? t("blocks.test_saved_only") : ""}"
            onclick=${(h: SourcesHost) => h.runTest()}
            >${icon.refresh()} ${t("blocks.run_test")}</glk-button
          >`}
      <glk-button variant="primary" size="sm auto" disabled="${host.saving}" onclick=${(h: SourcesHost) => h.save()}
        >${icon.check()} ${host.creating ? t("form.create") : t("blocks.save")}</glk-button
      >
      ${host.creating
        ? ""
        : html`<glk-menu placement="end" onglk-select=${(h: SourcesHost, e: CustomEvent<{ value: string }>) => e.detail.value === "delete" && void h.askDelete()}>
            <glk-button slot="trigger" id="source-more" aria-label="${t("blocks.more", { name: d.name })}" variant="tertiary" size="sm icon">${icon.dots()}</glk-button>
            <glk-menu-item value="delete" variant="danger">${icon.discard("icon")}${t("blocks.delete")} …</glk-menu-item>
          </glk-menu>
          ${tipFor("source-more", t("blocks.more", { name: d.name }))}`}
    </div>`;
  return pane(
    head,
    html`${row?.error && !host.creating ? html`<glk-status tone="error" size="sm">${row.error}</glk-status>` : ""}
      ${host.creating || row?.error ? "" : fetchProblem(row)}
      <glk-toggle
        label="${t("blocks.enabled")}"
        label-position="start"
        full
        checked="${d.enabled !== false}"
        onglk-change=${(h: SourcesHost, e: CustomEvent<{ checked: boolean }>) =>
          h.change((_p, x) => {
            x.enabled = e.detail.checked;
          })}
      ></glk-toggle>
      ${!host.creating && row && host.groups.length > 1
        ? html`<div class="e-field">
            <glk-select label="${t("groups.label")}" value="${row.group ?? "default"}" onglk-change=${(h: SourcesHost, e: Event) => void h.moveTo(valueOf(e))}>
              ${host.groups.map((g) => html`<option value="${g.id}">${g.name}</option>`)}
            </glk-select>
            <span class="e-hint">${t("groups.form_hint")}</span>
          </div>`
        : ""}
      ${paramFields(host)}
      ${general.map((i) => html`<glk-status tone="error" size="sm"><b>${i.path}:</b> ${i.message}</glk-status>`)} ${latestItems(host)}`,
    { label: d.name },
  );
}

/** The form differs from what is saved (a typed password too): a test would check the saved source, not this one */
function sourceDirty(host: SourcesHost): boolean {
  const s = host.sources.find((x) => x.name === host.draft?.name);
  return !s || host.secret !== "" || JSON.stringify({ name: s.name, kind: s.kind, enabled: s.enabled, params: s.params ?? {} }) !== JSON.stringify(host.draft);
}

/** A typed password and "Set again" belong to the source in the form: another one starts without them */
function forgetSecret(host: SourcesHost): void {
  host.secret = "";
  host.secretTarget = undefined;
  host.secretValue = "";
  host.filterText = undefined;
}

function sourceAside(host: SourcesHost) {
  const d = host.draft;
  if (!d || host.creating) return html`<div></div>`;
  const users = host.agents.filter((a) => a.triggers.some((tr) => tr.source === d.name));
  const tr = host.test;
  const changed = sourceDirty(host);
  return pane(
    html`<h2 class="e-pane-title">${t("blocks.test")}</h2>
      <span class="e-grow"></span>
      ${tr ? html`<glk-badge variant="${tr.ok ? "success" : "error"}">${tr.ok ? t("blocks.test_ok") : t("blocks.test_failed")}</glk-badge>` : ""}`,
    html`<p class="ah-muted">${changed ? t("blocks.test_saved_only") : t("blocks.test_hint")}</p>
      ${tr && !tr.ok ? html`<glk-status tone="error" size="sm">${tr.error ?? (tr.enabled ? t("blocks.test_failed") : t("blocks.s_off"))}</glk-status>` : ""}
      ${tr && tr.enabled ? testResult(tr, d.kind) : ""}
      ${section(
        t("blocks.used_by"),
        users.length === 0
          ? html`<p class="ah-muted">${t("blocks.unused")}</p>`
          : html`<glk-list bare>
              ${users.map(
                (a) => html`<glk-list-item
                  title="${a.name}"
                  subtitle="${a.triggers
                    .filter((x) => x.source === d.name)
                    .map((x) => (x.fastPath ? t("blocks.used_trigger_fast", { trigger: x.id }) : x.id))
                    .join(", ")}"
                  >${tile(icon.agents(), "k1", "leading")}</glk-list-item
                >`,
              )}
            </glk-list>`,
      )}`,
    { label: t("blocks.test") },
  );
}

function newSourceSheet(host: SourcesHost) {
  const kinds = host.kinds.length ? host.kinds : KINDS.map((k) => ({ kind: k, description: "" }));
  // A name in use would save over that source (and its password): the sheet does not go on with it
  const taken = host.sources.some((s) => s.name === host.newName);
  return html`<glk-sheet close-label="${t("common.close")}"
    placement="end"
    dismissible
    title="${t("blocks.new_source")}"
    open="${host.newOpen}"
    onglk-close=${(h: SourcesHost) => {
      h.newOpen = false;
    }}
  >
    <span slot="subtitle">${t("blocks.new_source_sub")}</span>
    <div class="e-stack">
      <glk-list>
        ${kinds.map(
          (k) => html`<glk-list-item
            interactive
            wrap
            selected="${host.newKind === k.kind}"
            title="${t(`blocks.kind_${k.kind as Kind}`)}"
            subtitle="${(KINDS as readonly string[]).includes(k.kind) ? t(`blocks.kind_desc_${k.kind as Kind}`) : k.description}"
            onclick=${(h: SourcesHost) => {
              h.newKind = k.kind;
            }}
            >${sourceIcon(k.kind, "leading")}</glk-list-item
          >`,
        )}
      </glk-list>
      <glk-input
        label="${t("form.name")}"
        value="${host.newName}"
        hint="${taken ? t("blocks.name_taken") : t("form.name_hint")}"
        error="${taken}"
        onglk-input=${(h: SourcesHost, e: Event) => {
          h.newName = valueOf(e).trim();
        }}
      ></glk-input>
      ${host.groups.length > 1
        ? html`<div class="e-field">
            <glk-select
              label="${t("groups.label")}"
              value="${host.newGroup || host.groups[0]?.id || ""}"
              onglk-change=${(h: SourcesHost, e: Event) => {
                h.newGroup = valueOf(e);
              }}
            >
              ${host.groups.map((g) => html`<option value="${g.id}">${g.name}</option>`)}
            </glk-select>
            <span class="e-hint">${t("groups.form_hint")}</span>
          </div>`
        : ""}
    </div>
    <glk-button
      slot="actions"
      variant="tertiary"
      onclick=${(h: SourcesHost) => {
        h.newOpen = false;
      }}
      >${t("common.cancel")}</glk-button
    >
    <glk-button
      slot="actions"
      variant="primary"
      disabled="${!host.newKind || !host.newName || taken}"
      onclick=${(h: SourcesHost) => {
        forgetSecret(h);
        h.creating = true;
        h.selected = "";
        h.issues = [];
        h.test = undefined;
        h.draft = { name: h.newName, kind: h.newKind, enabled: true, params: defaults(h.newKind) };
        h.newOpen = false;
        // On a phone the new source is the page, with its way back; once created it stays the page
        h.paged = true;
      }}
      >${t("blocks.next")}</glk-button
    >
  </glk-sheet>`;
}

export const BlocksSources = define<SourcesHost>({
  tag: "ah-blocks-sources",
  paged: { value: false, observe: pageFocus },
  locale: "",
  sources: {
    value: [] as SourceInfo[],
    connect: (host) => {
      void loadSources(host as SourcesHost);
      // The last fetch goes on while the place is open: read anew now and then, while the page is in view
      const timer = setInterval(() => {
        if (document.visibilityState === "visible") void refreshActivity(host as SourcesHost);
      }, REFRESH_MS);
      return () => clearInterval(timer);
    },
  },
  kinds: { value: [] as Array<{ kind: string; description: string }> },
  agents: { value: [] as AgentInfo[] },
  inbound: { value: { domain: null, listening: false } as SourcesHost["inbound"] },
  selected: "",
  creating: false,
  draft: undefined,
  issues: { value: [] as Issue[] },
  test: undefined,
  testing: null,
  detail: undefined,
  items: undefined,
  loadDetail: (host) => async (quiet = false) => {
    const name = host.draft?.name;
    if (!name || host.creating) return;
    const current = ticket(host, "detail");
    try {
      const [d, list] = await Promise.all([api.source(name, ZONE), api.sourceItems(name, 10)]);
      if (!current() || host.draft?.name !== name || host.creating) return;
      host.detail = d.source;
      host.items = list.items;
    } catch (err) {
      // A read in the background says nothing: the next one tries again
      if (current() && !quiet) toast(message(err), "error");
    }
  },
  saving: false,
  newOpen: false,
  newKind: "",
  newName: "",
  groups: { value: [] as GroupRow[] },
  newGroup: "",
  listGroup: "",
  moveTo: (host) => async (group: string) => {
    const name = host.selected;
    if (!name || host.creating) return;
    try {
      await api.moveToGroup(group, "source", name);
      toast(t("groups.moved", { name, group: host.groups.find((g) => g.id === group)?.name ?? group }), "success");
    } catch (err) {
      toast(message(err), "error");
    }
    await loadSources(host);
  },
  deleting: undefined,
  discarding: false,
  vaultEntries: { value: [] as CredentialRow[] },
  vaultKnown: false,
  vaultKey: undefined,
  secret: "",
  secretTarget: undefined,
  secretValue: "",
  filterText: undefined,
  setSecret: (host) => async () => {
    const tg = host.secretTarget;
    if (!tg || host.saving) return;
    host.saving = true;
    try {
      await api.setCredential(tg.vault, tg.name, tg.type, host.secretValue);
      host.secretValue = "";
      host.secretTarget = undefined;
      toast(t("vault.value_set", { ref: `${tg.vault}/${tg.name}` }), "success");
      host.vaultEntries = await api
        .credentials()
        .then((r) => r.credentials)
        .catch(() => host.vaultEntries);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  pick: (host) => (name: string) => {
    const s = host.sources.find((x) => x.name === name);
    if (!s) return;
    forgetSecret(host);
    // What another source did does not stay on screen while this one's loads
    if (host.selected !== name) {
      host.detail = undefined;
      host.items = undefined;
    }
    host.selected = name;
    host.creating = false;
    host.issues = [];
    host.test = undefined;
    host.backfillOpen = false;
    host.draft = { name: s.name, kind: s.kind, enabled: s.enabled, params: structuredClone(s.params ?? {}) };
    void host.loadDetail();
  },
  change: (host) => (edit: (p: Record<string, unknown>, d: SourceDoc) => void) => {
    if (!host.draft) return;
    const next = structuredClone(host.draft);
    next.params = next.params ?? {};
    edit(next.params, next);
    host.draft = next;
  },
  save: (host) => async () => {
    const d0 = host.draft;
    if (!d0 || host.saving) return;
    host.saving = true;
    try {
      // A password typed into the form goes into the vault: the source is saved with the
      // reference first, the value follows, so a source the server refuses leaves nothing in the vault
      let d = d0;
      const secret = SECRET_PARAM[d.kind];
      const typed = secret ? host.secret : "";
      if (secret && !validRef((d.params ?? {})[secret.key])) {
        host.issues = [{ code: "custom", path: `params.${secret.key}`, message: t("vault.ref_invalid") }];
        return;
      }
      if (d.kind === "notion" && typeof (d.params ?? {})["filter"] === "string") {
        host.issues = [{ code: "custom", path: "params.filter", message: t("blocks.p_filter_invalid") }];
        return;
      }
      // A signing secret of Mailverse has its form (whsec_…): another value would fail every post
      const form = typed && d.kind === "mailverse" && !MAILVERSE_SECRET_RE.test(typed) ? t("blocks.mailverse_secret_format") : "";
      const why = typed ? keyIssue(host.vaultKey) || valueIssue(typed, "secret") || form : "";
      if (why && secret) {
        host.issues = [{ code: "custom", path: `params.${secret.key}`, message: why }];
        return;
      }
      // The vault of the source's group: a new one's as chosen, a saved one's own
      const group = host.creating ? (host.groups.length > 1 ? host.newGroup || host.groups[0]?.id : undefined) : host.sources.find((s) => s.name === d.name)?.group;
      const vault = groupVault(SOURCE_VAULT, group);
      const entry = typed && secret ? await secretEntry(vault, d.name, secret.suffix, `source:${d.name}`, group) : "";
      if (entry && secret) d = { ...d, params: { ...(d.params ?? {}), [secret.key]: `\${vault:${vault}/${entry}}` } };
      let saved = "";
      if (host.creating) {
        await api.createSource(d, group);
        saved = t("blocks.created", { name: d.name });
      } else {
        const res = await api.updateSource(d.name, d);
        saved = res.changed || entry ? t("blocks.saved", { name: d.name }) : "";
        if (!saved) toast(t("form.nothing_changed"), "warning");
      }
      host.issues = [];
      host.creating = false;
      host.selected = d.name;
      if (entry) {
        // The source names the entry now; without its value it says so, and "Set again" puts one in
        try {
          await api.setCredential(vault, entry, "secret", typed);
        } catch (err) {
          saved = "";
          toast(t("vault.saved_without_value", { name: d.name, error: message(err) }), "error");
        }
      }
      if (saved) toast(saved, "success");
      host.secret = "";
      await loadSources(host);
      host.pick(d.name);
    } catch (err) {
      host.issues = issuesOf(err);
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  backfillSince: "",
  backfillOpen: false,
  backfill: (host) => async () => {
    const d = host.draft;
    if (!d || !host.backfillSince) return;
    try {
      await api.backfillSource(d.name, host.backfillSince);
      toast(t("blocks.backfill_done", { date: host.backfillSince }), "success");
      // The mark says now that older mails are being collected
      void host.loadDetail();
    } catch (err) {
      toast(message(err), "error");
    }
  },
  runTest: (host) => async () => {
    const d = host.draft;
    if (!d || host.testing === d.name) return;
    const name = d.name;
    host.testing = name;
    try {
      const res = await api.testSource(name);
      if (host.draft?.name === name && !host.creating) host.test = res;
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
      const preview = (await api.deleteSource(d.name)) as DeletePreview;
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
      await api.deleteSource(del.name, del.token);
      toast(t("blocks.deleted", { name: del.name }), "success");
      host.selected = "";
      host.draft = undefined;
      forgetSecret(host);
      // On a phone back to the list: the source whose page it was is gone
      host.paged = false;
      await loadSources(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  // A new source is a page like any other: "Next" opens it, its way back ends it
  render: (host) => html`<div class="e-panes" data-locale="${host.locale}" data-page="${phonePage(host, host.sources.length)}" onclick=${openOnPhone}>
    ${pane(
      html`<h2 class="e-pane-title">${t("blocks.tab_sources")}</h2>
        <span class="e-grow"></span>
        ${tip(
          t("blocks.new_source"),
          html`<glk-button slot="trigger" aria-label="${t("blocks.new_source")}" variant="tertiary" size="sm icon" onclick=${(h: SourcesHost) => openNew(h)}
            >${icon.plus()}</glk-button
          >`,
        )}`,
      html`${groupChips<SourcesHost>(host.groups, host.sources, host.listGroup, (h, g) => {
          h.listGroup = g;
        })}<glk-list bare>
        ${host.sources.filter(inGroup(host.listGroup)).map(
          (s) => html`<glk-list-item
            interactive
            wrap
            selected="${!host.creating && host.selected === s.name}"
            title="${s.name}"
            subtitle="${`${host.groups.length > 1 ? `${host.groups.find((g) => g.id === (s.group ?? "default"))?.name ?? s.group ?? ""} · ` : ""}${KINDS.includes(s.kind as Kind) ? t(`blocks.kind_short_${s.kind as Kind}`) : s.kind} · ${activity(s)}`}"
            onclick=${(h: SourcesHost) => h.pick(s.name)}
            >${tile(sourceIcon(s.kind, ""), kindTone(s.kind), "leading")}${stateDot(s)}</glk-list-item
          >`,
        )}
      </glk-list>`,
      { list: true, label: t("blocks.tab_sources") },
    )}
    ${sourceForm(host)} ${sourceAside(host)} ${newSourceSheet(host)}
    ${valueSheet<SourcesHost>({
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
    ${confirmModal<SourcesHost>(
      Boolean(host.deleting),
      t("blocks.delete_source_title", { name: host.deleting?.name ?? "" }),
      t("blocks.delete_source_text"),
      (h) => void h.confirmDelete(),
      (h) => {
        h.deleting = undefined;
      },
    )}
    ${confirmModal<SourcesHost>(
      host.discarding,
      t("form.discard_new_title", { name: host.draft?.name ?? "" }),
      t("form.discard_new_text"),
      (h) => endCreating(h),
      (h) => {
        h.discarding = false;
      },
      t("form.discard"),
    )}
  </div>`,
});

// ---------- Skill bundles ----------

interface TreeNode {
  name: string;
  path: string;
  size?: number;
  children: TreeNode[];
}

/** The files of a bundle as a tree of folders. */
function fileTree(files: Array<{ path: string; size: number }>): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: [] };
  for (const f of files) {
    let node = root;
    const parts = f.path.split("/");
    parts.forEach((part, i) => {
      const path = parts.slice(0, i + 1).join("/");
      let child = node.children.find((c) => c.name === part);
      if (!child) {
        child = { name: part, path, children: [], ...(i === parts.length - 1 ? { size: f.size } : {}) };
        node.children.push(child);
      }
      node = child;
    });
  }
  const sort = (n: TreeNode): TreeNode => ({
    ...n,
    // Folders first, then files; SKILL.md stays on top
    children: n.children
      .map(sort)
      .sort((a, b) => (a.name === "SKILL.md" ? -1 : b.name === "SKILL.md" ? 1 : (a.size === undefined ? 0 : 1) - (b.size === undefined ? 0 : 1) || a.name.localeCompare(b.name))),
  });
  return sort(root).children;
}

function treeItems(nodes: TreeNode[], selected: string): unknown {
  return nodes.map((n) =>
    n.size === undefined
      ? html`<glk-tree-item label="${n.name}" value="${`dir:${n.path}`}" expanded>${icon.blocks("icon")}${treeItems(n.children, selected)}</glk-tree-item>`
      : html`<glk-tree-item label="${n.name}" value="${n.path}" selected="${n.path === selected}"
          >${icon.file("icon")}<span slot="trailing" class="e-hint">${fileSize(n.size)}</span></glk-tree-item
        >`,
  );
}

interface SkillsHost extends HTMLElement {
  /** Opened from the list on a phone: the bundle is the page */
  paged: boolean;
  locale: string;
  bundles: BundleRow[];
  selected: string;
  /** The current version with its users and whether its allowed-tools fit them */
  detail?: { skill: BundleDetail; used_by: string[]; narrowing: BundleNarrowing };
  /** Its versions with who uploaded each */
  versions: Array<{ version: number; size: number; created_at: string; by?: SaveOrigin }>;
  /** The version whose files show; 0 = current */
  version: number;
  path: string;
  file?: { path: string; size: number; text?: string; binary?: boolean; too_large?: boolean };
  /** The version shown goes out as a ZIP */
  downloading: boolean;
  /** The upload sheet: checked first (skills.validate), saved only on "Save as vN" */
  uploadOpen: boolean;
  /** The bundle it adds a version to; "" for any, new or not */
  uploadFor: string;
  /** The chosen ZIP as Base64, kept for saving after the check */
  uploadZip: string;
  uploadCheck?: BundleCheck;
  /** Why the chosen file was not checked (too large, no ZIP, not readable, the request failed) */
  uploadError: string;
  /** Why saving the checked version failed: said in the sheet, where a screen reader hears it behind the modal */
  uploadFailed: string;
  uploadBusy: "" | "reading" | "checking" | "saving";
  deleting?: { name: string; token: string };
  /** The skills libraries: their state and last sync, in the list below the bundles */
  libraries: LibraryRow[];
  /** The library open in the work area; "" while a bundle shows */
  library: string;
  libraryDetail?: LibraryDetail;
  /** The libraries a sync runs for now, so that one sync does not silence "Sync now" of every other */
  syncing: string[];
  /** The form of a library: a new one, or the open one changed; undefined while none is open */
  libForm?: LibForm;
  /** The form as it opened, to tell whether anything changed */
  libFormStart: string;
  libIssues: Issue[];
  /** Why the server refused the form (another token than the start token, a name in use): said in the form */
  libFailed: string;
  libSaving: boolean;
  /** The form has changes and is to close: asked first; "back" goes on to the list once it is closed (a phone) */
  libDiscarding: "" | "close" | "back";
  /** A token typed into the form: it goes into the vault on saving, never into the library's document */
  libSecret: string;
  /** "Set again" on the token's entry */
  libSecretTarget?: { vault: string; name: string; type: CredentialType };
  libSecretValue: string;
  vaultEntries: CredentialRow[];
  vaultKnown: boolean;
  vaultKey?: MasterKeyState;
  /** A delete asked for: the bundles the library made (they stay) and the token that confirms it */
  libDeleting?: { name: string; token: string; skills: string[] };
  pick(name: string, version?: number): Promise<void>;
  pickLibrary(name: string): Promise<void>;
  syncLibrary(name?: string): Promise<void>;
  saveLibrary(): Promise<void>;
  setLibrarySecret(): Promise<void>;
  askDeleteLibrary(): Promise<void>;
  confirmDeleteLibrary(): Promise<void>;
  open(path: string): Promise<void>;
  downloadZip(): Promise<void>;
  openUpload(target: string): void;
  check(file: File): Promise<void>;
  save(): Promise<void>;
  askDelete(): Promise<void>;
  confirmDelete(): Promise<void>;
}

async function loadBundles(host: SkillsHost): Promise<void> {
  try {
    const [bundles, libraries] = await Promise.all([api.bundles(), api.libraries().then((r) => r.libraries).catch(() => [] as LibraryRow[])]);
    host.bundles = bundles;
    host.libraries = libraries;
    // The head of the place says how many there are
    host.dispatchEvent(new CustomEvent("place-count", { detail: host.bundles.length }));
    // The first bundle opens by itself, unless a library is open (its sync just made the bundle)
    if (!host.selected && !host.library && host.bundles[0]) await host.pick(host.bundles[0].name);
  } catch (err) {
    toast(message(err), "error");
  }
}

function bundleMain(host: SkillsHost) {
  const d = host.detail;
  if (!d) {
    // With libraries and no bundle the list is a page of its own on a phone: a way back to it
    return pane(
      html`${host.bundles.length + host.libraries.length ? backToList<SkillsHost>(t("common.back_list")) : ""}<h2 class="e-pane-title">${t("blocks.tab_skills")}</h2>`,
      host.bundles.length
        ? html`<p class="ah-muted">${t("agent.loading")}</p>`
        : html`<glk-empty title="${t("blocks.no_bundles_title")}" text="${t("blocks.no_bundles")}"
            >${icon.file()}<glk-button slot="action" variant="secondary" size="sm auto" onclick=${(h: SkillsHost) => h.openUpload("")}
              >${icon.hand()} ${t("blocks.upload")}</glk-button
            ><glk-button slot="action" variant="secondary" size="sm auto" onclick=${(h: SkillsHost) => openLibraryForm(h, false)}
              >${icon.book()} ${t("blocks.lib_new")}</glk-button
            ></glk-empty
          >`,
    );
  }
  const s = d.skill;
  const shown = host.version || s.version;
  const files = host.version && host.version !== s.version ? undefined : s.files;
  const f = host.file;
  // The description below the first row, two lines until "Show more": up to 1024 characters beside the actions
  // would stand in a column of 25 lines
  const head = html`${backToList<SkillsHost>(t("common.back_list"))}
    <div class="e-pane-id">
      <div class="e-pane-name-row">
        <h2 class="e-pane-name">${s.name}</h2>
        <glk-badge>v${shown}</glk-badge>
        ${shown !== s.version
          ? ""
          : s.origin?.withdrawn
            ? // Withdrawn by its library: the current version too, so it stands in place of "current" (two badges fit beside a long name)
              html`<glk-badge variant="warning">${t("blocks.withdrawn")}</glk-badge>`
            : html`<glk-badge variant="success">${t("blocks.current")}</glk-badge>`}
      </div>
    </div>
    <div class="e-pane-actions">
      <glk-button variant="secondary" size="sm auto" onclick=${(h: SkillsHost) => h.openUpload(s.name)}
        >${icon.hand()} <span class="e-label-long">${t("blocks.upload_version")}</span><span class="e-label-short">${t("blocks.upload_version_short")}</span></glk-button
      >
      ${tip(
        t("blocks.download"),
        html`<glk-button
          slot="trigger"
          aria-label="${t("blocks.download")}"
          variant="tertiary"
          size="sm icon"
          disabled="${host.downloading}"
          onclick=${(h: SkillsHost) => void h.downloadZip()}
          >${icon.install()}</glk-button
        >`,
      )}
      <glk-menu placement="end" onglk-select=${(h: SkillsHost, e: CustomEvent<{ value: string }>) => e.detail.value === "delete" && void h.askDelete()}>
        <glk-button slot="trigger" id="bundle-more" aria-label="${t("blocks.more", { name: s.name })}" variant="tertiary" size="sm icon">${icon.dots()}</glk-button>
        <glk-menu-item value="delete" variant="danger">${icon.discard("icon")}${t("blocks.delete")} …</glk-menu-item>
      </glk-menu>
      ${tipFor("bundle-more", t("blocks.more", { name: s.name }))}
    </div>
    ${about(s.manifest.description)}`;
  // The tree over the file at the pane's full width, side by side only where its body has room (ergando.css, .e-code-grid)
  return pane(
    head,
    html`<div class="e-code-grid">
      <div class="e-field">
        <span class="e-label">${t("blocks.files")}</span>
        <glk-tree
          label="${t("blocks.files")}"
          onglk-tree-select=${(h: SkillsHost, e: CustomEvent<{ value: string }>) => {
            const path = e.detail.value;
            if (!path.startsWith("dir:")) void h.open(path).then(() => revealFile(h, path));
          }}
          >${treeItems(fileTree(files ?? s.files), host.path)}</glk-tree
        >
      </div>
      <div class="e-field e-file">
        ${f?.text !== undefined
          ? html`<glk-code caption="${f.path}" copy wrap max-height="560px" text="${f.text}"></glk-code>`
          : f?.binary
            ? html`<glk-status tone="info" size="sm">${t("blocks.binary", { size: fileSize(f.size) })}</glk-status>`
            : f?.too_large
              ? html`<glk-status tone="info" size="sm">${t("blocks.too_large", { size: fileSize(f.size) })}</glk-status>`
              : html`<p class="ah-muted">${t("blocks.pick_file")}</p>`}
      </div>
    </div>`,
    { label: s.name, cls: "e-pane--files" },
  );
}

// ---------- Skills libraries ----------

const ACTION_VARIANT: Record<LibraryAction, string> = {
  created: "success",
  updated: "success",
  released: "success",
  unchanged: "",
  withdrawn: "warning",
  skipped: "",
  issue: "error",
};

/** What a library did last, for its row in the list: synced, failed, or not yet */
function librarySynced(l: LibraryRow): string {
  const last = l.last_sync;
  if (!last) return t("blocks.lib_not_synced");
  return last.ok ? t("blocks.lib_synced_at", { time: brief(last.at) }) : t("blocks.lib_failed_at", { time: brief(last.at) });
}

/** The state of a library as a dot (like a source's): ready, failing, off */
function libraryDot(l: LibraryRow) {
  const [cls, label] = !l.enabled
    ? ["e-dot", t("blocks.s_off")]
    : l.last_sync?.ok === false
      ? ["e-dot e-dot--error", t("blocks.s_error")]
      : ["e-dot e-dot--ok", t("blocks.s_ready")];
  return html`<span slot="trailing" class="${cls}" role="img" aria-label="${label}" title="${label}"></span>`;
}

function libraryItem(host: SkillsHost, l: LibraryRow) {
  const sub = [l.kind === "notion" ? "Notion" : l.kind, librarySynced(l), t("blocks.lib_n_bundles", { count: l.bundles })].map(unit).join(" · ");
  return html`<glk-list-item
    interactive
    wrap
    selected="${host.library === l.name && (!host.libForm || host.libForm.editing === l.name)}"
    title="${l.name}"
    subtitle="${sub}"
    data-library="${l.name}"
    onclick=${(h: SkillsHost) => {
      if (leaveForm(h)) void h.pickLibrary(l.name);
    }}
    >${tile(icon.book(), "k3", "leading")}${libraryDot(l)}</glk-list-item
  >`;
}

/**
 * The libraries below the bundles, under a head of their own with "New library": there with no
 * bundle and no library too, on a phone as on a desktop
 */
function libraryList(host: SkillsHost) {
  return html`<div class="e-lib-head">
      <h3 class="e-lib-title">${t("blocks.libraries")}</h3>
      <span class="e-grow"></span>
      ${tip(
        t("blocks.lib_new"),
        html`<glk-button
          slot="trigger"
          aria-label="${t("blocks.lib_new")}"
          variant="tertiary"
          size="sm icon"
          onclick=${(h: SkillsHost) => {
            if (leaveForm(h)) openLibraryForm(h, false);
          }}
          >${icon.plus()}</glk-button
        >`,
      )}
    </div>
    ${host.libraries.length > 0
      ? html`<glk-list bare class="e-libraries" aria-label="${t("blocks.libraries")}">${host.libraries.map((l) => libraryItem(host, l))}</glk-list>`
      : html`<p class="ah-muted e-pane-list-empty">${t("blocks.lib_none")}</p>`}`;
}

/** A click elsewhere while the form is open: it closes, unless something was typed (asked first; the click is not carried out) */
function leaveForm(host: SkillsHost): boolean {
  if (!host.libForm) return true;
  if (libFormDirty(host)) {
    host.libDiscarding = "close";
    return false;
  }
  closeLibraryForm(host);
  return true;
}

/** What the last sync did, outcome by outcome: "angelegt 2 · unverändert 1" */
function countsText(counts: Record<LibraryAction, number>): string {
  const parts = (Object.keys(ACTION_VARIANT) as LibraryAction[]).filter((a) => (counts[a] ?? 0) > 0).map((a) => unit(`${t(`blocks.action_${a}`)} ${counts[a]}`));
  return parts.length ? parts.join(" · ") : t("blocks.lib_no_entries");
}

/** One entry of the library and what became of it; one with a bundle opens it */
function entryRow(host: SkillsHost, e: LibraryEntry) {
  const bits = [
    e.status ? t("blocks.entry_status", { status: e.status }) : t("blocks.entry_no_status"),
    ...(e.version ? [t("blocks.entry_version", { version: e.version })] : []),
    ...(e.bundle_version ? [t("blocks.entry_bundle", { version: e.bundle_version })] : []),
  ];
  const opens = e.action !== "issue" && e.action !== "skipped" && host.bundles.some((b) => b.name === e.name);
  return html`<glk-list-item
    wrap
    interactive="${opens}"
    title="${e.name || "–"}"
    subtitle="${bits.map(unit).join(" · ")}"
    data-entry="${e.entry}"
    onclick=${(h: SkillsHost) => {
      if (opens) void h.pick(e.name);
    }}
    >${icon.file("leading")}<glk-badge slot="trailing" variant="${ACTION_VARIANT[e.action]}">${t(`blocks.action_${e.action}`)}</glk-badge>${e.issue
      ? html`<span slot="extra" class="e-entry-issue">${e.issue}</span>`
      : ""}</glk-list-item
  >`;
}

function libraryMain(host: SkillsHost) {
  const l = host.libraryDetail;
  if (!l || l.name !== host.library) {
    return pane(html`${backToList<SkillsHost>(t("common.back_list"))}<h2 class="e-pane-title">${host.library}</h2>`, html`<p class="ah-muted">${t("agent.loading")}</p>`);
  }
  const last = l.last_sync;
  const busy = host.syncing.includes(l.name);
  const params = (l.spec.params ?? {}) as Record<string, unknown>;
  const head = html`${backToList<SkillsHost>(t("common.back_list"))}${tile(icon.book(), "k3")}
    <div class="e-pane-id">
      <div class="e-pane-name-row">
        <h2 class="e-pane-name">${l.name}</h2>
        ${!l.enabled
          ? html`<glk-badge>${t("blocks.s_off")}</glk-badge>`
          : last?.ok === false
            ? html`<glk-badge variant="error">${t("blocks.s_error")}</glk-badge>`
            : html`<glk-badge variant="success">${t("blocks.s_ready")}</glk-badge>`}
        <glk-badge>${l.kind}</glk-badge>
      </div>
      <span class="e-pane-sub">${t("blocks.lib_sub", { interval: l.interval })}</span>
    </div>
    <span class="e-grow"></span>
    <div class="e-pane-actions">
      <glk-button variant="primary" size="sm auto" disabled="${busy}" onclick=${(h: SkillsHost) => void h.syncLibrary(l.name)}
        >${icon.refresh()}
        ${busy
          ? t("blocks.lib_syncing")
          : // "Sync" alone on a phone (ergando.css, .e-label-phone): beside edit and delete in one row at 360px
            html`<span class="e-label-full">${t("blocks.lib_sync_now")}</span><span class="e-label-phone">${t("blocks.lib_sync_short")}</span>`}</glk-button
      >
      ${tip(
        t("blocks.lib_edit"),
        html`<glk-button slot="trigger" aria-label="${t("blocks.lib_edit")}" variant="tertiary" size="sm icon" onclick=${(h: SkillsHost) => openLibraryForm(h, true)}
          >${icon.edit()}</glk-button
        >`,
      )}
      ${tip(
        t("blocks.lib_delete"),
        html`<glk-button slot="trigger" aria-label="${t("blocks.lib_delete")}" variant="tertiary" size="sm icon" onclick=${(h: SkillsHost) => void h.askDeleteLibrary()}
          >${icon.discard()}</glk-button
        >`,
      )}
    </div>`;
  const rows: Array<[string, unknown]> = [
    [t("blocks.lib_database"), html`<span class="e-mono e-mono--wrap">${l.database}</span>`],
    [t("blocks.lib_released_value"), String(params["released"] ?? "Released")],
    [t("blocks.lib_last_sync"), last ? [when(last.at), duration(last.ms)].map(unit).join(" · ") : t("blocks.lib_not_synced")],
    ...(last ? ([[t("blocks.lib_outcome"), countsText(last.counts)]] as Array<[string, unknown]>) : []),
    [
      t("blocks.lib_next_sync"),
      // Due already: the daemon takes it within a minute
      !l.enabled ? t("blocks.s_off") : !l.next_sync ? "–" : Date.parse(l.next_sync) <= Date.now() ? t("blocks.lib_due") : when(l.next_sync),
    ],
  ];
  const entries = l.sync?.entries ?? [];
  return pane(
    head,
    html`${last && !last.ok ? html`<glk-status tone="error" size="sm">${t("blocks.lib_failed", { error: last.error ?? "" })}</glk-status>` : ""}
      <dl class="e-kv e-src-kv">${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>
      ${section(
        t("blocks.lib_entries"),
        entries.length === 0
          ? html`<p class="ah-muted">${last ? t("blocks.lib_no_entries") : t("blocks.lib_first_sync")}</p>`
          : html`<glk-list bare class="e-lib-entries">${entries.map((e) => entryRow(host, e))}</glk-list>`,
      )}
      ${(l.sync?.gone ?? []).length > 0
        ? html`<glk-status tone="warning" size="sm">${t("blocks.lib_gone", { names: (l.sync?.gone ?? []).join(", ") })}</glk-status>`
        : ""}
      ${l.sync && !l.sync.complete && l.sync.ok ? html`<glk-status tone="info" size="sm">${t("blocks.lib_partial")}</glk-status>` : ""}`,
    { label: l.name },
  );
}

/** Beside a library: the bundles it made, released or withdrawn; each opens */
function libraryAside(host: SkillsHost) {
  const l = host.libraryDetail;
  if (!l || l.name !== host.library) return html`<div></div>`;
  return pane(
    html`<h2 class="e-pane-title">${t("blocks.lib_bundles")}</h2>`,
    l.skills.length === 0
      ? html`<p class="ah-muted">${t("blocks.lib_no_bundles")}</p>`
      : html`<glk-list bare>
          ${l.skills.map(
            (b) => html`<glk-list-item
              interactive
              wrap
              title="${b.name}"
              subtitle="${[`v${b.version}`, ...(b.origin?.version ? [t("blocks.entry_version", { version: b.origin.version })] : [])].join(" · ")}"
              onclick=${(h: SkillsHost) => void h.pick(b.name)}
              >${icon.file("leading")}${b.origin?.withdrawn
                ? html`<glk-badge slot="trailing" variant="warning">${t("blocks.withdrawn")}</glk-badge>`
                : html`<glk-badge slot="trailing" variant="success">${t("blocks.released")}</glk-badge>`}</glk-list-item
            >`,
          )}
        </glk-list>`,
    { label: t("blocks.lib_bundles") },
  );
}

// ---------- The form of a library ----------
// As a Notion source's form: the token through the vault, the database as its link or ID, checked as the server
// checks it before anything is sent. A token typed in goes into the vault "bibliotheken" as <library>-token (a free
// name beside one that something else names or that stands unused); the document is saved with the reference
// first and the value set after, so a document the server refuses leaves nothing in the vault. The name is fixed
// once the library exists. On a phone the form is a page of its own, as a library is. Writing takes the start token.

/** The vault a token typed into the form goes to, as a source's goes to "quellen" */
const LIBRARY_VAULT = "bibliotheken";
const LIBRARY_PROPS: readonly LibraryProperty[] = ["name", "description", "status", "version", "allowed_tools", "files"];
/** The property names a library reads when it names none (src/library/schema.ts) */
const LIBRARY_PROP_DEFAULTS: Record<LibraryProperty, string> = {
  name: "Name",
  description: "Description",
  status: "Status",
  version: "Version",
  allowed_tools: "Allowed tools",
  files: "Files",
};
const LIBRARY_RELEASED = "Released";
const LIBRARY_INTERVAL = "1h";
const LIBRARY_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** At most this long, as every name (src/registry/schema.ts) */
const LIBRARY_NAME_MAX = 64;
/** An interval as the server takes it: minutes, hours or days, at least five minutes */
const LIBRARY_INTERVAL_RE = /^[1-9]\d{0,4}[mhd]$/;
const LIBRARY_INTERVAL_MIN_MS = 5 * 60_000;

interface LibForm {
  /** The library changed; "" for a new one */
  editing: string;
  name: string;
  enabled: boolean;
  /** A reference ${vault:…} or ${env:…}; a typed token waits in libSecret */
  token: string;
  database: string;
  /** "" for the default (Released, 1h, the property names above): the field shows it as its placeholder */
  released: string;
  interval: string;
  properties: Record<LibraryProperty, string>;
}

const noProps = (): Record<LibraryProperty, string> => ({ name: "", description: "", status: "", version: "", allowed_tools: "", files: "" });

function intervalMs(v: string): number {
  const n = Number(v.slice(0, -1));
  const unit = v.slice(-1);
  return n * (unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 60_000);
}

/** What is wrong with an interval as typed ("" for nothing, the default) */
function intervalProblem(v: string): string {
  if (v === "") return "";
  return LIBRARY_INTERVAL_RE.test(v) && intervalMs(v) >= LIBRARY_INTERVAL_MIN_MS ? "" : t("blocks.lib_interval_bad");
}

/** What is wrong with a new library's name */
function libraryNameProblem(host: SkillsHost, name: string): string {
  if (name === "") return "";
  if (!LIBRARY_NAME_RE.test(name) || name.length > LIBRARY_NAME_MAX) return t("blocks.lib_f_name_bad");
  return host.libraries.some((l) => l.name === name) ? t("blocks.lib_f_name_taken") : "";
}

/** A Notion ID (32 hex digits, with or without hyphens) or a link holding one, as the server takes it */
const notionRefOk = (v: string): boolean => v.length >= 32 && /[0-9a-f]{32}/i.test(v.replace(/-/g, ""));

function libIssue(host: SkillsHost, path: string): string {
  return host.libIssues.find((i) => i.path === path || i.path.startsWith(`${path}.`))?.message ?? "";
}

/** What the server would refuse, said at its field before anything is sent */
function libraryChecks(host: SkillsHost, f: LibForm, typed: string): Issue[] {
  const out: Issue[] = [];
  const add = (path: string, message: string): void => {
    out.push({ code: "custom", path, message });
  };
  if (!f.editing) {
    const why = f.name === "" ? t("blocks.lib_f_name_bad") : libraryNameProblem(host, f.name);
    if (why) add("name", why);
  }
  if (typed) {
    const why = keyIssue(host.vaultKey) || valueIssue(typed, "secret");
    if (why) add("params.token", why);
  } else if (!f.token) add("params.token", t("blocks.lib_f_token_missing"));
  else if (!validRef(f.token)) add("params.token", t("vault.ref_invalid"));
  if (!notionRefOk(f.database.trim())) add("params.database", t("blocks.lib_f_database_bad"));
  const interval = intervalProblem(f.interval);
  if (interval) add("interval", interval);
  for (const k of LIBRARY_PROPS) if (f.properties[k].length > 100) add(`params.properties.${k}`, t("blocks.lib_f_prop_long"));
  if (f.released.length > 100) add("params.released", t("blocks.lib_f_prop_long"));
  return out;
}

/** The document the form sends: the token only as a reference, a default left out */
function libraryDocOf(f: LibForm, token: string): LibraryDoc {
  const properties = Object.fromEntries(LIBRARY_PROPS.filter((k) => f.properties[k].trim() !== "").map((k) => [k, f.properties[k].trim()]));
  return {
    name: f.name,
    kind: "notion",
    enabled: f.enabled,
    ...(f.interval ? { interval: f.interval } : {}),
    params: {
      token,
      database: f.database.trim(),
      ...(f.released.trim() ? { released: f.released.trim() } : {}),
      ...(Object.keys(properties).length > 0 ? { properties } : {}),
    },
  };
}

/** The vault's entries and the master key's state, for the token's field */
async function loadLibraryVault(host: SkillsHost): Promise<void> {
  const [v, key] = await Promise.all([api.credentials().catch(() => null), api.vaults().then((r) => r.master_key).catch(() => undefined)]);
  host.vaultEntries = v?.credentials ?? [];
  host.vaultKnown = v !== null;
  host.vaultKey = key;
}

/** "New library" (anywhere: the head of the list, the empty view), or "Edit" on the library open */
function openLibraryForm(host: SkillsHost, edit: boolean): void {
  host.libIssues = [];
  host.libFailed = "";
  host.libSecret = "";
  host.libSecretTarget = undefined;
  host.libDiscarding = "";
  const l = host.libraryDetail;
  if (edit && l && l.name === host.library) {
    const p = (l.spec.params ?? {}) as Record<string, unknown>;
    const props = (p["properties"] ?? {}) as Record<string, unknown>;
    // A value the default gives shows as the placeholder; saved again, it stays the default
    const own = (v: unknown, fallback: string): string => (typeof v === "string" && v !== fallback ? v : "");
    host.libForm = {
      editing: l.name,
      name: l.name,
      enabled: l.spec.enabled !== false,
      token: typeof p["token"] === "string" ? p["token"] : "",
      database: typeof p["database"] === "string" ? p["database"] : "",
      released: own(p["released"], LIBRARY_RELEASED),
      interval: own(l.spec.interval, LIBRARY_INTERVAL),
      properties: Object.fromEntries(LIBRARY_PROPS.map((k) => [k, own(props[k], LIBRARY_PROP_DEFAULTS[k])])) as Record<LibraryProperty, string>,
    };
  } else {
    host.libForm = { editing: "", name: "", enabled: true, token: "", database: "", released: "", interval: "", properties: noProps() };
  }
  host.libFormStart = JSON.stringify(host.libForm);
  // On a phone the form is a page of its own
  host.paged = true;
  void loadLibraryVault(host);
}

function editLib(host: SkillsHost, change: Partial<LibForm>): void {
  if (host.libForm) host.libForm = { ...host.libForm, ...change };
}

function libFormDirty(host: SkillsHost): boolean {
  return Boolean(host.libForm) && (host.libSecret !== "" || JSON.stringify(host.libForm) !== host.libFormStart);
}

/** The form goes, nothing of it saved: the library it changed shows again, or the list */
function closeLibraryForm(host: SkillsHost): void {
  const editing = host.libForm?.editing ?? "";
  host.libForm = undefined;
  host.libSecret = "";
  host.libSecretTarget = undefined;
  host.libIssues = [];
  host.libFailed = "";
  host.libDiscarding = "";
  if (!editing) host.paged = false;
}

/** "Cancel": asked first when something was typed */
function cancelLibraryForm(host: SkillsHost): void {
  if (libFormDirty(host)) host.libDiscarding = "close";
  else closeLibraryForm(host);
}

/** The way back to the list on a phone: the form ends with it, after asking when something was typed */
function backFromLibraryForm(host: SkillsHost): void {
  if (libFormDirty(host)) {
    host.libDiscarding = "back";
    return;
  }
  closeLibraryForm(host);
  host.paged = false;
}

function libraryTokenField(host: SkillsHost, f: LibForm) {
  return secretField<SkillsHost>({
    label: t("blocks.p_token"),
    value: f.token || undefined,
    typed: host.libSecret,
    entries: host.vaultKnown ? host.vaultEntries : null,
    hint: t("blocks.lib_f_token_hint"),
    error: libIssue(host, "params.token"),
    keyIssue: keyIssue(host.vaultKey),
    defaultType: "secret",
    onTyped: (h, v) => {
      h.libSecret = v;
      editLib(h, { token: "" });
    },
    onRef: (h, v) => {
      h.libSecret = "";
      editLib(h, { token: v });
    },
    onSetAgain: (h, target) => {
      h.libSecretTarget = target;
      h.libSecretValue = "";
    },
  });
}

function libraryForm(host: SkillsHost) {
  const f = host.libForm!;
  const fresh = !f.editing;
  const nameIssue = fresh ? libraryNameProblem(host, f.name) || libIssue(host, "name") : "";
  const databaseIssue = libIssue(host, "params.database");
  const intervalIssue = intervalProblem(f.interval) || libIssue(host, "interval");
  const releasedIssue = libIssue(host, "params.released");
  // Issues of the server that no field shows (a token other than the start token is refused as a whole)
  const shown = ["name", "params.token", "params.database", "params.released", "params.properties", "interval"];
  const general = host.libIssues.filter((i) => !shown.some((p) => i.path === p || i.path.startsWith(`${p}.`)));
  const field = (label: string, value: string, hint: string, error: string, placeholder: string, onValue: (h: SkillsHost, v: string) => void) =>
    html`<glk-input
      label="${label}"
      value="${value}"
      placeholder="${placeholder}"
      autocomplete="off"
      hint="${error || hint}"
      error="${Boolean(error)}"
      onglk-input=${(h: SkillsHost, e: Event) => onValue(h, valueOf(e))}
    ></glk-input>`;
  const title = fresh ? t("blocks.lib_new") : f.editing;
  const head = html`${backToList<SkillsHost>(t("common.back_list"), backFromLibraryForm)}${tile(icon.book(), "k3")}
    <div class="e-pane-id">
      <div class="e-pane-name-row">
        <h2 class="e-pane-name">${title}</h2>
        ${fresh ? html`<glk-badge>${t("blocks.new")}</glk-badge>` : ""}
      </div>
      <span class="e-pane-sub">${fresh ? t("blocks.lib_new_sub") : t("blocks.lib_edit_sub")}</span>
    </div>
    <span class="e-grow"></span>
    <div class="e-pane-actions">
      <glk-button variant="tertiary" size="sm auto" onclick=${(h: SkillsHost) => cancelLibraryForm(h)}>${t("common.cancel")}</glk-button>
      <glk-button variant="primary" size="sm auto" disabled="${host.libSaving}" onclick=${(h: SkillsHost) => void h.saveLibrary()}
        >${icon.check()} ${fresh ? t("form.create") : t("blocks.save")}</glk-button
      >
    </div>`;
  return pane(
    head,
    html`<div class="e-stack e-lib-form">
      ${host.libFailed ? html`<glk-status tone="error" size="sm" role="alert">${host.libFailed}</glk-status>` : ""}
      ${general.map((i) => html`<glk-status tone="error" size="sm"><b>${i.path}:</b> ${i.message}</glk-status>`)}
      ${fresh
        ? field(t("blocks.lib_f_name"), f.name, t("blocks.lib_f_name_hint"), nameIssue, "skills", (h, v) => editLib(h, { name: v.trim() }))
        : ""}
      <glk-toggle
        label="${t("blocks.enabled")}"
        label-position="start"
        full
        checked="${f.enabled}"
        onglk-change=${(h: SkillsHost, e: CustomEvent<{ checked: boolean }>) => editLib(h, { enabled: e.detail.checked })}
      ></glk-toggle>
      ${section(
        t("blocks.sec_connection"),
        html`${libraryTokenField(host, f)}
        ${field(t("blocks.p_database"), f.database, t("blocks.lib_f_database_hint"), databaseIssue, "https://www.notion.so/…", (h, v) => editLib(h, { database: v }))}`,
      )}
      ${section(
        t("blocks.lib_sec_sync"),
        html`<div class="e-grid2">
            ${field(t("blocks.lib_released_value"), f.released, t("blocks.lib_f_released_hint"), releasedIssue, LIBRARY_RELEASED, (h, v) => editLib(h, { released: v }))}
            ${field(t("blocks.lib_f_interval"), f.interval, t("blocks.lib_f_interval_hint"), intervalIssue, LIBRARY_INTERVAL, (h, v) => editLib(h, { interval: v.trim() }))}
          </div>
          <glk-accordion>
            <glk-accordion-item title="${t("blocks.lib_props")}">
              <span slot="summary">${LIBRARY_PROPS.map((k) => f.properties[k] || LIBRARY_PROP_DEFAULTS[k]).join(" · ")}</span>
              <div class="e-stack-sm">
                <p class="e-hint">${t("blocks.lib_props_hint")}</p>
                <div class="e-grid2">
                  ${LIBRARY_PROPS.map((k) =>
                    field(t(`blocks.lib_prop_${k}`), f.properties[k], "", libIssue(host, `params.properties.${k}`), LIBRARY_PROP_DEFAULTS[k], (h, v) =>
                      editLib(h, { properties: { ...(h.libForm?.properties ?? noProps()), [k]: v } }),
                    ),
                  )}
                </div>
              </div>
            </glk-accordion-item>
          </glk-accordion>`,
      )}
      <p class="e-hint">${t("blocks.lib_start_token")}</p>
    </div>`,
    { label: title },
  );
}

/** Beside the form: what Notion needs, in three steps */
function libraryFormAside() {
  return pane(
    html`<h2 class="e-pane-title">${t("blocks.lib_help_title")}</h2>`,
    html`<ol class="e-lib-help">
      <li>${t("blocks.lib_help_1")}</li>
      <li>${t("blocks.lib_help_2")}</li>
      <li>${t("blocks.lib_help_3")}</li>
    </ol>`,
    { label: t("blocks.lib_help_title") },
  );
}

/** Where a bundle comes from: a library's, released or withdrawn with why */
function originNote(o: BundleOrigin | null | undefined) {
  if (!o) return "";
  if (o.withdrawn) {
    return html`<glk-status tone="warning" size="sm"
      ><b>${t("blocks.origin_withdrawn")}</b> ${t("blocks.origin_withdrawn_text", { library: o.library, reason: o.withdrawn.reason, time: when(o.withdrawn.at) })}</glk-status
    >`;
  }
  return html`<glk-status tone="info" size="sm"
    >${o.version ? t("blocks.origin_released", { library: o.library, version: o.version }) : t("blocks.origin_released_plain", { library: o.library })}</glk-status
  >`;
}

/** How much of a file picked in the tree has to show at least (its caption and two lines); less, and it scrolls up */
const FILE_ROOM = 96;

/** The nearest ancestor that scrolls: the pane's body beside the rail; none (the page) on a phone and a narrow tablet */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

/** Where what shows of a scroller ends: the window's end on a phone and a narrow tablet, above their floating tab bar */
function shownEnd(scroller: HTMLElement | null): number {
  const end = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight;
  const bar = document.querySelector<HTMLElement>(".e-tabbar")?.getBoundingClientRect();
  return bar && bar.height > 0 ? Math.min(end, bar.top) : end;
}

/**
 * A file picked in the tree: where the tree stands over the code and the code's top
 * lies below what shows of the scrolling pane or page (or so close to its end that hardly any of it shows), the
 * code scrolls up to the top of what shows; smoothly, unless the system asks for less motion. The focus stays on
 * the tree's item. Only for the file it was picked for, and once that has arrived and drawn.
 */
function revealFile(host: SkillsHost, path: string): void {
  requestAnimationFrame(() => {
    if (host.path !== path || host.file?.path !== path) return;
    const view = host.querySelector<HTMLElement>(".e-pane--files .e-file");
    if (!view) return;
    const scroller = scrollerOf(view);
    if (view.getBoundingClientRect().top <= shownEnd(scroller) - FILE_ROOM) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    view.scrollIntoView({ block: "start", inline: "nearest", behavior: calm ? "auto" : "smooth" });
  });
}

/** Agent names in quotes, joined as the language joins a list: „a“, „b“ und „c“ */
function quotedNames(names: readonly string[]): string {
  return new Intl.ListFormat(locale(), { style: "long", type: "conjunction" }).format(names.map((name) => t("blocks.quoted", { name })));
}

/** What each agent lacks of a bundle's allowed-tools: "sandbox.exec fehlt in den Werkzeugen von „x“" */
function lacking(narrowing: BundleNarrowing): string {
  return narrowing.agents
    .filter((a) => !a.ok)
    .map((a) => `${a.missing.join(", ")} ${t("blocks.narrowing_lacks", { count: a.missing.length, agent: t("blocks.quoted", { name: a.agent }) })}`)
    .join("; ");
}

/**
 * Whether the bundle's allowed-tools lie within the tools of every agent using it ("Narrowing holds"), as the
 * server checks it on saving; for the version agents use, and only when it names any.
 */
function narrowingNote(host: SkillsHost) {
  const d = host.detail;
  if (!d || (host.version && host.version !== d.skill.version) || (d.skill.manifest["allowed-tools"] ?? []).length === 0) return "";
  const n = d.narrowing;
  if (n.agents.length === 0) return html`<glk-status tone="info" size="sm">${t("blocks.narrowing_unused")}</glk-status>`;
  return n.ok
    ? html`<glk-status tone="success" size="sm"
        ><b>${t("blocks.narrowing_ok")}</b> <span class="e-mono">allowed-tools</span> ${t("blocks.narrowing_within", { agents: quotedNames(n.agents.map((a) => a.agent)) })}.</glk-status
      >`
    : html`<glk-status tone="error" size="sm"
        ><b>${t("blocks.narrowing_bad")}</b> ${n.agents
          .filter((a) => !a.ok)
          .map(
            (a, i) =>
              html`${i > 0 ? "; " : ""}<span class="e-mono">${a.missing.join(", ")}</span> ${t("blocks.narrowing_lacks", {
                  count: a.missing.length,
                  agent: t("blocks.quoted", { name: a.agent }),
                })}`,
          )}.</glk-status
      >`;
}

function bundleAside(host: SkillsHost) {
  const d = host.detail;
  if (!d) return html`<div></div>`;
  const s = d.skill;
  const share = Math.max(1, Math.round((s.size / BUNDLE_MAX_BYTES) * 100));
  const tools = s.manifest["allowed-tools"] ?? [];
  return pane(
    html`<h2 class="e-pane-title">${t("blocks.version", { version: host.version || s.version })}</h2>`,
    html`${originNote(s.origin)} ${narrowingNote(host)}
      <div class="e-field">
        <div class="glass-figure-line">
          <span class="glass-figure-line__value">${fileSize(s.size)}</span><span class="glass-figure-line__label">${t("blocks.of_max")}</span>
        </div>
        <glk-meter label="${t("blocks.size_label")}" value="${share}"></glk-meter>
      </div>
      <div class="e-field">
        <span class="e-label">${t("blocks.allowed_tools")}</span>
        ${tools.length
          ? html`<div class="ah-rowflex ah-wrap e-values">${tools.map((x) => html`<glk-badge><span class="e-mono">${x}</span></glk-badge>`)}</div>`
          : html`<span class="ah-muted">${t("blocks.no_allowed_tools")}</span>`}
      </div>
      ${section(
        t("blocks.versions"),
        html`<glk-list bare>
          ${host.versions.map(
            // When and who uploaded it (e.g. "v4 · heute, 08:10", "MCP · Token „Claude Code“")
            (v) => html`<glk-list-item
              interactive
              selected="${(host.version || s.version) === v.version}"
              title="v${v.version} · ${whenText(v.created_at)}"
              subtitle="${originText(v.by) || fileSize(v.size)}"
              wrap
              onclick=${(h: SkillsHost) => void h.pick(s.name, v.version === s.version ? 0 : v.version)}
              >${v.version === s.version ? html`<glk-badge slot="trailing" variant="success">${t("blocks.current")}</glk-badge>` : ""}</glk-list-item
            >`,
          )}
        </glk-list>`,
      )}
      ${section(
        t("blocks.used_by"),
        d.used_by.length === 0
          ? html`<p class="ah-muted">${t("blocks.unused")}</p>`
          : html`<glk-list bare>${d.used_by.map((a) => html`<glk-list-item title="${a}">${tile(icon.agents(), "k1", "leading")}</glk-list-item>`)}</glk-list>`,
      )}`,
    { label: t("blocks.version", { version: host.version || s.version }) },
  );
}

/** One check of an upload as a row: ok with what it found, failed with why, skipped after a failed one */
function checkRow(c: BundleCheck, check: BundleCheckName, status: "ok" | "failed" | "skipped") {
  const said = c.issues.filter((i) => i.check === check).map((i) => (i.path && i.path !== "zip" && check !== "narrowing" ? `${i.path}: ${i.message}` : i.message));
  const n = c.narrowing;
  const found: Record<BundleCheckName, () => string> = {
    archive: () => t("blocks.check_files", { count: c.files ?? 0, size: fileSize(c.size ?? 0) }),
    manifest: () => t("blocks.check_manifest_sub", { name: c.name ?? "" }),
    size: () => t("blocks.check_size_sub", { size: fileSize(c.size ?? 0) }),
    narrowing: () =>
      (c.allowed_tools ?? []).length === 0
        ? t("blocks.check_no_tools")
        : !n || n.agents.length === 0
          ? t("blocks.check_unused")
          : t("blocks.narrowing_within", { agents: quotedNames(n.agents.map((a) => a.agent)) }),
  };
  const title: Record<BundleCheckName, string> = {
    archive: status === "ok" ? t("blocks.check_archive_ok") : t("blocks.check_archive"),
    manifest: status === "ok" ? t("blocks.check_manifest_ok") : t("blocks.check_manifest"),
    size: t("blocks.check_size"),
    narrowing: t("blocks.allowed_tools"),
  };
  const badge: Record<BundleCheckName, string> = { archive: t("blocks.check_bad"), manifest: t("blocks.check_bad"), size: t("blocks.check_too_big"), narrowing: t("blocks.check_widens") };
  const sub = status === "ok" ? found[check]() : status === "skipped" ? t("blocks.check_skipped") : check === "narrowing" && n && !n.ok ? lacking(n) : said.join("; ");
  return html`<glk-list-item title="${title[check]}" subtitle="${sub}" wrap data-check="${check}" data-status="${status}"
    >${status === "ok" ? icon.check("leading") : status === "failed" ? icon.alert("leading") : icon.dots("leading")}${status === "failed"
      ? html`<glk-badge slot="trailing" variant="error">${badge[check]}</glk-badge>`
      : ""}</glk-list-item
  >`;
}

/** What saving would change against the current version: files added, changed and removed, allowed-tools */
function changeList(c: BundleCheck) {
  const ch = c.changes;
  if (!ch || c.changed !== true || c.current_version === null) return "";
  const tools = ch.allowed_tools ? [...ch.allowed_tools.added.map((x) => `+ ${x}`), ...ch.allowed_tools.removed.map((x) => `− ${x}`)].join(" · ") : "";
  const count = ch.added.length + ch.changed.length + ch.removed.length + (tools ? 1 : 0);
  return html`<glk-list bare header="${t("blocks.changes_title", { version: c.current_version })}" collapsible count="${String(count)}" class="e-upload-changes">
      ${ch.added.map(
        (f) => html`<glk-list-item title="${f.path}" subtitle="${fileSize(f.size)}"
          >${icon.file("leading")}<glk-badge slot="trailing" variant="success">${t("blocks.change_added")}</glk-badge></glk-list-item
        >`,
      )}
      ${ch.changed.map(
        (f) => html`<glk-list-item title="${f.path}" subtitle="${fileSize(f.before)} → ${fileSize(f.size)}"
          >${icon.file("leading")}<glk-badge slot="trailing">${t("blocks.change_changed")}</glk-badge></glk-list-item
        >`,
      )}
      ${ch.removed.map(
        (f) => html`<glk-list-item title="${f.path}" subtitle="${fileSize(f.size)}"
          >${icon.file("leading")}<glk-badge slot="trailing" variant="warning">${t("blocks.change_removed")}</glk-badge></glk-list-item
        >`,
      )}
      ${tools
        ? html`<glk-list-item title="${t("blocks.allowed_tools")}" subtitle="${tools}"
            >${icon.shield("leading")}<glk-badge slot="trailing">${t("blocks.change_changed")}</glk-badge></glk-list-item
          >`
        : ""}
    </glk-list>
    ${ch.unchanged > 0 ? html`<span class="e-cell-sub">${t("blocks.changes_unchanged", { count: ch.unchanged })}</span>` : ""}`;
}

function uploadSheet(host: SkillsHost) {
  const c = host.uploadCheck;
  const busy = host.uploadBusy !== "";
  const current = (name: string): number => host.bundles.find((b) => b.name === name)?.version ?? 0;
  // Which bundle and version it becomes (e.g. "protokoll · neue Version v3")
  const sub =
    c && c.name
      ? `${c.name} · ${c.changed === false ? t("blocks.sub_same", { version: c.current_version ?? 0 }) : c.next_version === 1 ? t("blocks.sub_new") : t("blocks.sub_version", { version: c.next_version ?? 0 })}`
      : host.uploadFor
        ? `${host.uploadFor} · ${t("blocks.sub_version", { version: current(host.uploadFor) + 1 })}`
        : t("blocks.upload_sub");
  const canSave = Boolean(c && c.valid && c.changed === true && host.uploadZip && !busy);
  return html`<glk-sheet close-label="${t("common.close")}"
    class="e-upload-sheet"
    placement="end"
    dismissible
    title="${t("blocks.upload")}"
    open="${host.uploadOpen}"
    onglk-close=${(h: SkillsHost) => {
      h.uploadOpen = false;
    }}
  >
    <span slot="subtitle">${sub}</span>
    <div class="e-stack">
      ${host.uploadFor && host.bundles.find((b) => b.name === host.uploadFor)?.origin
        ? html`<glk-status tone="warning" size="sm"
            >${t("blocks.upload_leaves_library", { library: host.bundles.find((b) => b.name === host.uploadFor)?.origin?.library ?? "" })}</glk-status
          >`
        : ""}
      <glk-file-picker
        label="${t("blocks.drop")}"
        hint="${t("blocks.drop_hint")}"
        choose-label="${t("run.choose")}"
        retry-label="${t("blocks.another_file")}"
        accept=".zip,application/zip"
        state="${busy ? "busy" : host.uploadError ? "wrong" : host.uploadZip ? "ready" : ""}"
        message="${host.uploadError}"
        disabled="${host.uploadBusy === "saving"}"
        onglk-change=${(h: SkillsHost, e: CustomEvent<{ file: File }>) => void h.check(e.detail.file)}
        onglk-reject=${(h: SkillsHost) => {
          h.uploadZip = "";
          h.uploadCheck = undefined;
          h.uploadError = t("blocks.zip_only");
        }}
      ></glk-file-picker>
      ${c
        ? html`<glk-list bare header="${t("blocks.check_title")}" collapsible count="${String(c.checks.length)}" class="e-upload-checks">
            ${c.checks.map((x) => checkRow(c, x.check, x.status))}
          </glk-list>`
        : ""}
      ${c && !c.valid
        ? html`<glk-status tone="error" size="sm">${t("blocks.check_refused")}</glk-status>`
        : c && c.changed === false
          ? html`<glk-status tone="info" size="sm">${t("blocks.check_same", { version: c.current_version ?? 0 })}</glk-status>`
          : html`<glk-status tone="info" size="sm">${t("blocks.upload_hint")}</glk-status>`}
      ${sheetError(host.uploadFailed)}
      ${c ? changeList(c) : ""}
    </div>
    <glk-button
      slot="actions"
      variant="tertiary"
      onclick=${(h: SkillsHost) => {
        h.uploadOpen = false;
      }}
      >${t("common.cancel")}</glk-button
    >
    <glk-button slot="actions" variant="primary" disabled="${!canSave}" onclick=${(h: SkillsHost) => void h.save()}
      >${icon.check()} ${c?.next_version && c.changed !== false ? t("blocks.save_as", { version: c.next_version }) : t("blocks.save")}</glk-button
    >
  </glk-sheet>`;
}

export const BlocksSkills = define<SkillsHost>({
  tag: "ah-blocks-skills",
  paged: { value: false, observe: pageFocus },
  locale: "",
  bundles: {
    value: [] as BundleRow[],
    connect: (host) => {
      void loadBundles(host as SkillsHost);
    },
  },
  selected: "",
  detail: undefined,
  versions: { value: [] as Array<{ version: number; size: number; created_at: string; by?: SaveOrigin }> },
  version: 0,
  path: "",
  file: undefined,
  downloading: false,
  uploadOpen: false,
  uploadFor: "",
  uploadZip: "",
  uploadCheck: undefined,
  uploadError: "",
  uploadFailed: "",
  uploadBusy: "" as SkillsHost["uploadBusy"],
  deleting: undefined,
  libraries: { value: [] as LibraryRow[] },
  library: "",
  libraryDetail: undefined,
  syncing: { value: [] as string[] },
  libForm: undefined,
  libFormStart: "",
  libIssues: { value: [] as Issue[] },
  libFailed: "",
  libSaving: false,
  libDiscarding: "",
  libSecret: "",
  libSecretTarget: undefined,
  libSecretValue: "",
  vaultEntries: { value: [] as CredentialRow[] },
  vaultKnown: false,
  vaultKey: undefined,
  libDeleting: undefined,
  pickLibrary: (host) => async (name: string) => {
    const current = ticket(host, "pick");
    host.library = name;
    try {
      const { library } = await api.library(name);
      if (current()) host.libraryDetail = library;
    } catch (err) {
      if (current()) toast(message(err), "error");
    }
  },
  syncLibrary: (host) => async (which?: string) => {
    const name = which ?? host.library;
    if (!name || host.syncing.includes(name)) return;
    host.syncing = [...host.syncing, name];
    try {
      const { sync } = await api.syncLibrary(name);
      // An entry with an issue does not fail the sync, but it wants a look
      const tone = !sync.ok ? "error" : sync.counts.issue > 0 ? "warning" : "success";
      toast(sync.ok ? t("blocks.lib_synced", { name, outcome: countsText(sync.counts) }) : t("blocks.lib_failed", { error: sync.error ?? "" }), tone);
      // What the sync made shows: the bundles, the libraries' rows, and the open library with its entries
      await loadBundles(host);
      if (host.library === name) await host.pickLibrary(name);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.syncing = host.syncing.filter((n) => n !== name);
    }
  },
  saveLibrary: (host) => async () => {
    const f = host.libForm;
    if (!f || host.libSaving) return;
    host.libFailed = "";
    const typed = host.libSecret;
    const issues = libraryChecks(host, f, typed);
    host.libIssues = issues;
    if (issues.length > 0) return;
    host.libSaving = true;
    try {
      // A token typed in goes into the vault: the library is saved with the reference first, the value follows
      const entry = typed ? await secretEntry(LIBRARY_VAULT, f.name, "token", `library:${f.name}`) : "";
      const doc = libraryDocOf(f, entry ? `\${vault:${LIBRARY_VAULT}/${entry}}` : f.token);
      let done = "";
      if (f.editing) {
        const res = await api.updateLibrary(f.editing, doc);
        done = res.changed || entry ? t("blocks.lib_saved", { name: f.name }) : "";
        if (!done) toast(t("form.nothing_changed"), "warning");
      } else {
        await api.createLibrary(doc);
        done = t("blocks.lib_created", { name: f.name });
      }
      if (entry) {
        // The library names the entry now; without its value it says so, and "Set again" puts one in
        try {
          await api.setCredential(LIBRARY_VAULT, entry, "secret", typed);
        } catch (err) {
          done = "";
          toast(t("vault.saved_without_value", { name: f.name, error: message(err) }), "error");
        }
      }
      if (done) toast(done, "success", f.editing ? undefined : 8000);
      host.libForm = undefined;
      host.libSecret = "";
      host.libIssues = [];
      // The library opens, on a phone as a page of its own: "Sync now" is at hand
      host.library = f.name;
      await loadBundles(host);
      await host.pickLibrary(f.name);
      host.paged = true;
    } catch (err) {
      // Said in the form (a screen reader hears the alert): a token other than the start token, a name in use
      host.libIssues = issuesOf(err);
      host.libFailed = message(err);
    } finally {
      host.libSaving = false;
    }
  },
  setLibrarySecret: (host) => async () => {
    const tg = host.libSecretTarget;
    if (!tg || host.libSaving) return;
    host.libSaving = true;
    try {
      await api.setCredential(tg.vault, tg.name, tg.type, host.libSecretValue);
      host.libSecretValue = "";
      host.libSecretTarget = undefined;
      toast(t("vault.value_set", { ref: `${tg.vault}/${tg.name}` }), "success");
      await loadLibraryVault(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.libSaving = false;
    }
  },
  askDeleteLibrary: (host) => async () => {
    const name = host.library;
    if (!name) return;
    // The server's preview first: the bundles the library made, which stay
    try {
      const res = await api.deleteLibrary(name);
      if ("confirm_token" in res) host.libDeleting = { name, token: res.confirm_token, skills: res.preview.skills ?? [] };
    } catch (err) {
      toast(message(err), "error");
    }
  },
  confirmDeleteLibrary: (host) => async () => {
    const del = host.libDeleting;
    if (!del) return;
    host.libDeleting = undefined;
    try {
      await api.deleteLibrary(del.name, del.token);
      toast(t("blocks.lib_deleted", { name: del.name }), "success");
      host.library = "";
      host.libraryDetail = undefined;
      // On a phone back to the list: the library whose page it was is gone
      host.paged = false;
      await loadBundles(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  pick: (host) => async (name: string, version = 0) => {
    // Only the newest pick counts, and what shows switches only once it has arrived:
    // until then delete and the file tree still act on the bundle on screen
    const current = ticket(host, "pick");
    try {
      const [d, v] = await Promise.all([api.bundle(name), api.bundleVersions(name)]);
      if (!current()) return;
      // An older version shows its own files, size and manifest (what it asks for may differ)
      const old = version && version !== d.skill.version ? v.versions.find((x) => x.version === version) : undefined;
      host.selected = name;
      host.library = "";
      host.version = old ? version : 0;
      host.versions = v.versions;
      host.detail = old ? { ...d, skill: { ...d.skill, files: old.files, size: old.size, manifest: old.manifest } } : d;
      host.file = undefined;
      await host.open("SKILL.md");
    } catch (err) {
      if (current()) toast(message(err), "error");
    }
  },
  open: (host) => async (path: string) => {
    if (!host.selected) return;
    const name = host.selected;
    const version = host.version;
    host.path = path;
    const current = ticket(host, "file");
    try {
      const file = await api.bundleFile(name, path, version || undefined);
      // A slow answer for an earlier file, bundle or version does not replace a later one
      if (current() && host.selected === name && host.version === version) host.file = file;
    } catch (err) {
      if (!current()) return;
      host.file = undefined;
      toast(message(err), "error");
    }
  },
  downloadZip: (host) => async () => {
    const d = host.detail;
    if (!d || host.downloading) return;
    // The version on screen, as the download route gives it ("Download bundle")
    const version = host.version || d.skill.version;
    host.downloading = true;
    try {
      await download(api.bundleZipUrl(d.skill.name, version), `${d.skill.name}-v${version}.zip`);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.downloading = false;
    }
  },
  openUpload: (host) => (target: string) => {
    // An answer to a check from before is dropped
    ticket(host, "upload");
    host.uploadFor = target;
    host.uploadZip = "";
    host.uploadCheck = undefined;
    host.uploadError = "";
    host.uploadFailed = "";
    host.uploadBusy = "";
    host.uploadOpen = true;
  },
  check: (host) => async (file: File) => {
    const current = ticket(host, "upload");
    host.uploadZip = "";
    host.uploadCheck = undefined;
    host.uploadError = "";
    host.uploadFailed = "";
    // Larger than a bundle version may be: refused before it is read and sent
    if (file.size > BUNDLE_MAX_BYTES) {
      host.uploadError = t("blocks.zip_too_big");
      return;
    }
    host.uploadBusy = "reading";
    try {
      const zip = await readBase64(file);
      if (!current()) return;
      host.uploadBusy = "checking";
      // Everything an upload checks, nothing saved (skills.validate); saving waits for the person
      const res = await api.checkBundle(zip, host.uploadFor || undefined);
      if (!current()) return;
      host.uploadZip = zip;
      host.uploadCheck = res;
    } catch (err) {
      if (current()) host.uploadError = message(err);
    } finally {
      if (current()) host.uploadBusy = "";
    }
  },
  save: (host) => async () => {
    const zip = host.uploadZip;
    const target = host.uploadFor || undefined;
    if (!zip || !host.uploadCheck?.valid) return;
    host.uploadBusy = "saving";
    host.uploadFailed = "";
    try {
      const res = await api.uploadBundle(zip, target);
      toast(
        res.created
          ? t("blocks.bundle_created", { name: res.skill.name })
          : res.changed
            ? t("blocks.bundle_version", { name: res.skill.name, version: res.skill.version })
            : t("blocks.bundle_same", { name: res.skill.name }),
        res.created || res.changed ? "success" : "warning",
      );
      host.uploadOpen = false;
      host.bundles = await api.bundles();
      host.dispatchEvent(new CustomEvent("place-count", { detail: host.bundles.length }));
      await host.pick(res.skill.name);
    } catch (err) {
      // While the sheet is open its alert says why (behind its modal a screen reader hears no toast); once closed, the toast
      if (!host.uploadOpen) {
        toast(message(err), "error");
        return;
      }
      host.uploadFailed = message(err);
      // What changed since the check (an agent, another upload) shows in its list
      try {
        if (host.uploadZip === zip) host.uploadCheck = await api.checkBundle(zip, target);
      } catch {
        // the sheet said why
      }
    } finally {
      host.uploadBusy = "";
    }
  },
  askDelete: (host) => async () => {
    if (!host.selected) return;
    try {
      const preview = (await api.deleteBundle(host.selected)) as DeletePreview;
      host.deleting = { name: host.selected, token: preview.confirm_token };
    } catch (err) {
      toast(message(err), "error");
    }
  },
  confirmDelete: (host) => async () => {
    const del = host.deleting;
    if (!del) return;
    host.deleting = undefined;
    try {
      await api.deleteBundle(del.name, del.token);
      toast(t("blocks.bundle_deleted", { name: del.name }), "success");
      host.selected = "";
      host.detail = undefined;
      host.file = undefined;
      // On a phone back to the list: the bundle whose page it was is gone
      host.paged = false;
      await loadBundles(host);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  // Bundles and libraries both count: with libraries and no bundle the list is a page a phone shows
  render: (host) => html`<div class="e-panes" data-locale="${host.locale}" data-page="${phonePage(host, host.bundles.length + host.libraries.length)}" onclick=${openOnPhone}>
    ${pane(
      html`<h2 class="e-pane-title">${t("blocks.bundles")}</h2>
        <span class="e-grow"></span>
        ${tip(
          t("blocks.upload"),
          html`<glk-button
            slot="trigger"
            aria-label="${t("blocks.upload")}"
            variant="tertiary"
            size="sm icon"
            onclick=${(h: SkillsHost) => h.openUpload("")}
            >${icon.hand()}</glk-button
          >`,
        )}`,
      html`${host.bundles.length === 0
        ? html`<p class="ah-muted e-pane-list-empty">${t("blocks.none_yet")}</p>`
        : html`<glk-list bare>
            ${host.bundles.map(
              (b) => html`<glk-list-item
                interactive
                selected="${!host.library && !host.libForm && host.selected === b.name}"
                title="${b.name}"
                subtitle="${b.origin?.withdrawn ? `${t("blocks.withdrawn")} · ` : ""}v${b.version} · ${b.description}"
                onclick=${(h: SkillsHost) => {
                  if (leaveForm(h)) void h.pick(b.name);
                }}
                >${icon.file("leading")}${b.origin?.withdrawn
                  ? // A badge beside the name would leave it two letters in the narrow list: the word leads the subtitle, a dot marks the row
                    html`<span slot="trailing" class="e-dot e-dot--warn" role="img" aria-label="${t("blocks.withdrawn")}" title="${t("blocks.withdrawn")}"></span>`
                  : ""}</glk-list-item
              >`,
            )}
          </glk-list>`}
        ${libraryList(host)}`,
      { list: true, label: t("blocks.bundles") },
    )}
    ${host.libForm ? libraryForm(host) : host.library ? libraryMain(host) : bundleMain(host)}
    ${host.libForm ? libraryFormAside() : host.library ? libraryAside(host) : bundleAside(host)} ${uploadSheet(host)}
    ${valueSheet<SkillsHost>({
      target: host.libSecretTarget,
      value: host.libSecretValue,
      name: "",
      saving: host.libSaving,
      onValue: (h, v) => {
        h.libSecretValue = v;
      },
      onName: () => undefined,
      onType: () => undefined,
      onSave: (h) => void h.setLibrarySecret(),
      onClose: (h) => {
        h.libSecretTarget = undefined;
        h.libSecretValue = "";
      },
    })}
    ${confirmModal<SkillsHost>(
      Boolean(host.libDeleting),
      t("blocks.lib_delete_title", { name: host.libDeleting?.name ?? "" }),
      host.libDeleting?.skills.length ? t("blocks.lib_delete_text", { list: host.libDeleting.skills.join(", ") }) : t("blocks.lib_delete_none"),
      (h) => void h.confirmDeleteLibrary(),
      (h) => {
        h.libDeleting = undefined;
      },
    )}
    ${confirmModal<SkillsHost>(
      Boolean(host.libDiscarding),
      t("form.discard_new_title", { name: host.libForm?.editing || host.libForm?.name || t("blocks.lib_new") }),
      host.libForm?.editing ? t("blocks.lib_discard_edit") : t("form.discard_new_text"),
      (h) => {
        const back = h.libDiscarding === "back";
        closeLibraryForm(h);
        if (back) h.paged = false;
      },
      (h) => {
        h.libDiscarding = "";
      },
      t("form.discard"),
    )}
    ${confirmModal<SkillsHost>(
      Boolean(host.deleting),
      t("blocks.delete_bundle_title", { name: host.deleting?.name ?? "" }),
      t("blocks.delete_bundle_text"),
      (h) => void h.confirmDelete(),
      (h) => {
        h.deleting = undefined;
      },
    )}
  </div>`,
});
