// Which model connection serves an agent. Providers are data
// in the registry; without `provider` the default connection from the
// environment applies (LLM_API_KEY and LLM_BASE_URL, Anthropic-compatible).
//
// - One caller per provider, rebuilt only when the provider or its key changes
//   (refresh() runs on every pass, like the sources).
// - A provider's fallback (same API, checked when saving) answers a turn the
//   provider could not: connection errors, 408, 429 and 5xx after the SDK's own
//   retries, the same errors as an error event inside a running stream, and a
//   stream that broke off. Errors in the request itself (400, 401, 403, 404,
//   413 …) are not hidden, and a refusal is an answer.
// - Every turn carries the provider and the model that answered and its cost
//   from that provider's price table for that model.
// - Keys: a key the HTTP client cannot put into a header
//   (a line break in it; spaces and line breaks around it are dropped, as the
//   client did) leaves the provider not ready, with a reason and
//   without the key; no error text leaves the router with a key or a piece of
//   one in it; refresh() runs one pass at a time, so a slower pass never puts
//   back a key archived meanwhile; and every turn looks its provider up anew,
//   so a run under way takes a new key from its next request and stops on an
//   archived one.

import { createHmac, randomBytes } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { serialized } from "../core/serial.js";
import { isBearerValue } from "../core/vault.js";
import { isSaid, said, SaidError, textOf, type Said, type Text } from "../i18n/said.js";
import type { ModelOverride, Price, Provider } from "../registry/schema.js";
import type { Registry } from "../registry/store.js";
import { resolveSecretRefs, type SecretVault } from "../triggers/specs.js";
import { createAnthropicCaller, isAnthropicDirect, messageParams, turnOfMessage, type AnthropicConnection, type WireMessage } from "./anthropic.js";
import { anthropicBatchClient, type BatchClient } from "./batches.js";
import { bareModelId, type LiveCapabilities } from "./capabilities.js";
import { listAnthropicModels, listOpenAIModels, type ModelInfo } from "./catalog.js";
import { createOpenAICaller, type OpenAIConnection } from "./openai.js";
import type { ModelCaller, ModelCallOptions, ModelTurn, ModelUsage } from "./types.js";

/** Name of the default connection in runs and overviews (it has no registry entry). */
export const DEFAULT_PROVIDER = "";

export interface ResolvedModel {
  /** Registry name of the provider; DEFAULT_PROVIDER for the connection from the environment */
  provider: string;
  kind: "anthropic" | "openai";
  /** The model name as configured, without a provider prefix */
  model: string;
  call: ModelCaller;
  /** The way into a batch, where the provider offers batches */
  batch?: BatchLane;
}

/**
 * How a turn of a run without hurry goes through a batch: its request as the batch takes it,
 * and the batch's answer as the turn an interactive call gives, at the batch price.
 */
export interface BatchLane {
  /** Registry name of the provider; DEFAULT_PROVIDER for the connection from the environment */
  provider: string;
  /** The request an interactive call would send, without streaming and without the server-side fallback (the Batches API takes neither) */
  params(opts: ModelCallOptions): Anthropic.MessageCreateParamsNonStreaming;
  /** A batch's message as the turn: provider, model, cost at the batch price and what that saved against the price table */
  turn(message: unknown, model: string): ModelTurn;
}

/** What a turn answered through a batch costs of the price table, unless the provider says otherwise (batch_discount) */
export const BATCH_DISCOUNT = 0.5;

/** null: no connection at all (no key); error: the agent's provider, or the default connection's key, cannot serve. */
export type Resolution = ResolvedModel | { error: Text } | null;

interface Entry {
  name: string;
  spec: Provider;
  fingerprint: string;
  caller?: ModelCaller;
  /** Why the provider cannot serve, e.g. a missing environment variable; said in the caller's language */
  error?: Text;
  conn?: AnthropicConnection | OpenAIConnection;
  /** The key it was built with: error texts are cleaned of it */
  key?: string;
}

