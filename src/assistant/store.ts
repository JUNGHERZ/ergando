// The assistant's conversations and what its model calls cost.
// A conversation belongs to the token that began it (the start token, or a
// client token by its id): only that token reads it or writes to it. It goes 30
// days after its last message (a TTL index on expires_at; reads also leave out
// one past it before the TTL monitor took it). The model's history is kept as
// JSON text: what a model or a tool sent may hold field names a document of the
// database must not have. The costs of each answer and filter are rows of
// their own, summed into system.metrics under "assistant" and never into the
// budget of an agent. The dry runs it runs cost too: they count apart, under
// `dryrun`, never in the agent's budget either.
//
// A message holds its conversation with a token of its own (busy_by):
// only while it holds it does it save, so a message that ran past its time
// never writes over the one that took the conversation after it. What came of a
// proposal needs no hold: it is set apart in `outcomes` with one
// update that finds the proposal still open, whatever message is at work; the
// card shows it at once, and the next message folds it into the entries and
// gives the model its note.
//
// A proposal may name entries of the vault whose value the person sets on its
// card (secrets) and the address an operation connects to (reach): the
// value itself never passes through the model or a conversation.

import { randomUUID } from "node:crypto";
import { MongoServerError, type Collection, type Db } from "mongodb";
import { uuidv7 } from "../core/ids.js";

/** A conversation goes this many days after its last message */
export const CONVERSATION_DAYS = 30;
/** The cost rows stay a little longer than the longest window of system.metrics (90 days) */
export const USAGE_KEEP_DAYS = 100;

/** An object an entry names, so the web UI can open it */
export interface Target {
  kind: "agent" | "run" | "source" | "skill" | "memory" | "chapter" | "mcp_server";
  name: string;
}

/**
 * An entry of the vault a proposal's document names, whose value the person sets on the card ("Set value"):
 * the model leaves the secret out, and the server puts in the reference to the thing's own entry
 */
export interface ProposalSecret {
  /** Where the reference stands in the arguments: source.params.password, bearer */
  field: string;
  vault: string;
  entry: string;
  /** The kind the value is set as: a password or token (secret), a fixed key sent as a bearer (static_bearer) */
  type: "secret" | "static_bearer";
  /** The group the vault is made in when it is not there yet: the thing's own; missing: the default group */
  group?: string;
}

/** Where an operation connects to (an external MCP server): the card shows the host large, as a consent page does */
export interface Reach {
  url: string;
  host: string;
}

/** How the web UI runs a proposal: the operation's own REST route, filled in by the server */
export interface ProposalRoute {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** Below /api, its parameters filled in */
  path: string;
  /** The query, as URLSearchParams writes it */
  query?: string;
  /** The JSON body, as text */
  body?: string;
}

export type ProposalState = "proposed" | "done" | "failed" | "dismissed";

/** Why the assistant stopped short or said nothing; the web UI words the code in its language */
export type NoticeCode = "model_failed" | "tool_limit" | "deadline" | "cut" | "full" | "refused";

/**
 * Why a change needs the person's click, against what is saved: it switches the agent or a trigger
 * on, lifts a pause, a lock or an approval, changes who approves, widens what the agent may do (field and what is
 * new), changes what an agent that is on does, changes a source that switched-on triggers listen to (items:
 * agent/trigger), makes a new version of a bundle agents bind (items: the agents), brings an earlier version
 * back, or names a secret (field, items: the reference), which only the person's rights may set. The web
 * UI words the code in its language.
 */
export type WhyCode =
  | "switches_on"
  | "lifts_pause"
  | "lifts_lock"
  | "lifts_approval"
  | "changes_approvers"
  | "widens"
  | "changes_live"
  | "source_live"
  | "bundle_bound"
  | "restores"
  | "secret";

export interface Why {
  code: WhyCode;
  /** The trigger it concerns, when not the agent as a whole */
  trigger?: string;
  /** The field it concerns: tools, forward_recipients, max_turns, instruction, … */
  field?: string;
  /** What is new or concerned: tools, recipients, agents, a version */
  items?: string[];
}

