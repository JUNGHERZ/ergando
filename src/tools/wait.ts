// Waiting in a run: an agent puts its run to sleep and says
// what wakes it. Until then the run costs no tokens and holds no place in the
// pool. The runner handles these tools itself (src/engine/runner.ts): the call
// becomes a wait in `waits`, the run goes to `waiting`, and the call's result
// comes when it wakes, saying why. Here they are defined for the model, and
// their arguments are checked.

import type { ToolRegistry } from "./registry.js";
import type { WaitCheck, WaitKind } from "../core/run-log.js";
import { urlProblem } from "./watch-http.js";
import { WAIT_TOOL_NAMES } from "../registry/names.js";

/** The tools the runner turns into a sleep instead of calling them */
export const WAIT_TOOLS: ReadonlySet<string> = WAIT_TOOL_NAMES;

/** How often a watcher checks unless it says (and the agent's policy allows) */
export const DEFAULT_CHECK_MS = 5 * 60_000;

/** The shortest sleep: a timer of seconds would only spin */
export const MIN_WAIT_MS = 60_000;

export interface WaitPlan {
  kind: WaitKind;
  /** When it wakes by itself (a timer), or is checked first (a watcher; ISO-8601) */
  due_at: string;
  /** When it wakes at the latest */
  deadline: string;
  note?: string;
  /** A watcher: what it checks, and how often */
  check?: WaitCheck;
  every_ms?: number;
}

/** What a watcher may do, from the run's rights */
export interface WatchRights {
  max_wait_ms: number;
  min_check_ms: number;
  watch_hosts: readonly string[];
  /** The run may use its sandbox (sandbox.exec): a check may run a command there */
  sandbox?: boolean;
  /** The run's network now: a sandbox check keeps it */
  network?: "none" | "allowlist" | "public";
  /** With allowlist: the run's hosts and vaults now, which a sandbox check keeps too */
  allow_hosts?: readonly string[];
  vaults?: readonly string[];
}

const UNITS: Record<string, number> = { s: 1_000, sec: 1_000, m: 60_000, min: 60_000, h: 3_600_000, std: 3_600_000, d: 86_400_000, t: 86_400_000 };

/**
 * A span as a model writes it, in ms: minutes as a number, a figure with a
 * unit (90m, 2h, 1d, 1.5h) or ISO-8601 (PT2H, P1DT6H). Null when it is none.
 */
export function parseSpan(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw * 60_000 : null;
  if (typeof raw !== "string") return null;
  const text = raw.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 60_000;
  const simple = /^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|std|d|t)$/.exec(text);
  if (simple) return Number(simple[1]) * (UNITS[simple[2] ?? ""] ?? 0);
  const iso = /^p(?:(\d+)d)?(?:t(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?)?$/.exec(text);
  if (iso && text !== "p" && text !== "pt") {
    const [, d, h, m, s] = iso;
    return (Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(m ?? 0) * 60 + Number(s ?? 0)) * 1_000;
  }
  return null;
}

/** A wait.timer call: when it fires, or why it cannot */
export function planTimer(args: Record<string, unknown>, now: number, maxWaitMs: number): WaitPlan | { error: string } {
  const hasAfter = args.after !== undefined && args.after !== null && args.after !== "";
  const hasAt = args.at !== undefined && args.at !== null && args.at !== "";
  if (hasAfter === hasAt) return { error: "Genau eins von `after` (wie lange, etwa 90m, 2h, 1d) und `at` (bis wann, ISO-8601) angeben." };
  let due: number;
  if (hasAfter) {
    const span = parseSpan(args.after);
    if (span === null) return { error: `„${String(args.after).slice(0, 40)}“ ist keine Dauer: Minuten als Zahl oder etwa 90m, 2h, 1d.` };
    due = now + span;
  } else {
    due = parseTime(args.at) ?? NaN;
    if (!Number.isFinite(due)) return { error: `„${String(args.at).slice(0, 40)}“ ist kein Zeitpunkt nach ISO-8601 mit Zeitzone, etwa 2026-12-09T08:00:00+01:00 oder 2026-12-09T07:00:00Z.` };
  }
  if (due - now < MIN_WAIT_MS) return { error: "Kürzer als eine Minute schläft ein Lauf nicht; ohne Warten einfach weitermachen." };
  if (due - now > maxWaitMs) {
    return { error: `Länger als ${Math.round(maxWaitMs / 3_600_000)} Stunden darf dieser Agent nicht schlafen (policy.max_wait).` };
  }
  const note = typeof args.note === "string" ? args.note.trim().slice(0, 500) : "";
  const at = new Date(due).toISOString();
  return { kind: "timer", due_at: at, deadline: at, ...(note ? { note } : {}) };
}