/** Why a key cannot serve, without the key: what goes into an HTTP header as it is */
const badKey = (field: string): Said => said("provider.bad_key", { field });

/** A provider that cannot serve, and why; without a reason "unknown" */
const notReady = (name: string, reason: Text | undefined): Said => said("provider.not_ready", { name, reason: reason ?? said("provider.unknown_reason") });

const HTTP_SPACE = new Set([" ", "\t", "\r", "\n"]);

/**
 * A key as the HTTP client sends it: fetch drops the spaces, tabs and line
 * breaks around a header value (a .env line ending in CRLF worked so), and only
 * what is left must be visible ASCII.
 */
function asSent(key: string): string {
  let start = 0;
  let end = key.length;
  while (start < end && HTTP_SPACE.has(key[start]!)) start++;
  while (end > start && HTTP_SPACE.has(key[end - 1]!)) end--;
  return key.slice(start, end);
}

/** In place of a key, or a piece of one, in an error text */
const BLACKED_OUT = "[geschwärzt]";

/**
 * What an error text must not carry of these keys: each key, each run of it
 * between characters a header cannot hold (the part after a line break stayed
 * in the text before), and the JSON-escaped forms of both; longest first.
 * Pieces shorter than four characters say nothing and would garble the text.
 */
function keyPieces(keys: Iterable<string>): string[] {
  const pieces = new Set<string>();
  for (const key of keys) {
    for (const piece of [key, ...key.split(/[^\x21-\x7e]+/)]) {
      if (piece.length < 4) continue;
      pieces.add(piece);
      const escaped = JSON.stringify(piece).slice(1, -1);
      if (escaped !== piece) pieces.add(escaped);
    }
  }
  return [...pieces].sort((a, b) => b.length - a.length);
}

function scrubText(text: string, pieces: readonly string[]): string {
  let out = text;
  for (const piece of pieces) if (out.includes(piece)) out = out.split(piece).join(BLACKED_OUT);
  return out;
}

/**
 * The error with every key and piece of one taken out of its message and
 * stack; its class, status and type stay, so whoever catches it still tells
 * errors apart. Text is all that goes on: into runs.get, the run log, webhooks.
 * Exported for its test.
 */
export function scrubError(err: unknown, pieces: readonly string[]): unknown {
  if (!(err instanceof Error)) return new Error(scrubText(String(err), pieces));
  const message = scrubText(err.message, pieces);
  const stack = typeof err.stack === "string" ? scrubText(err.stack, pieces) : undefined;
  if (message === err.message && stack === err.stack) return err;
  try {
    // Words of the catalog that held a piece go too: the scrubbed German message is what is said then
    if (message !== err.message && isSaid((err as { said?: unknown }).said)) Object.defineProperty(err, "said", { value: undefined, configurable: true, writable: true });
    err.message = message;
    if (stack !== undefined) err.stack = stack;
    return err;
  } catch {
    return new Error(message);
  }
}

export interface RouterDeps {
  registry: Pick<Registry, "listProviders">;
  /** The default connection; without a key there is none */
  env: { apiKey: string; baseUrl: string };
  /** Tests only */
  fetch?: typeof fetch;
  environment?: NodeJS.ProcessEnv;
  /** The vault: where a provider's ${vault:…} key is opened */
  vault?: SecretVault | null;
  log?: (line: string) => void;
}

/** Cost of one turn in US dollars; undefined without a price table, null if a needed price or the usage is missing. */
export function turnCost(usage: ModelUsage, price: Price | undefined): number | null | undefined {
  if (!price) return undefined;
  if (usage.missing) return null;
  const parts: Array<[number, number | undefined]> = [
    [usage.in, price.input],
    [usage.out, price.output],
    [usage.cacheWrite ?? 0, price.cache_write],
    [usage.cacheRead ?? 0, price.cache_read],
  ];
  let total = 0;
  for (const [tokens, perMillion] of parts) {
    if (tokens === 0) continue;
    if (perMillion === undefined) return null;
    total += (tokens * perMillion) / 1_000_000;
  }
  return total;
}