/** What the web UI shows of a conversation, in order */
export type Entry =
  | { id: string; at: string; kind: "user"; text: string }
  | { id: string; at: string; kind: "assistant"; text: string }
  | { id: string; at: string; kind: "tool"; op: string; ok: boolean; status: number; target?: Target; error?: string; refused?: true }
  | {
      id: string;
      at: string;
      kind: "proposal";
      op: string;
      /** The arguments as the model gave them, as JSON text */
      args: string;
      route: ProposalRoute;
      /** A delete: two steps in the web UI, a preview first */
      destructive: boolean;
      target?: Target;
      /** Why a change that is otherwise run at once needs the click this time */
      why?: Why[];
      /** Entries of the vault the document names, whose value the person sets on the card */
      secrets?: ProposalSecret[];
      /** Where the operation connects to */
      reach?: Reach;
      state: ProposalState;
      /** What came of it, in a line (the person's client reports it) */
      outcome?: string;
      decided_at?: string;
    }
  | { id: string; at: string; kind: "notice"; code: NoticeCode; reason?: string };

/** One message of the model's history, in the shape of the Anthropic Messages API */
export interface HistoryMessage {
  role: "user" | "assistant";
  content: unknown;
}

/**
 * Leaves every thinking block out of the history, all of them (the API allows leaving out all of them, never one
 * from the middle). A turn that was only thinking goes whole: the API joins the person's turns around it.
 * True when there was one.
 */
export function stripThinking(history: HistoryMessage[]): boolean {
  let changed = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!;
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const blocks = message.content as Array<{ type?: unknown } | null>;
    const kept = blocks.filter((b) => b?.type !== "thinking" && b?.type !== "redacted_thinking");
    if (kept.length === blocks.length) continue;
    changed = true;
    if (kept.length === 0) history.splice(i, 1);
    else message.content = kept;
  }
  return changed;
}

/**
 * A history's JSON text without its thinking: an edited earlier turn makes every later thinking block one the API
 * refuses, and a thinking block may repeat the words that were taken out
 */
function withoutThinking(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return text;
    return stripThinking(parsed as HistoryMessage[]) ? JSON.stringify(parsed) : text;
  } catch {
    return text;
  }
}

/** What the dry runs the assistant ran cost (agents.dryrun): their model turns, tokens and cost, apart from its own */
export interface DryrunUsage {
  /** Dry runs that ran */
  runs: number;
  turns: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  /** null: the cost of a dry run's item was not known */
  cost_usd: number | null;
}

export interface Usage {
  turns: number;
  tool_calls: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  /** null: a price or the provider's usage was missing for a turn */
  cost_usd: number | null;
  /** The dry runs it ran; absent when it ran none */
  dryrun?: DryrunUsage;
}

export function emptyUsage(): Usage {
  return { turns: 0, tool_calls: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, cost_usd: 0 };
}

