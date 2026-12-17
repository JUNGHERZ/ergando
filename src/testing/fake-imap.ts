// A stand-in for ImapFlow: a mailbox server in memory and
// clients that talk to it the way the IMAP session does. Every client counts
// the commands running at once (across all clients, per connection and per
// role) and knows its connection generation; a test can make it break in the
// middle of a command, delay each command by a (seeded) random time, switch
// UIDPLUS off, and have the server refuse to hand out a mail. SEARCH HEADER
// matches any part of the field, as RFC 3501 says and real servers do.
//
// It offers IDLE and CONDSTORE (both can be switched off): a client
// in IDLE hears of new mail in its folder at once ("exists"), one that is not
// with the answer to its next command; a command during IDLE ends the IDLE
// first and goes out once it ended, as with ImapFlow. Every folder keeps a
// HIGHESTMODSEQ that grows with each change; a test can make a command never
// answer, have the server end IDLE by itself, or turn HIGHESTMODSEQ back. It
// can also refuse a sign-in as a server does with a wrong password, and counts
// the sign-ins tried per role.

import type { ImapClient, ImapRole } from "../tools/imap-session.js";

interface StoredMail {
  uid: number;
  messageId: string;
  source: Buffer;
  flags: Set<string>;
  /** When it arrived (IMAP's internal date, which SEARCH SINCE looks at) */
  arrived: string;
}

interface Folder {
  uidValidity: number;
  uidNext: number;
  mails: StoredMail[];
  /** HIGHESTMODSEQ (RFC 7162): grows with every change in the folder */
  modseq: bigint;
}

/** A small deterministic random source (mulberry32): the same seed, the same run */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A refused sign-in as ImapFlow reports it (a LOGIN answered with NO): marked authenticationFailed, with the response code and text */
export function loginRefused(text = "Invalid credentials (Failure)", code = "AUTHENTICATIONFAILED"): Error {
  return Object.assign(new Error("Command failed"), { authenticationFailed: true, serverResponseCode: code, responseStatus: "NO", responseText: text, response: text });
}

/** A raw RFC822 mail */
export function rawMail(messageId: string, subject: string, from = "lieferant@example.de"): Buffer {
  return Buffer.from(
    [`Message-ID: <${messageId}>`, `From: ${from}`, "To: eingang@example.de", `Subject: ${subject}`, "Date: Tue, 08 Dec 2026 08:00:00 +0000", "", `Text von ${subject}`, ""].join("\r\n"),
  );
}

export class FakeImapServer {
  readonly folders = new Map<string, Folder>();
  /** Every client made so far, in order: the last one of a role is its newest connection */
  readonly clients: FakeImapClient[] = [];
  /** Commands running right now, over all clients, and the most there ever were */
  running = 0;
  maxRunning = 0;
  /** The most commands that ever ran at once on one connection (IDLE counts while it lasts; must stay 1) */
  maxPerConnection = 0;
  /** The most commands that ever ran at once over the connections of one role */
  readonly maxByRole = new Map<ImapRole, number>();
  private readonly runningByRole = new Map<ImapRole, number>();
  /** Commands a client ran after it was closed or replaced by a newer one of its role (must stay 0) */
  stale = 0;
  /** Commands per kind, for checks that something ran (or did not) */
  readonly counts = new Map<string, number>();
  /** Which commands ended an IDLE, by name */
  readonly idleBreaks = new Map<string, number>();
  uidplus = true;
  /** What the server offers beyond IMAP4rev1 */
  idle = true;
  condstore = true;
  /** The server ends every IDLE by itself after this many ms (a server that will not wait) */
  endIdleAfter?: number;
  /** Called at the start of every command: return true to break the connection in the middle of it */
  breakAt?: (command: string, client: FakeImapClient) => boolean;
  /** Called at the start of every command: return true for one the server never answers (until the connection goes) */
  hangAt?: (command: string, client: FakeImapClient) => boolean;
  /** Delay of each command in ms (with the command's name and, for a fetch, the bytes it hands out) */
  delay?: (command: string, bytes: number) => number;
  /** A fetch of whole mails that includes this mail is answered with NO, as a server that cannot hand it out */
  refuse?: (messageId: string) => boolean;
  /** The sign-in of a connection is refused (true: as with a wrong password, loginRefused(); or the error given) */
  refuseLogin?: (client: FakeImapClient) => boolean | Error;
  /** Sign-ins tried so far per role, refused ones too */
  readonly logins = new Map<ImapRole, number>();

