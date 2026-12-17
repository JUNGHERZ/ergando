// A small SMTP server for tests, on 127.0.0.1 without TLS: it takes mails and
// keeps them, and each connection can misbehave in a planned way, so a test can
// see what a sender makes of a failure at each stage.

import net from "node:net";

/**
 * How a connection behaves:
 * - ok: takes the mail and answers 250
 * - drop-after-dot: takes the whole message, then drops the connection without an answer
 * - silent-after-dot: takes the whole message and never answers
 * - reject-dot: takes the whole message and refuses it with 554
 * - reject-rcpt: refuses the recipient with 550
 * - drop-in-data: drops the connection after the first 64 KB of the message
 */
export type StubMode = "ok" | "drop-after-dot" | "silent-after-dot" | "reject-dot" | "reject-rcpt" | "drop-in-data";

export interface SmtpStub {
  port: number;
  /** Messages received in full (up to the final dot), whatever the answer was */
  received: Buffer[];
  /** Messages the stub accepted with 250 */
  accepted: Buffer[];
  close(): Promise<void>;
}

/** `plan[i]` is the behaviour of the i-th connection; past its end every connection is "ok" */
export async function smtpStub(plan: StubMode[] = []): Promise<SmtpStub> {
  const received: Buffer[] = [];
  const accepted: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  let connections = 0;
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => undefined);
    const mode = plan[connections++] ?? "ok";
    let buf = Buffer.alloc(0);
    let inData = false;
    sock.write("220 stub ESMTP\r\n");
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (inData) {
          if (mode === "drop-in-data" && buf.length >= 64 * 1024) {
            sock.destroy();
            return;
          }
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          const message = buf.subarray(0, end + 2);
          buf = buf.subarray(end + 5);
          inData = false;
          received.push(Buffer.from(message));
          if (mode === "drop-after-dot") {
            sock.destroy();
            return;
          }
          if (mode === "silent-after-dot") return;
          if (mode === "reject-dot") sock.write("554 5.7.1 message refused\r\n");
          else {
            accepted.push(Buffer.from(message));
            sock.write("250 2.0.0 queued as stub\r\n");
          }
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString("latin1");
        buf = buf.subarray(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO") sock.write("250-stub\r\n250-8BITMIME\r\n250 SIZE 52428800\r\n");
        else if (cmd === "HELO") sock.write("250 stub\r\n");
        else if (cmd === "RCPT" && mode === "reject-rcpt") sock.write("550 5.1.1 no such user\r\n");
        else if (cmd === "DATA") {
          sock.write("354 go ahead\r\n");
          inData = true;
        } else if (cmd === "QUIT") {
          sock.write("221 bye\r\n");
          sock.end();
          return;
        } else sock.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    received,
    accepted,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