export function addDryrun(a: DryrunUsage | undefined, b: DryrunUsage | undefined): DryrunUsage | undefined {
  if (!a || !b) return a ?? b;
  return {
    runs: a.runs + b.runs,
    turns: a.turns + b.turns,
    tokens_in: a.tokens_in + b.tokens_in,
    tokens_out: a.tokens_out + b.tokens_out,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    cost_usd: a.cost_usd === null || b.cost_usd === null ? null : a.cost_usd + b.cost_usd,
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  const dryrun = addDryrun(a.dryrun, b.dryrun);
  return {
    turns: a.turns + b.turns,
    tool_calls: a.tool_calls + b.tool_calls,
    tokens_in: a.tokens_in + b.tokens_in,
    tokens_out: a.tokens_out + b.tokens_out,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    cost_usd: a.cost_usd === null || b.cost_usd === null ? null : a.cost_usd + b.cost_usd,
    ...(dryrun ? { dryrun } : {}),
  };
}

/** What came of a proposal, set apart until a message folds it in */
export interface Decided {
  proposal: string;
  state: Exclude<ProposalState, "proposed">;
  at: string;
  /** The line the card shows */
  outcome?: string;
  /** What the model reads with the next message: a data block */
  note: string;
}

/** A proposal's entry as it stands with what came of it */
export function decide(entry: Extract<Entry, { kind: "proposal" }>, d: Decided): Extract<Entry, { kind: "proposal" }> {
  return { ...entry, state: d.state, decided_at: d.at, ...(d.outcome !== undefined ? { outcome: d.outcome } : {}) };
}

/** The entries as callers read them: an outcome set apart shows on its card at once */
export function decidedEntries(doc: Pick<ConversationDoc, "entries" | "outcomes">): Entry[] {
  const outcomes = doc.outcomes ?? [];
  if (outcomes.length === 0) return doc.entries;
  const by = new Map(outcomes.map((o) => [o.proposal, o]));
  return doc.entries.map((e) => {
    const d = e.kind === "proposal" && e.state === "proposed" ? by.get(e.id) : undefined;
    return d && e.kind === "proposal" ? decide(e, d) : e;
  });
}

export interface ConversationDoc {
  _id: string;
  /** "start", or "client:<token id>" */
  owner: string;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
  /** The first message, cut */
  title: string;
  entries: Entry[];
  /** The model's history as JSON text (HistoryMessage[]) */
  history: string;
  /** Outcomes of proposals the model has not read yet, each as a data block */
  pending: string[];
  model?: { provider: string; model: string };
  /**
   * The system prompt and tools the thinking in `history` was produced under (SHA-256). The API checks each
   * thinking block against the prompt and tools of its request and refuses it under others, so a message under
   * changed ones (a new Ergando version, other rights) first leaves that thinking out of the history for good.
   */
  prefix?: string;
  usage: Usage;
  /** While a message is worked on: another one waits (409) */
  busy_until?: Date | null;
  /** The token of the message that holds it: only that message saves */
  busy_by?: string | null;
  /** What came of proposals while a message may have held it, not yet folded into entries and pending */
  outcomes?: Decided[];
}

interface UsageDoc {
  _id: string;
  at: Date;
  owner: string;
  kind: "ask" | "filter";
  provider: string;
  model: string;
  conversation?: string;
  turns: number;
  tool_calls: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  cost_usd: number | null;
  dryrun?: DryrunUsage;
}

/** What the assistant cost in a window, for system.metrics */
export interface AssistantTotals {
  /** Messages answered and sentences turned into filters */
  answers: number;
  filters: number;
  turns: number;
  tool_calls: number;
  tokens_in: number;
  tokens_out: number;
  cache_read: number;
  cache_write: number;
  /** The known costs; cost_unknown counts the answers and filters without one */
  cost_usd: number;
  cost_unknown: number;
  /** The dry runs it ran: their turns, tokens and known costs; cost_unknown counts the answers whose dry runs' cost is not known */
  dryrun: { runs: number; turns: number; tokens_in: number; tokens_out: number; cache_read: number; cache_write: number; cost_usd: number; cost_unknown: number };
}

const DAY_MS = 86_400_000;

export function expiresAt(at: Date): Date {
  return new Date(at.getTime() + CONVERSATION_DAYS * DAY_MS);
}

/** Every string of a value through `edit`; the value itself when none changed */
function editStrings<T>(value: T, edit: (text: string) => string): T {
  if (typeof value === "string") return edit(value) as T;
  if (Array.isArray(value)) {
    const out = value.map((v: unknown) => editStrings(v, edit));
    return (out.some((v, i) => v !== value[i]) ? out : value) as T;
  }
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    let any = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = editStrings(v, edit);
      if (out[k] !== v) any = true;
    }
    return (any ? out : value) as T;
  }
  return value;
}

export class AssistantStore {
  constructor(private readonly db: Db) {}

  get conversations(): Collection<ConversationDoc> {
    return this.db.collection<ConversationDoc>("assistant_conversations");
  }

  private get usage(): Collection<UsageDoc> {
    return this.db.collection<UsageDoc>("assistant_usage");
  }

  async init(): Promise<void> {
    await Promise.all([
      // A conversation goes 30 days after its last message; a token's newest first
      this.conversations.createIndexes([{ key: { expires_at: 1 }, expireAfterSeconds: 0 }, { key: { owner: 1, updated_at: -1 } }]),
      this.usage.createIndexes([{ key: { at: 1 }, expireAfterSeconds: USAGE_KEEP_DAYS * 86_400 }]),
    ]);
  }

  /** A conversation of this owner that has not run out, or null (another token's is none) */
  async get(id: string, owner: string, now: Date): Promise<ConversationDoc | null> {
    return this.conversations.findOne({ _id: id, owner, expires_at: { $gt: now } });
  }