/** Sum of a run's turns: unknown as soon as one turn is unknown. */
export function sumCosts(costs: ReadonlyArray<number | null | undefined>): number | null {
  if (costs.length === 0) return null;
  let total = 0;
  for (const c of costs) {
    if (typeof c !== "number") return null;
    total += c;
  }
  return total;
}

/**
 * Error types of an error event inside a stream that has already begun (HTTP
 * 200). The Anthropic SDK throws them as an APIError without a status; each
 * stands for the status it has when the request fails before the stream.
 */
const STREAM_ERROR_STATUS: Readonly<Record<string, number>> = {
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529,
};

const didNotAnswer = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/**
 * The provider did not answer: connection errors, 408, 429, 5xx (also as an
 * error event inside the stream) and a stream that broke off. Errors in the
 * request stay visible, among them the error events invalid_request_error,
 * authentication_error, permission_error and not_found_error.
 */
function worthAFallback(err: unknown): boolean {
  if (err instanceof Anthropic.APIConnectionError || err instanceof OpenAI.APIConnectionError) return true;
  if (err instanceof Anthropic.APIError) {
    const status = err.status ?? (err.type ? STREAM_ERROR_STATUS[err.type] : undefined);
    return status !== undefined && didNotAnswer(status);
  }
  // No API error at all: the stream ended early or its body could not be read
  // (anthropic.ts has already re-issued it); missing credentials are no such case
  if (err instanceof Anthropic.AnthropicError) return !(err instanceof Anthropic.CredentialsError);
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && didNotAnswer(status);
}

/** Status, error type and code of an error, without its message: safe to show on the live stream. */
function shortReason(err: unknown): string {
  const e = (err ?? {}) as { status?: unknown; type?: unknown; code?: unknown; name?: unknown };
  const parts = [typeof e.status === "number" ? String(e.status) : "", typeof e.type === "string" ? e.type : "", typeof e.code === "string" ? e.code : ""].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : typeof e.name === "string" ? e.name : "Fehler";
}

const FINGERPRINT_KEY = randomBytes(32);

export class ModelRouter {
  private entries = new Map<string, Entry>();
  private readonly live = new Map<string, LiveCapabilities>();
  private readonly defaultCaller: ModelCaller | undefined;
  /** LLM_API_KEY as it is sent; empty without one */
  private readonly defaultKey: string;
  /** Why the default connection cannot serve */
  private readonly defaultError: Said | undefined;
  /** One pass of rebuild() at a time; a call waits for one that began after it */
  private readonly refreshSerially = serialized(() => this.rebuild());

  constructor(private readonly deps: RouterDeps) {
    this.defaultKey = asSent(deps.env.apiKey);
    this.defaultError = !this.defaultKey ? said("provider.default_unset") : !isBearerValue(this.defaultKey) ? badKey("LLM_API_KEY") : undefined;
    this.defaultCaller = !this.defaultError
      ? createAnthropicCaller({
          apiKey: this.defaultKey,
          baseURL: deps.env.baseUrl,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          capabilities: (m) => this.capabilities(DEFAULT_PROVIDER, m),
        })
      : undefined;
  }

  /**
   * Loads the providers; builds new and changed ones, keeps the rest. Calls
   * from the scheduler and after changes to the vault or a provider do not run
   * side by side: each waits for a pass that began after it, so the last pass
   * to finish has read the newest state.
   */
  refresh(): Promise<void> {
    return this.refreshSerially();
  }

