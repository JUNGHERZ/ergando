// What Ergando reads from and writes to Notion pages: a
// property's value as a line of text, the value a person or an agent gives as
// the property Notion takes (by the property's type in the data source), a
// page's Markdown cleaned of signed file links, a filter whose status or
// select condition fits the property's real type, Notion's text on one line
// where it stands outside a data block, and the tags of Notion's Markdown an
// agent may not write. Notion converts Markdown to blocks and back itself
// (pages/{id}/markdown); Ergando only keeps to its limits: 2000 characters
// per rich text, 100 rich texts per value.

import type { DataSource, NotionPage, PropertySchema, PropertyValue, RichText } from "./client.js";

/** Notion's limits on a rich text value */
export const RICH_TEXT_MAX = 2000;
export const RICH_TEXT_ITEMS_MAX = 100;

const plain = (v: unknown): string =>
  Array.isArray(v) ? (v as RichText[]).map((r) => r?.plain_text ?? "").join("") : "";

const userName = (u: unknown): string => {
  const x = u as { name?: string | null; person?: { email?: string }; id?: string } | null | undefined;
  return x?.name || x?.person?.email || x?.id || "?";
};

/** The page's title (its title property), trimmed */
export function pageTitle(page: Pick<NotionPage, "properties">): string {
  for (const p of Object.values(page.properties ?? {})) if (p?.type === "title") return plain(p.title).trim();
  return "";
}

/** The name of the data source's title property */
export function titleProperty(ds: Pick<DataSource, "properties">): string | null {
  for (const [name, p] of Object.entries(ds.properties ?? {})) if (p.type === "title") return name;
  return null;
}

function formulaText(f: unknown): string {
  const x = f as { type?: string; string?: string | null; number?: number | null; boolean?: boolean | null; date?: { start?: string; end?: string | null } | null } | null;
  if (!x?.type) return "";
  if (x.type === "string") return x.string ?? "";
  if (x.type === "number") return x.number === null || x.number === undefined ? "" : String(x.number);
  if (x.type === "boolean") return x.boolean ? "ja" : "nein";
  if (x.type === "date") return x.date?.start ? `${x.date.start}${x.date.end ? ` – ${x.date.end}` : ""}` : "";
  return "";
}

/** A property's value as text (run texts are German); empty when it has none */
export function propertyText(p: PropertyValue | undefined): string {
  if (!p) return "";
  const v = p[p.type];
  switch (p.type) {
    case "title":
    case "rich_text":
      return plain(v);
    case "number":
      return v === null || v === undefined ? "" : String(v);
    case "select":
    case "status":
      return (v as { name?: string } | null)?.name ?? "";
    case "multi_select":
      return Array.isArray(v) ? (v as Array<{ name?: string }>).map((o) => o.name ?? "").filter(Boolean).join(", ") : "";
    case "date": {
      const d = v as { start?: string; end?: string | null } | null;
      return d?.start ? `${d.start}${d.end ? ` – ${d.end}` : ""}` : "";
    }
    case "checkbox":
      return v ? "ja" : "nein";
    case "url":
    case "email":
    case "phone_number":
    case "created_time":
    case "last_edited_time":
      return typeof v === "string" ? v : "";
    case "people":
      return Array.isArray(v) ? v.map(userName).join(", ") : "";
    case "created_by":
    case "last_edited_by":
      return v ? userName(v) : "";
    case "files":
      return Array.isArray(v) ? (v as Array<{ name?: string }>).map((f) => f.name ?? "?").join(", ") : "";
    case "relation":
      return Array.isArray(v) ? (v as Array<{ id?: string }>).map((r) => r.id ?? "").filter(Boolean).join(", ") : "";
    case "formula":
      return formulaText(v);
    case "rollup": {
      const r = v as { type?: string; number?: number | null; date?: { start?: string } | null; array?: unknown[] } | null;
      if (r?.type === "number") return r.number === null || r.number === undefined ? "" : String(r.number);
      if (r?.type === "date") return r.date?.start ?? "";
      if (r?.type === "array" && Array.isArray(r.array)) return r.array.map((x) => propertyText(x as PropertyValue)).filter(Boolean).join(", ");
      return "";
    }
    case "unique_id": {
      const u = v as { prefix?: string | null; number?: number | null } | null;
      return u?.number === null || u?.number === undefined ? "" : `${u.prefix ? `${u.prefix}-` : ""}${u.number}`;
    }
    case "verification":
      return (v as { state?: string } | null)?.state ?? "";
    default:
      return "";
  }
}

