// API routes outside the command catalog (src/api/), all behind bearer auth
// (hook in app.ts): the live stream, the audit log, the old run and reload
// routes and the read-only trigger view the current web UI and remote CLI use.
//
// Execution runs exclusively through the scheduler: /api/run ENQUEUES and
// responds immediately, so a pass never runs directly inside the request —
// in parallel to the poll loop, on the same IMAP connection (see engine/scheduler.ts).

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ServerResponse } from "node:http";
import * as yaml from "js-yaml";
import { runtimeOf } from "./tenancy.js";
import { effectiveTrigger } from "../registry/index.js";
import type { BusEnvelope } from "../engine/bus.js";
import { FEED_TYPES } from "./live-feed.js";
import { t } from "../i18n/index.js";
import { callerOf, localeOf } from "./rest.js";
import { agentsInReach, groupsOf, reachesAgent, schedulerInReach } from "../api/group-access.js";
import type { Runtime } from "../engine/runtime.js";
import { say } from "../i18n/said.js";
import { followRun, type RunFollower } from "./run-stream.js";
import { THREAD_ID_RE } from "../core/run-log.js";
import { isRowLine, localDetail, localRows, localRun } from "../core/row-lines.js";
import { bundleZip, type BundleZip } from "../api/bundle-zip.js";
import { BundleBusyError } from "../registry/bundle.js";

/** What a stream may hold for a client that does not read, before it ends (the client comes back with Last-Event-ID) */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/** How long it may stay above that: a large snapshot on a slow line drains, a client that reads nothing does not; tests shorten it */
let DRAIN_GRACE_MS = 10_000;
export function setDrainGraceForTests(ms: number): void {
  DRAIN_GRACE_MS = ms;
}
/** How often a stream waiting for its client looks whether it may write on */
const READY_LOOK_MS = 250;

/** Heartbeat of the live streams (every 15 s); tests shorten it */
export let HEARTBEAT_MS = 15_000;
export function setHeartbeatForTests(ms: number): void {
  HEARTBEAT_MS = ms;
}

/** Whether a bus event belongs to the agent a stream is filtered to */
function ofAgent(envelope: BusEnvelope, agent: string): boolean {
  const own = (skill: string): boolean => skill === agent || skill.startsWith(`${agent}/`);
  switch (envelope.type) {
    case "run:state":
      return envelope.data.run.agent === agent;
    case "run:start":
      return envelope.data.agent === agent;
    case "run:tool":
    case "run:end":
    case "escalation":
      return own(envelope.data.skill);
    default:
      return false;
  }
}

/** How long a stream of a token limited to groups trusts what it learned of the agents it reaches */
const REACH_TTL_MS = 10_000;

/**
 * What of the global stream a token limited to groups gets: the runs and escalations of the agents it
 * reaches, a pass without its figures; no daemon lines and no sources' errors, which name what lies in other groups.
 * null: leave it out.
 */
function screener(rt: Runtime, ctx: { rt: Runtime; caller: ReturnType<typeof callerOf> }) {
  let reach: { names: Set<string>; at: number } | null = null;
  const runAgents = new Map<string, string>();
  const reached = async (agent: string | undefined): Promise<boolean> => {
    if (!agent) return false;
    if (!reach || Date.now() - reach.at > REACH_TTL_MS) reach = { names: new Set((await agentsInReach(ctx)) ?? []), at: Date.now() };
    return reach.names.has(agent);
  };
  const agentOfRun = async (runId: string): Promise<string | undefined> => {
    if (!runAgents.has(runId)) {
      const run = await rt.store.getRun(runId).catch(() => null);
      if (runAgents.size > 1_000) runAgents.clear();
      runAgents.set(runId, run?.agent ?? "");
    }
    return runAgents.get(runId) || undefined;
  };
  const head = (skill: unknown): string | undefined => (typeof skill === "string" ? skill.split("/")[0] : undefined);
  return {
    reached,
    async screen(envelope: BusEnvelope): Promise<{ type: string; data: unknown } | null> {
      const d = envelope.data as unknown as Record<string, unknown>;
      switch (envelope.type) {
        case "run:state":
          return (await reached((d.run as { agent?: string } | undefined)?.agent)) ? envelope : null;
        case "run:start":
          return (await reached(typeof d.agent === "string" ? d.agent : undefined)) ? envelope : null;
        case "run:tool":
        case "run:end":
        case "escalation":
          return (await reached(head(d.skill))) ? envelope : null;
        case "run:changed":
          return typeof d.runId === "string" && (await reached(await agentOfRun(d.runId))) ? envelope : null;
        case "poll:start":
          return { type: envelope.type, data: { jobId: d.jobId, reason: d.reason } };
        case "poll:end":
          return { type: envelope.type, data: { jobId: d.jobId, ...(d.nextPollAt !== undefined ? { nextPollAt: d.nextPollAt } : {}) } };
        default:
          return null;
      }
    },
  };
}