  folder(path: string): Folder {
    let f = this.folders.get(path);
    if (!f) {
      f = { uidValidity: 1, uidNext: 1, mails: [], modseq: 1n };
      this.folders.set(path, f);
    }
    return f;
  }

  deliver(path: string, messageId: string, subject: string, arrived = new Date().toISOString(), bodyBytes = 0): number {
    const f = this.folder(path);
    const uid = f.uidNext++;
    // A big mail: its body grows by lines of 78 characters, as mail is written
    const source = bodyBytes > 0 ? Buffer.concat([rawMail(messageId, subject), Buffer.from(`${"x".repeat(76)}\r\n`.repeat(Math.ceil(bodyBytes / 78)))]) : rawMail(messageId, subject);
    f.mails.push({ uid, messageId, source, flags: new Set(), arrived });
    this.changed(path);
    return uid;
  }

  /** The server reset the folder: a new UIDVALIDITY, and every mail a new UID (and HIGHESTMODSEQ begins anew) */
  reset(path: string): void {
    const f = this.folder(path);
    f.uidValidity++;
    f.uidNext = 1;
    for (const m of f.mails) m.uid = f.uidNext++;
    f.modseq = 1n;
  }

  /** HIGHESTMODSEQ goes back without a new UIDVALIDITY (against RFC 7162: a server restored from a backup) */
  rewindModseq(path: string, by = 1n): void {
    const f = this.folder(path);
    f.modseq = f.modseq > by ? f.modseq - by : 1n;
  }

  /** Something changed in a folder: HIGHESTMODSEQ grows, and the connections that have it selected hear of it (mails gone first, as EXPUNGE comes before EXISTS) */
  changed(path: string, gone = 0): void {
    this.folder(path).modseq++;
    for (const c of this.clients) c.heard(path, gone);
  }

  /** The newest connection of a role */
  newest(role: ImapRole): FakeImapClient | undefined {
    for (let i = this.clients.length - 1; i >= 0; i--) if (this.clients[i]!.role === role) return this.clients[i];
    return undefined;
  }

  /** Counts a command in (+1) or out (-1) on its connection and role */
  count(client: FakeImapClient, by: 1 | -1): void {
    this.running += by;
    this.maxRunning = Math.max(this.maxRunning, this.running);
    const role = (this.runningByRole.get(client.role) ?? 0) + by;
    this.runningByRole.set(client.role, role);
    this.maxByRole.set(client.role, Math.max(this.maxByRole.get(client.role) ?? 0, role));
    this.maxPerConnection = Math.max(this.maxPerConnection, client.running);
  }

  find(messageId: string): { folder: string; mail: StoredMail } | undefined {
    for (const [folder, f] of this.folders) {
      const mail = f.mails.find((m) => m.messageId === messageId);
      if (mail) return { folder, mail };
    }
    return undefined;
  }

  client(role: ImapRole = "command"): FakeImapClient {
    const c = new FakeImapClient(this, this.clients.length + 1, role);
    this.clients.push(c);
    return c;
  }
}

type Listener = (...args: unknown[]) => void;

export class FakeImapClient implements ImapClient {
  private open = false;
  private closed = false;
  private selected: string | null = null;
  private readonly listeners = new Map<string, Listener[]>();
  /** Commands running on this connection now (IDLE counts while it lasts) */
  running = 0;
  /** The commands this connection ran, in order */
  readonly commands: string[] = [];
  /** Ends the IDLE under way; null while there is none */
  private idleEnd: (() => void) | null = null;
  /** Settles once the IDLE under way ended and is counted out */
  private idleOver: Promise<void> = Promise.resolve();
  /** The number of mails this connection was last told of, whether the server has news for it, and how many mails went meanwhile */
  private told = 0;
  private news = false;
  private gone = 0;

