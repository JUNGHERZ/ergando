// Sending a mail over SMTP so that a failure says whether the server may have
// taken the message. nodemailer's transport
// cannot say it: it marks every broken connection the same way ("CONN"), at any
// stage, and it composes the message before the DATA command. So the message is
// composed here first and handed to the connection as a stream, which the
// connection only starts to read once the server answered DATA with 354:
//
// - a failure before the first byte was read: not sent, the server has no message;
// - a failure while the message is still being handed over: not sent, because
//   without the final dot the server drops the transaction (RFC 5321);
// - an answer 4xx or 5xx to the final dot: the server refused it, not sent;
// - after the last byte was handed over and without an answer (the connection
//   broke, it timed out): nobody knows. That is an UncertainSend, which is never
//   sent again: the run escalates instead.
//
// One connection per mail, closed afterwards, as nodemailer's transport does
// without a pool.

import { Readable } from "node:stream";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import MailComposer from "nodemailer/lib/mail-composer";
import type Mail from "nodemailer/lib/mailer";
import { UncertainSend } from "./send-errors.js";

export interface SmtpTarget {
  host: string;
  port: number;
  /** TLS from the start on port 465, otherwise STARTTLS is required */
  tls: boolean;
  user?: string;
  password?: string;
  /** Tests: plain SMTP without STARTTLS */
  ignoreTLS?: boolean;
  /** Tests: shorter waiting (ms) */
  timeouts?: { connection?: number; greeting?: number; socket?: number };
}

/** Sends one mail; resolves with the server's answer to the final dot */
export type SmtpSender = (mail: Mail.Options) => Promise<string>;

/** What the connection reads at a time */
const CHUNK = 64 * 1024;

/** The failure as an Error with its text; what it says about the message is decided by the caller's phase */
function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Whether a failure leaves the message with the server: only after it was handed
 * over in full and without a refusal to the final dot (see above).
 */
export function classifySendFailure(err: unknown, phase: { handed: boolean }): Error {
  const e = asError(err);
  const code = (err as { responseCode?: unknown } | null)?.responseCode;
  if (!phase.handed) return e;
  if (typeof code === "number" && code >= 400) return e;
  return new UncertainSend(`Die Verbindung endete nach der ganzen Nachricht ohne Antwort des Servers (${e.message})`);
}

export function smtpSender(target: SmtpTarget): SmtpSender {
  return (mail) => sendSmtp(target, mail);
}

export async function sendSmtp(target: SmtpTarget, mail: Mail.Options): Promise<string> {
  const node = new MailComposer(mail).compile();
  const message = await node.build();
  const envelope = { ...node.getEnvelope(), size: message.length };
  const conn = new SMTPConnection({
    host: target.host,
    port: target.port,
    secure: target.tls && target.port === 465,
    requireTLS: target.tls && target.port !== 465,
    ignoreTLS: target.ignoreTLS ?? false,
    connectionTimeout: target.timeouts?.connection ?? 30_000,
    greetingTimeout: target.timeouts?.greeting ?? 30_000,
    socketTimeout: target.timeouts?.socket ?? 120_000,
  });
  // The connection reads the message only after the server's 354; `handed` once it took the last byte
  let taken = 0;
  const phase = { handed: false };
  const body = new Readable({
    read() {
      if (taken >= message.length) {
        this.push(null);
        return;
      }
      const end = Math.min(taken + CHUNK, message.length);
      const chunk = message.subarray(taken, end);
      taken = end;
      this.push(chunk);
    },
  });
  body.on("end", () => {
    phase.handed = true;
  });

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (err: unknown, response?: string): void => {
      if (settled) return;
      settled = true;
      if (err === null || err === undefined) {
        conn.quit();
        resolve(response ?? "");
        return;
      }
      conn.close();
      reject(classifySendFailure(err, phase));
    };
    // Every failure of the connection also comes as an event: without a listener it would end the process
    conn.on("error", (err: Error) => finish(err));
    conn.connect((err) => {
      if (err) {
        finish(err);
        return;
      }
      const send = (): void => conn.send(envelope, body, (sendErr, info) => finish(sendErr ?? null, info?.response));
      if (target.user && conn.allowsAuth) {
        conn.login({ user: target.user, pass: target.password ?? "" }, (loginErr) => (loginErr ? finish(loginErr) : send()));
      } else send();
    });
  });
}
