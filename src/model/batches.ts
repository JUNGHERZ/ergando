// Anthropic's Message Batches API through the official SDK: the
// collector creates one batch from the waiting requests of many runs, the poller
// looks at it until it has ended and reads its results (JSONL). A batch costs
// half the price; its answers come mostly within an hour, at the latest after
// 24 hours.
//
// A create is never retried by the client: a create whose answer got lost may
// have made the batch, and a second try would submit every request in it twice.
// Such a create is "unclear"; the collector looks for the batch among those the
// provider lists (createdSince) before it submits any of its requests again.

import Anthropic from "@anthropic-ai/sdk";
import { anthropicClient, type AnthropicConnection } from "./anthropic.js";

/** One request of a batch: its custom_id and the Messages API request, as an interactive call would send it */
export interface BatchRequestLine {
  custom_id: string;
  params: Anthropic.MessageCreateParamsNonStreaming;
}

/** A batch as the provider describes it */
export interface BatchInfo {
  id: string;
  status: "in_progress" | "canceling" | "ended";
  created_at: string;
  expires_at: string;
  ended_at: string | null;
  counts: { processing: number; succeeded: number; errored: number; canceled: number; expired: number };
}

/** The result of one request of a batch that has ended */
export type BatchOutcome =
  | { custom_id: string; type: "succeeded"; message: unknown }
  | { custom_id: string; type: "errored"; error: { type: string; message: string } }
  | { custom_id: string; type: "canceled" | "expired" };

/**
 * A create that failed: `refused` made no batch and would fail again as it is, `retry` made none and may work
 * later (429), `unclear` may have made one (no answer, a cut connection, a timeout, a 5xx).
 */
export class BatchCreateError extends Error {
  constructor(
    message: string,
    public readonly kind: "refused" | "retry" | "unclear",
    /** The API's error type or the client's error name */
    public readonly type: string,
  ) {
    super(message);
    this.name = "BatchCreateError";
  }
}

export interface BatchClient {
  create(requests: readonly BatchRequestLine[]): Promise<BatchInfo>;
  retrieve(id: string): Promise<BatchInfo>;
  /** The results of a batch that has ended, in any order */
  results(id: string): AsyncIterable<BatchOutcome>;
  cancel(id: string): Promise<BatchInfo>;
  /** The batches created at or after `since` (ISO-8601), newest first, at most `limit` */
  createdSince(since: string, limit?: number): Promise<BatchInfo[]>;
}

/** How long a create may take: the collector treats a submission older than this as stranded only well after it */
export const BATCH_CREATE_TIMEOUT_MS = 120_000;

/** The client of a provider that speaks the Message Batches API (Anthropic directly, or one with batch: true) */
export function anthropicBatchClient(conn: AnthropicConnection): BatchClient {
  const client = anthropicClient(conn);
  return {
    async create(requests) {
      try {
        const batch = await client.messages.batches.create(
          { requests: requests.map((r) => ({ custom_id: r.custom_id, params: r.params })) },
          // Never twice: a retry after a lost answer would make a second batch
          { maxRetries: 0, timeout: BATCH_CREATE_TIMEOUT_MS },
        );
        return infoOf(batch);
      } catch (err) {
        throw createError(err);
      }
    },
    async retrieve(id) {
      return infoOf(await client.messages.batches.retrieve(id));
    },
    async *results(id) {
      const lines = await client.messages.batches.results(id);
      for await (const line of lines) yield outcomeOf(line);
    },
    async cancel(id) {
      return infoOf(await client.messages.batches.cancel(id));
    },
    async createdSince(since, limit = 1000) {
      const from = Date.parse(since);
      const out: BatchInfo[] = [];
      // Newest first: the walk stops at the first batch older than `since`
      for await (const batch of client.messages.batches.list({ limit: 100 })) {
        if (Date.parse(batch.created_at) < from) break;
        out.push(infoOf(batch));
        if (out.length >= limit) break;
      }
      return out;
    },
  };
}

function infoOf(b: Anthropic.Messages.MessageBatch): BatchInfo {
  return {
    id: b.id,
    status: b.processing_status,
    created_at: b.created_at,
    expires_at: b.expires_at,
    ended_at: b.ended_at,
    counts: {
      processing: b.request_counts.processing,
      succeeded: b.request_counts.succeeded,
      errored: b.request_counts.errored,
      canceled: b.request_counts.canceled,
      expired: b.request_counts.expired,
    },
  };
}

/** All requests of a batch, whatever became of them */
export function requestsIn(info: BatchInfo): number {
  const c = info.counts;
  return c.processing + c.succeeded + c.errored + c.canceled + c.expired;
}

function outcomeOf(line: Anthropic.Messages.MessageBatchIndividualResponse): BatchOutcome {
  const r = line.result;
  if (r.type === "succeeded") return { custom_id: line.custom_id, type: "succeeded", message: r.message };
  if (r.type === "errored") {
    const e = (r.error as { error?: { type?: unknown; message?: unknown } } | undefined)?.error;
    return { custom_id: line.custom_id, type: "errored", error: { type: typeof e?.type === "string" ? e.type : "error", message: typeof e?.message === "string" ? e.message : "" } };
  }
  return { custom_id: line.custom_id, type: r.type };
}

function createError(err: unknown): BatchCreateError {
  const message = err instanceof Error ? err.message : String(err);
  // No answer, or the connection broke off: the batch may exist
  if (err instanceof Anthropic.APIConnectionError) return new BatchCreateError(message, "unclear", err.name);
  if (err instanceof Anthropic.APIError) {
    const type = (err.error as { error?: { type?: unknown } } | undefined)?.error?.type;
    const name = typeof type === "string" ? type : `http_${err.status ?? "?"}`;
    // A timeout may come after the batch was made: unclear too
    if (err.status === undefined || err.status >= 500 || err.status === 408) return new BatchCreateError(message, "unclear", name);
    if (err.status === 429) return new BatchCreateError(message, "retry", name);
    return new BatchCreateError(message, "refused", name);
  }
  return new BatchCreateError(message, "unclear", err instanceof Error ? err.name : "error");
}
