// Mailverse's Mail-to-API: POST /trigger/mailverse/:name takes
// the signed posts of an endpoint in Mailverse for a source of kind mailverse.
// The body is read as bytes, because the signature is over them; the raw mail
// it carries (format json+raw) goes into the inbox like a mail over SMTP, with
// Mailverse's sender check, before the answer.
//
// Before a byte of the body is read: the limit per address, whether there is
// such a source (404), whether the signature header can be right at all —
// there, well formed, in time (401 otherwise) — and a place among the bodies
// read at once (four; 503 with Retry-After beyond them). A body is read with a
// deadline (408) and up to the route's limit (406, also when its length is
// announced larger). So nobody makes Ergando hold a large body for nothing.
//
// Answers as Mailverse reads them: 2xx delivered (a
// duplicate too, and a test send); 406 refused for good (the source is
// switched off, the mail is too large, came only as a link, or cannot be
// read); anything else Mailverse tries again for up to 72 hours (a bad
// signature 401, a body that did not come in time 408, no raw mail 422 until
// the endpoint's format is fixed, too many bodies at once or a database that
// does not answer 503). Never 410: that would pause the endpoint in Mailverse.

import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../core/config.js";
import { runtimeOf } from "./tenancy.js";
import { t, type Locale } from "../i18n/index.js";
import { say } from "../i18n/said.js";
import { SlidingWindowLimiter } from "../core/limiter.js";
import { MailverseSource } from "../triggers/inbound.js";
import { readMailverseInbound, signatureLooksValid } from "../triggers/mailverse.js";
import { authFromMailverse } from "../triggers/sender-auth.js";
import { requestLocale } from "./rest.js";

type Params = { Params: { name: string } };

/** Posts per client address and minute, and posts for a name that is no such source */
const PER_IP = { max: 300, windowMs: 60_000 };
const UNKNOWN_PER_IP = { max: 30, windowMs: 60_000 };

/**
 * Bodies read and handled at once, and how long one may take to arrive (read
 * when a request comes, so tests may shorten them)
 */
export const mailverseLimits = { concurrentBodies: 4, readTimeoutMs: 120_000 };

/** What the 503 for too many bodies at once suggests (Mailverse keeps its own schedule) */
const BUSY_RETRY_AFTER_S = 60;

/** The size limit in words: whole megabytes, below one megabyte kilobytes */
function sizeText(bytes: number): string {
  return bytes >= 1024 ** 2 ? `${Math.floor(bytes / 1024 ** 2)} MB` : `${Math.floor(bytes / 1024)} KB`;
}

/** A body over the route's limit, or one that did not come in time */
function bodyError(code: "mailverse_too_large" | "mailverse_read_timeout"): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

/**
 * Reads a body as bytes, up to `limit` (an announced larger length is refused
 * before reading) and within the deadline; in one buffer when its length is
 * announced.
 */
function readBody(req: FastifyRequest, payload: NodeJS.ReadableStream, limit: number, done: (err: Error | null, body?: Buffer) => void): void {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) return done(bodyError("mailverse_too_large"));
  const buffer = Number.isFinite(declared) && declared > 0 ? Buffer.allocUnsafe(declared) : null;
  const chunks: Buffer[] = [];
  let size = 0;
  let finished = false;
  const finish = (err: Error | null, body?: Buffer): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    payload.removeListener("data", onData);
    payload.removeListener("end", onEnd);
    payload.removeListener("error", onError);
    done(err, body);
  };
  const onData = (chunk: Buffer | string): void => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (size + bytes.length > limit || (buffer && size + bytes.length > buffer.length)) return finish(bodyError("mailverse_too_large"));
    if (buffer) bytes.copy(buffer, size);
    else chunks.push(bytes);
    size += bytes.length;
  };
  const onEnd = (): void => finish(null, buffer ? buffer.subarray(0, size) : Buffer.concat(chunks, size));
  const onError = (err: Error): void => finish(err);
  const timer = setTimeout(() => finish(bodyError("mailverse_read_timeout")), mailverseLimits.readTimeoutMs);
  payload.on("data", onData);
  payload.on("end", onEnd);
  payload.on("error", onError);
  payload.resume();
}

