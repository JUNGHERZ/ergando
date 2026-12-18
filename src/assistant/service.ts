// The assistant: an Ergando agent in the web UI that operates
// Ergando through its own operations, the same tools Claude Code reaches over
// MCP. One message runs a loop of model turns; every tool call goes through the
// operation layer of REST and MCP (invoke) with the caller's identity, at most
// with standard rights (the cap), and by the tool policy of policy.ts: reads,
// versioned changes and dry runs run at once, deletes and whatever starts a
// run, costs money or acts outside become proposals the person runs with a
// click in the web UI, the rest is never offered. Every tool result reaches the
// model in a data block with a fresh nonce. At most 20 tool calls per message,
// 64 KB of a result to the model, five minutes per message.
//
// Whether a versioned change runs at once is decided per call
// against what is saved (guard.ts): an agent it creates is saved switched off,
// and a change that would start runs or lift a person's guard becomes a
// proposal whose card says why. A proposal whose body is larger than 64 KB is
// refused: the card shows its arguments whole.
//
// The conversation is saved after every step, so the web UI reads it while a
// message is still worked on (it polls assistant.conversation). A message
// holds its conversation with a token of its own and renews the hold while it
// works; it saves only while it holds it, and its tool calls get
// what is left of its five minutes. What came of a proposal needs no hold: it
// is set apart at once, also while a message is at work (store.ts), and a
// report sent twice is answered the same. What a message cost is returned with the
// answer and counted for system.metrics ("assistant"), the dry runs it ran
// apart, never against an agent's budget.

import { z } from "zod";
import { OpError, toolName, type Caller, type OpContext, type Operation } from "../api/catalog.js";
import { actorText, doorOf } from "../api/access.js";
import { t } from "../i18n/index.js";
import { say, textOf, type Text } from "../i18n/said.js";
import type { Effort, ModelTool, ModelTurn } from "../model/types.js";
import { invoke, zodIssues } from "../server/rest.js";
import { checkFilter, FILTER_TOOL, filterSystemPrompt, filterToolSchema, LIST_OPERATIONS, type FilterPlace } from "./filter.js";
import type { AssistantModel } from "./model.js";
import { judge, whyText, type Verdict } from "./guard.js";
import { operationOf, toolPolicy } from "./policy.js";
import { inReach } from "../api/group-access.js";
import { assistantTools, contextLine, cutText, dataBlock, prefixOf, systemPrompt, toolSchema } from "./prompt.js";
import {
  addDryrun,
  addUsage,
  decidedEntries,
  decide,
  emptyUsage,
  stripThinking,
  type Decided,
  type AssistantStore,
  type AssistantTotals,
  type ConversationDoc,
  type DryrunUsage,
  type Entry,
  type HistoryMessage,
  type ProposalRoute,
  type Target,
  type Usage,
} from "./store.js";

/** Tool calls one message may make, the proposals included */
export const MAX_TOOL_CALLS = 20;
/** How long one message may take, model turns and tool calls together */
export const ASK_DEADLINE_MS = 5 * 60_000;
/** A message holds its conversation this long past the last renewal of its hold, and past its deadline at first */
const BUSY_GRACE_MS = 60_000;
/** The longest a message holds its conversation past its deadline, while a tool call that ran over ends */
const BUSY_OVERRUN_MS = 5 * 60_000;
/** How often a message renews its hold while it works */
const BUSY_RENEW_MS = 30_000;
/** The largest body of a proposal: the card shows its arguments whole; a larger one the person makes in the web UI */
export const PROPOSAL_MAX_BYTES = 64 * 1024;
/** The longest message a person may send */
export const MESSAGE_MAX = 8000;
/** A conversation whose history grew past this takes no more messages: a new one begins */
export const HISTORY_MAX_BYTES = 600_000;
/** The entries a conversation keeps at most */
const ENTRIES_MAX = 2000;
/** Output per model turn: an answer, a call or two */
const ASK_MAX_TOKENS = 16_000;
const FILTER_MAX_TOKENS = 4_000;
/** What an outcome tells the model of a proposal's result */
const OUTCOME_MAX_BYTES = 8 * 1024;
/** A client may name the id of a conversation it begins (so it can read it while the first message runs) */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AssistantDeps {
  store: AssistantStore;
  /** The model: ERGANDO_ASSISTANT, else the default provider with LLM_MODEL (model.ts); tests give a fake one */
  resolve: () => AssistantModel | Promise<AssistantModel>;
  /** LLM_MAX_TOKENS: no turn asks for more */
  maxTokens: number;
  /** LLM_EFFORT */
  effort?: Effort;
  /** Tests: the clock */
  now?: () => Date;
  /** Tests: how often a message renews its hold on its conversation (default 30 s) */
  renewMs?: number;
}

/** The token a conversation belongs to: the start token, or a client token by its id */
export function ownerOf(caller: Caller): string {
  return caller.kind === "client" ? `client:${caller.id}` : caller.kind;
}

/** What the person's client reports of a proposal it ran or set aside */
export interface Outcome {
  proposal: string;
  state: "done" | "failed" | "dismissed";
  result?: unknown;
  error?: string;
}