/**
 * A point in time in strict ISO-8601 with a zone (Z or +01:00): without one
 * it would be read in the server's zone and wake at the wrong hour
 */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** A time as the model writes it, in ms; null when it is not strict ISO-8601 with a zone */
export function parseTime(raw: unknown): number | null {
  if (typeof raw !== "string" || !ISO_WITH_ZONE.test(raw.trim())) return null;
  const at = Date.parse(raw.trim());
  return Number.isFinite(at) ? at : null;
}

/** A point in time from a span or an ISO-8601 time with a zone, or null */
function pointOf(raw: unknown, now: number): number | null {
  const span = parseSpan(raw);
  if (span !== null) return now + span;
  return parseTime(raw);
}

/** One text or several, each cut and trimmed; empty ones dropped */
function texts(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  return list.map((x) => String(x).trim().slice(0, 200)).filter((x) => x.length > 0).slice(0, 10);
}

/** A wait.until call: the watcher it sets, or why it cannot */
export function planUntil(args: Record<string, unknown>, now: number, rights: WatchRights): WaitPlan | { error: string } {
  const kind = typeof args.check === "string" ? args.check.trim() : "";
  let check: WaitCheck;
  if (kind === "run") {
    const runId = typeof args.run_id === "string" ? args.run_id.trim() : "";
    if (!runId || runId.length > 64) return { error: "Für check: run fehlt `run_id`, der Lauf, auf dessen Ende gewartet wird." };
    check = { kind: "run", run_id: runId };
  } else if (kind === "sandbox") {
    if (!rights.sandbox) return { error: "Für check: sandbox braucht der Agent das Werkzeug sandbox.exec." };
    const command = typeof args.command === "string" ? args.command.trim() : "";
    if (!command || command.length > 4_000) return { error: "Für check: sandbox fehlt `command`, ein Befehl (höchstens 4000 Zeichen), der eine Zeile ausgibt, sobald es so weit ist." };
    check = {
      kind: "sandbox",
      command,
      network: rights.network ?? "none",
      ...(rights.network === "allowlist" ? { allow_hosts: [...(rights.allow_hosts ?? [])], vaults: [...(rights.vaults ?? [])] } : {}),
    };
  } else if (kind === "mail") {
    const from = texts(args.from_contains);
    const subject = texts(args.subject_contains);
    check = { kind: "mail", ...(from.length ? { from_contains: from } : {}), ...(subject.length ? { subject_contains: subject } : {}) };
  } else if (kind === "http") {
    const url = typeof args.url === "string" ? args.url.trim() : "";
    const problem = urlProblem(url, rights.watch_hosts);
    if (problem) return { error: problem };
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);
    const status = num(args.status);
    const greater = num(args.greater);
    const less = num(args.less);
    const jsonPath = typeof args.json_path === "string" && args.json_path.trim() ? args.json_path.trim().slice(0, 200) : undefined;
    if ((greater !== undefined || less !== undefined || args.equals !== undefined) && !jsonPath) return { error: "`equals`, `greater` und `less` brauchen `json_path`, den Pfad im JSON der Antwort (etwa order.status)." };
    const equals = typeof args.equals === "string" || typeof args.equals === "number" || typeof args.equals === "boolean" ? args.equals : undefined;
    check = {
      kind: "http",
      url,
      ...(status !== undefined ? { status } : {}),
      ...(typeof args.contains === "string" && args.contains ? { contains: args.contains.slice(0, 200) } : {}),
      ...(jsonPath ? { json_path: jsonPath } : {}),
      ...(equals !== undefined ? { equals: typeof equals === "string" ? equals.slice(0, 200) : equals } : {}),
      ...(greater !== undefined ? { greater } : {}),
      ...(less !== undefined ? { less } : {}),
      ...(args.changed === true || args.changed === "true" ? { changed: true } : {}),
    };
  } else {
    return { error: "`check` ist run (ein anderer Lauf endet), mail (eine Mail kommt), http (eine Seite antwortet wie erwartet) oder sandbox (ein Befehl in der Sandbox gibt eine Zeile aus)." };
  }
  const floor = Math.max(MIN_WAIT_MS, rights.min_check_ms);
  let every = Math.max(DEFAULT_CHECK_MS, floor);
  if (args.every !== undefined && args.every !== null && args.every !== "") {
    const span = parseSpan(args.every);
    if (span === null) return { error: `„${String(args.every).slice(0, 40)}“ ist keine Dauer für \`every\`: etwa 5m oder 1h.` };
    if (span < floor) return { error: `Öfter als alle ${Math.round(floor / 1000)} s prüft dieser Agent nicht (policy.min_check_interval).` };
    every = span;
  }
  const deadline = pointOf(args.deadline, now);
  if (deadline === null) return { error: "`deadline` fehlt oder ist unklar: bis wann gewartet wird, als Dauer wie 8h oder als Zeitpunkt nach ISO-8601 mit Zeitzone." };
  if (deadline - now < MIN_WAIT_MS) return { error: "Die Frist liegt weniger als eine Minute entfernt; ohne Warten einfach weitermachen." };
  if (deadline - now > rights.max_wait_ms) return { error: `Länger als ${Math.round(rights.max_wait_ms / 3_600_000)} Stunden darf dieser Agent nicht warten (policy.max_wait).` };
  const note = typeof args.note === "string" ? args.note.trim().slice(0, 500) : "";
  return {
    kind: "until",
    due_at: new Date(Math.min(now + every, deadline)).toISOString(),
    deadline: new Date(deadline).toISOString(),
    ...(note ? { note } : {}),
    check,
    every_ms: every,
  };
}