/** The page's properties as lines "Name: value" (the title left out), "–" for an empty one */
export function propertyLines(page: Pick<NotionPage, "properties">): string[] {
  const lines: string[] = [];
  for (const [name, p] of Object.entries(page.properties ?? {})) {
    if (p?.type === "title" || p?.type === "button") continue;
    const text = propertyText(p).replace(/\s*\n\s*/g, " ");
    lines.push(`${name}: ${text || "–"}`);
  }
  return lines;
}

/** Text as Notion's rich text: pieces of at most 2000 characters, at most 100 of them */
export function richText(text: string): Array<{ type: "text"; text: { content: string } }> | null {
  const pieces: Array<{ type: "text"; text: { content: string } }> = [];
  const chars = [...text];
  for (let i = 0; i < chars.length; i += RICH_TEXT_MAX) pieces.push({ type: "text", text: { content: chars.slice(i, i + RICH_TEXT_MAX).join("") } });
  return pieces.length > RICH_TEXT_ITEMS_MAX ? null : pieces;
}

/** The option names a select, multi-select or status property offers */
export function optionNames(schema: PropertySchema): string[] {
  const holder = schema[schema.type as "select" | "multi_select" | "status"];
  return (holder?.options ?? []).map((o) => o.name);
}

/** Types notion.update and notion.create set */
export const SETTABLE = ["title", "rich_text", "number", "select", "multi_select", "status", "date", "checkbox", "url", "email", "phone_number"] as const;