  private async rebuild(): Promise<void> {
    const records = await this.deps.registry.listProviders();
    const next = new Map<string, Entry>();
    for (const { name, spec } of records) {
      const { params, errors } = await resolveSecretRefs(spec.api_key ? { api_key: spec.api_key } : {}, this.deps.environment, this.deps.vault ?? null);
      const key = typeof params.api_key === "string" ? asSent(params.api_key) : undefined;
      const fingerprint = createHmac("sha256", FINGERPRINT_KEY)
        .update(JSON.stringify({ spec, key: key ?? null }))
        .digest("hex");
      const existing = this.entries.get(name);
      if (existing?.fingerprint === fingerprint) {
        next.set(name, existing);
        continue;
      }
      next.set(name, this.build(name, spec, fingerprint, key, errors));
    }
    this.entries = next;
  }

  private build(name: string, spec: Provider, fingerprint: string, key: string | undefined, errors: Said[]): Entry {
    if (errors.length > 0) return { name, spec, fingerprint, error: errors.length === 1 ? errors[0]! : errors };
    // The HTTP client refuses such a key with an error that carries all of it: no client is built
    if (key !== undefined && !isBearerValue(key)) return { name, spec, fingerprint, error: badKey("api_key") };
    const fetchFn = this.deps.fetch ? { fetch: this.deps.fetch } : {};
    const keyed = key ? { key } : {};
    if (spec.kind === "anthropic") {
      if (!key) return { name, spec, fingerprint, error: said("provider.anthropic_needs_key") };
      const conn: AnthropicConnection = { apiKey: key, baseURL: spec.base_url, ...fetchFn };
      const caller = createAnthropicCaller({ ...conn, capabilities: (m) => this.capabilities(name, m) });
      return { name, spec, fingerprint, caller, conn, ...keyed };
    }
    // reasoning_effort only for the models the provider declares, under their wire name; the same for cache breakpoints
    const effortModels = new Map<string, readonly string[]>();
    const cacheModels = new Map<string, boolean>();
    for (const [model, caps] of Object.entries(spec.models ?? {})) {
      if (caps.effort) effortModels.set(`${spec.model_prefix ?? ""}${model}`, caps.effort);
      if (caps.cache_control !== undefined) cacheModels.set(`${spec.model_prefix ?? ""}${model}`, caps.cache_control);
    }
    const conn: OpenAIConnection = { ...(key ? { apiKey: key } : {}), baseURL: spec.base_url, effortModels, cacheModels, ...fetchFn };
    return { name, spec, fingerprint, caller: createOpenAICaller(conn), conn, ...keyed };
  }

  /** The pieces of every key the router holds (and of `also`, keys a call began with) that no error text may carry */
  private secretPieces(...also: Array<string | undefined>): string[] {
    const keys = new Set<string>();
    for (const key of [this.deps.env.apiKey, this.defaultKey, ...also, ...[...this.entries.values()].map((e) => e.key)]) if (key) keys.add(key);
    return keyPieces(keys);
  }

  resolve(model: ModelOverride | undefined, defaultModel: string): Resolution {
    const name = model?.name ?? defaultModel;
    const providerName = model?.provider;
    if (providerName === undefined) {
      // Without a key there is no connection at all; a key that cannot serve is an error, as a provider's is
      if (!this.defaultCaller) return this.defaultKey ? { error: said("provider.default_not_ready", { reason: this.defaultError ?? said("provider.unknown_reason") }) } : null;
      return {
        provider: DEFAULT_PROVIDER,
        kind: "anthropic",
        model: name,
        call: this.wrap(undefined, "anthropic", name),
        ...(this.offersBatches(DEFAULT_PROVIDER) ? { batch: this.lane(undefined, name) } : {}),
      };
    }
    const entry = this.entries.get(providerName);
    if (!entry) return { error: said("provider.unknown", { name: providerName }) };
    if (!entry.caller) return { error: notReady(providerName, entry.error) };
    return {
      provider: providerName,
      kind: entry.spec.kind,
      model: name,
      call: this.wrap(providerName, entry.spec.kind, name),
      ...(this.offersBatches(providerName) ? { batch: this.lane(providerName, name) } : {}),
    };
  }

