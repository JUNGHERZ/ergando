// A fake of Notion's REST API for tests, on an
// ephemeral port: the integration's own user, databases with their data
// sources, querying with the filters Ergando uses (status, select, text,
// checkbox, number, multi-select, date, and/or; a condition of the wrong
// type is refused as Notion does), paging and filter_properties, pages and
// their properties, page content as Markdown (read and append), comments,
// files behind signed links, 429 with Retry-After, 5xx, and object_not_found
// for what is not shared with the integration; users by ID (a person, the
// integration's bot, another integration's bot; 403 without the capability),
// that other integration's token (its writes are its bot's), content Notion
// cut short (truncated, unknown_block_ids), and requests held until a test
// lets them go. Ergando never talks to the real
// Notion in tests: ERGANDO_NOTION_API_URL points the client here.
//
// `liveLike()` builds two databases like those of a live test setup:
// "Aufgaben" and "Skills-Bibliothek", with made-up IDs in Notion's form
// and their property types.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";

export const FAKE_NOTION_VERSION = "2026-12-01";

type PropType = "title" | "rich_text" | "number" | "select" | "multi_select" | "status" | "date" | "checkbox" | "url" | "email" | "phone_number" | "files";

export interface FakePropertySpec {
  type: PropType;
  /** select, multi_select and status: the options */
  options?: string[];
}

interface StoredProp {
  id: string;
  type: PropType;
  options: Array<{ id: string; name: string; color: string }>;
}

interface FakeDataSource {
  id: string;
  database: string;
  title: string;
  properties: Map<string, StoredProp>;
}

interface FakeDatabase {
  id: string;
  title: string;
  sources: string[];
}

export interface FakePage {
  id: string;
  ds: string;
  created: number;
  edited: number;
  createdBy: string;
  editedBy: string;
  trashed: boolean;
  /** Property values as Notion answers them, by property name */
  values: Record<string, unknown>;
  markdown: string;
  /** Its content as Notion cut it short: truncated, and the blocks it could not load */
  truncated?: boolean;
  unknownBlocks?: string[];
}

export interface FakeComment {
  id: string;
  page: string;
  markdown: string;
  by: string;
}

export interface SeenRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  version: string | undefined;
  /** Whether the bearer was the integration's token (the token itself is not kept) */
  authorized: boolean;
  /** The bot of the token used: the integration's, or the other integration's (otherToken) */
  bot?: string;
}

type Simple = string | number | boolean | null | string[] | Array<{ name: string; url: string }>;

const COLORS = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];
/** The clock of the fake: each edit one minute later (Notion's edit times are minutes) */
const START = Date.parse("2026-12-10T08:00:00.000Z");

const shortId = (): string => randomBytes(2).toString("hex");
const dashed = (hex: string): string => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
const norm = (id: string): string => id.replace(/-/g, "").toLowerCase();

function richText(content: string): unknown[] {
  return content === ""
    ? []
    : [
        {
          type: "text",
          text: { content, link: null },
          annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" },
          plain_text: content,
          href: null,
        },
      ];
}

function plain(v: unknown): string {
  return Array.isArray(v) ? v.map((r) => (r as { plain_text?: string; text?: { content?: string } }).plain_text ?? (r as { text?: { content?: string } }).text?.content ?? "").join("") : "";
}

class FakeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class FakeNotion {
  readonly token = `ntn_${randomBytes(18).toString("hex")}`;
  readonly botId = randomUUID();
  readonly humanId = randomUUID();
  /** The bot of another integration in the same workspace (an automation, a second Ergando token) */
  readonly otherBotId = randomUUID();
  /** That other integration's token: its requests are its bot's, and so are its writes */
  readonly otherToken = `ntn_${randomBytes(18).toString("hex")}`;
  /** Whether the integration may read user information (GET /v1/users/{id}); without, Notion answers 403 */
  userInfo = true;
  url = "";
  readonly requests: SeenRequest[] = [];
  readonly comments: FakeComment[] = [];
  readonly pages = new Map<string, FakePage>();
  private readonly databases = new Map<string, FakeDatabase>();
  private readonly dataSources = new Map<string, FakeDataSource>();
  private readonly files = new Map<string, Buffer>();
  /** IDs the integration does not see (not shared with it) */
  readonly hidden = new Set<string>();
  /** Answers to come before the real ones: 429 with Retry-After, or a status */
  private readonly faults: Array<{ status: number; code: string; retryAfter?: number; when?: (r: SeenRequest) => boolean }> = [];
  /** Requests held until the test lets them go (two syncs at once, a slow Notion) */
  private readonly holds: Array<{ when: (r: SeenRequest) => boolean; reached: () => void; gate: Promise<void> }> = [];
  private clock = START;
  private server: Server | null = null;