/** A value for a property, as Notion takes it; or why not (German: it goes to the model) */
export function propertyInput(name: string, schema: PropertySchema, value: unknown): { value: Record<string, unknown> } | { error: string } {
  const type = schema.type;
  const text = (): string | null => (typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : null);
  const pick = (given: string): string | null => {
    const names = optionNames(schema);
    const hit = names.find((n) => n === given) ?? names.find((n) => n.toLowerCase() === given.trim().toLowerCase());
    return hit ?? null;
  };
  switch (type) {
    case "title":
    case "rich_text": {
      const s = value === null ? "" : text();
      if (s === null) return { error: `„${name}“ (${type}) braucht Text.` };
      const rt = richText(s);
      if (!rt) return { error: `„${name}“: der Text ist länger als ${RICH_TEXT_MAX * RICH_TEXT_ITEMS_MAX} Zeichen.` };
      return { value: { [type]: rt } };
    }
    case "number": {
      if (value === null || value === "") return { value: { number: null } };
      const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.replace(",", ".")) : NaN;
      if (!Number.isFinite(n)) return { error: `„${name}“ (number) braucht eine Zahl.` };
      return { value: { number: n } };
    }
    case "select":
    case "status": {
      if (value === null && type === "select") return { value: { select: null } };
      const s = text();
      if (s === null || !s.trim()) return { error: `„${name}“ (${type}) braucht einen Wert.` };
      const hit = pick(s);
      if (!hit) return { error: `„${name}“ kennt „${s}“ nicht; möglich: ${optionNames(schema).join(", ") || "(keine)"}.` };
      return { value: { [type]: { name: hit } } };
    }
    case "multi_select": {
      const list = Array.isArray(value) ? value.map((x) => String(x)) : typeof value === "string" ? value.split(",") : value === null ? [] : null;
      if (list === null) return { error: `„${name}“ (multi_select) braucht eine Liste.` };
      const names: string[] = [];
      for (const raw of list.map((x) => x.trim()).filter(Boolean)) {
        const hit = pick(raw);
        if (!hit) return { error: `„${name}“ kennt „${raw}“ nicht; möglich: ${optionNames(schema).join(", ") || "(keine)"}.` };
        if (!names.includes(hit)) names.push(hit);
      }
      return { value: { multi_select: names.map((n) => ({ name: n })) } };
    }
    case "date": {
      if (value === null || value === "") return { value: { date: null } };
      const d = typeof value === "string" ? { start: value } : (value as { start?: unknown; end?: unknown } | null);
      const start = typeof d?.start === "string" ? d.start.trim() : "";
      const end = typeof d?.end === "string" ? d.end.trim() : "";
      const iso = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/;
      if (!iso.test(start) || (end && !iso.test(end))) return { error: `„${name}“ (date) braucht ein Datum wie 2026-12-24 oder 2026-12-24T09:00:00+01:00.` };
      return { value: { date: { start, ...(end ? { end } : {}) } } };
    }
    case "checkbox": {
      const b = typeof value === "boolean" ? value : value === "true" || value === "ja" ? true : value === "false" || value === "nein" ? false : null;
      if (b === null) return { error: `„${name}“ (checkbox) braucht true oder false.` };
      return { value: { checkbox: b } };
    }
    case "url":
    case "email":
    case "phone_number": {
      if (value === null || value === "") return { value: { [type]: null } };
      const s = text();
      if (s === null) return { error: `„${name}“ (${type}) braucht Text.` };
      if (type === "url" && (s.length > 2000 || !/^https?:\/\//i.test(s))) return { error: `„${name}“ (url) braucht eine Adresse mit http(s):// und höchstens 2000 Zeichen.` };
      if (type !== "url" && s.length > 200) return { error: `„${name}“ (${type}): höchstens 200 Zeichen.` };
      return { value: { [type]: s } };
    }
    default:
      return { error: `„${name}“ ist vom Typ ${type}; setzen lassen sich nur ${SETTABLE.join(", ")}.` };
  }
}

/** The property a name means: exactly, else regardless of case; `title` also means the title property */
export function findProperty(ds: Pick<DataSource, "properties">, name: string): [string, PropertySchema] | null {
  const entries = Object.entries(ds.properties ?? {});
  const exact = entries.find(([n]) => n === name);
  if (exact) return exact;
  const loose = entries.find(([n]) => n.toLowerCase() === name.trim().toLowerCase());
  if (loose) return loose;
  if (name.trim().toLowerCase() === "title") return entries.find(([, p]) => p.type === "title") ?? null;
  return null;
}

/** Properties by name as Notion takes them; or the first reason why not */
export function propertiesInput(ds: Pick<DataSource, "properties">, given: Record<string, unknown>): { properties: Record<string, unknown> } | { error: string } {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(given)) {
    const hit = findProperty(ds, key);
    if (!hit) return { error: `Die Datenquelle hat keine Eigenschaft „${key}“; vorhanden: ${Object.keys(ds.properties ?? {}).join(", ")}.` };
    const [name, schema] = hit;
    const res = propertyInput(name, schema, value);
    if ("error" in res) return res;
    out[name] = res.value;
  }
  return { properties: out };
}

/**
 * A filter as the person wrote it, with each status or select condition set to
 * the property's real type: "Status equals Bereit" works whether Status is a
 * status or a select property. Everything else stays as it is.
 */
export function fitFilter(filter: unknown, ds: Pick<DataSource, "properties">): unknown {
  if (Array.isArray(filter)) return filter.map((f) => fitFilter(f, ds));
  if (!filter || typeof filter !== "object") return filter;
  const f = filter as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) out[k] = k === "and" || k === "or" ? fitFilter(v, ds) : v;
  if (typeof f.property === "string") {
    const schema = Object.entries(ds.properties ?? {}).find(([n, p]) => n === f.property || p.id === f.property)?.[1];
    const real = schema?.type;
    for (const given of ["status", "select"] as const) {
      if (given in out && (real === "status" || real === "select") && real !== given) {
        out[real] = out[given];
        delete out[given];
      }
    }
  }
  return out;
}

/** Whether a page lies in the data source (its parent) */
export function inDataSource(page: Pick<NotionPage, "parent">, dataSourceId: string): boolean {
  const id = page.parent?.data_source_id;
  return !!id && id.replace(/-/g, "").toLowerCase() === dataSourceId.replace(/-/g, "").toLowerCase();
}

