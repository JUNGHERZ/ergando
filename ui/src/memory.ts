// The memory: the stores as a tree with their
// files, a file as code with its version, beside it the versions with where
// each came from (a run and its agent, a person through the web UI, a client
// through MCP or REST) and which agents bind the store. A store can be filled
// ahead with rules here; a file is changed on the version shown, and when
// another came in between the server says so. A change a run made in its
// sandbox that met another version (a conflict) shows as a comparison to the
// current version, to take over or discard.
//
// Also here: a store's settings (description, the agents that may bind it
// and at most how, its retention), going back to an earlier version, redacting
// a version in two steps (a reason, then what it touches), and thinning a
// store's history with a look at what would go first. The tree marks a store
// with an access list with a lock.

import { define, html } from "hybrids";
import { backToList, groupChips, groupMove, inGroup, pageFocus, pane, phonePage, section, tile } from "./panes.js";
import { icon } from "./icons.js";
import { tip, tipFor } from "./tip.js";
import { toast } from "./toast.js";
import { dateTime, t } from "./i18n/index.js";
import { diffHunks, lineDiff } from "./views.js";
import { whoText } from "./versions.js";
import { fileSize } from "./files.js";
import {
  api,
  ApiError,
  type GroupRow,
  type MemoryCompactResult,
  type MemoryConflictRow,
  type MemoryFileRow,
  type MemoryOrigin,
  type MemoryRedaction,
  type MemoryRedactPreview,
  type MemoryStoreRow,
  type MemoryVersionRow,
} from "./api.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const valueOf = (e: Event): string => {
  const detail = (e as CustomEvent<{ value?: unknown }>).detail;
  if (detail && typeof detail === "object" && typeof detail.value === "string") return detail.value;
  return String((e.currentTarget as unknown as { value?: unknown }).value ?? "");
};
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEGMENT_RE = /^[\p{L}\p{N}_][\p{L}\p{N}._-]{0,99}$/u;
/** A store's retention without one of its own (the server's MEMORY_RETENTION_DEFAULT) and its bounds */
const RETENTION_DEFAULT = { keep: 20, days: 90 };
const KEEP_MAX = 1000;
const DAYS_MAX = 3650;
/** Files and versions the thinning's preview names before it says "and more" */
const COMPACT_SHOWN = 8;

/** Only the answer to the newest request counts: a file, a version or a conflict opened later wins over a slower one */
const loads = new WeakMap<object, number>();
function nextLoad(host: object): number {
  const n = (loads.get(host) ?? 0) + 1;
  loads.set(host, n);
  return n;
}
const newest = (host: object, n: number): boolean => (loads.get(host) ?? 0) === n;
/** What stands open now. An action shows its file again only while this still holds: what a person opened meanwhile stays */
const openNow = (host: object): number => loads.get(host) ?? 0;

/** A path the memory takes: relative, parts of letters, digits, _ . -, none starting with a dot */
export function validMemoryPath(path: string): boolean {
  const parts = path.split("/");
  return path !== "" && !path.startsWith("/") && parts.length <= 8 && parts.every((p) => SEGMENT_RE.test(p));
}

/** Who wrote a version, in words */
export function originText(by: MemoryOrigin, runNo?: number): string {
  if (by.kind === "run") return runNo !== undefined ? t("mem.by_run", { no: runNo, agent: by.agent }) : t("mem.by_run_unknown", { agent: by.agent });
  // The memory names the token in German: whoText says it in the UI's language
  const who = t(by.via === "ui" ? "mem.by_ui" : by.via === "mcp" ? "mem.by_mcp" : by.via === "assistant" ? "mem.by_assistant" : "mem.by_rest", {
    who: whoText(by.who),
  });
  // A version a person went back to names the one it came from
  return by.revert_of !== undefined ? `${who} · ${t("mem.reverted_from", { version: by.revert_of })}` : who;
}

/** How an agent binds a store as its access list lets it: narrowed to read, or not at all */
function effective(b: MemoryStoreRow["bound_by"][number]): "write" | "read" | null {
  if (b.narrowed_to === "none") return null;
  return b.narrowed_to === "read" ? "read" : b.access;
}

/** How strongly agents bind a store: one that writes, or only ones that read */
function accessOf(s: MemoryStoreRow): "write" | "read" | null {
  const all = s.bound_by.map(effective);
  if (all.includes("write")) return "write";
  return all.includes("read") ? "read" : null;
}

/** The marker's facts in words: who, through which door, when, why */
function redactedText(r: MemoryRedaction): string {
  const door = r.via === "ui" ? "mem.by_ui" : r.via === "mcp" ? "mem.by_mcp" : r.via === "assistant" ? "mem.by_assistant" : "mem.by_rest";
  return t("mem.redacted_note", { who: t(door, { who: whoText(r.who) }), when: dateTime(r.at), reason: r.reason });
}

/** The retention in words */
function retentionText(r: { keep: number; days: number }): string {
  return t("mem.retention_text", { keep: r.keep, days: r.days });
}

interface Shown {
  file: MemoryFileRow;
  text?: string;
  binary?: boolean;
}

interface ConflictShown {
  row: MemoryConflictRow;
  /** What the run wrote; null for a deletion */
  text: string | null;
  /** The file as it is now; null when it is gone */
  current: string | null;
  /** The version read as "now" (newer than the conflict's when more came since) */
  currentVersion?: number;
  currentSize?: number;
  /** One side is a binary file: no comparison as text, sizes instead */
  binary: boolean;
}

/** Editing: a new file (its path to type) or the one shown, on the version it was read at */
interface Edit {
  fresh: boolean;
  path: string;
  text: string;
  version?: number;
  /** Another version came in while editing: it, to compare the edit with and save on */
  current?: { version: number; text: string | null };
}

/** Redacting a version: the reason first, then what it touches with the token that confirms it */
interface Redacting {
  store: string;
  path: string;
  version: number;
  reason: string;
  /** Strings that go too, one per line as typed */
  also: string;
  preview?: MemoryRedactPreview["preview"];
  token?: string;
}

/** The strings a redaction removes besides its passages: one per line, trimmed, empty lines left out */
function alsoLines(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0))];
}

/** Whether the lines are what memory.redact takes: at most 20, each 6 to 500 characters without control characters */
function alsoValid(lines: string[]): boolean {
  return lines.length <= 20 && lines.every((l) => l.length >= 6 && l.length <= 500 && !/[\u0000-\u001f\u007f-\u009f]/.test(l));
}

/** Thinning a store's history: what would go, asked before it goes */
interface Compacting {
  store: string;
  result?: MemoryCompactResult;
}

interface MemHost extends HTMLElement {
  /** Opened from the list on a phone: the opened thing is the page */
  paged: boolean;
  locale: string;
  /** Why the stores could not be read (shown instead of an empty memory) */
  loadError: string;
  stores: MemoryStoreRow[];
  /** Stores opened in the tree (kept in step with the tree's own toggling) */
  expanded: Record<string, boolean>;
  /** The files of each store opened in the tree */
  files: Record<string, MemoryFileRow[]>;
  conflicts: Record<string, MemoryConflictRow[]>;
  store: string;
  path: string;
  /** The version shown; 0 = the current */
  version: number;
  shown?: Shown;
  history: MemoryVersionRow[];
  conflict?: ConflictShown;
  storeOpen: boolean;
  /** The store sheet makes a new store or changes a description: never one becoming the other while typing */
  storeMode: "new" | "edit";
  /** The groups the token reaches, and the one a new store goes into */
  groups: GroupRow[];
  storeGroup: string;
  /** The group the tree shows ("" every group) */
  listGroup: string;
  storeName: string;
  storeText: string;
  /** The access list: off, every agent may bind the store; on, only the ones listed, at most so */
  storeLimited: boolean;
  storeAccess: Array<{ agent: string; access: "read" | "write" }>;
  /** A retention of the store's own instead of the default, as typed */
  storeOwnRetention: boolean;
  storeKeep: string;
  storeDays: string;
  /** The agents to offer for the access list */
  agentNames: string[];
  edit?: Edit;
  saving: boolean;
  deleting?: { store: string; path: string; version: number };
  /** Going back to an earlier version, asked first: its content becomes a new version on `expected` */
  reverting?: { store: string; path: string; version: number; expected: number };
  redacting?: Redacting;
  compacting?: Compacting;
  pickStore(name: string): Promise<void>;
  /** Moves the chosen store into another group (groups.move) */
  moveTo(group: string): Promise<void>;
  open(store: string, path: string, version?: number): Promise<void>;
  openConflict(store: string, id: string): Promise<void>;
  loadStore(name: string): Promise<void>;
  saveStore(): Promise<void>;
  save(): Promise<void>;
  resolve(take: boolean): Promise<void>;
  removeFile(): Promise<void>;
  revert(): Promise<void>;
  redactStep(): Promise<void>;
  compactStep(): Promise<void>;
}