  /** Starts the fake on 127.0.0.1 with an ephemeral port */
  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private tick(): number {
    this.clock += 60_000;
    return this.clock;
  }

  // ---------- Building the workspace ----------

  private schema(spec: Record<string, FakePropertySpec>): Map<string, StoredProp> {
    const properties = new Map<string, StoredProp>();
    for (const [name, p] of Object.entries(spec)) {
      properties.set(name, {
        id: p.type === "title" ? "title" : shortId(),
        type: p.type,
        options: (p.options ?? []).map((n, i) => ({ id: shortId(), name: n, color: COLORS[i % COLORS.length]! })),
      });
    }
    return properties;
  }

  addDatabase(o: { id?: string; title: string; dataSource?: string; properties: Record<string, FakePropertySpec> }): { database: string; dataSource: string } {
    const database = o.id ?? randomUUID();
    const dataSource = o.dataSource ?? randomUUID();
    this.databases.set(norm(database), { id: database, title: o.title, sources: [dataSource] });
    this.dataSources.set(norm(dataSource), { id: dataSource, database, title: o.title, properties: this.schema(o.properties) });
    return { database, dataSource };
  }

  /** A further data source in a database (a database with several asks which one) */
  addDataSource(database: string, o: { id?: string; title: string; properties: Record<string, FakePropertySpec> }): string {
    const db = this.databases.get(norm(database));
    if (!db) throw new Error(`no database ${database}`);
    const dataSource = o.id ?? randomUUID();
    this.dataSources.set(norm(dataSource), { id: dataSource, database: db.id, title: o.title, properties: this.schema(o.properties) });
    db.sources.push(dataSource);
    return dataSource;
  }

  /** A page made by a person (not the integration) */
  addPage(dataSource: string, values: Record<string, Simple>, markdown = "", o: { id?: string; by?: "human" | "bot" | "other" } = {}): string {
    const ds = this.ds(dataSource);
    const id = o.id ?? randomUUID();
    const by = this.editor(o.by ?? "human");
    const at = this.tick();
    const page: FakePage = { id, ds: ds.id, created: at, edited: at, createdBy: by, editedBy: by, trashed: false, values: {}, markdown };
    for (const [name, prop] of ds.properties) page.values[name] = this.empty(prop);
    for (const [name, v] of Object.entries(values)) page.values[name] = this.simpleValue(ds, name, v);
    this.pages.set(norm(id), page);
    return id;
  }

  /** Who an edit is by: a person, the integration (bot), or another integration's bot (other) */
  private editor(by: "human" | "bot" | "other"): string {
    return by === "bot" ? this.botId : by === "other" ? this.otherBotId : this.humanId;
  }

  /** A person edits properties (or the integration, with by: "bot"; another integration's bot, with by: "other") */
  edit(pageId: string, values: Record<string, Simple>, by: "human" | "bot" | "other" = "human"): void {
    const page = this.page(pageId);
    const ds = this.ds(page.ds);
    for (const [name, v] of Object.entries(values)) page.values[name] = this.simpleValue(ds, name, v);
    page.edited = this.tick();
    page.editedBy = this.editor(by);
  }

  /** A person changes the content */
  setMarkdown(pageId: string, markdown: string, by: "human" | "bot" | "other" = "human"): void {
    const page = this.page(pageId);
    page.markdown = markdown;
    page.edited = this.tick();
    page.editedBy = this.editor(by);
  }

  /** Notion cuts the page's content short when it is read: truncated, with the blocks it could not load */
  cutShort(pageId: string, o: { truncated?: boolean; unknownBlocks?: string[] }): void {
    const page = this.page(pageId);
    if (o.truncated !== undefined) page.truncated = o.truncated;
    if (o.unknownBlocks !== undefined) page.unknownBlocks = o.unknownBlocks;
  }