export function registerMailverseRoute(app: FastifyInstance, config: AppConfig): void {
  const maxBytes = config.inbound.maxBytes;
  // Base64 makes the raw mail a third larger, and the body carries its text and HTML beside it: room for all that,
  // so that a mail over the limit is refused for good (406) and not by the body limit
  const bodyLimit = Math.ceil((maxBytes * 4) / 3) * 3 + 1024 * 1024;
  const perIp = new SlidingWindowLimiter(PER_IP);
  const unknownPerIp = new SlidingWindowLimiter(UNKNOWN_PER_IP);
  const tooMany = (reply: FastifyReply, locale: Locale, retryAfter: number) =>
    reply.code(429).header("retry-after", String(retryAfter)).send({ error: t(locale, "mailverse.rate_limited") });
  // The bodies being read or handled now, and how each gives its place back (once, whichever way the request ends)
  let reading = 0;
  const places = new WeakMap<object, () => void>();
  const giveBack = (req: FastifyRequest): void => places.get(req.raw)?.();

  void app.register(async (scope) => {
    // Bytes of every type in this route only, read by readBody: the signature is over the body as it came
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (req, payload, done) => readBody(req, payload, bodyLimit, done));
    // A body over the limit or too slow: 406 for good, 408 to try again; everything else as the app answers it
    scope.setErrorHandler((err: FastifyError, req, reply) => {
      const locale = requestLocale(req);
      if (err.code === "mailverse_too_large" || err.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        console.error(`[mailverse] Inhalt über der Grenze für Quelle "${(req.params as { name?: string }).name ?? "?"}": abgewiesen (406)`);
        return reply.code(406).header("connection", "close").send({ error: t(locale, "mailverse.too_large", { size: sizeText(maxBytes) }) });
      }
      if (err.code === "mailverse_read_timeout") {
        console.error(`[mailverse] Inhalt für Quelle "${(req.params as { name?: string }).name ?? "?"}" kam nicht in ${Math.round(mailverseLimits.readTimeoutMs / 1000)} s (408)`);
        return reply
          .code(408)
          .header("connection", "close")
          .send({ error: t(locale, "mailverse.read_timeout", { seconds: Math.round(mailverseLimits.readTimeoutMs / 1000) }) });
      }
      throw err;
    });

    scope.post(
      "/trigger/mailverse/:name",
      {
        bodyLimit,
        // Before the body: the limit per address, whether there is such a source, whether its signature can be right,
        // and a place among the bodies read at once; else anyone could make Ergando read a large body for nothing
        onRequest: async (req: FastifyRequest<Params>, reply: FastifyReply) => {
          const locale = requestLocale(req);
          const ip = req.ip || "unknown";
          const hit = perIp.check(ip);
          if (!hit.allowed) return tooMany(reply, locale, hit.retryAfterSeconds);
          const name = req.params.name;
          // The tenant its address names (/t/<tenant>/trigger/mailverse/…), the default one without
          const rt = runtimeOf(req);
          if (!/^[a-z0-9-]{1,64}$/.test(name) || rt.triggers.mailverseSource(name) === null) {
            const unknown = unknownPerIp.check(ip);
            if (!unknown.allowed) return tooMany(reply, locale, unknown.retryAfterSeconds);
            return reply.code(404).send({ error: t(locale, "mailverse.unknown_source", { name }) });
          }
          const signature = req.headers["mailverse-signature"];
          if (!signatureLooksValid(Array.isArray(signature) ? signature[0] : signature)) {
            console.error(`[mailverse] Signatur fehlt, ist unlesbar oder abgelaufen für Quelle "${name}": abgewiesen, ohne den Inhalt zu lesen`);
            return reply.code(401).header("connection", "close").send({ error: t(locale, "mailverse.bad_signature") });
          }
          if (reading >= mailverseLimits.concurrentBodies) {
            console.error(`[mailverse] Zu viele Mails zugleich (${reading}) für Quelle "${name}": 503, Mailverse versucht es erneut`);
            return reply
              .code(503)
              .header("retry-after", String(BUSY_RETRY_AFTER_S))
              .header("connection", "close")
              .send({ error: t(locale, "mailverse.busy") });
          }
          reading++;
          let given = false;
          places.set(req.raw, () => {
            if (given) return;
            given = true;
            reading--;
          });
          // A connection that ends before the answer gives its place back too
          reply.raw.once("close", () => giveBack(req));
          return undefined;
        },
        onResponse: async (req: FastifyRequest) => giveBack(req),
        onRequestAbort: async (req: FastifyRequest) => giveBack(req),
      },
      async (req: FastifyRequest<Params>, reply: FastifyReply) => {
        const locale = requestLocale(req);
        const name = req.params.name;
        const rt = runtimeOf(req);
        const source = rt.triggers.mailverseSource(name);
        if (source === null) return reply.code(404).send({ error: t(locale, "mailverse.unknown_source", { name }) });
        // Switched off on purpose: refused for good, as an SMTP server would with 550; one that cannot be built (its
        // secret cannot be opened) may be mended: Mailverse tries again
        if (source === "off") return reply.code(406).send({ error: t(locale, "mailverse.off", { name }) });
        if (!(source instanceof MailverseSource)) {
          return reply.code(503).send({ error: t(locale, "mailverse.not_ready", { name, reason: source.broken ? say(locale, source.broken) : "?" }) });
        }
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const signature = req.headers["mailverse-signature"];
        if (!source.verify(body, Array.isArray(signature) ? signature[0] : signature)) {
          console.error(`[mailverse] Signatur ungültig für Quelle "${name}"`);
          return reply.code(401).send({ error: t(locale, "mailverse.bad_signature") });
        }
        let payload: unknown;
        try {
          payload = JSON.parse(body.toString("utf8"));
        } catch {
          return reply.send({ ok: true, ignored: "unreadable" });
        }
        const inbound = readMailverseInbound(payload);
        // The body and its parsed copy are not needed any more: only the raw mail is kept while it is stored
        req.body = undefined;
        payload = undefined;
        if (!inbound) return reply.send({ ok: true, ignored: "type" });
        // The test send from Mailverse's dashboard: the connection works, and there is no mail to store
        if (inbound.test) {
          console.log(`[mailverse] Testsendung für Quelle "${name}" angenommen`);
          return reply.send({ ok: true, test: true });
        }
        if (inbound.raw === "missing") return reply.code(422).send({ error: t(locale, "mailverse.raw_missing") });
        if (inbound.raw === "linked") return reply.code(406).send({ error: t(locale, "mailverse.linked") });
        if (inbound.raw.length > maxBytes) return reply.code(406).send({ error: t(locale, "mailverse.too_large", { size: sizeText(maxBytes) }) });
        const service = rt.inbound;
        if (!service || !(await service.ready())) return reply.code(503).send({ error: t(locale, "mailverse.unavailable") });
        // A tenant over its storage takes no mail until it has room again: Mailverse tries later
        if (rt.tenant?.storageFull()) return reply.code(503).send({ error: t(locale, "error.tenant_storage_full"), code: "tenant_storage_full" });
        try {
          const receipt = await service.deliver({
            targets: [{ source: name, recipients: inbound.recipient ? [inbound.recipient] : inbound.envelope.recipients }],
            raw: inbound.raw,
            transport: "mailverse",
            envelope: { mailFrom: inbound.envelope.mailFrom, remoteIp: inbound.envelope.remoteIp, helo: inbound.envelope.helo, tls: inbound.envelope.tls },
            auth: authFromMailverse(inbound.auth),
            authAuthor: inbound.author,
          });
          const item = receipt.items[0];
          console.log(`[mailverse] Mail für Quelle "${name}" angenommen: ${item?.fresh ? "neu" : "Duplikat"}, Absender ${receipt.auth.result} (DMARC ${receipt.auth.dmarc})`);
          return reply.send({ ok: true, id: item?.id ?? null, duplicate: !item?.fresh });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if ((err as { code?: unknown } | null)?.code === "unreadable_mail") {
            // Read again it would fail again: refused for good
            console.error(`[mailverse] Die Mail für Quelle "${name}" lässt sich nicht lesen (${message}): mit 406 abgewiesen`);
            return reply.code(406).send({ error: t(locale, "mailverse.unreadable") });
          }
          console.error(`[mailverse] Annahme für Quelle "${name}" fehlgeschlagen: ${message}`);
          return reply.code(503).send({ error: t(locale, "mailverse.unavailable") });
        }
      },
    );
  });
}