export interface AskInput {
  conversation?: string;
  message?: string;
  place?: string;
  tz?: string;
  outcome?: Outcome;
}

/** A conversation as callers read it */
export interface ConversationView {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  /** A message is being worked on */
  busy: boolean;
  model: { provider: string; model: string } | null;
  entries: Entry[];
  usage: Usage;
}

export interface AskResult {
  conversation: ConversationView;
  /** The assistant's words in answer to this message */
  reply: string;
  /** What this message cost */
  usage: Usage;
}

export interface FilterResult {
  place: FilterPlace;
  filter: Record<string, unknown>;
  explanation: string;
  usage: Usage;
}

export type AssistantStatus =
  | { available: true; provider: string; model: string; setting: string | null }
  | { available: false; code: string; reason: Text; setting: string | null };

/** The usage of one model turn, its cost null when it is not known */
function turnUsage(turn: ModelTurn): Usage {
  return {
    turns: 1,
    tool_calls: 0,
    tokens_in: turn.usage.in,
    tokens_out: turn.usage.out,
    cache_read: turn.usage.cacheRead ?? 0,
    cache_write: turn.usage.cacheWrite ?? 0,
    cost_usd: typeof turn.costUsd === "number" ? turn.costUsd : null,
  };
}

function view(doc: ConversationDoc, now: Date): ConversationView {
  return {
    id: doc._id,
    title: doc.title,
    created_at: doc.created_at.toISOString(),
    updated_at: doc.updated_at.toISOString(),
    expires_at: doc.expires_at.toISOString(),
    busy: Boolean(doc.busy_until && doc.busy_until > now),
    model: doc.model ?? null,
    entries: decidedEntries(doc),
    usage: doc.usage,
  };
}

/** The object a call names, so the web UI can open it */
export function targetOf(op: Operation, args: Record<string, unknown>, body?: Record<string, unknown>): Target | undefined {
  const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
  const [area, verb] = op.name.split(".");
  if (verb === "list" || verb === "validate" || verb === "search" || verb === "kinds" || verb === "summary" || verb === "stores") return undefined;
  if (area === "agents") {
    const doc = args.agent && typeof args.agent === "object" ? (args.agent as Record<string, unknown>) : undefined;
    const saved = body?.agent && typeof body.agent === "object" ? (body.agent as Record<string, unknown>) : undefined;
    const name = text(args.name) ?? text(doc?.name) ?? text(saved?.name);
    return name ? { kind: "agent", name } : undefined;
  }
  if (area === "runs") return text(args.id) ? { kind: "run", name: text(args.id)! } : undefined;
  if (area === "sources") return text(args.name) ? { kind: "source", name: text(args.name)! } : undefined;
  if (area === "skills") return text(args.name) ? { kind: "skill", name: text(args.name)! } : undefined;
  if (area === "memory") {
    const store = text(args.store) ?? text(args.name);
    return store ? { kind: "memory", name: store } : undefined;
  }
  if (area === "handbook") return text(args.chapter) ? { kind: "chapter", name: text(args.chapter)! } : undefined;
  if (area === "mcp_servers") return text(args.name) ? { kind: "mcp_server", name: text(args.name)! } : undefined;
  return undefined;
}

/** The operation's own REST route with the arguments filled in: what the web UI calls when the person clicks */
export function routeOf(op: Operation, args: Record<string, unknown>): ProposalRoute | null {
  const rest: Record<string, unknown> = { ...args };
  // The two steps of a delete are the web UI's: a preview first, then the confirmation
  delete rest.confirm_token;
  let resolvable = true;
  const path = op.path.replace(/:(\w+)/g, (_all, name: string) => {
    const value = String(rest[name] ?? "");
    delete rest[name];
    // "." and ".." are segments a browser resolves away (encoded too: %2E counts as a dot), so the click would reach
    // another route than the card names; an empty one would shift the path as well
    if (value === "" || value === "." || value === "..") resolvable = false;
    return encodeURIComponent(value);
  });
  if (!resolvable) return null;
  if (op.method === "GET" || op.method === "DELETE") {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(rest)) {
      if (v === undefined || v === null) continue;
      query.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    }
    const q = query.toString();
    return { method: op.method, path, ...(q ? { query: q } : {}) };
  }
  return { method: op.method, path, body: JSON.stringify(rest) };
}

/** A tool result block of the history */
function toolResult(id: string, content: string, error = false): Record<string, unknown> {
  return { type: "tool_result", tool_use_id: id, content, ...(error ? { is_error: true } : {}) };
}

/** Adds the person's turn: to the last message when that is the person's already (a message after a failed turn) */
function appendUser(history: HistoryMessage[], blocks: unknown[]): void {
  const last = history.at(-1);
  if (last && last.role === "user" && Array.isArray(last.content)) last.content = [...(last.content as unknown[]), ...blocks];
  else history.push({ role: "user", content: blocks });
}