  /**
   * Holds the requests that match until `release()`: `reached` resolves when the
   * first of them arrives. A held request is answered as usual afterwards.
   */
  hold(when: (r: SeenRequest) => boolean): { reached: Promise<void>; release: () => void } {
    let reached!: () => void;
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const entry = { when, reached, gate };
    this.holds.push(entry);
    return {
      reached: arrived,
      release: () => {
        const at = this.holds.indexOf(entry);
        if (at >= 0) this.holds.splice(at, 1);
        release();
      },
    };
  }

  trash(pageId: string): void {
    const page = this.page(pageId);
    page.trashed = true;
    page.edited = this.tick();
    page.editedBy = this.humanId;
  }

  /** A file behind a signed link of the fake (as Notion hosts uploads) */
  addFile(name: string, data: Buffer): { name: string; url: string } {
    const key = `${randomBytes(6).toString("hex")}/${name}`;
    this.files.set(key, data);
    return { name, url: `${this.url}/files/${key}?X-Amz-Signature=${randomBytes(8).toString("hex")}` };
  }

  /** The next answers: 429 with Retry-After, or another status; optionally only for matching requests */
  fail(o: { status: number; code?: string; retryAfter?: number; times?: number; when?: (r: SeenRequest) => boolean }): void {
    for (let i = 0; i < (o.times ?? 1); i++) {
      this.faults.push({ status: o.status, code: o.code ?? (o.status === 429 ? "rate_limited" : o.status >= 500 ? "internal_server_error" : "validation_error"), ...(o.retryAfter !== undefined ? { retryAfter: o.retryAfter } : {}), ...(o.when ? { when: o.when } : {}) });
    }
  }

  /** A page's property as simple text, for assertions */
  text(pageId: string, name: string): string {
    const v = this.page(pageId).values[name] as Record<string, unknown> | undefined;
    if (!v) return "";
    const inner = v[v.type as string];
    if (Array.isArray(inner)) return inner.map((x) => (x as { name?: string }).name ?? (x as { plain_text?: string }).plain_text ?? "").join(v.type === "multi_select" ? ", " : "");
    if (inner && typeof inner === "object") return (inner as { name?: string; start?: string }).name ?? (inner as { start?: string }).start ?? "";
    return inner === null || inner === undefined ? "" : String(inner);
  }

  // ---------- The two databases of the live test page ----------

  /** "Aufgaben" and "Skills-Bibliothek" of the page "Ergando – Test", with their real types and made-up IDs of the same shape */
  liveLike(): { tasks: { database: string; dataSource: string; page: string }; skills: { database: string; dataSource: string } } {
    const tasks = this.addDatabase({
      id: "9e4b17a0-6c2d-81f4-a2c7-3b5e90d1c6a8",
      dataSource: "9e4b17a0-6c2d-8139-b4d1-000c7e2f5a91",
      title: "Aufgaben",
      properties: {
        Aufgabe: { type: "title" },
        Status: { type: "status", options: ["Offen", "Bereit", "In Arbeit", "Erledigt", "Fehler"] },
        Ergebnis: { type: "rich_text" },
        "Priorität": { type: "select", options: ["hoch", "mittel", "niedrig"] },
        "Fällig": { type: "date" },
      },
    });
    const page = this.addPage(
      tasks.dataSource,
      { Aufgabe: "Testseite zusammenfassen", Status: "Offen" },
      "Fasse den Abschnitt „Notiz“ in einem Satz zusammen, schreibe ihn in „Ergebnis“ und setze den Status auf „Erledigt“.\n\n## Notiz\nErgando liest Aufgaben aus Notion und schreibt das Ergebnis zurück.",
    );
    const skills = this.addDatabase({
      id: "9e4b17a0-6c2d-81c6-8e53-f1a9047b2d3e",
      dataSource: "9e4b17a0-6c2d-8187-9d20-000e4a6c81f5",
      title: "Skills-Bibliothek",
      properties: {
        Name: { type: "title" },
        Description: { type: "rich_text" },
        Status: { type: "status", options: ["Draft", "Review", "Released"] },
        Version: { type: "rich_text" },
        "Allowed tools": { type: "multi_select", options: ["notion.read", "notion.query", "notion.update", "notion.append", "notion.comment", "notion.create"] },
        Files: { type: "files" },
      },
    });
    return { tasks: { ...tasks, page }, skills };
  }

  // ---------- Values ----------