  /** A new conversation, taken for a message right away (busy_by its token); null when the id a client chose is in use */
  async create(owner: string, now: Date, busyUntil: Date, id = uuidv7(now.getTime())): Promise<ConversationDoc | null> {
    const doc: ConversationDoc = {
      _id: id,
      owner,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt(now),
      title: "",
      entries: [],
      history: "[]",
      pending: [],
      usage: emptyUsage(),
      busy_until: busyUntil,
      busy_by: randomUUID(),
    };
    try {
      await this.conversations.insertOne(doc);
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) return null;
      throw err;
    }
    return doc;
  }

  /**
   * Takes the conversation for one message, with a token of the message's own (busy_by); null when it is busy,
   * another token's, or gone. What came of proposals meanwhile is folded in: the entries show it, the model reads
   * its notes with this message, and the next save takes it out of `outcomes`
   */
  async take(id: string, owner: string, now: Date, busyUntil: Date): Promise<ConversationDoc | null> {
    const doc = await this.conversations.findOneAndUpdate(
      { _id: id, owner, expires_at: { $gt: now }, $or: [{ busy_until: { $exists: false } }, { busy_until: null }, { busy_until: { $lte: now } }] },
      { $set: { busy_until: busyUntil, busy_by: randomUUID() } },
      { returnDocument: "after" },
    );
    if (!doc || !doc.outcomes || doc.outcomes.length === 0) return doc;
    const folded: string[] = [];
    for (const d of doc.outcomes) {
      const at = doc.entries.findIndex((e) => e.kind === "proposal" && e.id === d.proposal);
      const entry = doc.entries[at];
      if (entry?.kind === "proposal" && entry.state === "proposed") {
        doc.entries[at] = decide(entry, d);
        doc.pending.push(d.note);
      }
      folded.push(d.proposal);
    }
    doc.outcomes = [];
    this.folded.set(doc, folded);
    return doc;
  }

  /** The outcomes a message folded in at its take, taken out of `outcomes` with its saves */
  private readonly folded = new WeakMap<ConversationDoc, string[]>();

  /**
   * What came of a proposal, without the hold of a message: set apart in one update that finds the
   * proposal still open and not decided yet. The conversation as it is then, or null when it was not (gone, or the
   * proposal decided or not there)
   */
  async decideOne(id: string, owner: string, now: Date, d: Decided): Promise<ConversationDoc | null> {
    return this.conversations.findOneAndUpdate(
      {
        _id: id,
        owner,
        expires_at: { $gt: now },
        entries: { $elemMatch: { kind: "proposal", id: d.proposal, state: "proposed" } },
        "outcomes.proposal": { $ne: d.proposal },
      },
      { $push: { outcomes: d } },
      { returnDocument: "after" },
    );
  }

  /** Keeps the conversation busy until `until` while the message that holds it still works; false when it holds it no more */
  async extend(doc: ConversationDoc, until: Date): Promise<boolean> {
    const res = await this.conversations.updateOne({ _id: doc._id, owner: doc.owner, busy_by: doc.busy_by ?? null }, { $set: { busy_until: until } });
    return res.matchedCount === 1;
  }

  /**
   * Writes what changed, only while the message still holds the conversation (busy_by); `free` gives it back for
   * the next message. False when another message took it over: nothing was written
   */
  async save(doc: ConversationDoc, now: Date, free: boolean): Promise<boolean> {
    const folded = this.folded.get(doc) ?? [];
    const res = await this.conversations.findOneAndUpdate(
      { _id: doc._id, owner: doc.owner, busy_by: doc.busy_by ?? null },
      {
        $set: {
          updated_at: now,
          expires_at: expiresAt(now),
          title: doc.title,
          entries: doc.entries,
          history: doc.history,
          pending: doc.pending,
          usage: doc.usage,
          ...(doc.model ? { model: doc.model } : {}),
          ...(doc.prefix ? { prefix: doc.prefix } : {}),
          ...(free ? { busy_until: null, busy_by: null } : {}),
        },
        // The outcomes this message folded in; any set apart meanwhile stay for the next one
        ...(folded.length > 0 ? { $pull: { outcomes: { proposal: { $in: folded } } } } : {}),
      },
      { returnDocument: "after", projection: { outcomes: 1 } },
    );
    if (!res) return false;
    // So the answer shows what came of proposals while it worked
    doc.outcomes = res.outcomes ?? [];
    return true;
  }

  /**
   * Rewrites the texts of the stored conversations, every owner's (a memory redaction):
   * `edit` gets each text of their entries, their title, their pending notes and the model's history (its JSON text
   * whole) and returns it as it is or changed. `since` takes only those written since then, `ids` only these;
   * `dryRun` only counts. One written or taken meanwhile is read again, so a newer message is never overwritten.
   * Answers how many changed and which are busy with a message: that message writes back what it holds when it
   * ends, so they are to be looked at again once free.
   */
  async rewriteTexts(
    edit: (text: string) => string,
    opts: { since?: Date; ids?: readonly string[]; dryRun?: boolean; owners?: readonly string[] } = {},
  ): Promise<{ changed: number; busy: string[] }> {
    const filter = {
      ...(opts.since ? { updated_at: { $gte: opts.since } } : {}),
      ...(opts.ids ? { _id: { $in: [...opts.ids] } } : {}),
      // Only these owners' (a redaction by a token limited to groups reaches the conversations of its groups' tokens)
      ...(opts.owners ? { owner: { $in: [...opts.owners] } } : {}),
    };
    let changed = 0;
    const busy: string[] = [];
    for await (const first of this.conversations.find(filter)) {
      for (let tries = 0; tries < 5; tries++) {
        // Read again only when it was written or taken between reading and writing
        const doc = tries === 0 ? first : await this.conversations.findOne({ _id: first._id });
        if (!doc) break;
        const taken = Boolean(doc.busy_until && doc.busy_until > new Date());
        const edited = edit(doc.history);
        const next = {
          title: edit(doc.title),
          entries: editStrings(doc.entries, edit),
          history: edited === doc.history ? edited : withoutThinking(edited),
          pending: doc.pending.map(edit),
        };
        const same = next.title === doc.title && next.entries === doc.entries && next.history === doc.history && next.pending.every((p, i) => p === doc.pending[i]);
        if (same || opts.dryRun) {
          if (!same) changed += 1;
          if (taken) busy.push(doc._id);
          break;
        }
        const res = await this.conversations.updateOne({ _id: doc._id, updated_at: doc.updated_at, busy_until: doc.busy_until ?? null }, { $set: next });
        if (res.matchedCount === 1) {
          changed += 1;
          if (taken) busy.push(doc._id);
          break;
        }
      }
    }
    return { changed, busy };
  }

  async record(row: Omit<UsageDoc, "_id">): Promise<void> {
    await this.usage.insertOne({ _id: uuidv7(row.at.getTime()), ...row });
  }

  /** The assistant's costs since a time, over every token */
  async totals(since: Date): Promise<AssistantTotals> {
    const [row] = await this.usage
      .aggregate<Omit<AssistantTotals, "dryrun"> & Record<`dry_${"runs" | "turns" | "tokens_in" | "tokens_out" | "cache_read" | "cache_write" | "cost_usd" | "cost_unknown"}`, number>>([
        { $match: { at: { $gte: since } } },
        {
          $group: {
            _id: null,
            answers: { $sum: { $cond: [{ $eq: ["$kind", "ask"] }, 1, 0] } },
            filters: { $sum: { $cond: [{ $eq: ["$kind", "filter"] }, 1, 0] } },
            turns: { $sum: "$turns" },
            tool_calls: { $sum: "$tool_calls" },
            tokens_in: { $sum: "$tokens_in" },
            tokens_out: { $sum: "$tokens_out" },
            cache_read: { $sum: "$cache_read" },
            cache_write: { $sum: "$cache_write" },
            cost_usd: { $sum: { $ifNull: ["$cost_usd", 0] } },
            cost_unknown: { $sum: { $cond: [{ $eq: ["$cost_usd", null] }, 1, 0] } },
            dry_runs: { $sum: { $ifNull: ["$dryrun.runs", 0] } },
            dry_turns: { $sum: { $ifNull: ["$dryrun.turns", 0] } },
            dry_tokens_in: { $sum: { $ifNull: ["$dryrun.tokens_in", 0] } },
            dry_tokens_out: { $sum: { $ifNull: ["$dryrun.tokens_out", 0] } },
            dry_cache_read: { $sum: { $ifNull: ["$dryrun.cache_read", 0] } },
            dry_cache_write: { $sum: { $ifNull: ["$dryrun.cache_write", 0] } },
            dry_cost_usd: { $sum: { $ifNull: ["$dryrun.cost_usd", 0] } },
            // A row with dry runs whose cost is null (an absent dryrun is none, not unknown)
            dry_cost_unknown: { $sum: { $cond: [{ $and: [{ $gt: [{ $ifNull: ["$dryrun.runs", 0] }, 0] }, { $eq: ["$dryrun.cost_usd", null] }] }, 1, 0] } },
          },
        },
        { $project: { _id: 0 } },
      ])
      .toArray();
    if (!row) {
      const dryrun = { runs: 0, turns: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, cost_usd: 0, cost_unknown: 0 };
      return { answers: 0, filters: 0, turns: 0, tool_calls: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, cost_usd: 0, cost_unknown: 0, dryrun };
    }
    const { dry_runs, dry_turns, dry_tokens_in, dry_tokens_out, dry_cache_read, dry_cache_write, dry_cost_usd, dry_cost_unknown, ...own } = row;
    return {
      ...own,
      dryrun: {
        runs: dry_runs,
        turns: dry_turns,
        tokens_in: dry_tokens_in,
        tokens_out: dry_tokens_out,
        cache_read: dry_cache_read,
        cache_write: dry_cache_write,
        cost_usd: dry_cost_usd,
        cost_unknown: dry_cost_unknown,
      },
    };
  }
}