  /**
   * Whether a provider offers batches: Anthropic directly, or a provider of kind anthropic with
   * `batch: true`; the default connection when LLM_BASE_URL is Anthropic directly. The same rule as a save's check.
   */
  offersBatches(provider: string): boolean {
    if (provider === DEFAULT_PROVIDER) return this.defaultCaller !== undefined && isAnthropicDirect(this.deps.env.baseUrl);
    const spec = this.entries.get(provider)?.spec;
    return spec !== undefined && spec.kind === "anthropic" && (spec.batch === true || isAnthropicDirect(spec.base_url));
  }

  /** The way of a provider's turns into a batch: the provider is looked up for every request, as for a call */
  private lane(provider: string | undefined, model: string): BatchLane {
    return {
      provider: provider ?? DEFAULT_PROVIDER,
      params: (opts) => {
        const entry = provider === undefined ? undefined : this.entries.get(provider);
        if (provider !== undefined) {
          if (!entry) throw new SaidError(said("provider.gone", { name: provider }));
          if (!entry.conn) throw new SaidError(notReady(provider, entry.error));
        }
        const baseURL = entry ? (entry.conn as AnthropicConnection).baseURL : this.deps.env.baseUrl;
        const name = opts.model || model;
        return messageParams({ baseURL, capabilities: (m) => this.capabilities(provider, m) }, { ...opts, model: wireName(entry?.spec, name) });
      },
      turn: (message, requested) => {
        const entry = provider === undefined ? undefined : this.entries.get(provider);
        const name = requested || model;
        return annotateBatch(turnOfMessage(message as WireMessage, name, false), entry, name);
      },
    };
  }