  private ds(id: string): FakeDataSource {
    const ds = this.dataSources.get(norm(id));
    if (!ds) throw new Error(`no data source ${id}`);
    return ds;
  }

  private page(id: string): FakePage {
    const page = this.pages.get(norm(id));
    if (!page) throw new Error(`no page ${id}`);
    return page;
  }

  private empty(prop: StoredProp): unknown {
    const value: Record<PropType, unknown> = {
      title: [],
      rich_text: [],
      number: null,
      select: null,
      multi_select: [],
      status: null,
      date: null,
      checkbox: false,
      url: null,
      email: null,
      phone_number: null,
      files: [],
    };
    return { id: prop.id, type: prop.type, [prop.type]: value[prop.type] };
  }

  private option(prop: StoredProp, name: string, create: boolean): { id: string; name: string; color: string } {
    const hit = prop.options.find((o) => o.name === name);
    if (hit) return hit;
    if (!create) throw new FakeError(400, "validation_error", `Invalid status option. Status option "${name}" does not exist".`);
    const made = { id: shortId(), name, color: COLORS[prop.options.length % COLORS.length]! };
    prop.options.push(made);
    return made;
  }

  /** A simple value (as a test writes it) as Notion answers it */
  private simpleValue(ds: FakeDataSource, name: string, v: Simple): unknown {
    const prop = ds.properties.get(name);
    if (!prop) throw new Error(`no property ${name}`);
    const wrap = (inner: unknown): unknown => ({ id: prop.id, type: prop.type, [prop.type]: inner });
    switch (prop.type) {
      case "title":
      case "rich_text":
        return wrap(richText(v === null ? "" : String(v)));
      case "number":
        return wrap(v === null ? null : Number(v));
      case "select":
      case "status":
        return wrap(v === null ? null : this.option(prop, String(v), true));
      case "multi_select":
        return wrap((Array.isArray(v) ? (v as string[]) : []).map((n) => this.option(prop, String(n), true)));
      case "date":
        return wrap(v === null ? null : { start: String(v), end: null, time_zone: null });
      case "checkbox":
        return wrap(v === true);
      case "files":
        return wrap(
          (Array.isArray(v) ? (v as Array<{ name: string; url: string }>) : []).map((f) => ({
            name: f.name,
            type: "file",
            file: { url: f.url, expiry_time: new Date(this.clock + 3_600_000).toISOString() },
          })),
        );
      default:
        return wrap(v);
    }
  }

  /** A property value as the API takes it (PATCH pages, POST pages) */
  private inputValue(ds: FakeDataSource, name: string, given: unknown): unknown {
    const prop = ds.properties.get(name) ?? [...ds.properties.entries()].find(([, p]) => p.id === name)?.[1];
    if (!prop) throw new FakeError(400, "validation_error", `${name} is not a property that exists.`);
    const g = given as Record<string, unknown> | null;
    if (!g || typeof g !== "object") throw new FakeError(400, "validation_error", `body.properties.${name} should be an object.`);
    const keys = Object.keys(g).filter((k) => k !== "type" && k !== "id");
    if (keys.length !== 1 || keys[0] !== prop.type) {
      throw new FakeError(400, "validation_error", `${name} is expected to be ${prop.type}.`);
    }
    const inner = g[prop.type];
    const wrap = (x: unknown): unknown => ({ id: prop.id, type: prop.type, [prop.type]: x });
    switch (prop.type) {
      case "title":
      case "rich_text": {
        if (!Array.isArray(inner)) throw new FakeError(400, "validation_error", `body.properties.${name}.${prop.type} should be an array.`);
        if (inner.length > 100) throw new FakeError(400, "validation_error", `body.properties.${name}.${prop.type}.length should be ≤ 100.`);
        for (const r of inner as Array<{ text?: { content?: string } }>) {
          if ((r.text?.content ?? "").length > 2000) throw new FakeError(400, "validation_error", `body.properties.${name}.${prop.type}[0].text.content.length should be ≤ 2000.`);
        }
        return wrap(richText(plain(inner)));
      }
      case "status":
      case "select": {
        if (inner === null) return wrap(null);
        const n = (inner as { name?: string }).name;
        if (typeof n !== "string") throw new FakeError(400, "validation_error", `body.properties.${name}.${prop.type}.name should be a string.`);
        return wrap(this.option(prop, n, prop.type === "select"));
      }
      case "multi_select":
        if (!Array.isArray(inner)) throw new FakeError(400, "validation_error", `body.properties.${name}.multi_select should be an array.`);
        return wrap((inner as Array<{ name: string }>).map((o) => this.option(prop, o.name, true)));
      case "number":
        if (inner !== null && typeof inner !== "number") throw new FakeError(400, "validation_error", `body.properties.${name}.number should be a number.`);
        return wrap(inner);
      case "checkbox":
        if (typeof inner !== "boolean") throw new FakeError(400, "validation_error", `body.properties.${name}.checkbox should be a boolean.`);
        return wrap(inner);
      case "date":
        return wrap(inner === null ? null : { start: (inner as { start: string }).start, end: (inner as { end?: string }).end ?? null, time_zone: null });
      default:
        return wrap(inner);
    }
  }

