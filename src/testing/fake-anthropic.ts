// A fake Anthropic API for the tests of batches: the Messages
// API (streamed, as the interactive caller asks for it) and the Message Batches
// API — POST /v1/messages/batches, GET /v1/messages/batches/:id, the list, the
// cancel and the results as JSONL at the batch's results_url. Behind the
// official SDK, through a fake fetch in the same process or an HTTP server on
// localhost for other processes (the crash matrix). It records every request,
// every custom_id it took into a batch and every interactive call.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** An answer as the Messages API has it */
export interface FakeMessage {
  content: Array<Record<string, unknown>>;
  stop_reason: string;
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  model?: string;
}

export type FakeOutcome = "succeeded" | "errored" | "expired" | "canceled";

export interface FakeAnthropicOptions {
  /** The answer to a request, interactive or in a batch: by its params */
  answer: (params: Record<string, unknown>) => FakeMessage;
  /** What becomes of a request in a batch (default succeeded) */
  outcome?: (customId: string, params: Record<string, unknown>) => FakeOutcome;
  /** A batch ends at once (default), or only when the test calls end() */
  manual?: boolean;
  /** How a create answers: by default it makes the batch; "lost" makes it and answers 500 (the answer got lost) */
  create?: (requests: number) => "ok" | "lost" | { status: number; type: string };
}

interface FakeBatch {
  id: string;
  created_at: string;
  expires_at: string;
  ended_at: string | null;
  cancel_initiated_at: string | null;
  status: "in_progress" | "canceling" | "ended";
  requests: Array<{ custom_id: string; params: Record<string, unknown> }>;
  /** Fixed when it ends */
  results?: Array<{ custom_id: string; type: FakeOutcome }>;
  expire?: boolean;
}

export interface FakeReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export class FakeAnthropic {
  /** Every request: method and path */
  readonly calls: Array<{ method: string; path: string }> = [];
  /** Every custom_id a create took, in order (a duplicate means a turn went out twice) */
  readonly submitted: string[] = [];
  /** The bodies of interactive Messages requests */
  readonly interactive: Array<Record<string, unknown>> = [];
  /** The batches as created, by id */
  readonly batches = new Map<string, FakeBatch>();
  /** The base URL the results point to; set by listen() or by the test */
  base = "https://api.anthropic.com";
  private seq = 0;
  private server: Server | undefined;

  constructor(private readonly opts: FakeAnthropicOptions) {}

