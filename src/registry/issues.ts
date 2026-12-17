// Validation problems as data: a path to the field, a stable code and an
// English message; the path points at the field, e.g.
// `triggers[1].fast_path.params.to`. An issue also carries the
// catalog key of its words and their parameters, so the API answers in the
// caller's language (src/i18n); `message` stays English for logs and the CLI.

import { t, type Locale, type MessageKey } from "../i18n/index.js";
import { LOCAL_PART_MESSAGE, MAIL_DOMAIN_MESSAGE, SECRET_REF_MESSAGE } from "./names.js";
import { HOST_PATTERN_MESSAGE } from "../egress/hosts.js";

export type IssueCode =
  /** A field the schema does not know (never silently dropped) */
  | "unknown_field"
  /** A required field is missing */
  | "missing"
  /** Wrong type, format or value */
  | "invalid"
  /** The same name twice where names must be unique */
  | "duplicate"
  /** A trigger or skill bundle asks for more than its agent allows (or an agent for more than a memory store's access list) */
  | "widens"
  /** A fast path needs something its trigger does not allow (or an agent binds a memory store whose access list leaves it out) */
  | "not_allowed"
  /** Refers to a source or skill bundle that does not exist */
  | "unknown_reference";

export type IssueParams = Readonly<Record<string, string | number>>;

export interface RegistryIssue {
  path: string;
  code: IssueCode;
  /** English; the API translates through `key` */
  message: string;
  key?: MessageKey;
  params?: IssueParams;
  /** The agent an issue belongs to when another save found it (a provider update) */
  context?: { agent: string };
}

/** `["triggers", 1, "fast_path"]` → `triggers[1].fast_path` */
export function formatPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else out += out ? `.${String(seg)}` : String(seg);
  }
  return out;
}

/** An issue whose words come from the catalog: English in `message`, any language through `key`. */
export function keyed(path: readonly PropertyKey[] | string, code: IssueCode, key: MessageKey, params?: IssueParams): RegistryIssue {
  return {
    path: typeof path === "string" ? path : formatPath(path),
    code,
    message: t("en", key, params),
    key,
    ...(params ? { params } : {}),
  };
}

/** An issue as the API shows it: path, code and the words in the caller's language. */
export function localizeIssue(issue: RegistryIssue, locale: Locale): { path: string; code: IssueCode; message: string } {
  if (!issue.key) return { path: issue.path, code: issue.code, message: issue.message };
  const words = t(locale, issue.key, issue.params);
  return { path: issue.path, code: issue.code, message: issue.context ? t(locale, "issue.in_agent", { agent: issue.context.agent, message: words }) : words };
}

/** The fixed messages of the schema (schema.ts), each with its catalog key. */
const SCHEMA_MESSAGES: Readonly<Record<string, MessageKey>> = {
  "use lowercase letters, digits and single hyphens (at most 64 characters)": "issue.name_format",
  "not a valid tool name (e.g. mail.forward)": "issue.tool_name",
  "not a valid email address": "issue.email",
  "a relative folder below the storage root, without '..' or a leading '/'": "issue.storage_path",
  "no control characters": "issue.control_chars",
  "not a valid regular expression": "issue.regex",
  // The very words schema.ts uses: any other words would leave the refusal untranslated
  [SECRET_REF_MESSAGE]: "issue.secret_ref",
  [HOST_PATTERN_MESSAGE]: "issue.host_pattern",
  "a duration like 45s, 30m or 2h": "issue.duration",
  "a duration like 30m, 12h or 7d": "issue.long_duration",
  "a size like 512m or 1g": "issue.size",
  "must be one of forward, save_attachments, mark_seen, move": "issue.fast_path_action",
  "must be one of imap, fake, webhook, cron, manual, smtp, mailverse, notion": "issue.source_kind",
  [MAIL_DOMAIN_MESSAGE]: "issue.mail_domain",
  [LOCAL_PART_MESSAGE]: "issue.local_part",
  "https is required, plain http only for local endpoints": "issue.https",
  "a Notion ID (32 hex digits) or a Notion link": "issue.notion_ref",
  "not a known time zone": "issue.time_zone",
  "not a valid cron expression": "issue.cron",
  "at most 300 models": "issue.models_max",
  "at most 300 models with prices": "issue.prices_max",
  // Messages that are keys already (input schemas of the catalog)
  "issue.datetime": "issue.datetime",
  "issue.time_zone": "issue.time_zone",
  "issue.status_list": "issue.status_list",
  "issue.not_mailbox": "issue.not_mailbox",
  "issue.library_interval": "issue.library_interval",
  "issue.library_kind": "issue.library_kind",
  "issue.tenant_id": "issue.tenant_id",
};