  // ---------- Answers ----------

  private visible(id: string): boolean {
    return !this.hidden.has(norm(id)) && !this.hidden.has(id);
  }

  private pageJson(page: FakePage, only?: Set<string>): unknown {
    const ds = this.ds(page.ds);
    const properties: Record<string, unknown> = {};
    for (const [name, prop] of ds.properties) {
      if (only && !only.has(name) && !only.has(prop.id)) continue;
      properties[name] = page.values[name] ?? this.empty(prop);
    }
    const title = plain((page.values[[...ds.properties].find(([, p]) => p.type === "title")?.[0] ?? ""] as { title?: unknown } | undefined)?.title);
    return {
      object: "page",
      id: page.id,
      created_time: new Date(page.created).toISOString(),
      last_edited_time: new Date(page.edited).toISOString(),
      created_by: { object: "user", id: page.createdBy },
      last_edited_by: { object: "user", id: page.editedBy },
      cover: null,
      icon: null,
      parent: { type: "data_source_id", data_source_id: ds.id, database_id: ds.database },
      in_trash: page.trashed,
      is_archived: page.trashed,
      is_locked: false,
      url: `https://www.notion.so/${encodeURIComponent(title.replace(/\s+/g, "-") || "Untitled")}-${norm(page.id)}`,
      public_url: null,
      properties,
    };
  }

  private dsJson(ds: FakeDataSource): unknown {
    const properties: Record<string, unknown> = {};
    for (const [name, p] of ds.properties) {
      const config =
        p.type === "select" || p.type === "multi_select"
          ? { options: p.options }
          : p.type === "status"
            ? { options: p.options, groups: [{ id: shortId(), name: "To-do", color: "gray", option_ids: p.options.slice(0, 2).map((o) => o.id) }] }
            : p.type === "number"
              ? { format: "number" }
              : {};
      properties[name] = { id: p.id, name, type: p.type, description: null, [p.type]: config };
    }
    return {
      object: "data_source",
      id: ds.id,
      title: richText(ds.title),
      description: [],
      parent: { type: "database_id", database_id: ds.database },
      database_parent: { type: "page_id", page_id: "9e4b17a0-6c2d-81d8-b6e2-7f40c9a5e113" },
      is_inline: true,
      in_trash: false,
      properties,
    };
  }

  // ---------- Filters ----------