/** A key of a signal: printable, without spaces, at most 200 characters */
const SIGNAL_KEY = /^[\x21-\x7e]{1,200}$/;

/** A wait.event call: the signal it waits for, or why it cannot */
export function planEvent(args: Record<string, unknown>, now: number, maxWaitMs: number): WaitPlan | { error: string } {
  const key = typeof args.key === "string" ? args.key.trim() : "";
  if (!SIGNAL_KEY.test(key)) return { error: "`key` fehlt oder passt nicht: 1 bis 200 druckbare Zeichen ohne Leerzeichen, etwa auftrag-17-bezahlt." };
  const deadline = pointOf(args.deadline, now);
  if (deadline === null) return { error: "`deadline` fehlt oder ist unklar: bis wann gewartet wird, als Dauer wie 8h oder als Zeitpunkt nach ISO-8601 mit Zeitzone." };
  if (deadline - now < MIN_WAIT_MS) return { error: "Die Frist liegt weniger als eine Minute entfernt; ohne Warten einfach weitermachen." };
  if (deadline - now > maxWaitMs) return { error: `Länger als ${Math.round(maxWaitMs / 3_600_000)} Stunden darf dieser Agent nicht warten (policy.max_wait).` };
  const note = typeof args.note === "string" ? args.note.trim().slice(0, 500) : "";
  const at = new Date(deadline).toISOString();
  return { kind: "event", due_at: at, deadline: at, ...(note ? { note } : {}) };
}