/** A fixed schema message in the caller's language; other text stays as it is. */
export function localizeMessage(message: string, locale: Locale): string {
  const key = SCHEMA_MESSAGES[message];
  return key ? t(locale, key) : message;
}

/** The part of a zod issue we read; kept structural so this file needs no zod types. */
interface ZodLikeIssue {
  code: string;
  path: readonly PropertyKey[];
  message: string;
  keys?: readonly string[];
  input?: unknown;
  expected?: unknown;
  origin?: unknown;
  minimum?: unknown;
  maximum?: unknown;
  inclusive?: boolean;
  values?: readonly unknown[];
}

/** The kind of value zod got, for "expected …, received …". */
function received(input: unknown): string {
  if (Array.isArray(input)) return "array";
  if (input === null) return "null";
  // A query value like "abc" coerced to a number is NaN: "received number" would say nothing
  if (typeof input === "number" && !Number.isFinite(input)) return Number.isNaN(input) ? "NaN" : "Infinity";
  return typeof input;
}

/** The catalog key of a zod issue the schema did not word itself. */
function zodKey(issue: ZodLikeIssue): { key: MessageKey; params?: IssueParams } | undefined {
  const fixed = SCHEMA_MESSAGES[issue.message];
  if (fixed) return { key: fixed };
  const limit = (v: unknown): string | number => (typeof v === "number" ? v : String(v));
  // count chooses the singular or plural form ("at least 1 entry")
  const n = (v: unknown): number => (typeof v === "number" ? v : Number(v));
  switch (issue.code) {
    case "invalid_type":
      return { key: "issue.invalid_type", params: { expected: String(issue.expected ?? "?"), received: received(issue.input) } };
    case "too_small":
      if (issue.origin === "string") return n(issue.minimum) <= 1 ? { key: "issue.empty" } : { key: "issue.too_short", params: { count: n(issue.minimum) } };
      if (issue.origin === "array" || issue.origin === "set") return { key: "issue.too_few", params: { count: n(issue.minimum) } };
      return issue.inclusive === false ? { key: "issue.more_than", params: { min: limit(issue.minimum) } } : { key: "issue.too_small", params: { min: limit(issue.minimum) } };
    case "too_big":
      if (issue.origin === "string") return { key: "issue.too_long", params: { count: n(issue.maximum) } };
      if (issue.origin === "array" || issue.origin === "set") return { key: "issue.too_many", params: { count: n(issue.maximum) } };
      return issue.inclusive === false ? { key: "issue.less_than", params: { max: limit(issue.maximum) } } : { key: "issue.too_big", params: { max: limit(issue.maximum) } };
    case "invalid_value":
      return { key: "issue.one_of", params: { values: (issue.values ?? []).map((v) => JSON.stringify(v)).join(", ") } };
    default:
      return undefined;
  }
}

/** Turns zod issues into registry issues; needs `reportInput: true` to tell "missing" apart. */
export function fromZod(issues: readonly ZodLikeIssue[]): RegistryIssue[] {
  const out: RegistryIssue[] = [];
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys" && issue.keys) {
      for (const field of issue.keys) {
        out.push(keyed([...issue.path, field], "unknown_field", "issue.unknown_field", { field }));
      }
    } else if (issue.code === "invalid_type" && "input" in issue && issue.input === undefined) {
      out.push(keyed(issue.path, "missing", "issue.required"));
    } else {
      const known = zodKey(issue);
      // zod's own words stay where no key fits (e.g. a union without a message of ours)
      out.push(known ? keyed(issue.path, "invalid", known.key, known.params) : { path: formatPath(issue.path), code: "invalid", message: issue.message });
    }
  }
  return out;
}
