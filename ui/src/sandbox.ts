// The sandbox of an agent in its overview: its settings,
// whether it runs and when it was last used, its files in a sheet (a tree and
// the file in glk-code, as the skills view shows a bundle), stop and delete.
// Only what sandboxes.list, sandboxes.files, sandboxes.stop and
// sandboxes.delete give.
//
// An agent has one sandbox per network (agent-<name> without one,
// agent-<name>--net with the public one, agent-<name>--egress
// with the allowlist): the card shows the one its policy uses
// now, and the others in a line each below it. With the allowlist it names
// the variables the sandbox gets from the bound vaults: their names only,
// never a value or a placeholder. The files load a folder at a time as it
// opens, so the run folders four levels down show their files too.
//
// With several runners the card names the runner the sandbox
// lives on, or where the agent lets it run; a sandbox whose runner is gone
// (deleted, unreachable for long, or one the agent no longer allows) says so,
// and "Start anew" resets it with sandboxes.reset in two steps.

import { define, html } from "hybrids";
import { api, type AgentSpec, type SandboxEntry, type SandboxInfo, type SandboxList, type StrandedSandbox } from "./api.js";
import { dateTime, num, t } from "./i18n/index.js";
import { icon } from "./icons.js";
import { toast } from "./toast.js";
import { fileSize } from "./files.js";
import { envNamesOf, sandboxVariables } from "./egress-words.js";
import { runnerBadge } from "./runners.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const HOME = "/home/agent";

interface Listing {
  entries: SandboxEntry[];
  truncated: boolean;
}

interface SandboxHost extends HTMLElement {
  locale: string;
  agent: string;
  settings: AgentSpec["sandbox"];
  /** The agent's network now: which of its sandboxes the card shows */
  network: string;
  /** The agent has a sandbox tool */
  uses: boolean;
  /** The vaults the agent binds, and the variables a sandbox gets from them (null while unknown) */
  vaults: string[];
  variables: string[] | null;
  list: SandboxList | null;
  busy: boolean;
  deleting: { id: string; token: string } | null;
  /** A reset asked for: the sandbox, its token, and whether its runner still answers */
  resetting: { id: string; token: string; runner: string; reachable: boolean } | null;
  /** Stopping while something runs there asks first */
  stopping: boolean;
  /** The sandbox whose files the sheet shows */
  filesOf: string;
  filesOpen: boolean;
  filesBusy: boolean;
  filesError: string;
  /** A folder's listing by its path, as it opened */
  dirs: Record<string, Listing>;
  file: { path: string; size: number; text?: string; binary?: boolean; truncated?: boolean; loading?: boolean } | null;
  load(): Promise<void>;
  loadVariables(): Promise<void>;
  openFiles(): Promise<void>;
  loadDir(dir: string): Promise<boolean>;
  readFile(path: string): Promise<void>;
  stop(confirmed?: boolean): Promise<void>;
  askDelete(id: string): Promise<void>;
  confirmDelete(): Promise<void>;
  askReset(id: string): Promise<void>;
  confirmReset(): Promise<void>;
}

/** The newest request of each kind per card: an older answer that comes late changes nothing */
const requests = new WeakMap<SandboxHost, Record<string, number>>();
function ask(host: SandboxHost, kind: string): () => boolean {
  const all = requests.get(host) ?? {};
  const mine = (all[kind] ?? 0) + 1;
  all[kind] = mine;
  requests.set(host, all);
  return () => (requests.get(host)?.[kind] ?? 0) === mine;
}

/** A size like 1g as people read it */
function sizeText(raw: string | undefined): string {
  const m = /^(\d+(?:\.\d+)?)([kmg])$/i.exec((raw ?? "1g").trim());
  if (!m) return raw ?? "";
  return `${num(Number(m[1]))} ${{ k: "KB", m: "MB", g: "GB" }[m[2]!.toLowerCase() as "k" | "m" | "g"]}`;
}