/**
 * A page's Markdown for the model: images and files by their names, not by
 * their signed links (they open the file for an hour to anyone who has them),
 * sub-pages and databases by their titles, blocks Notion does not convert by
 * their kind.
 */
export function cleanMarkdown(md: string): string {
  const label = (kind: string): string => (kind === "file" ? "Datei" : kind === "pdf" ? "PDF" : kind === "video" ? "Video" : "Audio");
  return md
    .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt: string, url: string) => `[Bild: ${alt.trim() || fileName(url)}]`)
    .replace(/<(file|pdf|video|audio)\s+source="([^"]*)"[^>]*>([\s\S]*?)<\/\1>/g, (_m, kind: string, url: string, caption: string) => `[${label(kind)}: ${caption.trim() || fileName(url)}]`)
    .replace(/<(file|pdf|video|audio)\s+source="([^"]*)"[^>]*\/>/g, (_m, kind: string, url: string) => `[${label(kind)}: ${fileName(url)}]`)
    .replace(/<page\s+url="[^"]*"[^>]*>([\s\S]*?)<\/page>/g, (_m, title: string) => `[Unterseite: ${title.trim() || "ohne Titel"}]`)
    .replace(/<database\s+url="[^"]*"[^>]*>([\s\S]*?)<\/database>/g, (_m, title: string) => `[Datenbank: ${title.trim() || "ohne Titel"}]`)
    .replace(/<unknown\s+[^>]*?alt="([^"]*)"[^>]*\/>/g, (_m, alt: string) => `[nicht lesbar: ${alt}]`)
    .replace(/<unknown[^>]*\/>/g, "[nicht lesbar]");
}

function fileName(url: string): string {
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    return decodeURIComponent(last) || "Datei";
  } catch {
    return "Datei";
  }
}

/** Text cut to `max` characters, with a note when it was longer */
export function capText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (gekürzt, ${text.length - max} Zeichen mehr)`;
}

/**
 * Text from Notion on one line: line breaks and other control
 * characters become spaces, runs of spaces one, cut to `max` characters with
 * "…". A title can be 200,000 characters with line breaks in it: wherever it
 * stands outside a data block (a run's subject, a folder, a log line) it is
 * this, and inside one it stands on one line too, so it cannot fake the
 * block's frame.
 */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${Array.from(flat.slice(0, max * 2)).slice(0, max).join("").trimEnd()}…`;
}

/**
 * A page's link made of its ID alone, for a line outside a data block: Notion
 * puts a page's title into its own links, and a title is foreign content.
 */
export function idLink(id: string): string {
  return `https://www.notion.so/${id.replace(/-/g, "")}`;
}

/** A page's link for a data block or an item's meta: Notion's own while it is short and plain, else the one made of its ID */
export function pageLink(page: Pick<NotionPage, "id" | "url">): string {
  const url = page.url ?? "";
  if (url.length <= 300 && /^https:\/\/[^\s<>"'`]+$/.test(url)) return url;
  return idLink(page.id);
}

/**
 * Tags of Notion's Markdown that stand for existing pages, databases and
 * blocks rather than for new content. `<page>` and `<database>`
 * are a page's sub-pages and child databases: written with the link of an
 * existing one, Notion may move it under the page written to, out of its
 * place and out of the reach of notion_targets. The same goes for data
 * sources, `<folder>`, custom blocks (an instance moves by its link), meeting
 * notes and `<unknown>` (a block Notion cannot write as Markdown, kept by its
 * link); content written into a synced block's reference replaces the
 * original wherever it appears. Markdown v1's spellings with an underscore
 * count as well, in any case. A mention (`<mention url="…"/>`, v1
 * `<mention-page>`) only links and stays allowed.
 */
const REFUSED_TAG = /<\/?(page|database|data[-_]?source|folder|synced[-_]block(?:[-_]reference)?|custom[-_]block|meeting[-_]notes|unknown)(?=[\s/>])/i;

/** The first tag in Markdown an agent may not write to Notion (see REFUSED_TAG), or null */
export function refusedTag(markdown: string): string | null {
  const m = REFUSED_TAG.exec(markdown);
  return m ? m[1]!.toLowerCase() : null;
}