function parseHistory(doc: ConversationDoc): HistoryMessage[] {
  try {
    const parsed: unknown = JSON.parse(doc.history || "[]");
    return Array.isArray(parsed) ? (parsed as HistoryMessage[]) : [];
  } catch {
    return [];
  }
}

export class AssistantService {
  private seq = 0;

  constructor(private readonly deps: AssistantDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private entryId(): string {
    this.seq = (this.seq + 1) % 1_000_000;
    return `${this.now().getTime().toString(36)}-${this.seq.toString(36)}`;
  }

  /** Whether an assistant can run here, and with which model */
  async status(setting: string): Promise<AssistantStatus> {
    const model = await this.deps.resolve();
    const named = setting.trim() ? setting.trim() : null;
    if (!model.ok) return { available: false, code: model.code, reason: model.reason, setting: named };
    return { available: true, provider: model.provider, model: model.model, setting: named };
  }

  async totals(since: Date): Promise<AssistantTotals> {
    return this.deps.store.totals(since);
  }

  /** A conversation of the caller's token */
  async conversation(ctx: OpContext, id: string): Promise<ConversationView> {
    const now = this.now();
    const doc = await this.deps.store.get(id, ownerOf(ctx.caller), now);
    if (!doc) throw notFound(ctx, id);
    return view(doc, now);
  }

  /** One message (and/or the outcome of a proposal) to a conversation; a new one without an id */
  async ask(ctx: OpContext, input: AskInput, operations: readonly Operation[]): Promise<AskResult> {
    const owner = ownerOf(ctx.caller);
    const start = this.now();
    const busyUntil = new Date(start.getTime() + ASK_DEADLINE_MS + BUSY_GRACE_MS);
    // The model first: without one a message is refused before anything is stored (an outcome alone needs none)
    const model = input.message !== undefined ? await this.deps.resolve() : null;
    if (model && !model.ok) {
      throw OpError.translated(503, "assistant_unavailable", ctx.locale, "error.assistant_unavailable", { reason: say(ctx.locale, model.reason) });
    }
    // An outcome alone needs no hold on the conversation: it is set apart at once, also while a message is at work
    if (input.message === undefined && input.outcome && input.conversation) return this.report(ctx, owner, input.conversation, input.outcome, start);
    // An outcome belongs to a conversation that is there; a message may begin one
    const doc = await this.take(ctx, owner, input.conversation, start, busyUntil, input.outcome === undefined);
    let free = true;
    const hold = this.hold(doc, start);
    try {
      if (input.outcome) this.recordOutcome(ctx, doc, input.outcome, start);
      if (input.message === undefined || !model?.ok) {
        if (!(await this.deps.store.save(doc, this.now(), true))) throw superseded(ctx);
        return { conversation: view({ ...doc, busy_until: null, updated_at: this.now() }, this.now()), reply: "", usage: emptyUsage() };
      }
      const history = parseHistory(doc);
      if (Buffer.byteLength(doc.history, "utf8") > HISTORY_MAX_BYTES || doc.entries.length >= ENTRIES_MAX) {
        throw OpError.translated(409, "assistant_full", ctx.locale, "error.assistant_full");
      }
      const result = await this.loop(ctx, doc, history, input, model, operations, start);
      free = false;
      if (!(await this.deps.store.save(doc, this.now(), true))) throw superseded(ctx);
      // As saved, with what came of proposals while it worked
      const now = this.now();
      return { ...result, conversation: view({ ...doc, busy_until: null, updated_at: now }, now) };
    } finally {
      hold.stop();
      // Only while the message still holds it: a message another one took over writes nothing
      if (free) await this.deps.store.save(doc, this.now(), true).catch(() => undefined);
    }
  }

  /**
   * Renews the message's hold on its conversation while it works: a second message waits (409) instead
   * of taking a conversation whose message is still at work, never longer than BUSY_OVERRUN_MS past its deadline
   */
  private hold(doc: ConversationDoc, start: Date): { stop(): void } {
    const last = start.getTime() + ASK_DEADLINE_MS + BUSY_OVERRUN_MS;
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      const until = Math.min(this.now().getTime() + BUSY_GRACE_MS, last);
      if (doc.busy_until && until <= doc.busy_until.getTime()) return;
      busy = true;
      this.deps.store
        .extend(doc, new Date(until))
        .then((held) => {
          if (held) doc.busy_until = new Date(until);
        })
        .catch(() => undefined)
        .finally(() => {
          busy = false;
        });
    }, this.deps.renewMs ?? BUSY_RENEW_MS);
    timer.unref();
    return { stop: () => clearInterval(timer) };
  }

  /** The conversation taken for this message: an existing one of the token, or a new one (with the id the client chose) */
  private async take(ctx: OpContext, owner: string, id: string | undefined, now: Date, busyUntil: Date, mayBegin: boolean): Promise<ConversationDoc> {
    if (id) {
      const taken = await this.deps.store.take(id, owner, now, busyUntil);
      if (taken) return taken;
      if (await this.deps.store.get(id, owner, now)) throw OpError.translated(409, "assistant_busy", ctx.locale, "error.assistant_busy");
      // Not there: a client may begin a conversation under an id of its own choosing (a UUID), never under one in use
      if (!mayBegin || !UUID.test(id)) throw notFound(ctx, id);
      const made = await this.deps.store.create(owner, now, busyUntil, id);
      if (!made) throw notFound(ctx, id);
      return made;
    }
    const made = await this.deps.store.create(owner, now, busyUntil);
    if (!made) throw OpError.translated(500, "internal", ctx.locale, "error.internal");
    return made;
  }

  /**
   * What came of a proposal, alone: set apart without the hold of a message, so it is kept while a
   * message is at work and the card shows it at once. The same report again (a client that did not hear the
   * answer) is answered the same; another one for a decided proposal is 409
   */
  private async report(ctx: OpContext, owner: string, id: string, outcome: Outcome, now: Date): Promise<AskResult> {
    for (let attempt = 0; ; attempt++) {
      const doc = await this.deps.store.get(id, owner, now);
      if (!doc) throw notFound(ctx, id);
      const entry = decidedEntries(doc).find((e): e is Extract<Entry, { kind: "proposal" }> => e.kind === "proposal" && e.id === outcome.proposal);
      if (!entry) throw OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, "what.proposal"), name: outcome.proposal });
      if (entry.state !== "proposed") {
        if (entry.state === outcome.state) return { conversation: view(doc, this.now()), reply: "", usage: emptyUsage() };
        throw OpError.translated(409, "assistant_decided", ctx.locale, "error.assistant_decided", { state: entry.state });
      }
      const after = await this.deps.store.decideOne(id, owner, now, decision(entry, outcome, now));
      if (after) return { conversation: view(after, this.now()), reply: "", usage: emptyUsage() };
      // Decided meanwhile (another report, a message that folded it in): read again and answer by what it is now
      if (attempt >= 2) throw OpError.translated(409, "assistant_busy", ctx.locale, "error.assistant_busy");
    }
  }

  /** The person ran a proposal, or set it aside, with a message: the card shows it, and the model reads it with it */
  private recordOutcome(ctx: OpContext, doc: ConversationDoc, outcome: Outcome, now: Date): void {
    const at = doc.entries.findIndex((e) => e.kind === "proposal" && e.id === outcome.proposal);
    const entry = decidedEntries(doc)[at];
    if (!entry || entry.kind !== "proposal") throw OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, "what.proposal"), name: outcome.proposal });
    if (entry.state !== "proposed") {
      // The same report again changes nothing
      if (entry.state === outcome.state) return;
      throw OpError.translated(409, "assistant_decided", ctx.locale, "error.assistant_decided", { state: entry.state });
    }
    const d = decision(entry, outcome, now);
    doc.entries[at] = decide(entry, d);
    doc.pending.push(d.note);
  }

  /** The model turns of one message, with their tool calls, until the model answers without a call or a bound is hit */
  private async loop(
    ctx: OpContext,
    doc: ConversationDoc,
    history: HistoryMessage[],
    input: AskInput,
    model: Extract<AssistantModel, { ok: true }>,
    operations: readonly Operation[],
    start: Date,
  ): Promise<AskResult> {
    const store = this.deps.store;
    const message = input.message ?? "";
    // The operations this caller may call at all (a token limited to groups not those of the whole tenant)
    const tools: ModelTool[] = assistantTools(operations.filter((o) => doorOf(o, ctx.caller) === "ok"));
    const system = systemPrompt();
    // The thinking in the history fits only the prompt and tools it came from: under others (a new version,
    // other rights) the API refuses it, so it leaves the history for good, saved with this message
    const prefix = prefixOf(system, tools);
    if (doc.prefix !== prefix) {
      stripThinking(history);
      doc.prefix = prefix;
    }
    const text = `${contextLine({ place: input.place, locale: ctx.locale, now: start, tz: input.tz })}\n\n${message}`;
    appendUser(history, [...doc.pending.map((note) => ({ type: "text", text: note })), { type: "text", text }]);
    doc.pending = [];
    doc.entries.push({ id: this.entryId(), at: start.toISOString(), kind: "user", text: message });
    if (!doc.title) doc.title = message.replace(/\s+/g, " ").trim().slice(0, 80);
    doc.model = { provider: model.provider, model: model.model };
    // False once another message took the conversation over: this one saves nothing more and ends
    const sync = async (): Promise<boolean> => {
      doc.history = JSON.stringify(history);
      return store.save(doc, this.now(), false);
    };
    if (!(await sync())) throw superseded(ctx);

    const deadline = start.getTime() + ASK_DEADLINE_MS;
    let usage = emptyUsage();
    let calls = 0;
    // What the dry runs it ran cost
    let dryrun: DryrunUsage | undefined;
    let lost = false;
    // A call past the limit was refused: the model has one more turn to answer with what it has
    let limitHit = false;
    const replies: string[] = [];
    let failure: OpError | undefined;
    // The history went without its thinking after a refused request: once per message
    let stripped = false;
    const notice = (code: Extract<Entry, { kind: "notice" }>["code"], reason?: string): void => {
      doc.entries.push({ id: this.entryId(), at: this.now().toISOString(), kind: "notice", code, ...(reason ? { reason } : {}) });
    };
    const notRun = (id: string, name: string, why: string): unknown =>
      toolResult(id, dataBlock(`${name} not run`, JSON.stringify({ error: `not run: ${why}; answer the person with what you have` })), true);
    for (;;) {
      if (Buffer.byteLength(JSON.stringify(history), "utf8") > HISTORY_MAX_BYTES) {
        notice("full");
        break;
      }
      const left = deadline - this.now().getTime();
      if (left <= 0) {
        notice("deadline");
        break;
      }
      let turn: ModelTurn;
      try {
        turn = await model.call(
          {
            model: model.model,
            system,
            tools,
            messages: history,
            maxTokens: Math.min(this.deps.maxTokens, ASK_MAX_TOKENS),
            ...(this.deps.effort ? { effort: this.deps.effort } : {}),
            display: "omitted",
          },
          { signal: AbortSignal.timeout(left) },
        );
      } catch (err) {
        // A request the API refused (400) while the history holds thinking: a thinking block it no longer takes
        // (produced under another account or connection) fails every later message the same way, so the history
        // goes on without its thinking, for good, and the turn is asked once more
        if (!stripped && (err as { status?: unknown } | null)?.status === 400 && stripThinking(history)) {
          stripped = true;
          continue;
        }
        const reason = say(ctx.locale, textOf(err));
        notice("model_failed", reason);
        failure = OpError.translated(502, "assistant_model_failed", ctx.locale, "error.assistant_model_failed", { reason });
        break;
      }
      usage = addUsage(usage, turnUsage(turn));
      if (turn.provider !== undefined || turn.model !== undefined) doc.model = { provider: turn.provider ?? model.provider, model: turn.model ?? model.model };
      history.push({ role: "assistant", content: turn.content });
      if (turn.text.trim()) {
        replies.push(turn.text.trim());
        doc.entries.push({ id: this.entryId(), at: this.now().toISOString(), kind: "assistant", text: turn.text.trim() });
      }
      if (turn.toolCalls.length === 0) {
        if (turn.stopReason === "max_tokens") notice("cut");
        else if (turn.stopReason === "refusal") notice("refused");
        break;
      }
      // Every call of the turn gets its result, run or not: the history stays one the API takes
      const cut = turn.stopReason === "max_tokens";
      const lastChance = limitHit;
      const results: unknown[] = [];
      for (const call of turn.toolCalls) {
        if (cut) results.push(notRun(call.id, call.name, "the answer was cut at the token limit"));
        else if (lastChance) results.push(notRun(call.id, call.name, `the limit of ${MAX_TOOL_CALLS} tool calls per message is reached`));
        else if (this.now().getTime() >= deadline) results.push(notRun(call.id, call.name, "the time for this message is up"));
        else if (calls >= MAX_TOOL_CALLS) {
          limitHit = true;
          results.push(notRun(call.id, call.name, `the limit of ${MAX_TOOL_CALLS} tool calls per message is reached`));
        } else {
          calls++;
          // What is left of the message's time: a tool call that honours it (a dry run) stops there
          const signal = AbortSignal.timeout(Math.max(1, deadline - this.now().getTime()));
          results.push(
            await this.callTool(ctx, doc, call, operations, signal, (spent) => {
              dryrun = addDryrun(dryrun, spent);
            }),
          );
        }
      }
      usage = { ...usage, tool_calls: calls };
      history.push({ role: "user", content: results });
      if (!(await sync())) {
        lost = true;
        break;
      }
      if (cut) {
        notice("cut");
        break;
      }
      if (lastChance) {
        notice("tool_limit");
        break;
      }
      if (this.now().getTime() >= deadline) {
        notice("deadline");
        break;
      }
    }
    if (dryrun) usage = { ...usage, dryrun };
    doc.history = JSON.stringify(history);
    doc.usage = addUsage(doc.usage, usage);
    // Paid either way: also a message another one took over counts
    await store.record({
      at: this.now(),
      owner: doc.owner,
      kind: "ask",
      provider: doc.model?.provider ?? model.provider,
      model: doc.model?.model ?? model.model,
      conversation: doc._id,
      ...usage,
    });
    const cost = usage.cost_usd === null ? "Kosten unbekannt" : `${usage.cost_usd.toFixed(6)} USD`;
    const dry = dryrun ? `, Trockenläufe ${dryrun.runs} (${dryrun.cost_usd === null ? "Kosten unbekannt" : `${dryrun.cost_usd.toFixed(6)} USD`})` : "";
    console.log(`[assistant] Gespräch ${doc._id} (${actorText(ctx.caller)}): ${usage.turns} Durchgang/Durchgänge, ${calls} Werkzeugaufruf(e), ${cost}${dry}`);
    if (lost) {
      console.log(`[assistant] Gespräch ${doc._id}: eine andere Nachricht hat es übernommen; diese speichert nichts mehr`);
      throw superseded(ctx);
    }
    if (failure) {
      if (!(await store.save(doc, this.now(), true))) throw superseded(ctx);
      throw failure;
    }
    const now = this.now();
    return { conversation: view({ ...doc, busy_until: null, updated_at: now }, now), reply: replies.join("\n\n"), usage };
  }

  /**
   * One tool call of the model: run, proposed or refused, its result in a data block. `signal` ends with the
   * message's time; `spent` gets what a dry run it ran cost.
   */
  private async callTool(
    ctx: OpContext,
    doc: ConversationDoc,
    call: ModelTurn["toolCalls"][number],
    operations: readonly Operation[],
    signal: AbortSignal,
    spent: (dryrun: DryrunUsage) => void,
  ): Promise<unknown> {
    const at = (): string => this.now().toISOString();
    const op = operationOf(operations, call.name);
    const policy = op ? toolPolicy(op) : "never";
    if (!op || policy === "never") {
      doc.entries.push({ id: this.entryId(), at: at(), kind: "tool", op: op?.name ?? call.name, ok: false, status: 403, refused: true });
      console.log(`[assistant] ${op?.name ?? call.name} abgelehnt (${actorText(ctx.caller)}): kein Werkzeug des Assistenten`);
      return toolResult(
        call.id,
        dataBlock(
          `refusal of ${call.name}`,
          JSON.stringify({ error: `${call.name} is not a tool of the assistant: tokens, the vault, providers, webhooks, libraries, and changing, signing in at and pinning external MCP servers stay with the person` }),
        ),
        true,
      );
    }
    // Only what the model was offered: an operation closed to the person's token (a token limited to
    // groups, or the admin token) is neither run nor proposed, as REST and MCP refuse it
    const door = doorOf(op, ctx.caller);
    if (door !== "ok") {
      const error = t(ctx.locale, door === "admin_only" ? "error.admin_only" : door === "group_scope" ? "error.group_scope" : "error.tenant_only");
      doc.entries.push({ id: this.entryId(), at: at(), kind: "tool", op: op.name, ok: false, status: 403, error });
      console.log(`[assistant] ${op.name} abgelehnt (${actorText(ctx.caller)}): ${door}`);
      return toolResult(
        call.id,
        dataBlock(`refusal of ${call.name}`, JSON.stringify({ error: `${call.name} was not offered to you: the person's token may not call it (${door}), so it is neither run nor proposed`, code: door })),
        true,
      );
    }
    if ("_invalid_arguments" in call.args) {
      doc.entries.push({ id: this.entryId(), at: at(), kind: "tool", op: op.name, ok: false, status: 400, error: t(ctx.locale, "error.invalid_input") });
      return toolResult(call.id, dataBlock(`error of ${op.name}`, JSON.stringify({ error: "the arguments were no JSON object" })), true);
    }
    // What the call does against what is saved decides whether it runs at once (guard.ts)
    const verdict = await judge(ctx, op, call.args, policy);
    const args = verdict.args ?? call.args;
    if (verdict.way === "refuse" && verdict.refusal) {
      // Refused before it runs or is proposed (a value in a secret field): the row keeps no argument of it
      const r = verdict.refusal;
      doc.entries.push({ id: this.entryId(), at: at(), kind: "tool", op: op.name, ok: false, status: r.status, error: r.error });
      console.log(`[assistant] ${op.name} abgelehnt (${actorText(ctx.caller)}): ${r.status}`);
      return toolResult(call.id, dataBlock(`error of ${op.name} (not run, not proposed)`, JSON.stringify(r.body)), true);
    }
    if (verdict.way === "propose") return this.propose(ctx, doc, call.id, op, args, verdict);
    // Run at once, through the operation layer of REST and MCP: the caller's identity, at most standard rights
    const res = await invoke(op, ctx.rt, ctx.locale, args, ctx.caller, "assistant", "standard", signal);
    const ok = res.status < 400;
    const target = targetOf(op, args, res.body);
    const error = typeof res.body.error === "string" ? res.body.error : undefined;
    doc.entries.push({ id: this.entryId(), at: at(), kind: "tool", op: op.name, ok, status: res.status, ...(target ? { target } : {}), ...(!ok && error ? { error } : {}) });
    console.log(`[assistant] ${op.name} (${actorText(ctx.caller)}): ${res.status}`);
    // A dry run's model calls are the message's costs too, apart from the assistant's own turns
    if (ok && op.name === "agents.dryrun") {
      const dry = dryrunSpent(res.body);
      if (dry) spent(dry);
    }
    const label = ok ? `result of ${op.name}` : `error of ${op.name} (HTTP ${res.status})`;
    const body = ok && verdict.note ? { ...res.body, assistant_note: verdict.note } : res.body;
    return toolResult(call.id, dataBlock(label, cutText(JSON.stringify(body))), !ok);
  }

  /**
   * A call the person decides: a card with the operation, its arguments whole and, for a change, why it needs the
   * click; the entries of the vault whose value the person sets there, and the host it connects to
   */
  private propose(ctx: OpContext, doc: ConversationDoc, callId: string, op: Operation, args: Record<string, unknown>, verdict: Pick<Verdict, "why" | "secrets" | "reach">): unknown {
    const why = verdict.why;
    const secrets = verdict.secrets ?? [];
    const at = (): string => this.now().toISOString();
    const { confirm_token: _drop, ...given } = args;
    const parsed = op.input.safeParse(given, { reportInput: true });
    if (!parsed.success) {
      const issues = zodIssues(parsed.error, ctx.locale);
      doc.entries.push({ id: this.entryId(), at: at(), kind: "tool", op: op.name, ok: false, status: 400, error: issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ") });
      return toolResult(callId, dataBlock(`error of ${op.name} (not proposed)`, JSON.stringify({ error: t(ctx.locale, "error.invalid_input"), issues })), true);
    }
    const route = routeOf(op, given);
    if (!route) {
      doc.entries.push({ id: this.entryId(), at: at(), kind: "tool", op: op.name, ok: false, status: 400, error: t(ctx.locale, "error.invalid_input") });
      return toolResult(callId, dataBlock(`error of ${op.name} (not proposed)`, JSON.stringify({ error: "a name or id in the path is empty, \".\" or \"..\"" })), true);
    }
    // The card shows what the click sends, whole: a body larger than that is the person's to make in the web UI
    const bytes = Buffer.byteLength(JSON.stringify(given), "utf8");
    if (bytes > PROPOSAL_MAX_BYTES) {
      doc.entries.push({ id: this.entryId(), at: at(), kind: "tool", op: op.name, ok: false, status: 413, error: t(ctx.locale, "error.assistant_proposal_too_large", { max: PROPOSAL_MAX_BYTES / 1024 }) });
      console.log(`[assistant] ${op.name} nicht vorgeschlagen (${actorText(ctx.caller)}): ${bytes} Bytes`);
      const error = `not proposed: its arguments hold ${bytes} bytes, more than a proposal's card shows whole (${PROPOSAL_MAX_BYTES} bytes). Ask the person to do it in the web UI, or propose it in smaller parts.`;
      return toolResult(callId, dataBlock(`error of ${op.name} (not proposed)`, JSON.stringify({ error })), true);
    }
    const id = this.entryId();
    const target = targetOf(op, given);
    doc.entries.push({
      id,
      at: at(),
      kind: "proposal",
      op: op.name,
      args: JSON.stringify(given, null, 2),
      route,
      destructive: op.effect === "delete" || Boolean(op.destructive),
      ...(target ? { target } : {}),
      ...(why.length > 0 ? { why } : {}),
      ...(secrets.length > 0 ? { secrets } : {}),
      ...(verdict.reach ? { reach: verdict.reach } : {}),
      state: "proposed",
    });
    const reasons = why.map(whyText);
    console.log(`[assistant] ${op.name} vorgeschlagen (${actorText(ctx.caller)}): wartet auf einen Klick${reasons.length > 0 ? ` (${reasons.join("; ")})` : ""}`);
    return toolResult(
      callId,
      dataBlock(
        `${op.name} proposed`,
        JSON.stringify({
          proposed: true,
          proposal: id,
          operation: op.name,
          ...(reasons.length > 0 ? { needs_the_person_because: reasons } : {}),
          ...(secrets.length > 0
            ? {
                secrets_set_by_the_person: secrets.map((x) => `${x.field}: ${x.vault}/${x.entry}`),
                secrets_note: "The document names these entries of the vault. The person types each value on the card (\"Set value\"); it never passes through you, so never ask for it in the chat.",
              }
            : {}),
          ...(verdict.reach ? { connects_to: verdict.reach.host } : {}),
          note: "Nothing has happened yet: the person sees a card with this call and decides with a click. Do not call it again; you learn the outcome later.",
        }),
      ),
    );
  }

  /** "Filter with a sentence": the sentence as a filter of runs.list or agents.list */
  async filter(ctx: OpContext, input: { place: FilterPlace; sentence: string; tz?: string }, operations: readonly Operation[]): Promise<FilterResult> {
    const model = await this.deps.resolve();
    if (!model.ok) throw OpError.translated(503, "assistant_unavailable", ctx.locale, "error.assistant_unavailable", { reason: say(ctx.locale, model.reason) });
    const listOp = operations.find((o) => o.name === LIST_OPERATIONS[input.place]);
    if (!listOp) throw OpError.translated(500, "internal", ctx.locale, "error.internal");
    const { $schema: _schema, ...schema } = z.toJSONSchema(filterToolSchema(listOp, input.place), { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    const tool: ModelTool = {
      name: FILTER_TOOL,
      description: `Set the filter of ${listOp.name} and say in one line what it shows. The fields are those of ${listOp.name}: ${listOp.description}`,
      input_schema: toolSchema({ ...schema, type: "object" }),
    };
    const now = this.now();
    const names = await namesOf(ctx);
    const text = `${contextLine({ locale: ctx.locale, now, tz: input.tz })}\n\n${dataBlock("names in this Ergando", names)}\n\nThe sentence: ${input.sentence}`;
    let turn: ModelTurn;
    try {
      turn = await model.call(
        {
          model: model.model,
          system: filterSystemPrompt(input.place),
          tools: [tool],
          messages: [{ role: "user", content: [{ type: "text", text }] }],
          maxTokens: Math.min(this.deps.maxTokens, FILTER_MAX_TOKENS),
          effort: "low",
          display: "omitted",
        },
        { signal: AbortSignal.timeout(60_000) },
      );
    } catch (err) {
      throw OpError.translated(502, "assistant_model_failed", ctx.locale, "error.assistant_model_failed", { reason: say(ctx.locale, textOf(err)) });
    }
    const usage = turnUsage(turn);
    await this.deps.store.record({ at: this.now(), owner: ownerOf(ctx.caller), kind: "filter", provider: turn.provider ?? model.provider, model: turn.model ?? model.model, ...usage });
    const call = turn.toolCalls.find((c) => c.name === FILTER_TOOL);
    if (!call) throw OpError.translated(422, "filter_none", ctx.locale, "error.filter_none");
    const checked = checkFilter(listOp, input.place, call.args);
    if (!checked.ok) {
      const issues = zodIssues(new z.ZodError(checked.issues), ctx.locale);
      throw OpError.translated(422, "filter_invalid", ctx.locale, "error.filter_invalid", { issues: issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ") }, { issues });
    }
    return { place: input.place, filter: checked.filter, explanation: checked.explanation, usage };
  }
}

function notFound(ctx: OpContext, id: string): OpError {
  return OpError.translated(404, "not_found", ctx.locale, "error.not_found", { what: t(ctx.locale, "what.conversation"), name: id });
}

/** What came of a proposal, as its card and the model read it */
function decision(entry: Extract<Entry, { kind: "proposal" }>, outcome: Outcome, now: Date): Decided {
  const result = outcome.result === undefined ? "" : cutText(JSON.stringify(outcome.result), OUTCOME_MAX_BYTES);
  const line = outcome.state === "failed" ? (outcome.error ?? "").slice(0, 500) : outcome.state === "done" ? result.slice(0, 300) : undefined;
  const note = {
    proposal: entry.id,
    operation: entry.op,
    outcome: outcome.state === "done" ? "the person ran it" : outcome.state === "failed" ? "the person ran it and it failed" : "the person set it aside; it did not run",
    ...(result ? { result: JSON.parse(cutJson(result)) as unknown } : {}),
    ...(outcome.error ? { error: outcome.error.slice(0, 2000) } : {}),
  };
  return {
    proposal: entry.id,
    state: outcome.state,
    at: now.toISOString(),
    ...(line !== undefined ? { outcome: line } : {}),
    note: dataBlock(`outcome of proposal ${entry.id} (${entry.op})`, JSON.stringify(note)),
  };
}

/** Another message took the conversation over while this one ran past its time: nothing more of it was kept */
function superseded(ctx: OpContext): OpError {
  return OpError.translated(409, "assistant_superseded", ctx.locale, "error.assistant_superseded");
}

/** What a dry run's answer says it cost: its totals, as a real run would book them */
function dryrunSpent(body: Record<string, unknown>): DryrunUsage | null {
  const totals = body.totals as Record<string, unknown> | undefined;
  if (!totals || typeof totals !== "object") return null;
  const n = (key: string): number => (typeof totals[key] === "number" ? (totals[key] as number) : 0);
  return {
    runs: 1,
    turns: n("turns"),
    tokens_in: n("tokens_in"),
    tokens_out: n("tokens_out"),
    cache_read: n("cache_read"),
    cache_write: n("cache_write"),
    cost_usd: typeof totals.cost_usd === "number" ? totals.cost_usd : null,
  };
}

/** A JSON text cut by cutText is no JSON any more: then it goes on as a string */
function cutJson(text: string): string {
  try {
    JSON.parse(text);
    return text;
  } catch {
    return JSON.stringify(text);
  }
}

/** The names a filter may use: agents with their triggers, sources and tools, the sources, the skill bundles */
async function namesOf(ctx: OpContext): Promise<string> {
  const [allAgents, allSources, skills] = await Promise.all([ctx.rt.agentRegistry.listAgents(), ctx.rt.agentRegistry.listSources(), ctx.rt.agentRegistry.listSkills()]);
  // A token limited to groups: the agents and sources of its groups
  const agents = inReach(ctx, allAgents);
  const sources = inReach(ctx, allSources);
  const lines: string[] = ["agents:"];
  for (const a of agents.slice(0, 300)) {
    const triggers = a.spec.triggers.map((tr) => `${tr.id}→${tr.source}`).join(", ");
    lines.push(`- ${a.name}: ${a.spec.description.replace(/\s+/g, " ").slice(0, 100)} (triggers: ${triggers}; tools: ${a.spec.tools.join(", ")})`);
  }
  lines.push("sources:");
  for (const s of sources.slice(0, 300)) lines.push(`- ${s.name} (${s.spec.kind})`);
  lines.push("skill bundles:");
  for (const s of skills.slice(0, 300)) lines.push(`- ${s.name}`);
  return lines.join("\n");
}