async function loadStores(host: MemHost): Promise<void> {
  try {
    const [stores, groups] = await Promise.all([api.memoryStores(), api.groups().catch(() => ({ groups: [] as GroupRow[] }))]);
    host.stores = stores.stores;
    host.groups = groups.groups;
    host.loadError = "";
    host.dispatchEvent(new CustomEvent("place-count", { detail: host.stores.length }));
    if (!host.stores.some((s) => s.name === host.store)) host.store = host.stores[0]?.name ?? "";
    if (host.store) {
      // The store in view stands open in the tree, as one picked there
      host.expanded = { ...host.expanded, [host.store]: true };
      await host.loadStore(host.store);
    }
  } catch (err) {
    host.loadError = message(err);
    toast(message(err), "error");
  }
}

/** Files of a store as a tree: folders first, by name */
interface Node {
  name: string;
  path: string;
  file?: MemoryFileRow;
  children: Node[];
}

function fileTree(files: readonly MemoryFileRow[]): Node[] {
  const root: Node = { name: "", path: "", children: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let at = root;
    parts.forEach((p, i) => {
      const path = parts.slice(0, i + 1).join("/");
      let next = at.children.find((c) => c.name === p && Boolean(c.file) === (i === parts.length - 1));
      if (!next) {
        next = { name: p, path, children: [], ...(i === parts.length - 1 ? { file: f } : {}) };
        at.children.push(next);
      }
      at = next;
    });
  }
  const sort = (nodes: Node[]): Node[] =>
    nodes
      .sort((a, b) => (a.file ? 1 : 0) - (b.file ? 1 : 0) || a.name.localeCompare(b.name))
      .map((n) => ({ ...n, children: sort(n.children) }));
  return sort(root.children);
}

function nodes(store: string, list: Node[], selected: string): unknown {
  return list.map((n) =>
    n.file
      ? html`<glk-tree-item label="${n.name}" value="${`file:${store}/${n.path}`}" selected="${`${store}/${n.path}` === selected}"
          >${icon.file("icon")}<span slot="trailing" class="e-hint">v${n.file.version}</span></glk-tree-item
        >`
      : html`<glk-tree-item label="${n.name}" value="${`dir:${store}/${n.path}`}" expanded>${icon.blocks("icon")}${nodes(store, n.children, selected)}</glk-tree-item>`,
  );
}

/** One marker beside a store in the tree: its open conflicts, else how agents bind it; more would push the name out */
function storeTrail(host: MemHost, s: MemoryStoreRow) {
  // Its group, where the token reaches more than one
  const groupName = host.groups.length > 1 ? (host.groups.find((g) => g.id === (s.group ?? "default"))?.name ?? s.group ?? "") : "";
  const group = groupName ? html`<glk-badge slot="trailing" size="sm">${groupName}</glk-badge>` : "";
  const access = accessOf(s);
  const open = host.conflicts[s.name]?.length ?? 0;
  if (open > 0) {
    const what = t("mem.conflicts_badge", { count: open });
    return html`${group}<glk-badge slot="trailing" variant="error" title="${what}" aria-label="${what}">${icon.alert()} ${open}</glk-badge>`;
  }
  if (access === "write") return html`${group}<glk-badge slot="trailing" variant="primary">${t("mem.write")}</glk-badge>`;
  if (access === "read") return html`${group}<glk-badge slot="trailing">${t("mem.read")}</glk-badge>`;
  return group;
}

function tree(host: MemHost) {
  const selected = host.path ? `${host.store}/${host.path}` : "";
  return html`<glk-tree
    label="${t("mem.stores")}"
    onglk-tree-select=${(h: MemHost, e: CustomEvent<{ value: string }>) => {
      const v = e.detail.value;
      // A folder is no place of its own: the selection stays with what the pane shows
      if (v.startsWith("dir:") || v === "none") e.preventDefault();
      else if (v.startsWith("store:")) {
        // On a phone the chosen store or file is a page of its own (a folder only opens or closes)
        h.paged = true;
        void h.pickStore(v.slice(6));
      } else if (v.startsWith("file:")) {
        h.paged = true;
        const rest = v.slice(5);
        const at = rest.indexOf("/");
        void h.open(rest.slice(0, at), rest.slice(at + 1));
      }
    }}
    onglk-tree-toggle=${(h: MemHost, e: CustomEvent<{ item: HTMLElement & { value: string }; expanded: boolean }>) => {
      const v = e.detail.item.value;
      if (v.startsWith("store:")) h.expanded = { ...h.expanded, [v.slice(6)]: e.detail.expanded };
    }}
    onglk-tree-load=${(h: MemHost, e: CustomEvent<{ item: HTMLElement & { value: string; loadError: string } }>) => {
      const item = e.detail.item;
      if (item.value.startsWith("store:")) void h.loadStore(item.value.slice(6)).catch(() => (item.loadError = t("mem.load_failed")));
    }}
  >
    ${host.stores.filter(inGroup(host.listGroup)).map((s) => {
      const files = host.files[s.name];
      // One item per store that stays the same element while its files arrive (the focus stays on it); has-children
      // has a getter only, so it is written once and a store without files shows that as a child of its own
      // A store with an access list wears a lock: only the agents on it may bind it
      return html`<glk-tree-item
        label="${s.name}"
        value="${`store:${s.name}`}"
        title="${s.access ? t("mem.access_list_title", { name: s.name }) : ""}"
        has-children
        expanded="${Boolean(host.expanded[s.name])}"
        selected="${host.store === s.name && !host.path && !host.conflict}"
        >${s.access ? icon.lock("icon") : icon.book("icon")}${storeTrail(host, s)}${files
          ? files.length === 0
            ? html`<glk-tree-item label="${t("mem.no_files")}" value="none" disabled></glk-tree-item>`
            : nodes(s.name, fileTree(files), selected)
          : ""}</glk-tree-item
      >`.key(s.name);
    })}
  </glk-tree>`;
}

function bindings(s: MemoryStoreRow) {
  return s.bound_by.length === 0
    ? html`<p class="ah-muted">${t("mem.unbound")}</p>`
    : html`<glk-list bare>
        ${s.bound_by.map((b) => {
          // What the store's access list leaves the agent: its runs get no more than that
          const sub =
            b.narrowed_to === "none"
              ? t("mem.agent_narrowed_none")
              : b.narrowed_to === "read"
                ? t("mem.agent_narrowed_read", { store: s.name })
                : b.access === "write"
                  ? t("mem.agent_writes", { store: s.name })
                  : t("mem.agent_reads", { store: s.name });
          const badge =
            b.narrowed_to === "none"
              ? html`<glk-badge slot="trailing" variant="error">${t("mem.no_access")}</glk-badge>`
              : b.narrowed_to === "read"
                ? html`<glk-badge slot="trailing" variant="warning">${t("mem.only_read")}</glk-badge>`
                : b.access === "write"
                  ? html`<glk-badge slot="trailing" variant="primary">${t("mem.write")}</glk-badge>`
                  : html`<glk-badge slot="trailing">${t("mem.read")}</glk-badge>`;
          return html`<glk-list-item title="${b.agent}" subtitle="${sub}">${tile(icon.agents(), "k1", "leading")}${badge}</glk-list-item>`;
        })}
      </glk-list>`;
}

