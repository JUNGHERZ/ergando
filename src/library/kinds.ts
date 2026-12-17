// How a library's entries are read, per kind. A reader lists
// the entries with name, status and version, and builds a released entry's
// files on demand: SKILL.md first, then the rest. The sync (sync.ts) does the
// same for every kind: names, ownership, who released, saving through the
// registry's checks, withdrawing. `notion` reads a Notion data source; `git`
// comes later. Content Notion delivers only in part is no SKILL.md.

import * as yaml from "js-yaml";
import { BUNDLE_MAX_BYTES, BundleLimitError, unzipBundle, type BundleFile } from "../registry/bundle.js";
import { said, SaidError, textOf, type Text } from "../i18n/said.js";
import { NotionClient, NotionError, type NotionClientOptions, type NotionPage, type PropertyValue } from "../notion/client.js";
import { cleanMarkdown, propertyText } from "../notion/content.js";
import type { Download } from "./download.js";
import type { SkillLibrary } from "./schema.js";

/** An entry of a library as its reader sees it */
export interface LibraryEntry {
  /** Its ID in the library (a Notion page) */
  id: string;
  /** The bundle name it gives; empty when it has none */
  name: string;
  url?: string;
  status: string | null;
  released: boolean;
  version: string | null;
  /** Who edited the entry last (a Notion user's ID), if the library says: a bot's edit releases nothing */
  editedBy: string | null;
  /** The bundle's files, SKILL.md first; an EntryIssue when they cannot be made */
  files(): Promise<BundleFile[]>;
}

/** Why one entry cannot become a bundle: an issue of that entry, the sync goes on */
export class EntryIssue extends Error {
  constructor(readonly text: Text) {
    super(typeof text === "string" ? text : JSON.stringify(text));
  }
}

export interface LibraryReader {
  entries(signal?: AbortSignal): Promise<{ entries: LibraryEntry[]; complete: boolean }>;
  /** The user the library's token acts as (its integration's bot) */
  me(signal?: AbortSignal): Promise<string>;
  /** Whether a user is a bot (an integration); null when the library cannot tell (e.g. Notion lets the integration read no users) */
  isBot(userId: string, signal?: AbortSignal): Promise<boolean | null>;
}

export interface ReaderDeps {
  download: Download;
  /** Tests: how the Notion client waits between tries */
  notionClient?: Partial<NotionClientOptions>;
}

/** The most entries one sync reads */
export const LIBRARY_MAX_ENTRIES = 1000;

/** The reader of a library, its secrets resolved */
export function readerFor(spec: SkillLibrary, params: Record<string, unknown>, deps: ReaderDeps): LibraryReader {
  switch (spec.kind) {
    case "notion":
      return notionReader(spec, params, deps);
  }
}

/** SKILL.md from frontmatter and body */
export function skillMd(front: Record<string, unknown>, body: string): string {
  return `---\n${yaml.dump(front, { lineWidth: -1, noRefs: true })}---\n\n${body.trim()}\n`;
}

/** A ZIP's files without a single folder around all of them */
function unwrap(files: BundleFile[]): BundleFile[] {
  const tops = new Set(files.map((f) => f.path.split("/")[0]));
  const [top] = [...tops];
  if (tops.size === 1 && top && files.every((f) => f.path.startsWith(`${top}/`))) return files.map((f) => ({ path: f.path.slice(top.length + 1), data: f.data }));
  return files;
}