  /**
   * The batch client of a provider that offers batches; null when it offers none now (gone, not
   * ready, no batches). Every error that leaves it is cleaned of keys, as a call's.
   */
  batchClient(provider: string): BatchClient | null {
    if (!this.offersBatches(provider)) return null;
    let conn: AnthropicConnection;
    if (provider === DEFAULT_PROVIDER) {
      conn = { apiKey: this.defaultKey, baseURL: this.deps.env.baseUrl, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) };
    } else {
      const entry = this.entries.get(provider);
      if (!entry?.conn || entry.spec.kind !== "anthropic") return null;
      conn = entry.conn as AnthropicConnection;
    }
    const client = anthropicBatchClient(conn);
    const clean = (err: unknown): unknown => scrubError(err, this.secretPieces(conn.apiKey));
    return {
      create: (requests) => client.create(requests).catch((err: unknown) => Promise.reject(clean(err))),
      retrieve: (id) => client.retrieve(id).catch((err: unknown) => Promise.reject(clean(err))),
      cancel: (id) => client.cancel(id).catch((err: unknown) => Promise.reject(clean(err))),
      createdSince: (since, limit) => client.createdSince(since, limit).catch((err: unknown) => Promise.reject(clean(err))),
      async *results(id) {
        try {
          for await (const outcome of client.results(id)) yield outcome;
        } catch (err) {
          throw clean(err);
        }
      },
    };
  }

  /**
   * The provider's caller with its model prefix, cost per turn and fallback.
   * The provider is looked up by name for every turn: a run under way takes a
   * value set in the vault from its next request on, and one whose key was
   * archived stops there. No error leaves with a key in it.
   */
  private wrap(provider: string | undefined, kind: Provider["kind"], model: string): ModelCaller {
    return async (opts, ctl) => {
      const entry = provider === undefined ? undefined : this.entries.get(provider);
      if (provider !== undefined) {
        if (!entry) throw new SaidError(said("provider.gone", { name: provider }));
        if (!entry.caller) throw new SaidError(notReady(provider, entry.error));
        // The run's history is in the shape of the API it began with
        if (entry.spec.kind !== kind) throw new SaidError(said("provider.other_api", { name: provider, now: entry.spec.kind, was: kind }));
      }
      const primary = entry?.caller ?? this.defaultCaller;
      if (!primary) throw new SaidError(said("provider.none"));
      const name = opts.model || model;
      try {
        const turn = await primary({ ...opts, model: wireName(entry?.spec, name) }, ctl);
        return annotate(turn, entry, name);
      } catch (err) {
        // Aborted on purpose (runs.cancel): no fallback takes the turn
        if (ctl?.signal?.aborted) throw scrubError(err, this.secretPieces(entry?.key));
        const fallback = entry?.spec.fallback !== undefined ? this.entries.get(entry.spec.fallback) : undefined;
        // Only the same API: the run's history is in that API's shape
        if (!entry || !fallback?.caller || fallback.spec.kind !== entry.spec.kind || !worthAFallback(err)) throw scrubError(err, this.secretPieces(entry?.key));
        // The log line reaches every live stream: status and error type only; the
        // message (host names, bodies of the provider) goes to the server log
        console.error(`[models] Anbindung "${entry.name}": ${scrubText(err instanceof Error ? err.message : String(err), this.secretPieces(entry.key))}`);
        this.deps.log?.(`Anbindung "${entry.name}" fehlgeschlagen (${shortReason(err)}), weiter über "${fallback.name}"`);
        try {
          const turn = await fallback.caller({ ...opts, model: wireName(fallback.spec, name) }, ctl);
          return annotate(turn, fallback, name);
        } catch (err2) {
          throw scrubError(err2, this.secretPieces(entry.key, fallback.key));
        }
      }
    };
  }

  /** What a provider's Models API said about a model, if it was asked. */
  capabilities(provider: string | undefined, model: string): LiveCapabilities | undefined {
    return this.live.get(liveKey(provider ?? DEFAULT_PROVIDER, model));
  }

  /** Overview for the CLI (and providers.list): without key values. */
  describe(): Array<{ name: string; kind: string; base_url: string; ready: boolean; batch: boolean; error?: Text; fallback?: string }> {
    const rows: Array<{ name: string; kind: string; base_url: string; ready: boolean; batch: boolean; error?: Text; fallback?: string }> = [
      {
        name: DEFAULT_PROVIDER,
        kind: "anthropic",
        base_url: this.deps.env.baseUrl,
        ready: this.defaultCaller !== undefined,
        // Whether triggers on it may go without hurry; the default connection only with a key
        batch: isAnthropicDirect(this.deps.env.baseUrl),
        ...(this.defaultCaller ? {} : { error: this.defaultError ?? said("provider.default_unset") }),
      },
    ];
    for (const e of this.entries.values()) {
      rows.push({
        name: e.name,
        kind: e.spec.kind,
        base_url: e.spec.base_url,
        ready: e.caller !== undefined,
        batch: e.spec.kind === "anthropic" && (e.spec.batch === true || isAnthropicDirect(e.spec.base_url)),
        ...(e.error ? { error: e.error } : {}),
        ...(e.spec.fallback ? { fallback: e.spec.fallback } : {}),
      });
    }
    return rows;
  }

  /** The provider's models (models.list); remembers what the Models API says about them. No error leaves with a key in it. */
  async listModels(provider: string): Promise<ModelInfo[]> {
    const conn = this.connection(provider);
    let models: ModelInfo[];
    try {
      models = conn.kind === "anthropic" ? await listAnthropicModels(conn.conn) : await listOpenAIModels(conn.conn);
    } catch (err) {
      throw scrubError(err, this.secretPieces(conn.conn.apiKey));
    }
    for (const m of models) if (m.capabilities) this.live.set(liveKey(provider, m.id), m.capabilities);
    return models;
  }

  /** A small call (providers.test): answer time, tokens and cache, or the error. */
  async test(
    provider: string,
    model: string,
  ): Promise<{ ok: true; ms: number; text: string; turn: ModelTurn } | { ok: false; ms: number; error: Text }> {
    const resolved = this.resolve({ ...(provider !== DEFAULT_PROVIDER ? { provider } : {}), name: model }, model);
    const started = Date.now();
    if (!resolved) return { ok: false, ms: 0, error: said("provider.no_default") };
    if ("error" in resolved) return { ok: false, ms: 0, error: resolved.error };
    try {
      const turn = await resolved.call({
        model,
        system: "Du prüfst eine Verbindung. Antworte nur mit OK.",
        tools: [],
        messages: [{ role: "user", content: "Verbindungstest" }],
        maxTokens: 2048,
        effort: "low",
      });
      return { ok: true, ms: Date.now() - started, text: turn.text.trim().slice(0, 200), turn };
    } catch (err) {
      // The caller cleaned it already; once more, for a key it did not know (the router's own words carry none)
      const text = textOf(err);
      return { ok: false, ms: Date.now() - started, error: typeof text === "string" ? scrubText(text, this.secretPieces()) : text };
    }
  }

  private connection(
    provider: string,
  ): { kind: "anthropic"; conn: AnthropicConnection } | { kind: "openai"; conn: OpenAIConnection } {
    if (provider === DEFAULT_PROVIDER) {
      if (!this.defaultKey) throw new SaidError(said("provider.no_default"));
      if (this.defaultError) throw new SaidError(said("provider.default_unusable", { reason: this.defaultError }));
      return {
        kind: "anthropic",
        conn: { apiKey: this.defaultKey, baseURL: this.deps.env.baseUrl, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) },
      };
    }
    const entry = this.entries.get(provider);
    if (!entry) throw new SaidError(said("provider.unknown", { name: provider }));
    if (!entry.conn) throw new SaidError(notReady(provider, entry.error));
    return entry.spec.kind === "anthropic"
      ? { kind: "anthropic", conn: entry.conn as AnthropicConnection }
      : { kind: "openai", conn: entry.conn as OpenAIConnection };
  }
}