  constructor(
    private readonly server: FakeImapServer,
    readonly generation: number,
    readonly role: ImapRole = "command",
  ) {}

  get usable(): boolean {
    return this.open && !this.closed;
  }

  get mailbox(): false | { path: string; uidValidity: number; uidNext: number; exists: number; highestModseq?: bigint } {
    if (!this.selected) return false;
    const f = this.server.folder(this.selected);
    return { path: this.selected, uidValidity: f.uidValidity, uidNext: f.uidNext, exists: f.mails.length, ...(this.server.condstore ? { highestModseq: f.modseq } : {}) };
  }

  get capabilities(): Map<string, unknown> {
    const names = ["IMAP4rev1", ...(this.server.idle ? ["IDLE"] : []), ...(this.server.condstore ? ["CONDSTORE"] : []), ...(this.server.uidplus ? ["UIDPLUS"] : []), "MOVE"];
    return new Map(names.map((n) => [n, true]));
  }

  get enabled(): Set<string> {
    // As ImapFlow: ENABLE CONDSTORE right after the login, where the server offers it
    return new Set(this.open && this.server.condstore ? ["CONDSTORE"] : []);
  }

  /** Whether this connection is in IDLE now */
  get idling(): boolean {
    return this.idleEnd !== null;
  }

  on(event: "close" | "error" | "exists", listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  /** Breaks the connection as a server or network would */
  break(): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.idleEnd?.();
    for (const l of this.listeners.get("error") ?? []) l(new Error("Socket closed unexpectedly"));
    for (const l of this.listeners.get("close") ?? []) l();
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error("Connection not available");
    this.server.logins.set(this.role, (this.server.logins.get(this.role) ?? 0) + 1);
    const refused = this.server.refuseLogin?.(this);
    if (refused) throw refused === true ? loginRefused() : refused;
    this.open = true;
  }

  async logout(): Promise<void> {
    // LOGOUT during IDLE ends the IDLE first, as every command does
    if (this.idleEnd) this.server.idleBreaks.set("logout", (this.server.idleBreaks.get("logout") ?? 0) + 1);
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.idleEnd?.();
    for (const l of this.listeners.get("close") ?? []) l();
  }

  /** The server changed `path`: a connection in IDLE there hears of it now, another one with its next answer */
  heard(path: string, gone = 0): void {
    if (!this.usable || this.selected !== path) return;
    this.news = true;
    this.gone += gone;
    if (this.idleEnd) this.tell();
  }

  /**
   * Reports the folder's number of mails if it changed ("exists", as ImapFlow
   * emits it): mails gone first (ImapFlow counts each EXPUNGE down), then the
   * number the EXISTS gives, so that a new mail shows also next to a moved one
   */
  private tell(): void {
    if (!this.news || !this.selected || !this.usable) return;
    this.news = false;
    const emit = (count: number): void => {
      if (count === this.told) return;
      const prevCount = this.told;
      this.told = count;
      for (const l of this.listeners.get("exists") ?? []) l({ path: this.selected, count, prevCount });
    };
    if (this.gone > 0) emit(Math.max(0, this.told - this.gone));
    this.gone = 0;
    emit(this.server.folder(this.selected).mails.length);
  }