  private matches(page: FakePage, ds: FakeDataSource, filter: unknown): boolean {
    if (filter === undefined || filter === null) return true;
    const f = filter as Record<string, unknown>;
    if (Array.isArray(f.and)) return f.and.every((x) => this.matches(page, ds, x));
    if (Array.isArray(f.or)) return f.or.some((x) => this.matches(page, ds, x));
    if (typeof f.timestamp === "string") {
      const at = f.timestamp === "created_time" ? page.created : page.edited;
      const cond = (f[f.timestamp] ?? {}) as Record<string, string>;
      if (cond.after) return at > Date.parse(cond.after);
      if (cond.on_or_after) return at >= Date.parse(cond.on_or_after);
      if (cond.before) return at < Date.parse(cond.before);
      if (cond.on_or_before) return at <= Date.parse(cond.on_or_before);
      throw new FakeError(400, "validation_error", "Unsupported timestamp filter in the fake.");
    }
    if (typeof f.property !== "string") throw new FakeError(400, "validation_error", "body.filter.property should be defined.");
    const entry = ds.properties.get(f.property) ? ([f.property, ds.properties.get(f.property)!] as const) : [...ds.properties].find(([, p]) => p.id === f.property);
    if (!entry) throw new FakeError(400, "validation_error", `Could not find property with name or id: ${f.property}`);
    const [name, prop] = entry;
    const kinds = Object.keys(f).filter((k) => k !== "property");
    const kind = kinds[0];
    const fits = kind === prop.type || (kind === "rich_text" && (prop.type === "title" || prop.type === "url" || prop.type === "email" || prop.type === "phone_number"));
    if (kinds.length !== 1 || !kind || !fits) {
      throw new FakeError(400, "validation_error", `body.filter.${kind ?? "?"} is not supported for the property type ${prop.type}.`);
    }
    const cond = f[kind] as Record<string, unknown>;
    const value = (page.values[name] as Record<string, unknown> | undefined)?.[prop.type];
    const text = prop.type === "status" || prop.type === "select" ? ((value as { name?: string } | null)?.name ?? "") : prop.type === "title" || prop.type === "rich_text" ? plain(value) : value;
    if ("equals" in cond) return prop.type === "date" ? (value as { start?: string } | null)?.start === cond.equals : text === cond.equals;
    if ("does_not_equal" in cond) return text !== cond.does_not_equal;
    if ("contains" in cond) {
      if (prop.type === "multi_select") return (value as Array<{ name: string }>).some((o) => o.name === cond.contains);
      return String(text ?? "").includes(String(cond.contains));
    }
    if ("does_not_contain" in cond) {
      if (prop.type === "multi_select") return !(value as Array<{ name: string }>).some((o) => o.name === cond.does_not_contain);
      return !String(text ?? "").includes(String(cond.does_not_contain));
    }
    if ("is_empty" in cond) return text === "" || text === null || (Array.isArray(text) && text.length === 0);
    if ("is_not_empty" in cond) return !(text === "" || text === null || (Array.isArray(text) && text.length === 0));
    if ("greater_than" in cond) return typeof value === "number" && value > Number(cond.greater_than);
    if ("less_than" in cond) return typeof value === "number" && value < Number(cond.less_than);
    throw new FakeError(400, "validation_error", "Unsupported filter condition in the fake.");
  }