function liveKey(provider: string, model: string): string {
  return `${provider}\u0000${bareModelId(model)}`;
}

/** The model name on the wire: the provider's prefix in front (Requesty without one gets it from the adapter). */
function wireName(spec: Provider | undefined, model: string): string {
  const prefix = spec?.model_prefix ?? "";
  return prefix && !model.startsWith(prefix) ? `${prefix}${model}` : model;
}

/**
 * The provider and model that answered and the turn's cost: as the provider
 * reports it, where it does, otherwise from its price table; after
 * Anthropic's server-side fallback the other model's prices apply.
 */
function annotate(turn: ModelTurn, entry: Entry | undefined, model: string): ModelTurn {
  const answered = turn.model ?? model;
  const price = entry?.spec.prices?.[answered];
  const cost = turn.reportedCostUsd ?? turnCost(turn.usage, price);
  return { ...turn, provider: entry?.name ?? DEFAULT_PROVIDER, model: answered, ...(cost !== undefined ? { costUsd: cost } : {}) };
}

/**
 * A turn answered through a batch: its cost is the price table's times the provider's
 * batch_discount (0.5 unless it says otherwise), and what that saved goes with it. A cost the provider reports
 * itself is the batch's already; then what it saved is unknown.
 */
function annotateBatch(turn: ModelTurn, entry: Entry | undefined, model: string): ModelTurn {
  const answered = turn.model ?? model;
  const full = turnCost(turn.usage, entry?.spec.prices?.[answered]);
  const share = entry?.spec.batch_discount ?? BATCH_DISCOUNT;
  const cost = turn.reportedCostUsd ?? (typeof full === "number" ? full * share : full);
  const saved = turn.reportedCostUsd !== undefined ? null : typeof full === "number" ? full - full * share : full;
  return {
    ...turn,
    provider: entry?.name ?? DEFAULT_PROVIDER,
    model: answered,
    ...(cost !== undefined ? { costUsd: cost } : {}),
    ...(saved !== undefined ? { savedUsd: saved } : {}),
  };
}