/** Who may bind the store: every agent, or the ones on its list and how */
function accessView(s: MemoryStoreRow) {
  const list = Object.entries(s.access ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (!s.access) return html`<p class="e-prose">${t("mem.access_open")}</p>`;
  if (list.length === 0) return html`<p class="e-prose">${t("mem.access_empty")}</p>`;
  return html`<glk-list bare>
    ${list.map(
      ([agent, access]) => html`<glk-list-item title="${agent}"
        >${tile(icon.agents(), "k1", "leading")}${access === "write"
          ? html`<glk-badge slot="trailing" variant="primary">${t("mem.write")}</glk-badge>`
          : html`<glk-badge slot="trailing">${t("mem.read")}</glk-badge>`}</glk-list-item
      >`,
    )}
  </glk-list>`;
}

/** How much history the store keeps, and when it was last thinned */
function retentionView(s: MemoryStoreRow) {
  return html`<p class="e-prose">${retentionText(s.retention)}${s.retention_default ? html` <glk-badge>${t("mem.retention_default")}</glk-badge>` : ""}</p>
    <span class="e-hint">${s.compacted_at ? t("mem.compacted_at", { when: dateTime(s.compacted_at) }) : t("mem.never_compacted")}</span>`;
}

/** A comparison line by line, the old text as −, the new as + */
function diffBlock(older: string, newer: string) {
  const lines = lineDiff(older, newer);
  return html`<div class="e-diff">
    ${diffHunks(lines).map((l) =>
      l.kind === "…" ? html`<div class="e-diff-gap">…</div>` : html`<div class="${l.kind === "-" ? "m" : l.kind === "+" ? "p" : ""}">${l.kind} ${l.text}</div>`,
    )}
  </div>`;
}

/** Why a run's change did not go in (besides another writer: a revoked right, an unknown base, a file against a folder) */
function conflictText(r: MemoryConflictRow): string {
  if (r.cause === "revoked") return r.deleted ? t("mem.conflict_revoked_deleted") : t("mem.conflict_revoked");
  if (r.cause === "unmatched") return t("mem.conflict_unmatched");
  if (r.cause === "clash") return t("mem.conflict_clash");
  if (r.cause === "redacted") return t("mem.conflict_redacted", { base: r.base_version });
  return r.deleted ? t("mem.conflict_deleted", { base: r.base_version, current: r.current_version }) : t("mem.conflict_text", { base: r.base_version, current: r.current_version });
}

function conflictView(host: MemHost, c: ConflictShown) {
  const r = c.row;
  const now = c.currentVersion ?? r.current_version;
  const same = !c.binary && (c.current ?? "") === (c.text ?? "") && c.current !== null;
  return pane(
    html`<div class="e-pane-id">
        <div class="e-pane-name-row">
          <h2 class="e-pane-name e-mono" title="${`${r.store}/${r.path}`}">${r.path}</h2>
          <glk-badge variant="error">${t("mem.conflict")}</glk-badge>
        </div>
        <span class="e-pane-sub">${originText(r.by, r.run_no)} · ${dateTime(r.at)}</span>
      </div>
      <div class="e-pane-actions">
        <glk-button variant="tertiary" size="sm auto" disabled="${host.saving}" onclick=${(h: MemHost) => void h.resolve(false)}>${t("mem.discard")}</glk-button>
        ${r.redacted
          ? ""
          : html`<glk-button variant="primary" size="sm auto" disabled="${host.saving}" onclick=${(h: MemHost) => void h.resolve(true)}>${icon.check()} ${t("mem.take")}</glk-button>`}
      </div>`,
    html`<div class="e-stack">
      <glk-status tone="error"
        ><b>${t("mem.conflict_title")}</b> ${conflictText(r)}</glk-status
      >
      ${r.redacted ? html`<glk-status tone="warning" size="sm">${t("mem.conflict_was_redacted")} ${redactedText(r.redacted)}</glk-status>` : ""}
      ${c.current === null ? html`<glk-status tone="warning" size="sm">${t("mem.conflict_gone")}</glk-status>` : ""}
      ${c.binary
        ? html`<glk-status tone="info" size="sm"
            >${t("mem.conflict_binary", {
              run: r.deleted ? t("mem.deleted") : fileSize(r.size),
              current: c.current === null && c.currentSize === undefined ? t("mem.deleted") : fileSize(c.currentSize ?? 0),
            })}</glk-status
          >`
        : same
          ? html`<p class="ah-muted">${t("mem.conflict_same")}</p>`
          : diffBlock(c.current ?? "", c.text ?? "")}
      ${c.binary ? "" : html`<span class="e-hint">${c.current === null ? t("mem.conflict_legend_gone") : t("mem.conflict_legend", { current: now })}</span>`}
    </div>`,
    { label: r.path },
  );
}

function main(host: MemHost) {
  if (host.conflict) return conflictView(host, host.conflict);
  const s = host.stores.find((x) => x.name === host.store);
  if (!s && host.loadError) return pane(null, html`<glk-status tone="error">${t("mem.stores_failed", { error: host.loadError })}</glk-status>`, { label: t("mem.stores") });
  if (!s) {
    return pane(
      null,
      html`<glk-empty title="${t("mem.none")}" text="${t("mem.none_text")}"
        >${icon.book()}<glk-button slot="action" variant="primary" onclick=${(h: MemHost) => openStore(h)}>${icon.plus()} ${t("mem.new_store")}</glk-button>
      </glk-empty>`,
      { label: t("mem.stores") },
    );
  }
  const f = host.shown;
  if (!host.path || !f) {
    const open = host.conflicts[s.name] ?? [];
    return pane(
      html`${backToList<MemHost>(t("common.back_list"))}${tile(icon.book(), "k4")}
        <div class="e-cell e-hook-title">
          <h2 class="e-pane-title">${s.name}</h2>
          <span class="e-cell-sub">${t("mem.store_sub", { count: s.files, size: fileSize(s.bytes) })}</span>
        </div>
        <glk-button
          variant="secondary"
          size="sm auto"
          onclick=${(h: MemHost) => {
            h.edit = { fresh: true, path: "", text: "" };
          }}
          >${icon.plus()} ${t("mem.new_file")}</glk-button
        >
        <glk-menu
          placement="end"
          onglk-select=${(h: MemHost, e: CustomEvent<{ value: string }>) => {
            if (e.detail.value === "settings") openStore(h, s);
            if (e.detail.value === "compact") void openCompact(h, s.name);
          }}
        >
          <glk-button slot="trigger" id="store-more" aria-label="${t("mem.more", { path: s.name })}" variant="tertiary" size="sm icon">${icon.dots()}</glk-button>
          <glk-menu-item value="settings">${icon.edit("icon")}${t("mem.settings")} …</glk-menu-item>
          <glk-menu-item value="compact">${icon.shrink("icon")}${t("mem.compact")} …</glk-menu-item>
        </glk-menu>
        ${tipFor("store-more", t("mem.more", { path: s.name }))}`,
      html`<div class="e-stack">
        ${groupMove<MemHost>(host.groups, s.group, (h, g) => void h.moveTo(g))}
        ${section(t("mem.description"), html`<p class="e-prose">${s.description}</p>`)}
        ${section(t("mem.access"), accessView(s))}
        ${section(t("mem.retention"), retentionView(s))}
        ${open.length > 0
          ? section(
              t("mem.open_conflicts"),
              html`<glk-list bare>
                ${open.map(
                  (c) => html`<glk-list-item
                    interactive
                    title="${c.path}"
                    subtitle="${`${originText(c.by, c.run_no)} · ${dateTime(c.at)}`}"
                    onclick=${(h: MemHost) => void h.openConflict(s.name, c.id)}
                    >${icon.alert("leading")}</glk-list-item
                  >`,
                )}
              </glk-list>`,
            )
          : ""}
        ${(host.files[s.name]?.length ?? 0) === 0 ? html`<p class="ah-muted">${t("mem.empty_store")}</p>` : html`<p class="ah-muted">${t("mem.pick_file")}</p>`}
      </div>`,
      { label: s.name, cls: "e-pane--wrap-head" },
    );
  }
  const current = host.files[s.name]?.find((x) => x.path === host.path);
  const old = Boolean(current && f.file.version !== current.version);
  // Going back takes an older version that still has its content; the version it goes back on is the newest one,
  // a deletion included (going back brings a deleted file back)
  const expected = current?.version ?? host.history[0]?.version ?? 0;
  const canRevert = old && !f.file.redacted;
  const canRedact = !f.file.redacted;
  const content =
    f.text !== undefined
      ? html`<glk-code caption="${`${f.file.path} · ${t("mem.version", { version: f.file.version })}`}" copy wrap max-height="640px" text="${f.text}"></glk-code>`
      : html`<glk-status tone="info" size="sm">${t("mem.binary", { size: fileSize(f.file.size) })}</glk-status>`;
  return pane(
    html`${backToList<MemHost>(t("common.back_list"))}<div class="e-pane-id">
        <div class="e-pane-name-row">
          <h2 class="e-pane-name e-mono" title="${`${s.name}/${f.file.path}`}">${f.file.path}</h2>
          <glk-badge>v${f.file.version}</glk-badge>
          ${old ? html`<glk-badge variant="warning">${t("mem.older")}</glk-badge>` : ""}
          ${f.file.redacted ? html`<glk-badge variant="error">${t("mem.redacted")}</glk-badge>` : ""}
        </div>
        <span class="e-pane-sub">${t("mem.file_sub", { store: s.name, size: fileSize(f.file.size) })}</span>
      </div>
      <div class="e-pane-actions">
        ${canRevert
          ? html`<glk-button
              variant="secondary"
              size="sm auto"
              onclick=${(h: MemHost) => {
                h.reverting = { store: s.name, path: f.file.path, version: f.file.version, expected };
              }}
              >${icon.history()} ${t("mem.revert")}</glk-button
            >`
          : old || f.binary
            ? ""
            : html`<glk-button
                variant="secondary"
                size="sm auto"
                onclick=${(h: MemHost) => {
                  h.edit = { fresh: false, path: f.file.path, text: f.text ?? "", version: f.file.version };
                }}
                >${icon.edit()} ${t("mem.edit")}</glk-button
              >`}
        ${canRedact || current
          ? html`<glk-menu
                placement="end"
                onglk-select=${(h: MemHost, e: CustomEvent<{ value: string }>) => {
                  if (e.detail.value === "delete" && current) h.deleting = { store: s.name, path: current.path, version: current.version };
                  if (e.detail.value === "redact") h.redacting = { store: s.name, path: f.file.path, version: f.file.version, reason: "", also: "" };
                }}
              >
                <glk-button slot="trigger" id="file-more" aria-label="${t("mem.more", { path: f.file.path })}" variant="tertiary" size="sm icon">${icon.dots()}</glk-button>
                ${canRedact ? html`<glk-menu-item value="redact">${icon.shield("icon")}${t("mem.redact")} …</glk-menu-item>` : ""}
                ${current ? html`<glk-menu-item value="delete" variant="danger">${icon.discard("icon")}${t("mem.delete")} …</glk-menu-item>` : ""}
              </glk-menu>
              ${tipFor("file-more", t("mem.more", { path: f.file.path }))}`
          : ""}
      </div>`,
    f.file.redacted ? html`<div class="e-stack"><glk-status tone="warning" size="sm">${redactedText(f.file.redacted)}</glk-status>${content}</div>` : content,
    { label: f.file.path },
  );
}

function aside(host: MemHost) {
  const s = host.stores.find((x) => x.name === host.store);
  if (!s) return "";
  const versions = host.path && host.shown && !host.conflict ? host.history : [];
  return pane(
    html`<h2 class="e-pane-title">${host.path && !host.conflict ? t("mem.versions") : t("mem.bound_title")}</h2>`,
    html`${host.path && !host.conflict
        ? html`<glk-list bare>
            ${versions.map(
              (v) => html`<glk-list-item
                interactive="${!v.deleted}"
                selected="${(host.version || host.shown?.file.version) === v.version}"
                title="${`v${v.version} · ${dateTime(v.at)}${v.deleted ? ` · ${t("mem.deleted")}` : ""}${v.redacted ? ` · ${t("mem.redacted")}` : ""}`}"
                subtitle="${originText(v.by, v.run_no)}"
                onclick=${(h: MemHost) => {
                  if (!v.deleted) void h.open(s.name, h.path, v.version);
                }}
                >${v.by.kind === "run" ? icon.runs("leading") : v.by.via === "ui" ? icon.user("leading") : icon.term("leading")}</glk-list-item
              >`,
            )}
          </glk-list>`
        : ""}
      ${host.path && !host.conflict ? section(t("mem.bound"), bindings(s)) : bindings(s)}
      <glk-status tone="info" size="sm">${t("mem.in_prompt")}</glk-status>`,
    { label: t("mem.versions") },
  );
}

function openStore(host: MemHost, s?: MemoryStoreRow): void {
  host.storeOpen = true;
  host.storeMode = s ? "edit" : "new";
  host.storeGroup = "";
  host.storeName = s?.name ?? "";
  host.storeText = s?.description ?? "";
  host.storeLimited = Boolean(s?.access);
  host.storeAccess = Object.entries(s?.access ?? {})
    .map(([agent, access]) => ({ agent, access }))
    .sort((a, b) => a.agent.localeCompare(b.agent));
  host.storeOwnRetention = Boolean(s && !s.retention_default);
  host.storeKeep = String(s?.retention.keep ?? RETENTION_DEFAULT.keep);
  host.storeDays = String(s?.retention.days ?? RETENTION_DEFAULT.days);
  // The agents to offer: the saved ones, and the ones that bind the store or stand on its list already
  host.agentNames = [...new Set([...(s?.bound_by.map((b) => b.agent) ?? []), ...Object.keys(s?.access ?? {})])].sort();
  void api
    .agents()
    .then((r) => {
      host.agentNames = [...new Set([...host.agentNames, ...r.agents.map((a) => a.name)])].sort();
    })
    .catch(() => undefined);
}

/** An access list in one order, to tell whether it changed; null for none */
function sortedAccess(map: Record<string, "read" | "write"> | null | undefined): Record<string, "read" | "write"> | null {
  return map ? Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : null;
}

/** A whole number within bounds as typed, or null */
function bounded(text: string, max: number): number | null {
  const n = Number(text.trim());
  return /^\d+$/.test(text.trim()) && n >= 1 && n <= max ? n : null;
}

/** The access list's rows: one per agent with how far it may bind the store, and a picker for one more */
function accessRows(host: MemHost) {
  const listed = new Set(host.storeAccess.map((a) => a.agent));
  const offer = host.agentNames.filter((n) => !listed.has(n));
  const accessOptions = JSON.stringify([
    { value: "read", label: t("mem.read") },
    { value: "write", label: t("mem.write") },
  ]);
  return html`<div class="e-field">
      <glk-segmented
        full
        size="sm"
        overflow="scroll"
        label="${t("mem.access")}"
        value="${host.storeLimited ? "listed" : "all"}"
        options="${JSON.stringify([
          { value: "all", label: t("mem.access_all") },
          { value: "listed", label: t("mem.access_listed") },
        ])}"
        onglk-change=${(h: MemHost, e: CustomEvent<{ value: string }>) => {
          h.storeLimited = e.detail.value === "listed";
        }}
      ></glk-segmented>
      <span class="e-hint">${host.storeLimited ? t("mem.access_listed_hint") : t("mem.access_all_hint")}</span>
    </div>
    ${host.storeLimited
      ? html`${host.storeAccess.length === 0
            ? html`<p class="ah-muted">${t("mem.access_empty")}</p>`
            : html`<glk-list bare class="e-mem-access">
                ${host.storeAccess.map(
                  (a, i) =>
                    html`<glk-list-item title="${a.agent}"
                      >${tile(icon.agents(), "k1", "leading")}<span slot="trailing" class="e-rule-tools">
                        <glk-segmented
                          size="sm"
                          droplet
                          label="${t("mem.access_of", { agent: a.agent })}"
                          overflow="scroll"
                          value="${a.access}"
                          options="${accessOptions}"
                          onglk-change=${(h: MemHost, e: CustomEvent<{ value: string }>) => {
                            h.storeAccess = h.storeAccess.map((x, j) => (j === i ? { ...x, access: e.detail.value === "write" ? "write" : "read" } : x));
                          }}
                        ></glk-segmented>
                        ${tip(
                          t("mem.access_remove", { agent: a.agent }),
                          html`<glk-button
                            slot="trigger"
                            variant="tertiary"
                            size="sm icon"
                            aria-label="${t("mem.access_remove", { agent: a.agent })}"
                            onclick=${(h: MemHost) => {
                              h.storeAccess = h.storeAccess.filter((_, j) => j !== i);
                            }}
                            >${icon.close()}</glk-button
                          >`,
                        )}
                      </span></glk-list-item
                    >`.key(a.agent),
                )}
              </glk-list>`}
          ${offer.length > 0
            ? html`<glk-select
                label="${t("mem.access_add")}"
                value=""
                onglk-change=${(h: MemHost, e: Event) => {
                  const agent = valueOf(e);
                  if (agent && !h.storeAccess.some((a) => a.agent === agent)) h.storeAccess = [...h.storeAccess, { agent, access: "read" }];
                  // The picker stands empty again for the next one
                  (e.currentTarget as unknown as { value: string }).value = "";
                }}
              >
                <option value="">${t("mem.access_add_ph")}</option>
                ${offer.map((n) => html`<option value="${n}">${n}</option>`)}
              </glk-select>`
            : ""}`
      : ""}`;
}

/** The retention: the default, or numbers of the store's own */
function retentionFields(host: MemHost) {
  const keep = bounded(host.storeKeep, KEEP_MAX);
  const days = bounded(host.storeDays, DAYS_MAX);
  return html`<div class="e-field">
      <glk-toggle
        label="${t("mem.retention_own")}"
        label-position="start"
        full
        checked="${host.storeOwnRetention}"
        onglk-change=${(h: MemHost, e: CustomEvent<{ checked: boolean }>) => {
          h.storeOwnRetention = e.detail.checked;
        }}
      ></glk-toggle>
      <span class="e-hint">${retentionText(host.storeOwnRetention && keep !== null && days !== null ? { keep, days } : RETENTION_DEFAULT)}</span>
    </div>
    ${host.storeOwnRetention
      ? html`<div class="e-grid2">
          <glk-input
            label="${t("mem.retention_keep")}"
            type="number"
            min="1"
            max="${KEEP_MAX}"
            value="${host.storeKeep}"
            hint="${keep === null ? t("mem.retention_bad") : t("mem.retention_keep_hint")}"
            error="${keep === null}"
            onglk-input=${(h: MemHost, e: Event) => {
              h.storeKeep = valueOf(e);
            }}
          ></glk-input>
          <glk-input
            label="${t("mem.retention_days")}"
            type="number"
            min="1"
            max="${DAYS_MAX}"
            value="${host.storeDays}"
            hint="${days === null ? t("mem.retention_bad") : t("mem.retention_days_hint")}"
            error="${days === null}"
            onglk-input=${(h: MemHost, e: Event) => {
              h.storeDays = valueOf(e);
            }}
          ></glk-input>
        </div>`
      : ""}`;
}

function storeSheet(host: MemHost) {
  const known = host.storeMode === "edit";
  const bad = host.storeName !== "" && !NAME_RE.test(host.storeName);
  // A new store with a name in use would replace that store's description, which goes into its agents' prompts
  const taken = !known && host.stores.some((s) => s.name === host.storeName);
  const badRetention = host.storeOwnRetention && (bounded(host.storeKeep, KEEP_MAX) === null || bounded(host.storeDays, DAYS_MAX) === null);
  return html`<glk-sheet
    placement="end"
    dismissible
    title="${known ? t("mem.settings_title") : t("mem.new_store")}"
    open="${host.storeOpen}"
    onglk-close=${(h: MemHost) => {
      h.storeOpen = false;
    }}
  >
    ${known ? html`<span slot="subtitle">${host.storeName}</span>` : ""}
    <div class="e-stack">
      <glk-input
        label="${t("mem.store_name")}"
        placeholder="${t("mem.store_ph")}"
        value="${host.storeName}"
        readonly="${known}"
        hint="${bad ? t("vault.name_rule") : taken ? t("mem.store_taken") : t("mem.store_name_hint")}"
        error="${bad || taken}"
        onglk-input=${(h: MemHost, e: Event) => {
          h.storeName = valueOf(e).trim();
        }}
      ></glk-input>
      ${!known && host.groups.length > 1
        ? html`<div class="e-field">
            <glk-select
              label="${t("groups.label")}"
              value="${host.storeGroup || host.groups[0]?.id || ""}"
              onglk-change=${(h: MemHost, e: Event) => {
                h.storeGroup = valueOf(e);
              }}
            >
              ${host.groups.map((g) => html`<option value="${g.id}">${g.name}</option>`)}
            </glk-select>
            <span class="e-hint">${t("groups.form_hint")}</span>
          </div>`
        : ""}
      <glk-textarea
        label="${t("mem.description")}"
        rows="5"
        value="${host.storeText}"
        hint="${t("mem.description_hint")}"
        onglk-input=${(h: MemHost, e: Event) => {
          h.storeText = valueOf(e);
        }}
      ></glk-textarea>
      ${section(t("mem.access"), accessRows(host))} ${section(t("mem.retention"), retentionFields(host))}
      <p class="e-hint">${t("mem.start_token_only")}</p>
    </div>
    <glk-button
      slot="actions"
      variant="primary"
      disabled="${!host.storeName || bad || taken || !host.storeText.trim() || badRetention || host.saving}"
      onclick=${(h: MemHost) => h.saveStore()}
      >${icon.check()} ${known ? t("mem.save") : t("mem.create_store")}</glk-button
    >
  </glk-sheet>`;
}

/** Going back to an earlier version, asked first: what becomes of the version that is current */
function revertModal(host: MemHost) {
  const r = host.reverting;
  const close = (h: MemHost): void => {
    h.reverting = undefined;
  };
  return html`<glk-modal open="${Boolean(r)}" title="${r ? t("mem.revert_title", { version: r.version }) : ""}" onglk-close=${close}>
    <p>${r ? t("mem.revert_text", { current: r.expected, path: `${r.store}/${r.path}` }) : ""}</p>
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${close}>${t("common.cancel")}</button>
      <button class="glass-modal__action glass-modal__action--primary" type="button" disabled="${host.saving}" onclick=${(h: MemHost) => void h.revert()}>${t("mem.revert")}</button>
    </div>
  </glk-modal>`;
}

/** Redacting a version in two steps: the reason and what else goes, then what it touches; changing either asks again */
function redactModal(host: MemHost) {
  const r = host.redacting;
  const p = r?.preview;
  const close = (h: MemHost): void => {
    h.redacting = undefined;
  };
  const lines = alsoLines(r?.also ?? "");
  const alsoOk = alsoValid(lines);
  return html`<glk-modal open="${Boolean(r)}" title="${r ? t("mem.redact_title", { version: r.version, path: r.path }) : ""}" onglk-close=${close}>
    <p>${t("mem.redact_text")}</p>
    <glk-textarea
      label="${t("mem.redact_reason")}"
      rows="2"
      maxlength="500"
      placeholder="${t("mem.redact_reason_ph")}"
      value="${r?.reason ?? ""}"
      hint="${t("mem.redact_reason_hint")}"
      onglk-input=${(h: MemHost, e: Event) => {
        // Another reason is another redaction: its effects are looked at again
        if (h.redacting) h.redacting = { store: h.redacting.store, path: h.redacting.path, version: h.redacting.version, reason: valueOf(e), also: h.redacting.also };
      }}
    ></glk-textarea>
    <glk-textarea
      label="${t("mem.redact_also")}"
      rows="3"
      placeholder="${t("mem.redact_also_ph")}"
      value="${r?.also ?? ""}"
      hint="${alsoOk ? t("mem.redact_also_hint") : t("mem.redact_also_bad")}"
      autocomplete="off"
      spellcheck="false"
      onglk-input=${(h: MemHost, e: Event) => {
        // Other strings are another redaction too
        if (h.redacting) h.redacting = { store: h.redacting.store, path: h.redacting.path, version: h.redacting.version, reason: h.redacting.reason, also: valueOf(e) };
      }}
    ></glk-textarea>
    ${p
      ? html`<glk-status tone="warning" size="sm" class="e-mem-effects"
          >${p.current ? html`<span>${t("mem.redact_current")}</span>` : ""}
          <span>${p.runs_total > 0 ? t("mem.redact_runs", { count: p.runs_total }) : t("mem.redact_no_runs")}</span>
          ${p.deliveries > 0 ? html`<span>${t("mem.redact_deliveries", { count: p.deliveries })}</span>` : ""}
          ${p.conversations > 0 ? html`<span>${t("mem.redact_conversations", { count: p.conversations })}</span>` : ""}
          ${p.conflicts > 0 ? html`<span>${t("mem.redact_conflicts", { count: p.conflicts })}</span>` : ""}
          ${p.same_content.length > 0 ? html`<span>${t("mem.redact_same", { list: p.same_content.map((v) => `v${v}`).join(", ") })}</span>` : ""}
          ${(p.also ?? 0) > 0 ? html`<span>${t("mem.redact_also_count", { count: p.also ?? 0 })}</span>` : ""}
          <span>${t("mem.redact_passages")}</span>
          <span>${t("mem.redact_unreached")}</span></glk-status
        >`
      : html`<p class="e-hint">${t("mem.redact_start_token")}</p>`}
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${close}>${t("common.cancel")}</button>
      ${p
        ? html`<button class="glass-modal__action glass-modal__action--danger" type="button" disabled="${host.saving}" onclick=${(h: MemHost) => void h.redactStep()}>
            ${t("mem.redact")}
          </button>`
        : html`<button
            class="glass-modal__action glass-modal__action--primary"
            type="button"
            disabled="${host.saving || !(r?.reason.trim() ?? "") || !alsoOk}"
            onclick=${(h: MemHost) => void h.redactStep()}
          >
            ${t("mem.redact_check")}
          </button>`}
    </div>
  </glk-modal>`;
}

/** Counts of what the thinning removes, in words */
function compactParts(res: MemoryCompactResult): string[] {
  // total_versions counts every version that goes, those of files that go whole among them
  const whole = res.files.reduce((n, f) => n + f.versions, 0);
  const older = res.total_versions - whole;
  return [
    ...(older > 0 ? [t("mem.compact_versions", { count: older })] : []),
    ...(res.files.length > 0 ? [t("mem.compact_files", { count: res.files.length })] : []),
    ...(res.conflicts > 0 ? [t("mem.compact_conflicts", { count: res.conflicts })] : []),
  ];
}

/** Thinning a store's history: what would go first, then for real */
function compactModal(host: MemHost) {
  const c = host.compacting;
  const s = host.stores.find((x) => x.name === c?.store);
  const res = c?.result;
  const parts = res ? compactParts(res) : [];
  const close = (h: MemHost): void => {
    h.compacting = undefined;
  };
  const lines = res
    ? [
        ...res.versions.map((f) => t("mem.compact_file_line", { path: f.path, list: f.versions.map((v) => `v${v}`).join(", ") })),
        ...res.files.map((f) => t("mem.compact_file_whole", { path: f.path, count: f.versions })),
      ]
    : [];
  return html`<glk-modal open="${Boolean(c)}" title="${c ? t("mem.compact_title", { name: c.store }) : ""}" onglk-close=${close}>
    <p>${s ? retentionText(s.retention) : ""}</p>
    ${!res
      ? html`<p class="ah-muted">${t("mem.compact_looking")}</p>`
      : parts.length === 0
        ? html`<glk-status tone="success" size="sm">${t("mem.compact_nothing")}</glk-status>`
        : html`<glk-status tone="warning" size="sm">${t("mem.compact_would", { list: parts.join(", ") })}</glk-status>
            <ul class="e-mem-compact">
              ${lines.slice(0, COMPACT_SHOWN).map((l) => html`<li class="e-mono">${l}</li>`)}
              ${lines.length > COMPACT_SHOWN || res.truncated ? html`<li class="ah-muted">${t("mem.compact_more")}</li>` : ""}
            </ul>`}
    <p class="e-hint">${t("mem.compact_hint")}</p>
    <div slot="actions">
      <button class="glass-modal__action" type="button" onclick=${close}>${t("common.cancel")}</button>
      <button class="glass-modal__action glass-modal__action--danger" type="button" disabled="${host.saving || parts.length === 0}" onclick=${(h: MemHost) => void h.compactStep()}>
        ${t("mem.compact_do")}
      </button>
    </div>
  </glk-modal>`;
}

/** Opens the thinning with a dry run: nothing goes before it was shown */
async function openCompact(host: MemHost, store: string): Promise<void> {
  host.compacting = { store };
  try {
    const result = await api.memoryCompact(store, true);
    if (host.compacting?.store === store) host.compacting = { store, result };
  } catch (err) {
    host.compacting = undefined;
    toast(message(err), "error");
  }
}

/** Another version came in while editing: what the edit changes against it, and the two ways on */
function staleNote(ed: Edit) {
  const cur = ed.current;
  if (!cur) return "";
  return html`<glk-status tone="warning"
      ><b>${cur.text === null ? t("mem.stale_gone_title") : t("mem.stale_title", { current: cur.version })}</b> ${cur.text === null
        ? t("mem.stale_gone")
        : t("mem.stale_text", { base: ed.version ?? 0, current: cur.version })}</glk-status
    >
    ${cur.text === null ? "" : html`${diffBlock(cur.text, ed.text)}<span class="e-hint">${t("mem.stale_legend", { current: cur.version })}</span>`}
    <div class="ah-rowflex">
      ${cur.text === null
        ? ""
        : html`<glk-button
            variant="tertiary"
            size="sm auto"
            onclick=${(h: MemHost) => {
              if (h.edit?.current) h.edit = { ...h.edit, text: h.edit.current.text ?? "", version: h.edit.current.version, current: undefined };
            }}
            >${t("mem.reload")}</glk-button
          >`}
      <glk-button
        variant="secondary"
        size="sm auto"
        onclick=${(h: MemHost) => {
          const c = h.edit?.current;
          // Kept text, saved on the version that is there now (or as a new file when it is gone)
          if (h.edit && c) h.edit = { ...h.edit, ...(c.text === null ? { version: undefined } : { version: c.version }), current: undefined };
        }}
        >${cur.text === null ? t("mem.rebase_new") : t("mem.rebase", { current: cur.version })}</glk-button
      >
    </div>`;
}

function editSheet(host: MemHost) {
  const ed = host.edit;
  const bad = Boolean(ed?.fresh) && (ed?.path ?? "") !== "" && !validMemoryPath(ed?.path ?? "");
  // A new file at a path in use would only meet "name the version you change": the sheet says it before
  const inUse = Boolean(ed?.fresh) && !bad && (host.files[host.store] ?? []).some((f) => f.path === ed?.path);
  return html`<glk-sheet
    placement="end"
    dismissible
    title="${ed?.fresh ? t("mem.new_file") : t("mem.edit")}"
    open="${Boolean(ed)}"
    onglk-close=${(h: MemHost) => {
      h.edit = undefined;
    }}
  >
    <span slot="subtitle">${ed ? `${host.store}${ed.fresh ? "" : ` / ${ed.path} · v${ed.version ?? ""}`}` : ""}</span>
    ${ed
      ? html`<div class="e-stack">
          ${ed.fresh
            ? html`<glk-input
                label="${t("mem.path")}"
                placeholder="${t("mem.path_ph")}"
                value="${ed.path}"
                hint="${bad ? t("mem.path_rule") : inUse ? t("mem.path_taken") : t("mem.path_hint")}"
                error="${bad || inUse}"
                onglk-input=${(h: MemHost, e: Event) => {
                  if (h.edit) h.edit = { ...h.edit, path: valueOf(e).trim() };
                }}
              ></glk-input>`
            : ""}
          <glk-textarea
            label="${t("mem.content")}"
            rows="18"
            value="${ed.text}"
            onglk-input=${(h: MemHost, e: Event) => {
              if (h.edit) h.edit = { ...h.edit, text: valueOf(e) };
            }}
          ></glk-textarea>
          ${ed.current ? staleNote(ed) : html`<glk-status tone="info" size="sm">${ed.fresh ? t("mem.new_hint") : t("mem.edit_hint", { version: ed.version ?? 0 })}</glk-status>`}
        </div>`
      : ""}
    <glk-button
      slot="actions"
      variant="tertiary"
      onclick=${(h: MemHost) => {
        h.edit = undefined;
      }}
      >${t("common.cancel")}</glk-button
    >
    <glk-button slot="actions" variant="primary" disabled="${!ed || Boolean(ed.current) || (ed.fresh && (!ed.path || bad || inUse)) || host.saving}" onclick=${(h: MemHost) => h.save()}
      >${icon.save()} ${t("mem.save")}</glk-button
    >
  </glk-sheet>`;
}

/** UTF-8 text of an answer, or undefined for a binary file */
function textOf(res: { encoding?: "utf8" | "base64"; content?: string }): string | undefined {
  return res.encoding === "utf8" ? (res.content ?? "") : undefined;
}

export const BlocksMemory = define<MemHost>({
  tag: "ah-blocks-memory",
  paged: { value: false, observe: pageFocus },
  locale: "",
  loadError: "",
  expanded: { value: {} as Record<string, boolean> },
  stores: {
    value: [] as MemoryStoreRow[],
    connect: (host) => {
      void loadStores(host as MemHost);
    },
  },
  files: { value: {} as Record<string, MemoryFileRow[]> },
  conflicts: { value: {} as Record<string, MemoryConflictRow[]> },
  store: "",
  path: "",
  version: 0,
  shown: undefined,
  history: { value: [] as MemoryVersionRow[] },
  conflict: undefined,
  storeOpen: false,
  storeMode: { value: "new" as "new" | "edit" },
  groups: { value: [] as GroupRow[] },
  listGroup: "",
  storeGroup: "",
  storeName: "",
  storeText: "",
  storeLimited: false,
  storeAccess: { value: [] as Array<{ agent: string; access: "read" | "write" }> },
  storeOwnRetention: false,
  storeKeep: "",
  storeDays: "",
  agentNames: { value: [] as string[] },
  edit: undefined,
  saving: false,
  deleting: undefined,
  reverting: undefined,
  redacting: undefined,
  compacting: undefined,
  loadStore: (host) => async (name: string) => {
    const [files, conflicts] = await Promise.all([api.memoryFiles(name), api.memoryConflicts(name, true).catch(() => ({ conflicts: [] }))]);
    host.files = { ...host.files, [name]: files.files };
    host.conflicts = { ...host.conflicts, [name]: conflicts.conflicts };
  },
  moveTo: (host) => async (group: string) => {
    const name = host.store;
    if (!name) return;
    try {
      await api.moveToGroup(group, "memory_store", name);
      toast(t("groups.moved", { name, group: host.groups.find((g) => g.id === group)?.name ?? group }), "success");
    } catch (err) {
      toast(message(err), "error");
    }
    await loadStores(host);
  },
  pickStore: (host) => async (name: string) => {
    nextLoad(host);
    host.store = name;
    host.path = "";
    host.shown = undefined;
    host.conflict = undefined;
    host.history = [];
    host.expanded = { ...host.expanded, [name]: true };
    try {
      await host.loadStore(name);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  open: (host) => async (store: string, path: string, version?: number) => {
    const n = nextLoad(host);
    // Another file (or store) clears what was shown, so nothing of the old one stands under the new name
    if (host.store !== store || host.path !== path) {
      host.shown = undefined;
      host.history = [];
    }
    host.store = store;
    host.path = path;
    host.conflict = undefined;
    host.version = version ?? 0;
    try {
      const [res, hist] = await Promise.all([api.memoryRead(store, path, version), api.memoryHistory(store, path)]);
      if (!newest(host, n)) return;
      const text = textOf(res);
      host.shown = { file: res.file, ...(text !== undefined ? { text } : { binary: true }) };
      host.history = hist.versions;
    } catch (err) {
      if (newest(host, n)) toast(message(err), "error");
    }
  },
  openConflict: (host) => async (store: string, id: string) => {
    const n = nextLoad(host);
    try {
      const res = await api.memoryConflict(store, id);
      const run = res.deleted ? null : (textOf(res) ?? null);
      const runBinary = !res.deleted && textOf(res) === undefined;
      let current: string | null = null;
      let currentVersion: number | undefined;
      let currentSize: number | undefined;
      let currentBinary = false;
      try {
        const cur = await api.memoryRead(store, res.conflict.path);
        currentVersion = cur.file.version;
        currentSize = cur.file.size;
        const text = textOf(cur);
        currentBinary = text === undefined;
        current = text ?? null;
      } catch {
        current = null;
      }
      if (!newest(host, n)) return;
      host.store = store;
      host.path = "";
      host.shown = undefined;
      host.history = [];
      host.conflict = {
        row: res.conflict,
        text: run,
        current: currentBinary ? null : current,
        ...(currentVersion !== undefined ? { currentVersion } : {}),
        ...(currentSize !== undefined ? { currentSize } : {}),
        binary: runBinary || currentBinary,
      };
    } catch (err) {
      if (newest(host, n)) toast(message(err), "error");
    }
  },
  saveStore: (host) => async () => {
    if (host.saving) return;
    host.saving = true;
    const name = host.storeName;
    const before = host.storeMode === "edit" ? host.stores.find((s) => s.name === name) : undefined;
    // The access list and the retention go along only where they change: a client token may still describe the store
    const access = sortedAccess(host.storeLimited ? Object.fromEntries(host.storeAccess.map((a) => [a.agent, a.access])) : null);
    const keep = bounded(host.storeKeep, KEEP_MAX);
    const days = bounded(host.storeDays, DAYS_MAX);
    const retention = host.storeOwnRetention && keep !== null && days !== null ? { keep, days } : null;
    const ownBefore = before && !before.retention_default ? { keep: before.retention.keep, days: before.retention.days } : null;
    try {
      const res = await api.defineStore(name, {
        description: host.storeText.trim(),
        ...(host.storeMode === "new" && host.groups.length > 1 ? { group: host.storeGroup || host.groups[0]?.id } : {}),
        ...(JSON.stringify(access) === JSON.stringify(sortedAccess(before?.access)) ? {} : { access }),
        ...(JSON.stringify(retention) === JSON.stringify(ownBefore) ? {} : { retention }),
      });
      host.storeOpen = false;
      // Agents the new list cuts: their runs get no more than it lets them, from their next step on (one toast: a
      // second would replace the first)
      const narrowed = (res.narrowed ?? []).map((b) => t(b.narrowed_to === "none" ? "mem.narrowed_none" : "mem.narrowed_read", { agent: b.agent }));
      if (narrowed.length > 0) toast(t("mem.narrowed_toast", { name, list: narrowed.join(", ") }), "warning");
      else toast(res.created ? t("mem.store_created", { name }) : t("mem.store_saved", { name }), "success");
      // The store opens on its own, nothing of another store's file stays in view
      nextLoad(host);
      host.store = name;
      host.path = "";
      host.shown = undefined;
      host.conflict = undefined;
      host.history = [];
      await loadStores(host);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  save: (host) => async () => {
    const ed = host.edit;
    if (!ed || host.saving) return;
    host.saving = true;
    const store = host.store;
    const seen = openNow(host);
    try {
      const res = await api.memoryWrite(store, ed.path, ed.text, ed.fresh ? undefined : ed.version);
      host.edit = undefined;
      toast(res.changed ? t("mem.saved", { path: res.file.path, version: res.file.version }) : t("mem.unchanged"), "success");
      await host.loadStore(store);
      if (newest(host, seen)) await host.open(store, res.file.path);
    } catch (err) {
      toast(message(err), "error");
      // Another version came in between: the sheet keeps the text and shows that version beside it; the file
      // behind shows it too
      if (!ed.fresh && err instanceof ApiError && err.status === 409) {
        let current: Edit["current"] = { version: 0, text: null };
        try {
          const cur = await api.memoryRead(store, ed.path);
          current = { version: cur.file.version, text: textOf(cur) ?? null };
        } catch {
          // gone in the meantime
        }
        if (host.edit === ed) host.edit = { ...ed, current };
        await host.loadStore(store).catch(() => undefined);
        if (current.text !== null && newest(host, seen)) void host.open(store, ed.path);
      }
    } finally {
      host.saving = false;
    }
  },
  resolve: (host) => async (take: boolean) => {
    const c = host.conflict;
    if (!c || host.saving) return;
    host.saving = true;
    const seen = openNow(host);
    try {
      await api.memoryResolve(c.row.store, c.row.id, take);
      toast(take ? t("mem.taken", { path: c.row.path }) : t("mem.discarded", { path: c.row.path }), "success");
      if (host.conflict === c) host.conflict = undefined;
      await host.loadStore(c.row.store);
      // A deletion taken over leaves no file to show: the store shows
      if (take && !c.row.deleted && newest(host, seen)) await host.open(c.row.store, c.row.path);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  revert: (host) => async () => {
    const r = host.reverting;
    if (!r || host.saving) return;
    host.saving = true;
    const seen = openNow(host);
    try {
      const res = await api.memoryRevert(r.store, r.path, r.version, r.expected);
      host.reverting = undefined;
      toast(
        res.changed ? t("mem.reverted", { path: res.file.path, version: r.version, now: res.file.version }) : t("mem.revert_unchanged", { path: res.file.path, version: r.version }),
        "success",
      );
      await host.loadStore(r.store);
      if (newest(host, seen)) await host.open(r.store, res.file.path);
    } catch (err) {
      host.reverting = undefined;
      toast(message(err), "error");
      // Another version came in between: the versions show it
      if (err instanceof ApiError && err.status === 409) {
        await host.loadStore(r.store).catch(() => undefined);
        if (newest(host, seen)) await host.open(r.store, r.path, r.version);
      }
    } finally {
      host.saving = false;
    }
  },
  redactStep: (host) => async () => {
    const r = host.redacting;
    if (!r || host.saving || !r.reason.trim()) return;
    const also = alsoLines(r.also);
    if (!alsoValid(also)) return;
    host.saving = true;
    const seen = openNow(host);
    const reason = r.reason.trim();
    try {
      if (!r.token) {
        // First step: what the redaction touches, and the token for exactly this reason and these strings
        const res = await api.memoryRedactPreview(r.store, r.path, r.version, reason, also);
        if (host.redacting !== r) return;
        if (res.done) {
          host.redacting = undefined;
          toast(t("mem.redacted_already", { version: r.version }), "success");
          if (newest(host, seen)) await host.open(r.store, r.path, r.version);
          return;
        }
        host.redacting = { ...r, preview: res.preview, token: res.confirm_token };
        return;
      }
      const res = await api.memoryRedact(r.store, r.path, r.version, reason, r.token, also);
      host.redacting = undefined;
      const pending = res.pending_runs ?? 0;
      toast(
        res.already
          ? t("mem.redacted_already", { version: r.version })
          : pending > 0
            ? t("mem.redacted_pending", { path: r.path, version: r.version, count: pending })
            : t("mem.redacted_toast", { path: r.path, version: r.version }),
        "success",
      );
      await loadStores(host);
      if (newest(host, seen)) await host.open(r.store, r.path, r.version);
    } catch (err) {
      toast(message(err), "error");
      // A token that no longer holds (the version changed meanwhile): look again
      if (host.redacting === r) host.redacting = { store: r.store, path: r.path, version: r.version, reason: r.reason, also: r.also };
    } finally {
      host.saving = false;
    }
  },
  compactStep: (host) => async () => {
    const c = host.compacting;
    if (!c?.result || host.saving) return;
    host.saving = true;
    try {
      const res = await api.memoryCompact(c.store, false);
      host.compacting = undefined;
      const parts = compactParts(res);
      toast(parts.length > 0 ? t("mem.compacted_toast", { name: c.store, list: parts.join(", ") }) : t("mem.compact_nothing"), "success");
      await loadStores(host);
      if (host.store === c.store && host.path) await host.open(c.store, host.path, host.version || undefined);
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.saving = false;
    }
  },
  removeFile: (host) => async () => {
    const d = host.deleting;
    if (!d) return;
    host.deleting = undefined;
    try {
      await api.memoryDelete(d.store, d.path, d.version);
      toast(t("mem.deleted_toast", { path: d.path }), "success");
      // Another file opened meanwhile stays in view
      if (host.store === d.store && host.path === d.path) {
        nextLoad(host);
        host.path = "";
        host.shown = undefined;
        host.history = [];
      }
      await host.loadStore(d.store);
    } catch (err) {
      toast(message(err), "error");
    }
  },
  render: (host) => html`<div class="${host.stores.length === 0 ? "e-panes e-panes--two" : "e-panes"}" data-locale="${host.locale}" data-page="${phonePage(host, host.stores.length)}">
    ${pane(
      html`<h2 class="e-pane-title">${t("mem.stores")}</h2>
        <span class="e-grow"></span>
        ${tip(t("mem.new_store"), html`<glk-button slot="trigger" aria-label="${t("mem.new_store")}" variant="tertiary" size="sm icon" onclick=${(h: MemHost) => openStore(h)}>${icon.plus()}</glk-button>`)}`,
      host.stores.length === 0
        ? html`<p class="ah-muted e-pad">${t("mem.none")}</p>`
        : html`${groupChips<MemHost>(host.groups, host.stores, host.listGroup, (h, g) => {
            h.listGroup = g;
          })}${tree(host)}`,
      { list: true, label: t("mem.stores") },
    )}
    ${main(host)} ${aside(host)} ${storeSheet(host)} ${editSheet(host)} ${revertModal(host)} ${redactModal(host)} ${compactModal(host)}
    <glk-modal
      open="${Boolean(host.deleting)}"
      title="${t("mem.delete_title", { path: host.deleting ? `${host.deleting.store}/${host.deleting.path}` : "" })}"
      onglk-close=${(h: MemHost) => {
        h.deleting = undefined;
      }}
    >
      <p>${t("mem.delete_text")}</p>
      <div slot="actions">
        <button
          class="glass-modal__action"
          type="button"
          onclick=${(h: MemHost) => {
            h.deleting = undefined;
          }}
        >
          ${t("common.cancel")}
        </button>
        <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${(h: MemHost) => void h.removeFile()}>${t("mem.delete")}</button>
      </div>
    </glk-modal>
  </div>`,
});
