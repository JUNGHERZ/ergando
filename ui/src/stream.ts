// Live streams of the UI (Server-Sent Events): /api/stream for everything that
// happens, and /api/runs/:id/stream for one run as it goes.
//
// Deliberately via fetch() and NOT via EventSource: EventSource cannot send an
// Authorization header, so the token would have to go into the URL — and thus into
// every proxy and server log. The price is this small parser; it's worth it.
// Like EventSource it keeps the number of the last event (id:) and sends it as
// Last-Event-ID when it connects again: a run's stream goes on after it, exactly once.

import { authLost, getToken, uiHeaders } from "./api.js";
import { t } from "./i18n/index.js";

export interface StreamEvent {
  type: string;
  data: Record<string, unknown>;
}

export type StreamHandler = (event: StreamEvent) => void;
export type StatusHandler = (connected: boolean, detail?: string) => void;

export interface StreamHandle {
  /** Close the connection and make no further reconnect attempts. */
  close(): void;
  /** While it waits to try again: try now instead of after the backoff (the button "Connect now") */
  retryNow(): void;
  get connected(): boolean;
}

const MAX_BACKOFF_MS = 30_000;

interface StreamOptions {
  path: string;
  /** The number to go on after (Last-Event-ID); the stream keeps the newest one it read */
  lastEventId?: number;
  /** The event after which the server ends the stream for good: no reconnect then */
  final?: string;
}

/**
 * Connects to the stream and calls `onEvent` for every event.
 * If the connection drops (server reload, Wi-Fi gone, proxy timeout), it
 * reconnects with growing intervals — the UI stalls instead of silently going
 * stale.
 */
export function connectStream(onEvent: StreamHandler, onStatus?: StatusHandler): StreamHandle {
  return openStream({ path: "/api/stream" }, onEvent, onStatus);
}

/**
 * Follows one run: first the run as it is (event run), then its rows
 * after `after` (event activity, one per event of its log), the run again after
 * every change, and end once it has ended; then the stream closes for good.
 * With a thread only that thread's rows come; the run and its
 * end come all the same, and Last-Event-ID goes on after the thread's last row.
 */
export function followRunStream(runId: string, after: number, onEvent: StreamHandler, onStatus?: StatusHandler, thread?: string): StreamHandle {
  const path = `/api/runs/${encodeURIComponent(runId)}/stream${thread ? `?thread=${encodeURIComponent(thread)}` : ""}`;
  return openStream({ path, lastEventId: after, final: "end" }, onEvent, onStatus);
}

function openStream(opts: StreamOptions, onEvent: StreamHandler, onStatus?: StatusHandler): StreamHandle {
  let lastId = opts.lastEventId;
  let closed = false;
  let connected = false;
  let controller: AbortController | null = null;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const setConnected = (value: boolean, detail?: string): void => {
    if (connected === value) return;
    connected = value;
    onStatus?.(value, detail);
  };

  const scheduleRetry = (detail: string): void => {
    if (closed) return;
    setConnected(false, detail);
    attempt++;
    const delay = Math.min(1000 * 2 ** (attempt - 1), MAX_BACKOFF_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void loop();
    }, delay);
  };

  /** The token the current connection was opened with */
  let streamToken: string | null = null;
  /** Whether another sign-in has stored a different token since `used` */
  const newerToken = (used: string | null): boolean => {
    const now = getToken();
    return now !== null && now !== used;
  };

  /** One SSE block: `id:`, `event:` and `data:` lines, separated by blank lines. */
  const parseBlock = (block: string): void => {
    let type = "message";
    let id: number | undefined;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue; // heartbeat comment
      if (line.startsWith("event:")) type = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      else if (line.startsWith("id:")) {
        const n = Number(line.slice(3).trim());
        if (Number.isInteger(n) && n >= 0) id = n;
      }
    }
    if (dataLines.length === 0) return;
    try {
      const data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
      // The server ends the stream of a revoked token with this event
      if (type === "error" && data.code === "unauthorized") {
        if (newerToken(streamToken)) {
          // Another tab signed in with a newer token: the read loop reconnects with it
          controller?.abort();
          return;
        }
        closed = true;
        controller?.abort();
        setConnected(false, t("stream.signed_out"));
        authLost(streamToken);
        return;
      }
      if (id !== undefined) lastId = id;
      if (opts.final !== undefined && type === opts.final) closed = true;
      onEvent({ type, data });
    } catch {
      // Discard incomplete JSON instead of killing the loop
    }
  };

  const loop = async (): Promise<void> => {
    if (closed) return;
    const token = getToken();
    streamToken = token;
    if (!token) {
      // Signed out meanwhile: no point in trying again
      closed = true;
      setConnected(false, t("stream.signed_out"));
      return;
    }
    controller = new AbortController();
    try {
      const res = await fetch(opts.path, {
        // The UI's headers: the token counts as used through the web UI here too
        headers: { ...uiHeaders(token), ...(lastId !== undefined ? { "last-event-id": String(lastId) } : {}) },
        signal: controller.signal,
      });
      if (res.status === 401) {
        if (newerToken(token)) {
          scheduleRetry(t("stream.ended"));
          return;
        }
        // The token is no longer valid (revoked, changed): back to the sign-in
        closed = true;
        setConnected(false, t("stream.signed_out"));
        authLost(token);
        return;
      }
      if (res.status === 404) {
        // The run is gone (or never was): nothing to wait for
        closed = true;
        setConnected(false, `HTTP ${res.status}`);
        return;
      }
      if (!res.ok || !res.body) {
        scheduleRetry(`HTTP ${res.status}`);
        return;
      }
      attempt = 0;
      setConnected(true);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Blocks end with a blank line; the rest stays in the buffer
        let sep = buffer.indexOf("\n\n");
        while (sep !== -1) {
          parseBlock(buffer.slice(0, sep));
          buffer = buffer.slice(sep + 2);
          sep = buffer.indexOf("\n\n");
        }
      }
      if (closed) {
        // Ended for good (the run's end): no reconnect
        setConnected(false);
        return;
      }
      scheduleRetry(t("stream.ended"));
    } catch (err) {
      if (closed) return;
      // An abort of our own (a newer token) is no error worth showing
      scheduleRetry(err instanceof Error && err.name === "AbortError" ? t("stream.ended") : err instanceof Error && err.message ? err.message : t("stream.error"));
    }
  };

  void loop();

  return {
    close(): void {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      controller?.abort();
      setConnected(false);
    },
    retryNow(): void {
      // Only while it waits for its next try: a try under way finishes on its own
      if (closed || connected || !retryTimer) return;
      clearTimeout(retryTimer);
      retryTimer = null;
      attempt = 0;
      void loop();
    },
    get connected(): boolean {
      return connected;
    },
  };
}