  // ---------- HTTP ----------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown = undefined;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        return this.send(res, 400, { object: "error", status: 400, code: "invalid_json", message: "Error parsing JSON body." });
      }
    }
    const auth = req.headers.authorization;
    const bot = auth === `Bearer ${this.token}` ? this.botId : auth === `Bearer ${this.otherToken}` ? this.otherBotId : undefined;
    const seen: SeenRequest = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      body,
      version: req.headers["notion-version"] as string | undefined,
      authorized: bot !== undefined,
      ...(bot ? { bot } : {}),
    };
    // Files are served without the API's bearer (a signed link)
    if (url.pathname.startsWith("/files/")) {
      const data = this.files.get(decodeURIComponent(url.pathname.slice("/files/".length)));
      if (!data) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/zip", "content-length": String(data.length) }).end(data);
      return;
    }
    this.requests.push(seen);
    const held = this.holds.find((h) => h.when(seen));
    if (held) {
      held.reached();
      await held.gate;
    }
    const fault = this.faults.findIndex((f) => !f.when || f.when(seen));
    if (fault >= 0) {
      const f = this.faults.splice(fault, 1)[0]!;
      const headers: Record<string, string> = f.retryAfter !== undefined ? { "retry-after": String(f.retryAfter) } : {};
      return this.send(res, f.status, { object: "error", status: f.status, code: f.code, message: `fake ${f.code}` }, headers);
    }
    if (!seen.authorized) return this.send(res, 401, { object: "error", status: 401, code: "unauthorized", message: "API token is invalid." });
    if (!seen.version) return this.send(res, 400, { object: "error", status: 400, code: "missing_version", message: "Notion-Version header failed validation." });
    try {
      const answer = this.route(seen);
      return this.send(res, 200, answer);
    } catch (err) {
      if (err instanceof FakeError) return this.send(res, err.status, { object: "error", status: err.status, code: err.code, message: err.message, request_id: randomUUID() });
      return this.send(res, 500, { object: "error", status: 500, code: "internal_server_error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  private send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(text);
  }

  private notFound(id: string): never {
    throw new FakeError(404, "object_not_found", `Could not find object with ID: ${id}. Make sure the relevant pages and databases are shared with your integration.`);
  }

  private route(r: SeenRequest): unknown {
    const parts = r.path.split("/").filter(Boolean);
    if (parts[0] !== "v1") throw new FakeError(400, "invalid_request_url", "Invalid request URL.");
    const [, area, id, sub] = parts;
    if (r.method === "GET" && area === "users" && id === "me") {
      const other = r.bot === this.otherBotId;
      return { object: "user", id: other ? this.otherBotId : this.botId, name: other ? "Automation" : "Ergando", avatar_url: null, type: "bot", bot: { owner: { type: "workspace", workspace: true }, workspace_name: "Test" } };
    }
    if (r.method === "GET" && area === "users" && id) {
      if (!this.userInfo) throw new FakeError(403, "restricted_resource", "Insufficient permissions for this endpoint.");
      if (norm(id) === norm(this.botId)) return { object: "user", id: this.botId, name: "Ergando", avatar_url: null, type: "bot", bot: {} };
      if (norm(id) === norm(this.otherBotId)) return { object: "user", id: this.otherBotId, name: "Automation", avatar_url: null, type: "bot", bot: {} };
      if (norm(id) === norm(this.humanId)) return { object: "user", id: this.humanId, name: "Marie Muster", avatar_url: null, type: "person", person: {} };
      this.notFound(id);
    }
    if (r.method === "GET" && area === "databases" && id) {
      const db = this.databases.get(norm(id));
      if (!db || !this.visible(db.id)) this.notFound(id);
      return {
        object: "database",
        id: db.id,
        title: richText(db.title),
        parent: { type: "page_id", page_id: "9e4b17a0-6c2d-81d8-b6e2-7f40c9a5e113" },
        is_inline: true,
        in_trash: false,
        data_sources: db.sources.map((s) => ({ id: s, name: this.dataSources.get(norm(s))?.title ?? "" })),
      };
    }
    if (area === "data_sources" && id) {
      const ds = this.dataSources.get(norm(id));
      if (!ds || !this.visible(ds.id) || !this.visible(ds.database)) this.notFound(id);
      if (r.method === "GET" && !sub) return this.dsJson(ds);
      if (r.method === "POST" && sub === "query") return this.query(ds, r);
    }
    if (area === "pages" && r.method === "POST" && !id) return this.create(r);
    if (area === "pages" && id) {
      const page = this.pages.get(norm(id));
      if (!page || !this.visible(page.id) || !this.visible(page.ds)) this.notFound(id);
      if (r.method === "GET" && !sub) return this.pageJson(page);
      if (r.method === "PATCH" && !sub) {
        const props = (r.body as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
        const ds = this.ds(page.ds);
        const next: Record<string, unknown> = {};
        for (const [name, v] of Object.entries(props)) {
          const real = ds.properties.has(name) ? name : ([...ds.properties].find(([, p]) => p.id === name)?.[0] ?? name);
          next[real] = this.inputValue(ds, name, v);
        }
        Object.assign(page.values, next);
        page.edited = this.tick();
        page.editedBy = r.bot ?? this.botId;
        return this.pageJson(page);
      }
      if (sub === "markdown") {
        const version = r.query.get("markdown_version") ?? (r.body as { markdown_version?: string } | undefined)?.markdown_version;
        if (version && version !== "v2") throw new FakeError(400, "validation_error", "markdown_version v1 is not supported in this version.");
        if (r.method === "GET") return { object: "page_markdown", id: page.id, markdown: page.markdown, truncated: page.truncated ?? false, unknown_block_ids: page.unknownBlocks ?? [] };
        if (r.method === "PATCH") {
          const b = r.body as { type?: string; insert_content?: { content?: string; position?: { type?: string } } } | undefined;
          if (b?.type !== "insert_content" || typeof b.insert_content?.content !== "string") throw new FakeError(400, "validation_error", "body.type should be insert_content.");
          page.markdown = page.markdown ? `${page.markdown.replace(/\n+$/, "")}\n\n${b.insert_content.content}` : b.insert_content.content;
          page.edited = this.tick();
          page.editedBy = r.bot ?? this.botId;
          return { object: "page_markdown", id: page.id, markdown: page.markdown, truncated: false, unknown_block_ids: [] };
        }
      }
    }
    if (area === "comments" && r.method === "POST") {
      const b = r.body as { parent?: { page_id?: string }; markdown?: string; rich_text?: unknown } | undefined;
      const pageId = b?.parent?.page_id ?? "";
      const page = this.pages.get(norm(pageId));
      if (!page || !this.visible(page.id)) this.notFound(pageId);
      const markdown = typeof b?.markdown === "string" ? b.markdown : plain(b?.rich_text);
      if (!markdown) throw new FakeError(400, "validation_error", "body.markdown or body.rich_text should be defined.");
      const comment: FakeComment = { id: randomUUID(), page: page.id, markdown, by: r.bot ?? this.botId };
      this.comments.push(comment);
      return { object: "comment", id: comment.id, parent: { type: "page_id", page_id: page.id }, discussion_id: randomUUID(), created_by: { object: "user", id: comment.by }, rich_text: richText(markdown) };
    }
    throw new FakeError(400, "invalid_request_url", `The fake does not know ${r.method} ${r.path}.`);
  }

  private query(ds: FakeDataSource, r: SeenRequest): unknown {
    const b = (r.body ?? {}) as { filter?: unknown; sorts?: Array<{ timestamp?: string; property?: string; direction?: string }>; start_cursor?: string; page_size?: number };
    const size = b.page_size ?? 100;
    if (size > 100) throw new FakeError(400, "validation_error", "body.page_size should be ≤ 100.");
    let pages = [...this.pages.values()].filter((p) => norm(p.ds) === norm(ds.id) && !p.trashed && this.visible(p.id));
    pages = pages.filter((p) => this.matches(p, ds, b.filter));
    for (const s of [...(b.sorts ?? [])].reverse()) {
      const dir = s.direction === "descending" ? -1 : 1;
      if (s.timestamp === "last_edited_time") pages.sort((x, y) => dir * (x.edited - y.edited));
      else if (s.timestamp === "created_time") pages.sort((x, y) => dir * (x.created - y.created));
    }
    const from = b.start_cursor ? Number.parseInt(b.start_cursor.replace(/^c/, ""), 10) : 0;
    const slice = pages.slice(from, from + size);
    const names = r.query.getAll("filter_properties");
    // Without filter_properties a query carries only the title (Notion-Version 2026-12-01)
    const only = names.length > 0 ? new Set(names) : new Set([...ds.properties].filter(([, p]) => p.type === "title").map(([n]) => n));
    const more = from + size < pages.length;
    return {
      object: "list",
      results: slice.map((p) => this.pageJson(p, only)),
      next_cursor: more ? `c${from + size}` : null,
      has_more: more,
      type: "page_or_data_source",
      page_or_data_source: {},
      request_status: { type: "complete" },
    };
  }

  private create(r: SeenRequest): unknown {
    const b = (r.body ?? {}) as { parent?: { data_source_id?: string }; properties?: Record<string, unknown>; markdown?: string; markdown_version?: string };
    const dsId = b.parent?.data_source_id ?? "";
    const ds = this.dataSources.get(norm(dsId));
    if (!ds || !this.visible(ds.id)) this.notFound(dsId);
    if (b.markdown_version && b.markdown_version !== "v2") throw new FakeError(400, "validation_error", "markdown_version v1 is not supported in this version.");
    const id = dashed(randomBytes(16).toString("hex"));
    const at = this.tick();
    const by = r.bot ?? this.botId;
    const page: FakePage = { id, ds: ds.id, created: at, edited: at, createdBy: by, editedBy: by, trashed: false, values: {}, markdown: b.markdown ?? "" };
    for (const [name, prop] of ds.properties) page.values[name] = this.empty(prop);
    for (const [name, v] of Object.entries(b.properties ?? {})) {
      const real = ds.properties.has(name) ? name : ([...ds.properties].find(([, p]) => p.id === name)?.[0] ?? name);
      page.values[real] = this.inputValue(ds, name, v);
    }
    this.pages.set(norm(id), page);
    return this.pageJson(page);
  }
}

/** A fake on an ephemeral port, closed after `fn` */
export async function withFakeNotion<T>(fn: (fake: FakeNotion) => Promise<T>): Promise<T> {
  const fake = await new FakeNotion().start();
  try {
    return await fn(fake);
  } finally {
    await fake.close();
  }
}
