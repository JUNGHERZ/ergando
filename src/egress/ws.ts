// A WebSocket (RFC 6455) as a byte stream, for the egress tunnel:
// binary messages carry the bytes, a text message "end" ends one direction
// (TCP's half-close: a client that has sent its request still reads the
// answer), the close frame ends both. Only what the tunnel needs: no
// extensions, no subprotocols, a frame's payload at most 1 MiB; the client
// masks what it sends and the server refuses anything unmasked, as the RFC
// says. Written here rather than taken from a package: the tunnel needs a few
// hundred lines, and Ergando adds no dependency for them.

import { createHash, randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** The largest payload of one frame taken */
export const WS_MAX_PAYLOAD = 1024 * 1024;
/** Bytes go out in frames of at most this */
const SEND_PIECE = 64 * 1024;
/** How long a close waits for the other side's close before the socket goes */
const CLOSE_WAIT_MS = 5_000;
/**
 * Pongs are written only while less than this waits to go out: a peer that pings without reading gets the pong of
 * its last ping once the socket drained, never one per ping held in memory (RFC 6455 5.5.3)
 */
const PONG_QUEUE_MAX = 64 * 1024;

/** Sec-WebSocket-Accept for a Sec-WebSocket-Key */
export function acceptOf(key: string): string {
  return createHash("sha1").update(`${key}${GUID}`).digest("base64");
}

/** A fresh Sec-WebSocket-Key */
export function newWsKey(): string {
  return randomBytes(16).toString("base64");
}

/** Whether a Sec-WebSocket-Key is one: 16 bytes in Base64 */
export function isWsKey(key: unknown): key is string {
  return typeof key === "string" && /^[A-Za-z0-9+/]{22}==$/.test(key);
}

const OP = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

export class WsStream extends Duplex {
  private buf: Buffer = Buffer.alloc(0);
  /** A message in fragments: its kind, and a text's pieces */
  private fragment: { opcode: number; text: Buffer[] } | null = null;
  /** "end" came: nothing more to read */
  private readEnded = false;
  /** "end" went: nothing more to write */
  private writeEnded = false;
  /** The close frame went */
  private closing = false;
  private closeTimer: NodeJS.Timeout | null = null;
  /** The payload of the last ping whose pong waits for the socket to drain */
  private pongDue: Buffer | null = null;
  /** The code of the other side's close frame, once it came */
  closeCode: number | null = null;

  constructor(
    private readonly socket: Socket,
    private readonly role: "client" | "server",
    head?: Buffer,
  ) {
    super({ allowHalfOpen: true });
    socket.setNoDelay(true);
    socket.on("data", (d: Buffer) => this.onData(d));
    socket.on("error", () => this.destroy());
    socket.on("close", () => this.gone());
    socket.on("end", () => this.gone());
    if (head && head.length > 0) this.onData(head);
  }

  /** Ends both directions: a close frame with the code, then the socket */
  close(code = 1000, reason = ""): void {
    if (this.closing || this.socket.destroyed) return;
    this.closing = true;
    const text = Buffer.from(reason.slice(0, 120));
    const payload = Buffer.alloc(2 + text.length);
    payload.writeUInt16BE(code, 0);
    text.copy(payload, 2);
    this.socket.write(this.frameOf(OP.close, payload));
    this.socket.end();
    this.closeTimer = setTimeout(() => this.socket.destroy(), CLOSE_WAIT_MS);
    this.closeTimer.unref();
  }

  /** The socket ended: what was read before an end stays readable, anything else goes now */
  private gone(): void {
    if (this.destroyed) return;
    if (this.readEnded && !this.readableEnded && this.readableLength > 0) {
      this.once("end", () => this.destroy());
      return;
    }
    this.destroy();
  }

  private fail(code: number, reason: string): void {
    this.close(code, reason);
    this.destroy();
  }

  private onData(d: Buffer): void {
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, d]) : d;
    while (!this.destroyed) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0]!;
      const b1 = this.buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let at = 2;
      if ((b0 & 0x70) !== 0) return this.fail(1002, "reserved bits");
      if (length === 126) {
        if (this.buf.length < 4) return;
        length = this.buf.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (this.buf.length < 10) return;
        if (this.buf.readUInt32BE(2) !== 0) return this.fail(1009, "frame too large");
        length = this.buf.readUInt32BE(6);
        at = 10;
      }
      if (length > WS_MAX_PAYLOAD) return this.fail(1009, "frame too large");
      // The client masks, the server does not (RFC 6455 5.1)
      if (masked !== (this.role === "server")) return this.fail(1002, "masking");
      const maskAt = at;
      if (masked) at += 4;
      if (this.buf.length < at + length) return;
      let payload = this.buf.subarray(at, at + length);
      if (masked) {
        const mask = this.buf.subarray(maskAt, maskAt + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
      }
      this.buf = this.buf.subarray(at + length);
      if (!this.frame(fin, opcode, payload)) return;
    }
  }

  /** One frame; false when the stream ended over it */
  private frame(fin: boolean, opcode: number, payload: Buffer): boolean {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) {
        this.fail(1002, "control frame");
        return false;
      }
      if (opcode === OP.close) {
        this.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        // The other side ends both directions: what came before stays readable
        if (!this.readEnded) {
          this.readEnded = true;
          this.push(null);
        }
        this.close(1000);
        return false;
      }
      if (opcode === OP.ping) {
        this.pong(payload);
        return true;
      }
      if (opcode === OP.pong) return true;
      this.fail(1002, "opcode");
      return false;
    }
    let kind: number;
    if (opcode === OP.continuation) {
      if (!this.fragment) {
        this.fail(1002, "continuation");
        return false;
      }
      kind = this.fragment.opcode;
    } else {
      if (this.fragment) {
        this.fail(1002, "fragment");
        return false;
      }
      kind = opcode;
      if (!fin) this.fragment = { opcode, text: [] };
    }
    if (fin) {
      const pieces = this.fragment?.text ?? [];
      this.fragment = null;
      if (kind === OP.text) return this.text(Buffer.concat([...pieces, payload]));
    } else if (kind === OP.text) {
      this.fragment!.text.push(payload);
      if (this.fragment!.text.reduce((n, b) => n + b.length, 0) > 125) {
        this.fail(1003, "text");
        return false;
      }
      return true;
    }
    if (kind !== OP.binary) {
      this.fail(1002, "opcode");
      return false;
    }
    if (this.readEnded) {
      this.fail(1002, "data after end");
      return false;
    }
    if (payload.length > 0 && !this.push(payload)) this.socket.pause();
    return true;
  }

  /** Answers a ping now, or, while much waits to go out, only the last one once the socket drained */
  private pong(payload: Buffer): void {
    if (this.closing || this.socket.destroyed) return;
    if (this.pongDue === null && this.socket.writableLength < PONG_QUEUE_MAX) {
      this.socket.write(this.frameOf(OP.pong, payload));
      return;
    }
    // A copy: the payload may be a view into the read buffer
    const waiting = this.pongDue !== null;
    this.pongDue = Buffer.from(payload);
    if (waiting) return;
    this.socket.once("drain", () => {
      const due = this.pongDue;
      this.pongDue = null;
      if (due && !this.closing && !this.socket.destroyed) this.socket.write(this.frameOf(OP.pong, due));
    });
  }

  /** A text message: only "end", the end of the other side's direction */
  private text(content: Buffer): boolean {
    if (content.toString("utf8") !== "end" || this.readEnded) {
      this.fail(1003, "text");
      return false;
    }
    this.readEnded = true;
    this.push(null);
    this.bothEnded();
    return true;
  }

  private bothEnded(): void {
    if (this.readEnded && this.writeEnded) this.close(1000);
  }

  private frameOf(opcode: number, payload: Buffer): Buffer {
    const masked = this.role === "client";
    const length = payload.length;
    const extra = length < 126 ? 0 : length < 65_536 ? 2 : 8;
    const head = Buffer.alloc(2 + extra + (masked ? 4 : 0));
    head[0] = 0x80 | opcode;
    let at = 2;
    if (length < 126) head[1] = length;
    else if (length < 65_536) {
      head[1] = 126;
      head.writeUInt16BE(length, 2);
      at = 4;
    } else {
      head[1] = 127;
      head.writeUInt32BE(0, 2);
      head.writeUInt32BE(length, 6);
      at = 10;
    }
    if (!masked) return Buffer.concat([head, payload]);
    head[1]! |= 0x80;
    const mask = randomBytes(4);
    mask.copy(head, at);
    const body = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) body[i] = payload[i]! ^ mask[i & 3]!;
    return Buffer.concat([head, body]);
  }

  override _read(): void {
    if (this.socket.isPaused()) this.socket.resume();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.closing || this.writeEnded || this.socket.destroyed) {
      callback(new Error("the tunnel is closed"));
      return;
    }
    let last = true;
    for (let at = 0; at < chunk.length; at += SEND_PIECE) last = this.socket.write(this.frameOf(OP.binary, chunk.subarray(at, at + SEND_PIECE)));
    // The socket's own backpressure: the next piece waits until it drained
    if (last) callback();
    else this.socket.once("drain", () => callback());
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (!this.closing && !this.socket.destroyed) this.socket.write(this.frameOf(OP.text, Buffer.from("end")));
    this.writeEnded = true;
    this.bothEnded();
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.socket.destroy();
    callback(error);
  }
}