  /**
   * One command: counted, delayed, maybe broken in the middle or never
   * answered; never on a closed connection or one a newer one of its role
   * replaced. During IDLE it ends the IDLE first and goes out once that ended.
   */
  private async command<T>(name: string, fn: () => T | Promise<T>, bytes = 0, label = name): Promise<T> {
    if (this.closed) throw new Error("Connection not available");
    if (this.idleEnd && name !== "idle") {
      this.server.idleBreaks.set(name, (this.server.idleBreaks.get(name) ?? 0) + 1);
      const over = this.idleOver;
      this.idleEnd();
      await over;
      if (this.closed) throw new Error("Connection not available");
    }
    if (this.server.newest(this.role) !== this) this.server.stale++;
    this.server.counts.set(name, (this.server.counts.get(name) ?? 0) + 1);
    this.commands.push(label);
    this.running++;
    this.server.count(this, 1);
    try {
      const breakNow = this.server.breakAt?.(name, this) ?? false;
      const ms = this.server.delay?.(name, bytes) ?? 0;
      if (ms > 0) await new Promise((r) => setTimeout(r, ms));
      if (breakNow) {
        this.break();
        throw new Error("Socket closed unexpectedly");
      }
      if (this.server.hangAt?.(name, this)) {
        // No answer: the command ends only with its connection
        await new Promise<void>((resolve) => {
          const wait = setInterval(() => {
            if (!this.closed) return;
            clearInterval(wait);
            resolve();
          }, 5);
        });
      }
      if (this.closed) throw new Error("Connection not available");
      return await fn();
    } finally {
      this.running--;
      this.server.count(this, -1);
      // What changed in the folder meanwhile comes with the answer
      if (name !== "idle") this.tell();
    }
  }

  /**
   * IDLE on the selected folder until a command ends it, the server ends it
   * (endIdleAfter) or the connection goes; as ImapFlow, it then resolves
   * (false when the connection went), and resolves at once when already idling.
   */
  idle(): Promise<unknown> {
    if (this.idleEnd || !this.selected) return Promise.resolve(undefined);
    let over: () => void = () => {};
    this.idleOver = new Promise<void>((resolve) => {
      over = resolve;
    });
    // As ImapFlow: from the call on, a command first ends this IDLE (also before the server confirmed it)
    let ended = false;
    let finish: (() => void) | null = null;
    const end = (): void => {
      if (this.idleEnd !== end) return;
      this.idleEnd = null;
      ended = true;
      finish?.();
    };
    this.idleEnd = end;
    const run = this.command("idle", () => {
      if (ended || this.closed) return !this.closed;
      return new Promise<boolean>((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        finish = () => {
          clearTimeout(timer);
          resolve(!this.closed);
        };
        if (this.server.endIdleAfter !== undefined) timer = setTimeout(end, this.server.endIdleAfter);
        // News from before the IDLE began comes now
        this.tell();
      });
    });
    return run.then(
      (ok) => {
        over();
        return ok;
      },
      () => {
        over();
        return false;
      },
    );
  }

  noop(): Promise<unknown> {
    return this.command("noop", () => true);
  }

  private path(p: string | string[]): string {
    return Array.isArray(p) ? p.join("/") : p;
  }

  private current(): Folder {
    if (!this.selected) throw new Error("No mailbox selected");
    return this.server.folder(this.selected);
  }

  private uids(range: string | number[]): Set<number> {
    if (Array.isArray(range)) return new Set(range);
    const out = new Set<number>();
    for (const part of range.split(",")) {
      const [a, b] = part.split(":");
      const from = Number(a);
      const to = b === "*" ? Number.MAX_SAFE_INTEGER : b === undefined ? from : Number(b);
      for (const m of this.current().mails) if (m.uid >= Math.min(from, to) && m.uid <= Math.max(from, to)) out.add(m.uid);
      // "n:*" always holds the highest UID
      if (b === "*") {
        const top = Math.max(0, ...this.current().mails.map((m) => m.uid));
        if (top > 0) out.add(top);
      }
    }
    return out;
  }

  mailboxOpen(path: string | string[], options: { readOnly?: boolean } = {}): Promise<unknown> {
    // Counted as "select" either way; the connection's log says "examine" for a read-only one
    return this.command(
      "select",
      () => {
        const p = this.path(path);
        if (!this.server.folders.has(p)) throw new Error(`Mailbox doesn't exist: ${p}`);
        this.selected = p;
        this.told = this.server.folder(p).mails.length;
        this.news = false;
        this.gone = 0;
        return { path: p };
      },
      0,
      options.readOnly ? "examine" : "select",
    );
  }

