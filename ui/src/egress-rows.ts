// A sandbox's accesses through the egress proxy as the run sheet shows them:
// the row's title, its line and its facts in the UI's language, from the row's
// arguments (run-log egressArgs, since 0.7.3). A row from before has only the
// run log's German line: it shows that. Never a value or a placeholder: the
// arguments hold none, only the names of variables. Why a value stayed out and
// what failed come as codes since 0.7.4; a code this UI does not know shows the
// run log's German words.

import { html } from "hybrids";
import { known, num, t, type MessageKey } from "./i18n/index.js";
import { fileSize } from "./files.js";
import type { EventRow } from "./api.js";

/** The fields of an access, as the row's arguments hold them */
export interface EgressArgs {
  kind?: "tunnel" | "https" | "http" | "summary" | "shadowed";
  host?: string;
  port?: number;
  method?: string;
  path?: string;
  status?: number;
  bytes_out?: number;
  bytes_in?: number;
  duration_ms?: number;
  substituted?: string[];
  blocked?: string;
  kept?: string[];
  unavailable?: Array<{ secret_name: string; reason: string; code?: string }>;
  error?: string;
  error_code?: string;
  error_params?: Record<string, string | number>;
  dropped?: number;
  dropped_blocked?: number;
  secret_name?: string;
  vault?: string;
  shadowed?: string[];
}

export const EGRESS_TOOL = "sandbox.egress";

const BLOCKS = ["not_allowed", "ip_literal", "port", "protocol", "internal_address", "host_mismatch", "sni_mismatch", "limit", "upgrade", "encoding"];
const KEPT = ["body_encoded", "body_too_large", "body_busy", "in_url", "plain_http"];

/** The access a row stands for, or null for a row from before 0.7.3 (only its German line) */
export function egressOf(e: EventRow): EgressArgs | null {
  if (e.tool !== EGRESS_TOOL || !e.args || typeof e.args["kind"] !== "string") return null;
  return e.args as EgressArgs;
}

/** Host and port as a request names them: the port only when it is not the scheme's own */
function target(a: EgressArgs): string {
  const host = a.host ?? "?";
  const own = a.kind === "http" ? 80 : 443;
  return a.port && a.port !== own ? `${host}:${a.port}` : host;
}

/** The row's title: the request (GET api.example.com), a tunnel, or what the proxy notes */
export function egressTitle(e: EventRow): string {
  const a = egressOf(e);
  if (!a) return t("run.kind_egress");
  if (a.kind === "summary") return t("run.net_summary");
  if (a.kind === "shadowed") return t("run.net_shadowed", { name: a.secret_name ?? "?" });
  if (a.kind === "tunnel") return t("run.net_tunnel", { host: target(a) });
  // A request the proxy refused before it read one (a port, a protocol): its host alone
  if (!a.method) return target(a);
  return `${a.method} ${target(a)}`;
}

/**
 * The words for a code of the server (`run.net_why_<code>`, `run.net_err_<code>`), with numbers in the UI's format,
 * where the catalog has the text and the row every parameter it names; else null, and the row shows its German words
 */
function coded(key: string, params: Readonly<Record<string, string | number>> = {}): string | null {
  if (!known(key)) return null;
  const needs = [...t(key).matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "");
  if (needs.some((name) => params[name] === undefined)) return null;
  return t(key, Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === "number" ? num(v) : v])));
}

/** What failed, in words */
function failedWhy(a: EgressArgs): string {
  return (a.error_code && coded(`run.net_err_${a.error_code}`, a.error_params)) || (a.error ?? "");
}

/** Why the value of a variable did not go in, in words */
function unavailableWhy(u: { reason: string; code?: string }): string {
  return (u.code && coded(`run.net_why_${u.code}`)) || u.reason;
}

/** Why the proxy refused it, in words */
function blockWhy(a: EgressArgs): string {
  const block = a.blocked ?? "";
  if (!BLOCKS.includes(block)) return block;
  return t(`run.block_${block}` as MessageKey, { port: a.port ?? "?" });
}

/** The row's line in the UI's language: the path, which variables went in, what stayed a placeholder (the answer's
 * status stands beside it, where the row has its badge) */
export function egressLine(e: EventRow): string {
  const a = egressOf(e);
  if (!a) return e.detail;
  if (a.kind === "summary" || a.kind === "shadowed") return egressNote(e);
  const parts: string[] = [];
  if (a.kind === "tunnel") {
    if (a.bytes_out || a.bytes_in) parts.push(t("run.net_bytes", { out: fileSize(a.bytes_out ?? 0), back: fileSize(a.bytes_in ?? 0) }));
  } else if (a.path) parts.push(a.path);
  if (a.substituted?.length && !a.blocked) parts.push(t("run.net_put", { list: a.substituted.join(", ") }));
  return [...parts, egressNote(e)].filter(Boolean).join(" · ");
}

/** What the facts of an access do not say: why the proxy refused it or it failed, what stayed a placeholder; or
 * what the proxy notes about the run (the event pane's detail) */
export function egressNote(e: EventRow): string {
  const a = egressOf(e);
  if (!a) return e.detail;
  if (a.kind === "summary") {
    const parts = [t("run.net_dropped", { count: a.dropped ?? 0 })];
    if (a.dropped_blocked) parts.push(t("run.net_dropped_blocked", { blocked: num(a.dropped_blocked) }));
    return parts.join(" · ");
  }
  if (a.kind === "shadowed") return t("run.net_covers", { vault: a.vault ?? "?", list: (a.shadowed ?? []).join(", ") });
  const parts: string[] = [];
  if (a.blocked) parts.push(t("run.net_blocked", { why: blockWhy(a) }));
  if (a.error || a.error_code) parts.push(t("run.net_error", { error: failedWhy(a) }));
  for (const k of a.kept ?? []) if (KEPT.includes(k)) parts.push(t(`run.net_kept_${k}` as MessageKey));
  for (const u of a.unavailable ?? []) parts.push(t("run.net_unavailable", { name: u.secret_name, reason: unavailableWhy(u) }));
  return parts.join(" · ");
}

/** The access in detail, for the event pane: host, request, status, what went in, bytes and time */
export function egressFacts(e: EventRow) {
  const a = egressOf(e);
  if (!a || a.kind === "summary" || a.kind === "shadowed") return "";
  const row = (k: string, v: unknown) => html`<dt>${k}</dt><dd class="e-wrap">${v}</dd>`;
  return html`${row(t("run.k_host"), html`<span class="e-mono e-mono--wrap">${target(a)}</span>`)}
  ${a.method ? row(t("run.k_request"), html`<span class="e-mono e-mono--wrap">${a.method} ${a.path ?? "/"}</span>`) : ""}
  ${a.status !== undefined ? row(t("run.k_status"), num(a.status)) : ""}
  ${a.kind !== "tunnel" && !a.blocked ? row(t("run.k_put"), a.substituted?.length ? html`<span class="e-mono e-mono--wrap">${a.substituted.join(", ")}</span>` : t("run.net_nothing_put")) : ""}
  ${a.bytes_out !== undefined || a.bytes_in !== undefined ? row(t("run.k_traffic"), t("run.net_bytes", { out: fileSize(a.bytes_out ?? 0), back: fileSize(a.bytes_in ?? 0) })) : ""}
  ${a.duration_ms !== undefined ? row(t("run.k_duration"), t("run.net_ms", { ms: num(a.duration_ms) })) : ""}`;
}