function toolsOf(p: PropertyValue | undefined): string[] {
  if (!p) return [];
  if (p.type === "multi_select") return (Array.isArray(p.multi_select) ? (p.multi_select as Array<{ name?: string }>) : []).map((o) => (o.name ?? "").trim()).filter(Boolean);
  return propertyText(p)
    .split(/[\s,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function notionReader(spec: Extract<SkillLibrary, { kind: "notion" }>, params: Record<string, unknown>, deps: ReaderDeps): LibraryReader {
  const client = new NotionClient({ token: String(params.token ?? ""), ...(deps.notionClient ?? {}) });
  const p = spec.params.properties;
  const releasedValue = spec.params.released.trim().toLowerCase();
  return {
    async me(signal) {
      return (await client.me(signal)).id;
    },
    async isBot(userId, signal) {
      try {
        const user = await client.user(userId, signal);
        return user.type === "bot" ? true : user.type === "person" ? false : null;
      } catch (err) {
        // Without the capability to read user information Notion answers 403; a user it does not show, 404
        if (err instanceof NotionError && (err.failure === "restricted" || err.failure === "not_found")) return null;
        throw err;
      }
    },
    async entries(signal) {
      const ds = await client.resolveDataSource(spec.params.database, signal);
      /** The property for a role: its name when it is there with a fitting type; a required one missing ends the sync */
      const role = (key: string, name: string, types: readonly string[], required: boolean): string | null => {
        const schema = ds.properties?.[name];
        if (!schema) {
          if (required) throw new SaidError(said("library.missing_property", { name, role: key }));
          return null;
        }
        if (!types.includes(schema.type)) throw new SaidError(said("library.wrong_type", { name, type: schema.type, role: key, expected: types.join(", ") }));
        return name;
      };
      const nameProp = role("name", p.name, ["title"], true)!;
      const statusProp = role("status", p.status, ["status", "select"], true)!;
      const descProp = role("description", p.description, ["rich_text", "title"], false);
      const versionProp = role("version", p.version, ["rich_text", "number", "select", "formula"], false);
      const toolsProp = role("allowed_tools", p.allowed_tools, ["multi_select", "rich_text"], false);
      const filesProp = role("files", p.files, ["files"], false);
      const wanted = [nameProp, statusProp, descProp, versionProp, toolsProp, filesProp].filter((x): x is string => !!x);
      const { pages, complete } = await client.queryAll(ds.id, {
        properties: wanted,
        sorts: [{ timestamp: "created_time", direction: "ascending" }],
        limit: LIBRARY_MAX_ENTRIES,
        ...(signal ? { signal } : {}),
      });
      return { complete, entries: pages.map((page) => entryOf(page)) };

      function entryOf(page: NotionPage): LibraryEntry {
        const props = page.properties ?? {};
        const name = propertyText(props[nameProp]).trim();
        const status = propertyText(props[statusProp]).trim() || null;
        const version = versionProp ? propertyText(props[versionProp]).trim() || null : null;
        const description = descProp ? propertyText(props[descProp]).trim() : "";
        const tools = toolsProp ? toolsOf(props[toolsProp]) : [];
        const attached = filesProp && Array.isArray(props[filesProp]?.files) ? (props[filesProp]!.files as Array<{ name?: string; type?: string; file?: { url?: string }; external?: { url?: string } }>) : [];
        return {
          id: page.id,
          name,
          ...(page.url ? { url: page.url } : {}),
          status,
          released: status !== null && status.toLowerCase() === releasedValue,
          version,
          editedBy: page.last_edited_by?.id ?? null,
          async files(): Promise<BundleFile[]> {
            let md: Awaited<ReturnType<NotionClient["pageMarkdown"]>>;
            try {
              md = await client.pageMarkdown(page.id, signal);
            } catch (err) {
              throw new EntryIssue(said("library.content_failed", { reason: textOf(err) }));
            }
            // Content Notion delivers only in part would become a SKILL.md that lacks what the page says:
            // cut short, blocks it could not load, blocks it cannot write as Markdown (they come as <unknown>)
            const raw = md.markdown ?? "";
            const unloaded = md.unknown_block_ids?.length ?? 0;
            if (md.truncated) throw new EntryIssue(said("library.content_incomplete", { reason: said("library.incomplete_truncated") }));
            if (unloaded > 0) throw new EntryIssue(said("library.content_incomplete", { reason: said("library.incomplete_blocks", { count: unloaded }) }));
            if (/<unknown(?=[\s/>])/i.test(raw)) throw new EntryIssue(said("library.content_incomplete", { reason: said("library.incomplete_unknown") }));
            const body = cleanMarkdown(raw);
            const front: Record<string, unknown> = {
              name,
              description,
              ...(tools.length > 0 ? { "allowed-tools": tools } : {}),
              ...(version ? { metadata: { version } } : {}),
            };
            const out: BundleFile[] = [{ path: "SKILL.md", data: Buffer.from(skillMd(front, body), "utf8") }];
            if (attached.length > 1) throw new EntryIssue(said("library.files_count", { property: filesProp ?? "", count: attached.length }));
            const zip = attached[0];
            if (!zip) return out;
            const fileName = zip.name ?? "?";
            if (!/\.zip$/i.test(fileName)) throw new EntryIssue(said("library.not_zip", { name: fileName }));
            const url = zip.type === "external" ? zip.external?.url : zip.file?.url;
            if (!url) throw new EntryIssue(said("library.download_failed", { name: fileName, reason: said("library.no_link") }));
            let data: Buffer;
            try {
              data = await deps.download(url, BUNDLE_MAX_BYTES + 2 * 1024 * 1024);
            } catch (err) {
              throw new EntryIssue(said("library.download_failed", { name: fileName, reason: textOf(err) }));
            }
            let files: BundleFile[];
            try {
              files = unwrap(await unzipBundle(data));
            } catch (err) {
              const reason = err instanceof BundleLimitError ? err.message : `not a readable ZIP archive: ${err instanceof Error ? err.message : String(err)}`;
              throw new EntryIssue(said("library.zip_failed", { name: fileName, reason }));
            }
            if (files.some((f) => f.path.toLowerCase() === "skill.md")) throw new EntryIssue(said("library.zip_skill_md", { name: fileName }));
            return [...out, ...files];
          },
        };
      }
    },
  };
}