  mailboxCreate(path: string | string[]): Promise<unknown> {
    return this.command("create", () => {
      this.server.folder(this.path(path));
      return { path: this.path(path) };
    });
  }

  search(query: Record<string, unknown>): Promise<number[] | false> {
    return this.command("search", () => {
      const f = this.current();
      if (query.since instanceof Date) {
        // SINCE counts whole days; together with a UID range both must hold
        const day = query.since.toISOString().slice(0, 10);
        const inRange = typeof query.uid === "string" ? this.uids(query.uid) : null;
        return f.mails.filter((m) => m.arrived.slice(0, 10) >= day && (!inRange || inRange.has(m.uid))).map((m) => m.uid);
      }
      if (typeof query.uid === "string") return [...this.uids(query.uid)].sort((a, b) => a - b);
      const header = query.header as Record<string, string> | undefined;
      const needle = header?.["message-id"]?.toLowerCase();
      // RFC 3501: the field contains the string, anywhere
      if (needle) return f.mails.filter((m) => `<${m.messageId}>`.toLowerCase().includes(needle)).map((m) => m.uid);
      if (query.seen === false) return f.mails.filter((m) => !m.flags.has("\\Seen")).map((m) => m.uid);
      return f.mails.map((m) => m.uid);
    });
  }

  fetchAll(
    range: string | number[],
    query: Record<string, unknown> = {},
  ): Promise<Array<{ uid: number; size?: number; source?: Buffer; flags?: Set<string>; envelope?: { messageId?: string } }>> {
    // Whether whole mails or only their envelopes (and sizes) were asked for
    const kind = query.source ? "fetch-source" : "fetch-envelope";
    this.server.counts.set(kind, (this.server.counts.get(kind) ?? 0) + 1);
    const wanted = this.selected ? this.uids(range) : new Set<number>();
    const hits = this.selected ? this.current().mails.filter((m) => wanted.has(m.uid)) : [];
    const bytes = query.source ? hits.reduce((n, m) => n + m.source.length, 0) : 0;
    return this.command(
      "fetch",
      () => {
        if (query.source && hits.some((m) => this.server.refuse?.(m.messageId))) {
          // What imapflow throws for a tagged NO
          throw Object.assign(new Error("Command failed"), { responseStatus: "NO", responseText: "Some messages could not be FETCHed (Failure)" });
        }
        return this.current()
          .mails.filter((m) => wanted.has(m.uid))
          .map((m) => ({
            uid: m.uid,
            ...(query.size ? { size: m.source.length } : {}),
            ...(query.source ? { source: m.source, flags: new Set(m.flags) } : {}),
            envelope: { messageId: `<${m.messageId}>` },
          }));
      },
      bytes,
    );
  }

  messageMove(range: string | number[], destination: string | string[]): Promise<{ uidValidity?: bigint; uidMap?: Map<number, number> } | false> {
    return this.command("move", () => {
      const from = this.current();
      const target = this.path(destination);
      const to = this.server.folder(target);
      const wanted = this.uids(range);
      const uidMap = new Map<number, number>();
      for (const m of from.mails.filter((x) => wanted.has(x.uid))) {
        const uid = to.uidNext++;
        uidMap.set(m.uid, uid);
        to.mails.push({ ...m, uid });
      }
      from.mails = from.mails.filter((x) => !wanted.has(x.uid));
      if (uidMap.size === 0) return false;
      this.server.changed(this.selected!, uidMap.size);
      this.server.changed(target);
      return this.server.uidplus ? { uidValidity: BigInt(to.uidValidity), uidMap } : {};
    });
  }

  messageFlagsAdd(range: string | number[], flags: string[]): Promise<boolean> {
    return this.command("flags", () => {
      const wanted = this.uids(range);
      let hit = false;
      let changed = false;
      for (const m of this.current().mails) {
        if (!wanted.has(m.uid)) continue;
        for (const flag of flags) {
          if (!m.flags.has(flag)) changed = true;
          m.flags.add(flag);
        }
        hit = true;
      }
      if (changed) this.server.changed(this.selected!);
      return hit;
    });
  }
}
