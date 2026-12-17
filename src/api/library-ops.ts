// The operations of skills libraries: list, get, create,
// update, delete (two steps) and sync now, over REST, MCP and the remote CLI.
// Reading is open to every token; writing, deleting and syncing are the start
// token's (or a token's with full rights, src/api/access.ts): a library names a token through the vault and turns what its
// entries say into bundles that agents run.

import { z } from "zod";
import { OpError, op, page, type OpContext, type Operation } from "./catalog.js";
import { refuseEnvRefsInTenant, requireAdminister, tokenOrigin } from "./access.js";
import { CONFIRM_MINUTES, localConfirmer } from "./confirm.js";
import { localizeIssue, type RegistryIssue } from "../registry/issues.js";
import { t, type Locale } from "../i18n/index.js";
import { say } from "../i18n/said.js";
import { Name } from "../registry/schema.js";
import type { SaveOrigin, SkillRecord } from "../registry/store.js";
import { nextSync, parseLibrary, type LibraryRecord, type LibrarySync } from "../library/store.js";
import type { LibraryService } from "../library/sync.js";

const Doc = z.record(z.string(), z.unknown());
const Limit = z.coerce.number().int().min(1).max(200).default(50);
const Cursor = z.string().max(64).optional();
const ConfirmToken = z.string().max(200).optional();
const MAX_ISSUES = 50;

function service(ctx: OpContext): LibraryService {
  if (!ctx.rt.libraries) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "no skills libraries in this process" });
  return ctx.rt.libraries;
}

function startTokenOnly(ctx: OpContext): void {
  requireAdminister(ctx, "error.forbidden_library");
}

function saveOrigin(ctx: OpContext): SaveOrigin {
  return { via: ctx.via ?? "rest", token: tokenOrigin(ctx.caller) };
}

function notFound(locale: Locale, name: string): OpError {
  return OpError.translated(404, "not_found", locale, "error.not_found", { what: t(locale, "what.library"), name });
}

function invalid(locale: Locale, issues: RegistryIssue[]): OpError {
  return OpError.translated(400, "invalid_input", locale, "error.invalid_input", undefined, {
    issues: issues.slice(0, MAX_ISSUES).map((i) => localizeIssue(i, locale)),
    ...(issues.length > MAX_ISSUES ? { issues_total: issues.length } : {}),
  });
}

/** A sync in the caller's language: its error and each entry's issue */
export function syncAnswer(locale: Locale, sync: LibrarySync) {
  return {
    ...sync,
    ...(sync.error !== undefined ? { error: say(locale, sync.error) } : {}),
    entries: sync.entries.map((e) => (e.issue !== undefined ? { ...e, issue: say(locale, e.issue) } : e)),
  };
}

/** A bundle's origin in the caller's language (skills.list, skills.get, libraries.get) */
export function originAnswer(locale: Locale, s: Pick<SkillRecord, "origin">) {
  const o = s.origin;
  if (!o) return null;
  return {
    library: o.library,
    kind: o.kind,
    entry: o.entry,
    version: o.version,
    ...(o.url ? { url: o.url } : {}),
    released: !o.withdrawn,
    withdrawn: o.withdrawn ? { at: o.withdrawn.at, reason: say(locale, o.withdrawn.reason) } : null,
  };
}