/** Bytes as MB or GB */
function bytesText(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${num(Math.round((bytes / 1024 ** 3) * 10) / 10)} GB` : `${num(Math.round(bytes / 1024 ** 2))} MB`;
}

function parseSize(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)([kmg])$/i.exec(raw.trim());
  return m ? Number(m[1]) * { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase() as "k" | "m" | "g"] : 0;
}

/** 10m, 2h, 45s as minutes and hours; 0 never stops (the engine skips it) */
function idleText(raw: string | undefined): string {
  const m = /^(\d+)([smh])$/.exec((raw ?? "10m").trim());
  if (!m) return raw ?? "";
  const n = Number(m[1]);
  if (n === 0) return t("sb.idle_never");
  const span = m[2] === "h" ? t("sb.hours", { count: n }) : m[2] === "m" ? t("sb.minutes", { count: n }) : t("sb.seconds", { count: n });
  return t("sb.idle_after", { span });
}

/** The size the sandbox gets: as it runs, else the agent's settings within the server's caps */
function sizeOf(host: SandboxHost, box: SandboxInfo | undefined): string {
  if (box) return t("form.sub_sandbox", { cpus: num(box.cpus), memory: bytesText(box.memory_bytes) });
  const sb = host.settings ?? {};
  const caps = host.list?.caps;
  const cpus = Math.min(sb.cpus ?? 1, caps?.max_cpus ?? Infinity);
  const memory = sb.memory ?? "1g";
  const capped = caps && parseSize(memory) > caps.max_memory_bytes ? bytesText(caps.max_memory_bytes) : sizeText(memory);
  return t("form.sub_sandbox", { cpus: num(cpus), memory: capped });
}

function treeItems(host: SandboxHost, dir: string, selected: string): unknown {
  const listing = host.dirs[dir];
  if (!listing) return "";
  const items = listing.entries.map((e) => {
    const path = `${dir}/${e.path}`;
    if (e.type === "dir") {
      const inner = host.dirs[path];
      // Three fixed forms, each a template of its own: has-children has a getter only, so it is a static attribute,
      // and the opened form begins expanded (it comes in right after the folder was opened)
      if (!inner) return html`<glk-tree-item label="${e.path}" value="${`dir:${path}`}" has-children>${icon.blocks("icon")}</glk-tree-item>`;
      if (inner.entries.length === 0) return html`<glk-tree-item label="${e.path}" value="${`dir:${path}`}">${icon.blocks("icon")}</glk-tree-item>`;
      return html`<glk-tree-item label="${e.path}" value="${`dir:${path}`}" expanded>${icon.blocks("icon")}${treeItems(host, path, selected)}</glk-tree-item>`;
    }
    return html`<glk-tree-item label="${e.path}" value="${path}" selected="${path === selected}"
      >${icon.file("icon")}<span slot="trailing" class="e-hint">${fileSize(e.size)}</span></glk-tree-item
    >`;
  });
  return listing.truncated ? [...items, html`<glk-tree-item label="${t("sb.files_truncated")}" value="${`more:${dir}`}" disabled></glk-tree-item>`] : items;
}

function filesSheet(host: SandboxHost) {
  const f = host.file;
  const root = host.dirs[HOME];
  return html`<glk-sheet close-label="${t("common.close")}"
    placement="end"
    dismissible
    title="${t("sb.files_title")}"
    open="${host.filesOpen}"
    onglk-close=${(h: SandboxHost) => {
      h.filesOpen = false;
      // Opening the sheet may have started the sandbox: the card says how it is now
      void h.load();
    }}
  >
    <span slot="subtitle">${host.filesOf} · ${HOME}</span>
    <div class="e-stack">
      ${host.filesError
        ? html`<glk-status tone="error" size="sm">${host.filesError}</glk-status>`
        : !root
          ? html`<p class="ah-muted">${host.filesBusy ? t("sb.files_loading") : ""}</p>`
          : root.entries.length === 0
            ? html`<p class="ah-muted">${t("sb.files_empty")}</p>`
            : html`<glk-tree
                label="${t("sb.files_title")}"
                onglk-tree-select=${(h: SandboxHost, e: CustomEvent<{ value: string }>) => {
                  const v = e.detail.value;
                  if (!v.startsWith("dir:") && !v.startsWith("more:")) void h.readFile(v);
                }}
                onglk-tree-load=${(h: SandboxHost, e: CustomEvent<{ item: HTMLElement & { value: string; loadError: string } }>) => {
                  const item = e.detail.item;
                  if (!item.value.startsWith("dir:")) return;
                  void h.loadDir(item.value.slice(4)).then((ok) => {
                    if (!ok) item.loadError = t("sb.files_failed");
                  });
                }}
                >${treeItems(host, HOME, f?.path ?? "")}</glk-tree
              >`}
      ${f?.loading
        ? html`<p class="ah-muted">${t("sb.files_loading")}</p>`
        : f?.text !== undefined
          ? html`<glk-code caption="${f.path}" copy wrap max-height="480px" text="${f.text}"></glk-code>${f.truncated ? html`<span class="e-hint">${t("sb.file_truncated", { size: fileSize(f.size) })}</span>` : ""}`
          : f?.binary
            ? html`<glk-status tone="info" size="sm">${t("blocks.binary", { size: fileSize(f.size) })}</glk-status>`
            : root && root.entries.length > 0
              ? html`<p class="ah-muted">${t("sb.pick_file")}</p>`
              : ""}
    </div>
  </glk-sheet>`;
}

/** Whether the sandboxes can run here, or why not: while the image is built, that */
function availability(list: SandboxList | null) {
  if (!list) return "";
  const h = list.health;
  if (h && h.docker === "ok" && (h.image === "building" || h.image === "missing")) return html`<glk-status tone="info" size="sm">${t("sb.building")}</glk-status>`;
  if (!list.available) {
    const why = list.reason || h?.detail || (h?.docker === "unreachable" ? t("sb.docker_unreachable") : h?.image === "failed" ? t("sb.image_failed") : "-");
    return html`<glk-status tone="warning" size="sm">${t("sb.unavailable", { reason: why })}</glk-status>`;
  }
  return "";
}

/** The id of the agent's sandbox for the network its policy has now */
function primaryId(host: SandboxHost): string {
  if (host.network === "public") return `agent-${host.agent}--net`;
  return host.network === "allowlist" ? `agent-${host.agent}--egress` : `agent-${host.agent}`;
}

/** Another sandbox of the agent, by its network */
function otherLine(network: SandboxInfo["network"]): string {
  return t(network === "public" ? "sb.other_public" : network === "allowlist" ? "sb.other_allowlist" : "sb.other_none");
}

/** The variables a sandbox gets, by name: only with the allowlist, and never their values or placeholders */
function variablesRow(host: SandboxHost) {
  if (host.vaults.length === 0 || host.variables === null) return "";
  const value =
    host.network !== "allowlist"
      ? html`<span class="ah-muted">${t("sb.variables_off")}</span>`
      : host.variables.length === 0
        ? t("sb.variables_none")
        : html`<span class="e-mono e-mono--wrap">${host.variables.join(", ")}</span><span class="e-cell-sub">${t("sb.variables_sub")}</span>`;
  return html`<dt>${t("sb.variables")}</dt><dd>${value}</dd>`;
}

/** The agent's sandbox the card is about: for its network now */
function primaryOf(host: SandboxHost): SandboxInfo | undefined {
  return host.list?.sandboxes.find((s) => s.scope === "agent" && s.id === primaryId(host));
}

/** The agent's sandboxes whose runner is gone */
function strandedOf(host: SandboxHost): StrandedSandbox[] {
  return (host.list?.stranded ?? []).filter((s) => s.agent === host.agent && s.scope === "agent");
}

/** Where the agent lets its sandbox run, in words: its runners and what a runner must have */
function placementText(sb: NonNullable<AgentSpec["sandbox"]>): string {
  const req = sb.requires ?? {};
  const needs = [req.location ? t("sb.where_location", { location: req.location }) : "", req.node ? t("sb.where_node", { node: req.node }) : "", req.arch ?? "", ...(req.labels ?? [])].filter(Boolean);
  const runners = sb.runners?.length ? sb.runners.join(", ") : t("sb.where_any");
  return needs.length > 0 ? `${runners} · ${needs.join(" · ")}` : runners;
}

/** The runner row of the card: where the sandbox lives, or where it may go while there is none */
function runnerRow(host: SandboxHost, box: SandboxInfo | undefined, gone: StrandedSandbox | undefined) {
  const list = host.list;
  const sb = host.settings ?? {};
  const runners = list?.runners ?? [];
  const on = gone?.runner ?? box?.runner;
  // One runner and an agent that says nothing: nothing to tell
  if (runners.length <= 1 && sb.runners === undefined && sb.requires === undefined && (!on || on === "default")) return "";
  const r = on ? runners.find((x) => x.name === on) : undefined;
  const value = on
    ? html`<span class="ah-rowflex ah-wrap"><span class="e-mono">${on}</span>${r ? runnerBadge(r, true) : gone ? html`<glk-badge size="sm" variant="error">${t("sb.runner_gone")}</glk-badge>` : ""}</span>
        ${sb.runners || sb.requires ? html`<span class="e-cell-sub">${t("sb.where_allowed", { where: placementText(sb) })}</span>` : ""}`
    : placementText(sb);
  return html`<dt>${t("sb.runner")}</dt><dd>${value}</dd>`;
}

/** Why a sandbox's runner is gone, in words */
function strandedText(s: StrandedSandbox): string {
  return t(s.why === "deleted" ? "sb.stranded_deleted" : s.why === "not_allowed" ? "sb.stranded_not_allowed" : "sb.stranded_unreachable", { id: s.id, runner: s.runner });
}

export default define<SandboxHost>({
  tag: "ah-agent-sandbox",
  locale: "",
  agent: {
    value: "",
    observe: (host, value, last) => {
      if (value && value !== last) {
        host.list = null;
        host.file = null;
        host.filesOpen = false;
        host.dirs = {};
        void host.load();
      }
    },
  },
  settings: { value: undefined },
  network: "none",
  uses: false,
  vaults: {
    value: [] as string[],
    // A new version of the agent brings a new list: the names are loaded again only when it differs
    observe: (host, value, last) => {
      if (value.join("\n") !== (last ?? []).join("\n") || host.variables === null) void host.loadVariables();
    },
  },
  variables: { value: null as string[] | null },
  list: { value: null },
  busy: false,
  deleting: { value: null },
  resetting: { value: null },
  stopping: false,
  filesOf: "",
  filesOpen: false,
  filesBusy: false,
  filesError: "",
  dirs: { value: {} },
  file: { value: null },
  load: (host) => async () => {
    const name = host.agent;
    const current = ask(host, "list");
    try {
      const list = await api.sandboxes(name);
      if (host.agent === name && current()) host.list = list;
    } catch (err) {
      if (host.agent === name && current()) host.list = { available: false, reason: message(err), mode: "", sandboxes: [] };
    }
  },
  loadVariables: (host) => async () => {
    const bound = host.vaults;
    const current = ask(host, "variables");
    if (bound.length === 0) {
      host.variables = [];
      return;
    }
    try {
      const { credentials } = await api.credentials();
      if (current()) host.variables = sandboxVariables(bound, envNamesOf(credentials));
    } catch {
      // Without the vault (no master key, no right) the card names none
      if (current()) host.variables = null;
    }
  },
  openFiles: (host) => async () => {
    const box = primaryOf(host);
    if (!box) return;
    const current = ask(host, "files");
    // A fresh look each time: nothing of an earlier opening shows while this one loads
    host.filesOf = box.id;
    host.dirs = {};
    host.file = null;
    host.filesError = "";
    host.filesBusy = true;
    host.filesOpen = true;
    try {
      const res = await api.sandboxFiles(box.id, HOME, 1);
      if (!current()) return;
      host.dirs = { [HOME]: { entries: res.entries, truncated: res.truncated } };
    } catch (err) {
      if (current()) host.filesError = message(err);
    } finally {
      if (current()) host.filesBusy = false;
    }
    // Listing started a stopped sandbox: the card shows it running
    void host.load();
  },
  loadDir: (host) => async (dir: string) => {
    const id = host.filesOf;
    try {
      const res = await api.sandboxFiles(id, dir, 1);
      if (host.filesOf !== id) return true;
      host.dirs = { ...host.dirs, [dir]: { entries: res.entries, truncated: res.truncated } };
      return true;
    } catch {
      return false;
    }
  },
  readFile: (host) => async (path: string) => {
    const id = host.filesOf;
    if (!id) return;
    const current = ask(host, "read");
    host.file = { path, size: 0, loading: true };
    try {
      const res = await api.sandboxRead(id, path);
      if (!current() || host.filesOf !== id) return;
      host.file = res.encoding === "utf8" ? { path, size: res.size, text: res.content, truncated: res.truncated } : { path, size: res.size, binary: true };
    } catch (err) {
      if (!current()) return;
      host.file = null;
      toast(message(err), "error");
    }
  },
  stop: (host) => async (confirmed = false) => {
    const box = primaryOf(host);
    if (!box || host.busy) return;
    // Commands running there end with it: say so first
    if (box.active > 0 && !confirmed) {
      host.stopping = true;
      return;
    }
    host.stopping = false;
    host.busy = true;
    try {
      await api.stopSandbox(box.id);
      toast(t("sb.stopped"), "success");
      await host.load();
    } catch (err) {
      toast(message(err), "error");
    } finally {
      host.busy = false;
    }
  },
  askDelete: (host) => async (id: string) => {
    try {
      const preview = await api.deleteSandbox(id);
      if (preview.confirm_token) host.deleting = { id, token: preview.confirm_token };
    } catch (err) {
      toast(message(err), "error");
    }
  },
  confirmDelete: (host) => async () => {
    const del = host.deleting;
    host.deleting = null;
    if (!del) return;
    try {
      await api.deleteSandbox(del.id, del.token);
      toast(t("sb.deleted"), "success");
      if (host.filesOf === del.id) host.filesOpen = false;
      await host.load();
    } catch (err) {
      toast(message(err), "error");
    }
  },
  askReset: (host) => async (id: string) => {
    try {
      const p = await api.resetSandbox(id);
      if (p.confirm_token) host.resetting = { id, token: p.confirm_token, runner: p.preview?.runner ?? "", reachable: Boolean(p.preview?.sandbox) };
    } catch (err) {
      toast(message(err), "error");
    }
  },
  confirmReset: (host) => async () => {
    const reset = host.resetting;
    host.resetting = null;
    if (!reset) return;
    try {
      const res = await api.resetSandbox(reset.id, reset.token);
      toast(t(res.removed ? "sb.reset_done" : "sb.reset_forgotten", { id: reset.id }), "success");
      if (host.filesOf === reset.id) host.filesOpen = false;
      await host.load();
    } catch (err) {
      toast(message(err), "error");
    }
  },
  render: (host) => {
    const sb = host.settings ?? {};
    const list = host.list;
    const box = primaryOf(host);
    const stranded = strandedOf(host);
    const gone = stranded.find((s) => s.id === primaryId(host));
    const silent = (list?.unanswered ?? []).filter((r) => r !== gone?.runner);
    const others = (list?.sandboxes ?? []).filter((s) => s.scope === "agent" && s.id !== primaryId(host));
    const runBoxes = list?.sandboxes.filter((s) => s.scope === "run") ?? [];
    const perRun = sb.scope === "run";
    const state = !list
      ? ""
      : perRun
        ? runBoxes.some((s) => s.state === "running")
          ? "running"
          : "per_run"
        : gone
          ? "stranded"
          : box
            ? box.state === "running"
              ? "running"
              : "stopped"
            : "none";
    const kvRow = (k: string, v: unknown) => html`<dt>${k}</dt><dd>${v}</dd>`;
    return html`<glk-card nested data-locale="${host.locale}">
        <div class="ah-rowflex ah-between">
          <strong>${t("agent.sandbox")}</strong>
          ${state ? html`<glk-badge variant="${state === "running" ? "success" : state === "stranded" ? "error" : ""}">${t(`sb.state_${state}` as "sb.state_running")}</glk-badge>` : ""}
        </div>
        <dl class="e-kv">
          ${kvRow(t("sb.image"), html`<span class="e-mono e-mono--wrap">${sb.image ?? box?.image ?? t("sb.image_default")}</span>`)}
          ${kvRow(t("sb.size"), sizeOf(host, box))}
          ${kvRow(t("sb.idle"), idleText(sb.idle_stop))}
          ${kvRow(t("sb.scope"), perRun ? t("form.sb_scope_run") : t("form.sb_scope_agent"))}
          ${box?.last_used_at ? kvRow(t("sb.last_used"), dateTime(box.last_used_at)) : ""}
          ${box && box.active > 0 ? kvRow(t("sb.active"), num(box.active)) : ""}
          ${runBoxes.length > 0 ? kvRow(t("sb.run_boxes"), num(runBoxes.length)) : ""}
          ${runnerRow(host, box, gone)} ${variablesRow(host)}
        </dl>
        ${!host.uses ? html`<glk-status tone="info" size="sm">${t("sb.no_tool")}</glk-status>` : ""} ${availability(list)}
        ${silent.length > 0 ? html`<glk-status tone="warning" size="sm">${t("sb.runner_silent", { list: silent.join(", ") })}</glk-status>` : ""}
        ${stranded.map(
          (s) => html`<glk-status tone="error" size="sm">${strandedText(s)}</glk-status>
            <div class="ah-rowflex ah-wrap">
              <glk-button variant="secondary" size="sm auto" aria-label="${t("sb.reset_box", { id: s.id })}" onclick=${(h: SandboxHost) => void h.askReset(s.id)}
                >${icon.refresh()} ${t("sb.reset")} …</glk-button
              >
            </div>`,
        )}
        ${box
          ? html`<div class="ah-rowflex ah-wrap ah-gap-top">
              <glk-button variant="secondary" size="sm auto" onclick=${(h: SandboxHost) => void h.openFiles()}>${icon.file()} ${t("sb.files")}</glk-button>
              ${box.state === "running"
                ? html`<glk-button variant="tertiary" size="sm auto" disabled="${host.busy}" onclick=${(h: SandboxHost) => void h.stop()}>${t("sb.stop")}</glk-button>`
                : ""}
              <glk-button variant="tertiary" size="sm auto" onclick=${(h: SandboxHost) => void h.askDelete(box.id)}>${icon.discard()} ${t("sb.delete")} …</glk-button>
            </div>`
          : ""}
        ${others.map(
          (o) => html`<div class="ah-rowflex ah-between ah-wrap ah-gap-top">
            <span class="e-cell-sub"
              >${otherLine(o.network)} · <span class="e-mono">${o.id}</span> ·
              ${t(o.state === "running" ? "sb.state_running" : "sb.state_stopped")}</span
            >
            <glk-button variant="tertiary" size="sm auto" aria-label="${t("sb.delete_box", { id: o.id })}" onclick=${(h: SandboxHost) => void h.askDelete(o.id)}
              >${icon.discard()} ${t("sb.delete")} …</glk-button
            >
          </div>`,
        )}
      </glk-card>
      ${box || host.filesOpen ? filesSheet(host) : ""}
      <glk-modal close-label="${t("common.close")}"
        open="${Boolean(host.deleting)}"
        title="${t("sb.delete_title")}"
        onglk-close=${(h: SandboxHost) => {
          h.deleting = null;
        }}
      >
        <p>${t("sb.delete_text")}</p>
        <div slot="actions">
          <button class="glass-modal__action" type="button" onclick=${(h: SandboxHost) => { h.deleting = null; }}>${t("common.cancel")}</button>
          <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${(h: SandboxHost) => void h.confirmDelete()}>${t("sb.delete")}</button>
        </div>
      </glk-modal>
      <glk-modal close-label="${t("common.close")}"
        open="${Boolean(host.resetting)}"
        title="${t("sb.reset_title")}"
        onglk-close=${(h: SandboxHost) => {
          h.resetting = null;
        }}
      >
        <p>${host.resetting?.reachable ? t("sb.reset_text", { runner: host.resetting.runner }) : t("sb.reset_text_gone", { runner: host.resetting?.runner ?? "" })}</p>
        <div slot="actions">
          <button class="glass-modal__action" type="button" onclick=${(h: SandboxHost) => { h.resetting = null; }}>${t("common.cancel")}</button>
          <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${(h: SandboxHost) => void h.confirmReset()}>${t("sb.reset")}</button>
        </div>
      </glk-modal>
      <glk-modal close-label="${t("common.close")}"
        open="${host.stopping}"
        title="${t("sb.stop_title")}"
        onglk-close=${(h: SandboxHost) => {
          h.stopping = false;
        }}
      >
        <p>${t("sb.stop_text", { count: box?.active ?? 0 })}</p>
        <div slot="actions">
          <button class="glass-modal__action" type="button" onclick=${(h: SandboxHost) => { h.stopping = false; }}>${t("common.cancel")}</button>
          <button class="glass-modal__action glass-modal__action--danger" type="button" onclick=${(h: SandboxHost) => void h.stop(true)}>${t("sb.stop")}</button>
        </div>
      </glk-modal>`;
  },
});