export function registerWaitTools(reg: ToolRegistry): void {
  reg.register(
    {
      name: "wait.event",
      description:
        "Legt diesen Lauf schlafen, bis ein Signal mit diesem Schlüssel von außen kommt: über runs.signal (REST, MCP) oder einen Webhook der Quelle mit signal_key. Ein Signal, das schon vor dem Warten kam (bis zu 24 Stunden), weckt sofort. Zur `deadline` wacht der Lauf in jedem Fall auf; das Ergebnis sagt, warum, und bringt die Daten des Signals mit.",
      parameters: {
        type: "object",
        properties: {
          key: { type: "string", description: "Der Schlüssel des Signals, etwa auftrag-17-bezahlt (wer das Signal sendet, nennt denselben)" },
          deadline: { type: "string", description: "Bis wann gewartet wird: eine Dauer wie 8h oder ein Zeitpunkt nach ISO-8601 mit Zeitzone" },
          note: { type: "string", description: "Was du beim Aufwachen wissen willst; kommt mit dem Ergebnis zurück" },
        },
        required: ["key", "deadline"],
      },
    },
    async () => ({ ok: false, error: "wait.event wirkt nur in einem Lauf." }),
  );
  reg.register(
    {
      name: "wait.until",
      description:
        "Legt diesen Lauf schlafen, bis eine Bedingung eintritt, die Ergando selbst prüft, ohne Modell: `check: run` (ein anderer Lauf ist beendet), `check: mail` (eine neue Mail in der Quelle dieses Laufs passt) `check: http` (eine Seite antwortet wie erwartet; nur https und nur Hosts aus der Policy des Agenten) oder `check: sandbox` (ein Befehl in deiner Sandbox gibt eine Zeile aus; braucht sandbox.exec). Geprüft wird alle `every`, spätestens zur `deadline` wacht der Lauf auf; das Ergebnis dieses Aufrufs sagt, warum (Bedingung, Frist, Prüfung scheiterte immer wieder, Nachricht, Mensch), mit dem zuletzt gesehenen Wert.",
      parameters: {
        type: "object",
        properties: {
          check: { type: "string", enum: ["run", "mail", "http", "sandbox"], description: "Was geprüft wird" },
          command: { type: "string", description: "check sandbox: ein Befehl in deiner Sandbox; gibt er eine Zeile aus (Exit-Code 0), wacht der Lauf mit ihr auf" },
          run_id: { type: "string", description: "check run: der Lauf, auf dessen Ende gewartet wird" },
          from_contains: { type: "array", items: { type: "string" }, description: "check mail: der Absender enthält einen dieser Texte" },
          subject_contains: { type: "array", items: { type: "string" }, description: "check mail: der Betreff enthält einen dieser Texte" },
          url: { type: "string", description: "check http: die https-Adresse, die mit GET abgefragt wird" },
          status: { type: "number", description: "check http: der erwartete Status, etwa 200 (ohne jede Erwartung: ein Status 2xx)" },
          contains: { type: "string", description: "check http: ein Text, den die Antwort enthält" },
          json_path: { type: "string", description: "check http: ein Pfad im JSON der Antwort, etwa order.status" },
          equals: { type: "string", description: "check http mit json_path: der erwartete Wert" },
          greater: { type: "number", description: "check http mit json_path: der Wert ist größer als diese Zahl" },
          less: { type: "number", description: "check http mit json_path: der Wert ist kleiner als diese Zahl" },
          changed: { type: "boolean", description: "check http: der Wert (mit json_path) oder die Antwort hat sich seit der ersten Prüfung geändert" },
          every: { type: "string", description: "Wie oft geprüft wird, etwa 5m oder 1h (Vorgabe 5m, nie öfter als die Policy des Agenten erlaubt)" },
          deadline: { type: "string", description: "Bis wann gewartet wird: eine Dauer wie 8h oder ein Zeitpunkt nach ISO-8601" },
          note: { type: "string", description: "Was du beim Aufwachen wissen willst; kommt mit dem Ergebnis zurück" },
        },
        required: ["check", "deadline"],
      },
    },
    async () => ({ ok: false, error: "wait.until wirkt nur in einem Lauf." }),
  );
  reg.register(
    {
      name: "wait.timer",
      description:
        "Legt diesen Lauf schlafen, bis eine Zeit um ist („melde dich in einer Stunde wieder“). Solange er schläft, kostet er keine Tokens und belegt keinen Platz. Danach geht er mit seinem Verlauf weiter; das Ergebnis dieses Aufrufs sagt, warum er aufwachte: der Wecker, eine Nachricht an den Lauf oder ein Mensch. Genau eins von `after` und `at` angeben.",
      parameters: {
        type: "object",
        properties: {
          after: { type: "string", description: "Wie lange: Minuten als Zahl oder eine Dauer wie 30m, 2h, 1d (mindestens eine Minute, höchstens die längste Wartezeit des Agenten, Vorgabe 7 Tage)" },
          at: { type: "string", description: "Bis wann: ein Zeitpunkt nach ISO-8601, etwa 2026-12-09T08:00:00+01:00" },
          note: { type: "string", description: "Was du beim Aufwachen wissen willst; kommt mit dem Ergebnis zurück" },
        },
      },
    },
    // The runner turns the call into a sleep; called any other way it does nothing
    async () => ({ ok: false, error: "wait.timer wirkt nur in einem Lauf." }),
  );
}