  /** A fetch for the SDK in this process */
  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const reply = this.handle(init?.method ?? "GET", url, typeof init?.body === "string" ? init.body : "");
    return new Response(reply.status === 204 ? null : reply.body, { status: reply.status, headers: reply.headers });
  }) as typeof fetch;

  /** An HTTP server on localhost for other processes; the results point to it */
  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", this.base);
        const reply = this.handle(req.method ?? "GET", url, Buffer.concat(chunks).toString("utf8"));
        res.writeHead(reply.status, reply.headers);
        res.end(reply.body);
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.base;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  /** Ends a batch (manual): its requests get their outcomes; `expire` makes every one still open expire */
  end(id: string, expire = false): void {
    const b = this.batches.get(id);
    if (!b || b.status === "ended") return;
    b.expire = expire;
    this.finish(b);
  }

  /** The batches in the order they were created */
  list(): FakeBatch[] {
    return [...this.batches.values()];
  }

  handle(method: string, url: URL, body: string): FakeReply {
    const path = url.pathname;
    this.calls.push({ method, path });
    if (method === "POST" && path === "/v1/messages") return this.message(JSON.parse(body) as Record<string, unknown>);
    if (method === "POST" && path === "/v1/messages/batches") return this.create(JSON.parse(body) as { requests: FakeBatch["requests"] });
    if (method === "GET" && path === "/v1/messages/batches") return json(200, this.page(url));
    const m = /^\/v1\/messages\/batches\/([^/]+)(\/results|\/cancel)?$/.exec(path);
    const b = m ? this.batches.get(decodeURIComponent(m[1]!)) : undefined;
    if (!m || !b) return json(404, { type: "error", error: { type: "not_found_error", message: `${method} ${path}` } });
    if (method === "GET" && !m[2]) return json(200, this.view(b));
    if (method === "POST" && m[2] === "/cancel") {
      if (b.status !== "ended") {
        b.cancel_initiated_at = new Date().toISOString();
        b.status = "canceling";
        // The fake cancels at once: what was not done yet is canceled
        this.finish(b, "canceled");
      }
      return json(200, this.view(b));
    }
    if (method === "GET" && m[2] === "/results") {
      if (b.status !== "ended") return json(400, { type: "error", error: { type: "invalid_request_error", message: "not ended" } });
      return { status: 200, headers: { "content-type": "application/binary" }, body: this.jsonl(b) };
    }
    return json(405, { type: "error", error: { type: "invalid_request_error", message: `${method} ${path}` } });
  }

  private message(params: Record<string, unknown>): FakeReply {
    this.interactive.push(params);
    const msg = this.full(this.opts.answer(params), params);
    if (params.stream !== true) return json(200, msg);
    return { status: 200, headers: { "content-type": "text/event-stream" }, body: sse(msg) };
  }

  private create(body: { requests: FakeBatch["requests"] }): FakeReply {
    // As the API checks them: custom_ids of letters, digits, _ and -, at most 64, unique in the batch
    const ids = body.requests.map((r) => r.custom_id);
    if (ids.some((id) => !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) || new Set(ids).size !== ids.length) {
      return json(400, { type: "error", error: { type: "invalid_request_error", message: "requests: custom_id invalid or not unique" } });
    }
    const how = this.opts.create?.(body.requests.length) ?? "ok";
    if (how !== "ok" && how !== "lost") return json(how.status, { type: "error", error: { type: how.type, message: `fake ${how.status}` } });
    const now = Date.now();
    const id = `msgbatch_${String(++this.seq).padStart(4, "0")}_${Math.random().toString(16).slice(2, 10)}`;
    const b: FakeBatch = {
      id,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + 24 * 3_600_000).toISOString(),
      ended_at: null,
      cancel_initiated_at: null,
      status: "in_progress",
      requests: body.requests,
    };
    for (const r of body.requests) this.submitted.push(r.custom_id);
    this.batches.set(id, b);
    if (!this.opts.manual) this.finish(b);
    if (how === "lost") return json(500, { type: "error", error: { type: "api_error", message: "fake: made, answer lost" } });
    return json(200, this.view(b));
  }

  private finish(b: FakeBatch, rest?: FakeOutcome): void {
    b.results = b.requests.map((r) => ({
      custom_id: r.custom_id,
      type: rest ?? (b.expire ? "expired" : (this.opts.outcome?.(r.custom_id, r.params) ?? "succeeded")),
    }));
    b.status = "ended";
    b.ended_at = new Date().toISOString();
  }

  private view(b: FakeBatch): Record<string, unknown> {
    const counts = { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 };
    if (b.results) for (const r of b.results) counts[r.type]++;
    else counts.processing = b.requests.length;
    return {
      id: b.id,
      type: "message_batch",
      processing_status: b.status,
      request_counts: counts,
      ended_at: b.ended_at,
      created_at: b.created_at,
      expires_at: b.expires_at,
      archived_at: null,
      cancel_initiated_at: b.cancel_initiated_at,
      results_url: b.status === "ended" ? `${this.base}/v1/messages/batches/${b.id}/results` : null,
    };
  }

  /** The list, newest first, as the API pages it */
  private page(url: URL): Record<string, unknown> {
    const all = this.list().reverse();
    const after = url.searchParams.get("after_id");
    const from = after ? all.findIndex((b) => b.id === after) + 1 : 0;
    const limit = Number(url.searchParams.get("limit") ?? "20");
    const data = all.slice(from, from + limit).map((b) => this.view(b));
    return { data, has_more: from + limit < all.length, first_id: (data[0]?.id as string | undefined) ?? null, last_id: (data.at(-1)?.id as string | undefined) ?? null };
  }

  private jsonl(b: FakeBatch): string {
    return (b.results ?? [])
      .map((r) => {
        const params = b.requests.find((x) => x.custom_id === r.custom_id)?.params ?? {};
        const result =
          r.type === "succeeded"
            ? { type: "succeeded", message: this.full(this.opts.answer(params), params) }
            : r.type === "errored"
              ? { type: "errored", error: { type: "error", error: { type: "invalid_request_error", message: "fake error" } } }
              : { type: r.type };
        return JSON.stringify({ custom_id: r.custom_id, result });
      })
      .join("\n");
  }

  private full(m: FakeMessage, params: Record<string, unknown>): Record<string, unknown> {
    return {
      id: `msg_${Math.random().toString(16).slice(2, 10)}`,
      type: "message",
      role: "assistant",
      model: m.model ?? String(params.model ?? ""),
      content: m.content,
      stop_reason: m.stop_reason,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...m.usage },
    };
  }
}

function json(status: number, body: unknown): FakeReply {
  return { status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

/** A message as the stream of the Messages API sends it */
function sse(msg: Record<string, unknown>): string {
  const usage = msg.usage as Record<string, number>;
  const events: Array<Record<string, unknown>> = [
    { type: "message_start", message: { ...msg, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } },
  ];
  (msg.content as Array<Record<string, unknown>>).forEach((b, index) => {
    if (b.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
    } else if (b.type === "tool_use") {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  events.push({ type: "message_stop" });
  return events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** A tool call as the API names it (wire names: mail__forward) */
export function toolUse(id: string, tool: string, input: Record<string, unknown>): FakeMessage {
  return { content: [{ type: "tool_use", id, name: tool.replace(/\./g, "__"), input }], stop_reason: "tool_use" };
}

export function textAnswer(text: string): FakeMessage {
  return { content: [{ type: "text", text }], stop_reason: "end_turn" };
}

/** How many answers the conversation of a request holds: the stub models answer by it */
export function answersIn(params: Record<string, unknown>): number {
  return ((params.messages as Array<{ role: string }> | undefined) ?? []).filter((m) => m.role === "assistant").length;
}