/** The answer to a token limited to groups for a route that serves the whole tenant */
function groupScope(req: FastifyRequest, reply: FastifyReply) {
  return reply.code(403).send({ error: t(localeOf(req), "error.group_scope"), code: "group_scope" });
}

export function registerApiRoutes(app: FastifyInstance): void {
  // Every route reads and changes its caller's tenant only: its runtime comes with the request

  // ---------- Live streams (SSE) ----------
  //
  // Deliberately SSE instead of WebSocket: the data flow is one-way (server → client)
  // and SSE survives proxies and reconnects with less effort. The UI reads
  // it via fetch(), NOT via EventSource — EventSource cannot send an
  // Authorization header, so the token would have to go into the URL and thus into
  // every proxy log.
  // Open streams end when the server closes: otherwise close() waits for them, and the UI keeps one open all the time
  const streams = new Set<ServerResponse>();
  app.addHook("preClose", async () => {
    for (const res of streams) res.end();
    streams.clear();
  });

  /**
   * Takes the response out of Fastify's hands and opens it as a stream, with its
   * heartbeat. hijack() is needed: without it the framework tries to send by itself
   * after the handler even though the headers have long been written out, and the
   * connection hangs. The heartbeat is a comment line: it keeps proxy connections
   * open without faking an event. With a client token it also asks whether the
   * token still holds: a revoked client loses an open stream within one heartbeat.
   */
  const openStream = (
    req: FastifyRequest,
    reply: FastifyReply,
    onBeat?: () => void,
  ): { send(type: string, data: unknown, id?: number): void; end(): void; onClose(fn: () => void): void; ready(): Promise<void> } => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Without this, an upstream nginx buffers the stream and the client sees nothing for minutes.
      "x-accel-buffering": "no",
    });
    const res = reply.raw;
    let overSince: number | undefined;
    // A client that reads nothing any more does not keep the server's memory: its stream ends, it comes back with
    // Last-Event-ID; one that is still draining a large snapshot gets a while
    // Beyond four times the limit no grace holds: the grace is for a large snapshot on a slow line
    const tooFull = (): boolean => {
      if (res.writableLength <= MAX_BUFFERED_BYTES) {
        overSince = undefined;
        return false;
      }
      overSince ??= Date.now();
      if (res.writableLength <= MAX_BUFFERED_BYTES * 4 && Date.now() - overSince <= DRAIN_GRACE_MS) return false;
      res.destroy();
      return true;
    };
    /**
     * Resolves once the client has taken what waits beyond the limit, or the stream is gone. "drain" comes only when
     * the whole buffer is out; the kernel may take part of it without one, and a client that reads nothing would then
     * hold the stream for ever below the limit: so look now and then,
     * write on below the limit, and let a stream stuck above it end after the grace.
     */
    const ready = (): Promise<void> =>
      res.writableLength <= MAX_BUFFERED_BYTES || res.destroyed
        ? Promise.resolve()
        : new Promise((resolve) => {
            const look = setInterval(() => {
              if (res.destroyed || tooFull() || res.writableLength <= MAX_BUFFERED_BYTES) done();
            }, READY_LOOK_MS);
            const done = (): void => {
              clearInterval(look);
              res.off("drain", done);
              res.off("close", done);
              resolve();
            };
            res.on("drain", done);
            res.on("close", done);
          });
    const send = (type: string, data: unknown, id?: number): void => {
      if (res.writableEnded || res.destroyed || tooFull()) return;
      res.write(`${id !== undefined ? `id: ${id}\n` : ""}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const caller = req.caller;
    const rt = runtimeOf(req);
    const heartbeat = setInterval(() => {
      // An ended stream whose client reads nothing still holds its buffer: the bound holds after the end too
      if (res.destroyed || tooFull() || res.writableEnded) return;
      onBeat?.();
      if (caller?.kind !== "client" || !rt.tokens) {
        res.write(": ping\n\n");
        return;
      }
      void rt.tokens
        .get(caller.id)
        .then((row) => {
          if (res.writableEnded) return;
          if (row && !row.revoked_at) res.write(": ping\n\n");
          else {
            send("error", { error: "token revoked", code: "unauthorized" });
            res.end();
          }
        })
        .catch(() => {
          // The database is away for a moment: keep the stream, ask again next time
          if (!res.writableEnded) res.write(": ping\n\n");
        });
    }, HEARTBEAT_MS);
    streams.add(res);
    const closers: Array<() => void> = [];
    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      streams.delete(res);
      for (const fn of closers.splice(0)) fn();
    };
    req.raw.on("close", cleanup);
    req.raw.on("error", cleanup);
    res.on("close", cleanup);
    // The client may have gone while the request waited (its token, the run): its close came before these listeners
    if (req.raw.destroyed || res.destroyed || Boolean(req.raw.socket?.destroyed)) cleanup();
    return {
      send,
      ready,
      end: () => {
        if (!res.writableEnded) res.end();
      },
      // What subscribes after the stream closed is released at once
      onClose: (fn) => {
        if (closed) fn();
        else closers.push(fn);
      },
    };
  };

  // The global stream: passes, runs and escalations as they happen. With ?agent= only that
  // agent's runs. Each (re)connect starts with a snapshot (hello); run:state then
  // tells every change of a run's status or current, from any process, with the run's rev.
  app.get<{ Querystring: { agent?: string } }>("/api/stream", (req, reply) => {
    const agent = typeof req.query.agent === "string" && req.query.agent !== "" ? req.query.agent.slice(0, 64) : undefined;
    const rt = runtimeOf(req);
    const { store } = rt;
    // A token limited to groups gets what concerns the agents of its groups
    const ctx = { rt, caller: callerOf(req) };
    const limited = groupsOf(ctx) !== null ? screener(rt, ctx) : null;
    // A run's rows in the language the client asked for; the line stays beside them
    const locale = localeOf(req);
    const stream = openStream(req, reply);
    // With several core processes what any of them tells comes from the feed; without it, from this process's bus
    const live = rt.live;
    // A client that comes back names the last event it got: what it missed comes first, if the feed still has it
    const header = req.headers["last-event-id"];
    const lastId = typeof header === "string" && /^\d{1,15}$/.test(header.trim()) ? Number(header.trim()) : undefined;

    // First subscribe and keep, then the snapshot, then what came meanwhile: the snapshot
    // arrives asynchronously from the store, and whatever happens in the meantime must
    // neither be missing nor arrive before it. A change stream that lost its place makes a new snapshot.
    let keeping = true;
    const pending: Array<{ type: string; data: unknown; id?: number }> = [];
    // The events sent again from the feed: their live copy, which may come after, is not sent twice
    const replayed = new Set<number>();
    let chain: Promise<void> = Promise.resolve();
    // A tool's step in the language the client asked for, its line beside it: from this process, from
    // the feed and when the feed sends it again
    const said = (type: string, data: unknown): unknown => {
      const d = data as { detail?: unknown; line?: unknown; run?: unknown } | null;
      // A run's end too, by its detail_line
      if (type === "run:state" && d && typeof d.run === "object" && d.run !== null) {
        const run = d.run as { detail?: unknown; detail_line?: unknown };
        return typeof run.detail === "string" && isRowLine(run.detail_line) ? { ...d, run: localRun(locale, { ...run, detail: run.detail }) } : data;
      }
      if (type !== "run:tool" || !d || !isRowLine(d.line)) return data;
      return { ...d, detail: localDetail(locale, { detail: typeof d.detail === "string" ? d.detail : "", line: d.line }) };
    };
    const deliver = (type: string, data: unknown, id?: number): void => {
      if (id !== undefined && replayed.has(id)) return;
      if (limited) {
        // Screened in order, behind the snapshot (and behind what it sends again)
        chain = chain.then(async () => {
          if (id !== undefined && replayed.has(id)) return;
          const out = await limited.screen({ type, data } as unknown as BusEnvelope).catch(() => null);
          if (!out) return;
          const shown = said(out.type, out.data);
          if (keeping) pending.push({ type: out.type, data: shown, ...(id !== undefined ? { id } : {}) });
          else stream.send(out.type, shown, id);
        });
        return;
      }
      const shown = said(type, data);
      if (keeping) pending.push({ type, data: shown, ...(id !== undefined ? { id } : {}) });
      else stream.send(type, shown, id);
    };
    const snapshot = (after?: number): void => {
      keeping = true;
      chain = chain.then(async () => {
        try {
          // What the client missed while it was away, in the order it was written
          if (after !== undefined && live) {
            for (const e of (await live.after(after)) ?? []) {
              if (agent && !ofAgent({ type: e.type, data: e.data } as unknown as BusEnvelope, agent)) continue;
              replayed.add(e.id);
              // A token limited to groups gets them screened like the rest
              const out = limited ? await limited.screen({ type: e.type, data: e.data } as unknown as BusEnvelope).catch(() => null) : e;
              if (out) stream.send(out.type, said(out.type, out.data), e.id);
            }
          }
          // Who connects knows right away what is going on: the runs that have not ended, with their rev
          const reach = limited ? await agentsInReach(ctx) : null;
          const [all, stats] = await Promise.all([store.runningRuns(), store.stats(reach ?? undefined)]);
          const running = reach ? all.filter((r) => reach.includes(r.agent ?? "")) : all;
          stream.send("hello", {
            ts: new Date().toISOString(),
            running: agent ? running.filter((r) => r.agent === agent) : running,
            scheduler: limited ? await schedulerInReach(ctx, rt.scheduler.status()) : rt.scheduler.status(),
            stats,
            ...(agent ? { agent } : {}),
          });
        } catch (err) {
          console.error(`[stream] Momentaufnahme fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`);
          stream.send("error", { error: "snapshot unavailable", code: "internal" });
        }
        keeping = false;
        for (const e of pending.splice(0)) if (e.id === undefined || !replayed.has(e.id)) stream.send(e.type, e.data, e.id);
      });
    };
    const unsubscribe = rt.bus.subscribe((envelope) => {
      // A run's log goes to that run's own stream, never to everyone
      if (envelope.type === "run:event") return;
      if (envelope.type === "stream:reset") {
        snapshot();
        return;
      }
      // What the feed brings from every process does not come from here as well
      if (live && FEED_TYPES.has(envelope.type)) return;
      if (agent && !ofAgent(envelope, agent)) return;
      deliver(envelope.type, envelope.data);
    });
    stream.onClose(unsubscribe);
    if (live) {
      const unfollow = live.subscribe(
        (e) => {
          if (agent && !ofAgent({ type: e.type, data: e.data } as unknown as BusEnvelope, agent)) return;
          deliver(e.type, e.data, e.id);
        },
        () => snapshot(),
      );
      stream.onClose(unfollow);
    }
    snapshot(lastId);
  });

  // One run as it goes: its rows under the number of their event (id:), the run
  // after every change of status or current (run), and end once it has ended. Last-Event-ID
  // (or ?after=) goes on after that number: whatever came in between arrives once, in order.
  app.get<{ Params: { id: string }; Querystring: { after?: string; thread?: string } }>("/api/runs/:id/stream", async (req, reply) => {
    const locale = localeOf(req);
    const rt = runtimeOf(req);
    const { store } = rt;
    const id = req.params.id;
    const header = req.headers["last-event-id"];
    const raw = typeof header === "string" && header.trim() !== "" ? header.trim() : req.query.after;
    // One thread of the run: main, or t1, t2, …
    const thread = req.query.thread;
    if (id.length > 64 || (raw !== undefined && raw !== "" && !/^\d{1,12}$/.test(raw)) || (thread !== undefined && !THREAD_ID_RE.test(thread))) {
      return reply.code(400).send({ error: t(locale, "error.invalid_input"), code: "invalid_input" });
    }
    const after = raw !== undefined && raw !== "" ? Number(raw) : 0;
    const found = await store.getRun(id);
    // A run of an agent out of reach of a token limited to groups is unknown to it
    if (!found || !(await reachesAgent({ rt, caller: callerOf(req) }, found.agent))) {
      return reply.code(404).send({ error: t(locale, "error.not_found", { what: t(locale, "what.run"), name: id }), code: "not_found" });
    }
    let follower: RunFollower | null = null;
    const stream = openStream(req, reply, () => follower?.check());
    follower = followRun({ store, bus: rt.bus }, id, after, {
      activity: (seq, rows) => stream.send("activity", { seq, rows: localRows(locale, rows) }, seq),
      run: (row) => stream.send("run", row),
      end: (row) => {
        stream.send("end", { run_id: row.run_id, status: row.status, outcome: row.outcome });
        stream.end();
      },
      fail: (err) => {
        console.error(`[stream] Lauf ${id}: ${err instanceof Error ? err.message : String(err)}`);
        stream.send("error", { error: "stream failed", code: "internal" });
        stream.end();
      },
      ready: () => stream.ready(),
    }, thread !== undefined ? { thread } : {});
    const f = follower;
    stream.onClose(() => f.stop());
  });

  // A run's artifact as a download: the file as it is, never shown as a page of Ergando
  app.get("/api/runs/:id/artifacts/file", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const rt = runtimeOf(req);
    const path = String((req.query as { path?: unknown }).path ?? "");
    // A run of an agent out of reach of a token limited to groups is unknown to it
    const ctx = { rt, caller: callerOf(req) };
    const mayRead = groupsOf(ctx) === null || (await reachesAgent(ctx, (await rt.store.getRun(id).catch(() => null))?.agent));
    const found = mayRead && path && rt.artifacts ? await rt.artifacts.open(id, path) : null;
    if (!found) {
      return reply.code(404).send({ error: t(localeOf(req), "error.not_found", { what: t(localeOf(req), "what.file"), name: path || "-" }), code: "not_found" });
    }
    const name = path.split("/").pop() ?? "artefakt";
    return reply
      .header("content-type", found.info.content_type)
      .header("content-length", String(found.info.size))
      .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "sandbox; default-src 'none'")
      .header("cache-control", "private, no-store")
      .send(found.stream);
  });

  // A skill bundle's version as a ZIP to download, the way an artifact comes:
  // the archive as it is, as an attachment, never shown as a page of Ergando; skills.download gives it as Base64
  app.get("/api/skills/:name/download/file", async (req: FastifyRequest, reply: FastifyReply) => {
    const locale = localeOf(req);
    const rt = runtimeOf(req);
    const { name } = req.params as { name: string };
    const raw = (req.query as { version?: unknown }).version;
    const version = raw === undefined || raw === "" ? undefined : Number(raw);
    if (name.length > 64 || (version !== undefined && (!Number.isSafeInteger(version) || version < 1))) {
      return reply.code(400).send({ error: t(locale, "error.invalid_input"), code: "invalid_input" });
    }
    let found: BundleZip | null;
    try {
      found = await bundleZip(rt.agentRegistry, name, version);
    } catch (err) {
      if (err instanceof BundleBusyError) return reply.code(503).send({ error: t(locale, "error.busy"), code: "busy" });
      throw err;
    }
    if (!found) {
      // As skills.download says it: the version of a bundle that exists, else the bundle
      const versionMissing = version !== undefined && (await rt.agentRegistry.getSkill(name)) !== null;
      const error = versionMissing
        ? t(locale, "error.not_found", { what: t(locale, "what.version"), name: `${name} v${version}` })
        : t(locale, "error.not_found", { what: t(locale, "what.skill"), name });
      return reply.code(404).send({ error, code: "not_found" });
    }
    return reply
      .header("content-type", "application/zip")
      .header("content-length", String(found.zip.length))
      .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(found.filename)}`)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "sandbox; default-src 'none'")
      .header("cache-control", "private, no-store")
      .send(found.zip);
  });

  // The current UI's skills view: every trigger as one entry (agent/trigger).
  app.get("/api/triggers", async (req) => {
    const rt = runtimeOf(req);
    // Those of the agents a token limited to groups reaches
    const reach = await agentsInReach({ rt, caller: callerOf(req) });
    const records = (await rt.agentRegistry.listAgents()).filter((r) => !reach || reach.includes(r.name));
    return {
      skills: records.flatMap((r) =>
        r.spec.triggers.map((t) => {
          const { effective, issues } = effectiveTrigger(r.spec, t);
          return {
            name: `${r.name}/${t.id}`,
            description: t.description ?? r.spec.description,
            enabled: r.spec.enabled && t.enabled,
            fastPath: Boolean(t.fast_path),
            trigger: { source: t.source, match: t.match },
            tools: effective.tools,
            agent: r.name,
            agentErrors: issues.map((i) => `${i.path}: ${i.message}`),
            blocked: effective.blocked ?? null,
            file: `registry:${r.name}@v${r.version}`,
          };
        }),
      ),
      errors: [],
    };
  });

  // The SKILL.md editor of the file-based model is gone: tasks live on the agents.
  // Reading stays, so the current UI and the remote CLI can show a trigger; the texts
  // speak the caller's language and name `import` of the local CLI
  app.get<{ Params: { name: string } }>("/api/triggers/:name", async (req, reply) => {
    const locale = localeOf(req);
    const [agentName = "", triggerId] = req.params.name.split("/");
    const rt = runtimeOf(req);
    const record = (await reachesAgent({ rt, caller: callerOf(req) }, agentName)) ? await rt.agentRegistry.getAgent(agentName) : null;
    const trigger = record?.spec.triggers.find((t) => triggerId === undefined || t.id === triggerId);
    if (!record || !trigger) {
      return reply.code(404).send({ error: t(locale, "legacy.trigger_unknown", { name: req.params.name }) });
    }
    const raw =
      `${t(locale, "legacy.raw_readonly", { agent: record.name, version: record.version })}\n` +
      `${t(locale, "legacy.raw_change")}\n` +
      yaml.dump(trigger, { lineWidth: -1, noRefs: true, skipInvalid: true });
    return {
      name: `${record.name}/${trigger.id}`,
      frontmatter: { agent: record.name, version: record.version, ...trigger },
      raw,
      readOnly: true,
      hint: t(locale, "legacy.editor_gone"),
    };
  });
  app.put("/api/triggers/:name", async (req, reply) => {
    runtimeOf(req);
    return reply.code(410).send({ error: t(localeOf(req), "legacy.editor_gone") });
  });

  app.get<{ Querystring: { limit?: string } }>("/api/events", async (req) => {
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 200);
    const rt = runtimeOf(req);
    const { store } = rt;
    const locale = localeOf(req);
    // One row per action, newest first, as the remote CLI shows them, from the
    // rows kept beside each event (no event's data is loaded)
    const events = await store.recentActivity(Math.min(limit * 2, 400));
    const rows = events.flatMap((e) => localRows(locale, e.rows).map((row) => ({ ...row, run_id: e.run_id }))).slice(0, limit);
    // Which agent and trigger each row belongs to, from its run
    const runs = await Promise.all([...new Set(rows.map((r) => r.run_id))].map((id) => store.getRun(id)));
    const labels = new Map(runs.flatMap((r) => (r ? [[r.run_id, r.skill] as const] : [])));
    // Those of the agents a token limited to groups reaches
    const reach = await agentsInReach({ rt, caller: callerOf(req) });
    const shown = reach ? new Set(runs.flatMap((r) => (r && reach.includes(r.agent ?? "") ? [r.run_id] : []))) : null;
    return { events: rows.filter((r) => !shown || shown.has(r.run_id)).map((r) => ({ ...r, skill: labels.get(r.run_id) ?? "" })) };
  });

  app.post<{ Body: { agent?: string; skill?: string } }>("/api/run", async (req, reply) => {
    const rt = runtimeOf(req);
    const body = typeof req.body === "object" && req.body !== null ? req.body : {};
    // `skill` is the old name; an `agent/trigger` label runs the whole agent.
    const only = (body.agent ?? body.skill)?.split("/")[0];
    // A token limited to groups starts a pass for an agent of its groups, never one over every source
    const ctx = { rt, caller: callerOf(req) };
    if (groupsOf(ctx) !== null && (!only || !(await reachesAgent(ctx, only)))) return groupScope(req, reply);
    // Enqueue instead of executing: the scheduler works off one job at a time,
    // the result arrives via /api/stream. Pressing repeatedly produces a single
    // pass, not a queue full of duplicates.
    const res = rt.scheduler.enqueue({
      reason: "api",
      ...(only ? { onlyAgent: only } : {}),
    });
    return { ...res, scheduler: await schedulerInReach(ctx, rt.scheduler.status()) };
  });

  app.post("/api/reload", async (req, reply) => {
    const rt = runtimeOf(req);
    // The whole tenant's sources: not for a token limited to groups
    if (groupsOf({ caller: callerOf(req) }) !== null) return groupScope(req, reply);
    const ref = await rt.triggers.refresh();
    const agents = await rt.agentRegistry.listAgents();
    const locale = localeOf(req);
    return {
      // In the caller's language
      sources: { added: ref.added, removed: ref.removed, errors: ref.errors.map((e) => say(locale, e)) },
      agents: { count: agents.length },
    };
  });
}
