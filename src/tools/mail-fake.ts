// Fake adapter: simulates a mailbox in the file system.
// Goal: the complete harness (triggers, agents, policies) can be tested
// without a real mailbox. Layout: DATA_DIR/mailbox/<folder>/*.json
//
// Like an IMAP folder, every folder hands out UIDs in arrival order and has a
// UIDVALIDITY, kept beside the folders in .uids/<folder>.json (the
// folders hold mails only); a test can reset it to see what a server reset
// does to a source's high-water mark.

import { mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { MailAdapter, MailLocation, MailMessage } from "../core/types.js";

interface FolderState {
  uidvalidity: number;
  uidnext: number;
  /** Mail ID → UID */
  uids: Record<string, number>;
}

export class FakeMailAdapter implements MailAdapter {
  mode = "fake" as const;
  constructor(private baseDir: string) {}

  private folderPath(folder: string): string {
    return join(this.baseDir, folder.replace(/[^\w.-]+/g, "_"));
  }

  private stateDir(): string {
    return join(this.baseDir, ".uids");
  }

  private msgPath(folder: string, id: string): string {
    return join(this.folderPath(folder), `${encodeURIComponent(id)}.json`);
  }

  private statePath(folder: string): string {
    return join(this.stateDir(), `${folder.replace(/[^\w.-]+/g, "_")}.json`);
  }

  private async files(folder: string): Promise<string[]> {
    try {
      return (await readdir(this.folderPath(folder))).filter((f) => f.endsWith(".json")).sort();
    } catch {
      return [];
    }
  }

  /** The folder's state; mails from before UIDs get theirs in file order. */
  private async state(folder: string): Promise<FolderState> {
    let st: FolderState;
    try {
      st = JSON.parse(await readFile(this.statePath(folder), "utf8")) as FolderState;
    } catch {
      st = { uidvalidity: 1, uidnext: 1, uids: {} };
    }
    let changed = false;
    for (const f of await this.files(folder)) {
      const id = decodeURIComponent(f.slice(0, -5));
      if (st.uids[id] === undefined) {
        st.uids[id] = st.uidnext++;
        changed = true;
      }
    }
    if (changed) await this.saveState(folder, st);
    return st;
  }

  private async saveState(_folder: string, st: FolderState): Promise<void> {
    await mkdir(this.stateDir(), { recursive: true });
    await writeFile(this.statePath(_folder), JSON.stringify(st, null, 2));
  }

  private async read(folder: string, file: string, st: FolderState): Promise<MailMessage> {
    const msg = JSON.parse(await readFile(join(this.folderPath(folder), file), "utf8")) as MailMessage;
    const uid = st.uids[msg.id];
    return uid !== undefined ? { ...msg, uid } : msg;
  }

  async list(folder: string, unseenOnly: boolean, limit: number): Promise<MailMessage[]> {
    const st = await this.state(folder);
    const out: MailMessage[] = [];
    for (const f of await this.files(folder)) {
      if (out.length >= limit) break;
      const msg = await this.read(folder, f, st);
      if (unseenOnly && msg.seen) continue;
      out.push(msg);
    }
    return out;
  }

  async folderState(folder: string): Promise<{ uidvalidity: number; uidnext: number }> {
    const st = await this.state(folder);
    return { uidvalidity: st.uidvalidity, uidnext: st.uidnext };
  }

  /** The folder as a test sees it (sources.test); the UIDs are the folder's own, as a server hands them out */
  async examine(folder: string): Promise<{ uidvalidity: number; uidnext: number; exists: number }> {
    const st = await this.state(folder);
    return { uidvalidity: st.uidvalidity, uidnext: st.uidnext, exists: (await this.files(folder)).length };
  }

  async countAbove(folder: string, afterUid: number, expect: number): Promise<number | null> {
    const st = await this.state(folder);
    if (st.uidvalidity !== expect) return null;
    const here = new Set((await this.files(folder)).map((f) => decodeURIComponent(f.slice(0, -5))));
    return Object.entries(st.uids).filter(([id, uid]) => here.has(id) && uid > afterUid).length;
  }

  async listSince(folder: string, afterUid: number, limit: number, expect?: number): Promise<{ uidvalidity: number; mails: MailMessage[] }> {
    const st = await this.state(folder);
    // Renumbered (a reset): nothing under the new numbers before the source has handled it
    if (expect !== undefined && st.uidvalidity !== expect) return { uidvalidity: st.uidvalidity, mails: [] };
    const mails: MailMessage[] = [];
    for (const f of await this.files(folder)) mails.push(await this.read(folder, f, st));
    const fresh = mails.filter((m) => (m.uid ?? 0) > afterUid).sort((a, b) => (a.uid ?? 0) - (b.uid ?? 0));
    return { uidvalidity: st.uidvalidity, mails: fresh.slice(0, limit) };
  }

  async rescan(
    folder: string,
    opts: { since: Date; afterUid: number; uptoUid: number; limit: number; known: (messageIds: string[]) => Promise<Set<string>>; expect?: number },
  ): Promise<{ uidvalidity: number; mails: MailMessage[]; nextUid: number | null }> {
    const st = await this.state(folder);
    if (opts.expect !== undefined && st.uidvalidity !== opts.expect) return { uidvalidity: st.uidvalidity, mails: [], nextUid: opts.afterUid };
    // As IMAP's SINCE: whole days (the fake knows a mail's date only from its header)
    const day = opts.since.toISOString().slice(0, 10);
    const all: MailMessage[] = [];
    for (const f of await this.files(folder)) all.push(await this.read(folder, f, st));
    const candidates = all
      .filter((m) => (m.uid ?? 0) > opts.afterUid && (m.uid ?? 0) <= opts.uptoUid && m.date.slice(0, 10) >= day)
      .sort((a, b) => (a.uid ?? 0) - (b.uid ?? 0));
    const have = await opts.known(candidates.map((m) => m.id));
    const mails: MailMessage[] = [];
    let last = opts.afterUid;
    let i = 0;
    for (; i < candidates.length && mails.length < opts.limit; i++) {
      const m = candidates[i]!;
      last = m.uid ?? last;
      if (!have.has(m.id)) mails.push(m);
    }
    return { uidvalidity: st.uidvalidity, mails, nextUid: i < candidates.length ? last : null };
  }

  async forward(msg: MailMessage, to: string, comment?: string): Promise<void> {
    // Simulated SMTP: a forward lands as a new mail in the target folder's storage
    // (if the target is a local folder address) or is logged.
    const forwarded: MailMessage = {
      ...msg,
      id: `fwd-${msg.id}-${Date.now()}`,
      from: msg.to[0] ?? "harness@local",
      to: [to],
      subject: comment ? `FW: ${msg.subject} — ${comment}` : `FW: ${msg.subject}`,
      seen: false,
    };
    // Fake SMTP target folder per recipient
    const boxName = to.includes("@local") ? to.split("@")[0] ?? to : `_sent_${to.split("@")[0]}`;
    const { uid: _uid, ...stored } = forwarded;
    await this.write(boxName, stored);
  }

  async move(msg: MailMessage, toFolder: string): Promise<MailLocation> {
    let stored: MailMessage;
    try {
      stored = await this.stored(msg);
    } catch (err) {
      // Moved already (a run that resumes after its move): it lies in the target, the move is done
      const there = await this.state(toFolder);
      if (there.uids[msg.id] !== undefined) return { folder: toFolder, uidvalidity: there.uidvalidity, uid: there.uids[msg.id] };
      throw err;
    }
    const { uid: _uid, uidvalidity: _uv, raw: _raw, ...rest } = stored;
    await this.write(toFolder, { ...rest, folder: toFolder, seen: true });
    await rm(this.msgPath(msg.folder, msg.id), { force: true });
    // The source folder forgets the mail's UID; the target gave it a new one
    const st = await this.state(msg.folder);
    delete st.uids[msg.id];
    await this.saveState(msg.folder, st);
    const target = await this.state(toFolder);
    return { folder: toFolder, uidvalidity: target.uidvalidity, ...(target.uids[msg.id] !== undefined ? { uid: target.uids[msg.id] } : {}) };
  }

  async markSeen(msg: MailMessage): Promise<void> {
    const m = { ...(await this.stored(msg)), seen: true };
    const { uid: _uid, ...rest } = m;
    await writeFile(this.msgPath(msg.folder, msg.id), JSON.stringify(rest, null, 2));
  }

  /** The mail as it lies in its folder; one that is not there fails with a message, not a file path. */
  private async stored(msg: MailMessage): Promise<MailMessage> {
    try {
      return JSON.parse(await readFile(this.msgPath(msg.folder, msg.id), "utf8")) as MailMessage;
    } catch {
      throw new Error(`Die Mail „${msg.subject}“ ist nicht mehr im Ordner ${msg.folder}.`);
    }
  }

  /** Writes a mail into a folder; a new one gets the folder's next UID. */
  private async write(folder: string, msg: MailMessage): Promise<void> {
    const dir = this.folderPath(folder);
    await mkdir(dir, { recursive: true });
    const { uid: _uid, ...stored } = msg;
    await writeFile(join(dir, `${encodeURIComponent(msg.id)}.json`), JSON.stringify(stored, null, 2));
    const st = await this.state(folder);
    if (st.uids[msg.id] === undefined) {
      st.uids[msg.id] = st.uidnext++;
      await this.saveState(folder, st);
    }
  }

  /** Test helper: put a mail into the fake mailbox */
  async seed(msg: MailMessage): Promise<void> {
    await this.write(msg.folder, msg);
  }

  /** Test helper: the server reset the folder — a new UIDVALIDITY, and every mail a new UID */
  async resetUidValidity(folder: string): Promise<void> {
    const st = await this.state(folder);
    const next: FolderState = { uidvalidity: st.uidvalidity + 1, uidnext: 1, uids: {} };
    for (const f of await this.files(folder)) next.uids[decodeURIComponent(f.slice(0, -5))] = next.uidnext++;
    await this.saveState(folder, next);
  }

  /** No connections — no-op (interface contract). */
  async dispose(): Promise<void> {}
}