function libraryRow(locale: Locale, r: LibraryRecord, bundles: readonly SkillRecord[]) {
  const mine = bundles.filter((b) => b.origin?.library === r.name);
  return {
    name: r.name,
    kind: r.spec.kind,
    enabled: r.spec.enabled,
    interval: r.spec.interval,
    database: r.spec.params.database,
    last_sync: r.sync
      ? { at: r.sync.at, ok: r.sync.ok, ms: r.sync.ms, counts: r.sync.counts, ...(r.sync.error !== undefined ? { error: say(locale, r.sync.error) } : {}) }
      : null,
    next_sync: nextSync(r),
    bundles: mine.length,
    withdrawn: mine.filter((b) => b.origin?.withdrawn).length,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export const libraryOps: Operation[] = [
  op({
    name: "libraries.list",
    description:
      "List the skills libraries: name, kind (notion), whether it is switched on, its interval, its database, its last sync (when, whether it went through, how long, counts per outcome: created, updated, released again, withdrawn, unchanged, skipped as not released, issue; its error), when it is due next, and how many bundles it made, withdrawn ones among them.",
    method: "GET",
    path: "/api/libraries",
    effect: "read",
    input: z.object({ limit: Limit, cursor: Cursor }),
    async run(ctx, input) {
      const [records, bundles] = await Promise.all([service(ctx).store.list(), ctx.rt.agentRegistry.listSkills()]);
      const { items, next_cursor } = page(
        records.map((r) => libraryRow(ctx.locale, r, bundles)),
        input.cursor,
        input.limit,
      );
      return { libraries: items, ...(next_cursor ? { next_cursor } : {}) };
    },
  }),
  op({
    name: "libraries.get",
    description:
      "Get one skills library: its row as libraries.list gives it, its document (`spec`, the token only as a reference), who saved it, its last sync with each entry (entry id, name, status, released, version, what became of it, the bundle's version, an issue said in the caller's language), and the bundles it made with their version and whether they are released or withdrawn (with when and why).",
    method: "GET",
    path: "/api/libraries/:name",
    effect: "read",
    input: z.object({ name: Name }),
    async run(ctx, input) {
      const record = await service(ctx).store.get(input.name);
      if (!record) throw notFound(ctx.locale, input.name);
      const bundles = await ctx.rt.agentRegistry.listSkills();
      return {
        library: {
          ...libraryRow(ctx.locale, record, bundles),
          spec: record.spec,
          ...(record.by ? { by: record.by } : {}),
          sync: record.sync ? syncAnswer(ctx.locale, record.sync) : null,
          skills: bundles.filter((b) => b.origin?.library === record.name).map((b) => ({ name: b.name, version: b.version, origin: originAnswer(ctx.locale, b) })),
        },
      };
    },
  }),
  op({
    name: "libraries.create",
    description:
      "Create a skills library (start token or a token with full rights only): name, kind notion, params (token as ${vault:<vault>/<entry>} or ${env:NAME}; database, the ID or link of the Notion database or data source; properties, the property names with the defaults Name, Description, Status, Version, Allowed tools, Files; released, the status value that releases an entry, default Released), interval (default 1h, at least 5m) and enabled. Its first sync comes with the next look of the daemon, or at once with libraries.sync.",
    method: "POST",
    path: "/api/libraries",
    effect: "write",
    input: z.object({ library: Doc }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      refuseEnvRefsInTenant(ctx, input.library);
      const parsed = parseLibrary(input.library);
      if (!parsed.ok) throw invalid(ctx.locale, parsed.issues);
      const record = await service(ctx).store.create(parsed.value, saveOrigin(ctx));
      if (!record) throw OpError.translated(409, "exists", ctx.locale, "error.exists", { what: t(ctx.locale, "what.library"), name: parsed.value.name });
      const bundles = await ctx.rt.agentRegistry.listSkills();
      return { library: { ...libraryRow(ctx.locale, record, bundles), spec: record.spec }, created: true };
    },
  }),
  op({
    name: "libraries.update",
    description: "Replace a skills library's document (start token or a token with full rights only); its bundles stay, the next sync follows the new settings.",
    method: "PUT",
    path: "/api/libraries/:name",
    effect: "write",
    input: z.object({ name: Name, library: Doc }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      refuseEnvRefsInTenant(ctx, input.library);
      const parsed = parseLibrary({ ...input.library, name: input.name });
      if (!parsed.ok) throw invalid(ctx.locale, parsed.issues);
      const res = await service(ctx).store.update(input.name, parsed.value, saveOrigin(ctx));
      if (!res) throw notFound(ctx.locale, input.name);
      const bundles = await ctx.rt.agentRegistry.listSkills();
      return { library: { ...libraryRow(ctx.locale, res.record, bundles), spec: res.record.spec }, changed: res.changed };
    },
  }),
  op({
    name: "libraries.delete",
    description:
      "Delete a skills library (start token or a token with full rights only). Two calls: preview with confirm_token, then confirm. Its bundles stay as they are: a released one keeps running, a withdrawn one stays withdrawn until a library of the same name releases it again or someone uploads it by hand (skills.upload, even with the same content), which makes it a bundle of no library that runs again.",
    method: "DELETE",
    path: "/api/libraries/:name",
    effect: "delete",
    input: z.object({ name: Name, confirm_token: ConfirmToken }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const record = await service(ctx).store.get(input.name);
      if (!record) throw notFound(ctx.locale, input.name);
      if (input.confirm_token === undefined) {
        const bundles = (await ctx.rt.agentRegistry.listSkills()).filter((b) => b.origin?.library === input.name).map((b) => b.name);
        return {
          done: false,
          preview: { library: input.name, kind: record.spec.kind, skills: bundles, effect: "deletes the library; its bundles stay as they are" },
          confirm_token: (ctx.rt.confirm ?? localConfirmer).token("libraries.delete", input.name, record.updated_at),
          hint: t(ctx.locale, "error.confirm_required", { minutes: CONFIRM_MINUTES }),
        };
      }
      if (!(await (ctx.rt.confirm ?? localConfirmer).consume("libraries.delete", input.name, input.confirm_token, record.updated_at))) {
        throw OpError.translated(400, "confirm_invalid", ctx.locale, "error.confirm_invalid");
      }
      const deleted = await service(ctx).store.delete(input.name);
      return { done: true, library: input.name, deleted };
    },
  }),
  op({
    name: "libraries.sync",
    description:
      "Sync a skills library now (start token or a token with full rights only) and say per entry what happened: created, updated (a new bundle version), unchanged (identical content, no new version), released (released again: agents that bind it run again), withdrawn (not released any more: agents that bind it hold their runs), skipped (not released and never made), issue (why not: a name that is no bundle name, a bundle the library did not make, a bad ZIP, a SKILL.md that does not pass the checks). `gone` names bundles whose entries are no longer in the library (withdrawn now). A library that cannot be read at all answers ok: false with its error; another sync at work answers 409.",
    method: "POST",
    path: "/api/libraries/:name/sync",
    effect: "write",
    external: true,
    input: z.object({ name: Name }),
    async run(ctx, input) {
      startTokenOnly(ctx);
      const res = await service(ctx).sync(input.name);
      if ("missing" in res) throw notFound(ctx.locale, input.name);
      if ("busy" in res) throw OpError.translated(409, "busy", ctx.locale, "error.library_busy", { name: input.name });
      return { library: input.name, sync: syncAnswer(ctx.locale, res.sync) };
    },
  }),
];
