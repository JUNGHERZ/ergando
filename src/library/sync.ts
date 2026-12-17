// The sync of a skills library: its entries are read, a
// released one becomes a bundle through the same checks as an upload (the
// name, SKILL.md, the ZIP's limits, allowed-tools against the agents using
// it), saved with `by` naming library, entry and version; identical content
// makes no new version. Only a person releases: an entry whose
// last edit was a bot's (Ergando's own integrations, or one Notion calls a
// bot) changes nothing and is an issue. When no entry of a name is released
// any more (another status, archived, gone), its bundle is withdrawn: agents
// that bind it hold their runs until it is released again; two entries of a
// name released at once are an issue, and the bundle stays as it is. A
// library never touches a bundle it did not make; a bad entry is an issue of
// that entry, never a failed sync. A lease keeps two processes from syncing
// the same library at once: renewed while the sync works, checked with every
// write; a sync that lost it stops without writing. The service syncs each
// library when its interval has passed.

import { createHash } from "node:crypto";
import { NAME_MAX, NAME_RE } from "../registry/names.js";
import type { RegistryIssue } from "../registry/issues.js";
import { LibraryLeaseLost, type LibraryLease, type Registry, type SkillRecord } from "../registry/store.js";
import { resolveSecretRefs, type SecretVault } from "../triggers/specs.js";
import { elapsed } from "../triggers/types.js";
import { said, SaidError, say, textOf, type Text } from "../i18n/said.js";
import { NotionClient, type NotionClientOptions } from "../notion/client.js";
import { guardedDownload, type Download } from "./download.js";
import { EntryIssue, readerFor, type LibraryEntry, type LibraryReader } from "./kinds.js";
import { zeroCounts, type EntryAction, type LibraryEntryState, type LibraryRecord, type LibraryStore, type LibrarySync } from "./store.js";

/** How long a sync holds its library from each renewal or write; it renews a few times within */
const LEASE_MS = 10 * 60_000;
/** How often the service looks for libraries due */
const TICK_MS = 60_000;

export interface LibraryServiceDeps {
  store: LibraryStore;
  registry: Registry;
  vault?: SecretVault | null;
  env?: NodeJS.ProcessEnv;
  /** This process, as the holder of a library's lease */
  owner: string;
  log?: (line: string) => void;
  /** Tests: another download than the guarded fetch */
  download?: Download;
  /** Tests: how the Notion client waits between tries */
  notionClient?: Partial<NotionClientOptions>;
  now?: () => Date;
  /** Tests: a shorter lease */
  leaseMs?: number;
}

export type SyncOutcome = { sync: LibrarySync } | { busy: true } | { missing: true };

/** A registry's issues as one text, the first few */
function issuesText(issues: readonly RegistryIssue[]): Text {
  return issues.slice(0, 5).map((i) => (i.key ? said("library.issue_at", { path: i.path || "–", reason: said(i.key, i.params) }) : `${i.path ? `${i.path}: ` : ""}${i.message}`));
}

/** A Notion user's ID as one form (with or without hyphens, any case) */
const userKey = (id: string): string => id.replace(/-/g, "").toLowerCase();

const fingerprint = (token: string): string => createHash("sha256").update(token).digest("hex").slice(0, 16);

export class LibraryService {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  /** The user each integration token acts as, by the token's fingerprint (they do not change) */
  private readonly botOfToken = new Map<string, string>();

  constructor(private readonly deps: LibraryServiceDeps) {}

  private get leaseMs(): number {
    return this.deps.leaseMs ?? LEASE_MS;
  }

  get store(): LibraryStore {
    return this.deps.store;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private log(line: string): void {
    (this.deps.log ?? ((l: string) => console.log(l)))(line);
  }

  /** Syncs one library now; busy while another sync holds it */
  async sync(name: string): Promise<SyncOutcome> {
    const claimed = await this.deps.store.claim(name, this.deps.owner, this.leaseMs);
    if (claimed === null) return { missing: true };
    if (claimed === "busy") return { busy: true };
    const { record, lease } = claimed;
    const started = performance.now();
    const at = this.now().toISOString();
    // Renewed while the sync works (a slow Notion, many entries); once lost, the sync stops at its next step
    let lost = false;
    const renewal = setInterval(() => {
      this.deps.store.renew(lease).then(
        (held) => {
          if (!held) lost = true;
        },
        () => undefined,
      );
    }, Math.max(20, Math.floor(this.leaseMs / 4)));
    renewal.unref();
    let result: LibrarySync;
    try {
      result = { ...(await this.run(record, at, lease, () => lost)), ms: elapsed(started) };
      const c = result.counts;
      this.log(
        `📚 Bibliothek „${name}“ synchronisiert: ${c.created} neu, ${c.updated} geändert, ${c.released} wieder freigegeben, ${c.withdrawn} zurückgezogen, ${c.unchanged} unverändert, ${c.skipped} nicht freigegeben, ${c.issue} mit Befund${result.gone.length > 0 ? `; Einträge fort: ${result.gone.join(", ")}` : ""}`,
      );
    } catch (err) {
      const error = err instanceof LibraryLeaseLost ? said("library.lease_lost") : textOf(err);
      // The entries stay those of the sync before: they say what is there
      result = { at, ms: elapsed(started), ok: false, error, counts: zeroCounts(), entries: record.sync?.entries ?? [], gone: [], complete: false };
      if (!(err instanceof LibraryLeaseLost)) this.log(`⚠️  Bibliothek „${name}“ nicht synchronisiert: ${say("de", error)}`);
    } finally {
      clearInterval(renewal);
    }
    // Kept only while the lease is this sync's: a newer sync's result stays
    if (!(await this.deps.store.finish(lease, result))) {
      this.log(`⚠️  Bibliothek „${name}“: Die Synchronisation hat ihre Lease an eine andere verloren und hört auf, ohne weiter zu schreiben`);
      if (result.ok) result = { ...result, ok: false, error: said("library.lease_lost") };
    }
    return { sync: result };
  }

  /**
   * The users whose edits release nothing although Notion may not call them
   * bots: the library's own integration and the integration of every Notion
   * source (agents write back with those). Asked once per token.
   */
  private async ownBots(reader: LibraryReader, token: string): Promise<Set<string>> {
    const out = new Set<string>();
    const lookup = async (t: string, me: () => Promise<string>): Promise<void> => {
      const key = fingerprint(t);
      let id = this.botOfToken.get(key);
      if (id === undefined) {
        id = await me();
        this.botOfToken.set(key, id);
      }
      out.add(userKey(id));
    };
    // The library's own integration must be known: without it the sync does not go on
    if (token) await lookup(token, () => reader.me());
    for (const source of await this.deps.registry.listSources()) {
      if (source.spec.kind !== "notion") continue;
      const ref = (source.spec.params as Record<string, unknown> | undefined)?.token;
      if (typeof ref !== "string" || !ref) continue;
      const { params, errors } = await resolveSecretRefs({ token: ref }, this.deps.env ?? process.env, this.deps.vault ?? null);
      const t = String(params.token ?? "");
      if (errors.length > 0 || !t) continue;
      // A source whose token does not work now has written nothing with it lately; its bot is asked again next time
      await lookup(t, async () => (await new NotionClient({ token: t, ...(this.deps.notionClient ?? {}) }).me()).id).catch(() => undefined);
    }
    return out;
  }

  private async run(lib: LibraryRecord, at: string, lease: LibraryLease, lost: () => boolean): Promise<Omit<LibrarySync, "ms"> & { ms: number }> {
    const spec = lib.spec;
    const registry = this.deps.registry;
    const { params, errors } = await resolveSecretRefs(spec.params as unknown as Record<string, unknown>, this.deps.env ?? process.env, this.deps.vault ?? null);
    if (errors.length > 0) throw new SaidError(said("library.secret", { reason: errors }));
    const reader = readerFor(spec, params, { download: this.deps.download ?? guardedDownload, ...(this.deps.notionClient ? { notionClient: this.deps.notionClient } : {}) });
    const { entries, complete } = await reader.entries();
    const bundles = new Map<string, SkillRecord>((await registry.listSkills()).map((s) => [s.name, s]));
    const counts = zeroCounts();
    const states: LibraryEntryState[] = [];
    const released = spec.params.released;
    const stillHeld = (): void => {
      if (lost()) throw new LibraryLeaseLost(lib.name);
    };

    // Only a person releases: an entry whose last edit was a bot's is not released by it
    const own = await this.ownBots(reader, String(params.token ?? ""));
    const known = new Map<string, boolean>();
    const byBot = async (e: LibraryEntry): Promise<boolean> => {
      if (!e.editedBy) return false;
      const key = userKey(e.editedBy);
      if (own.has(key)) return true;
      let bot = known.get(key);
      if (bot === undefined) {
        bot = (await reader.isBot(e.editedBy)) === true;
        known.set(key, bot);
      }
      return bot;
    };

    const add = (e: LibraryEntry, action: EntryAction, extra: { bundle_version?: number; issue?: Text } = {}): void => {
      counts[action]++;
      states.push({ entry: e.id, name: e.name, ...(e.url ? { url: e.url } : {}), status: e.status, released: e.released, version: e.version, action, ...extra });
    };
    // Entries by bundle name, in the library's order; entries without a usable name are issues of their own
    const groups = new Map<string, LibraryEntry[]>();
    for (const e of entries) {
      if (!e.name) add(e, "issue", { issue: said("library.no_name") });
      else if (e.name.length > NAME_MAX || !NAME_RE.test(e.name)) add(e, "issue", { issue: said("library.bad_name", { name: e.name }) });
      else groups.set(e.name, [...(groups.get(e.name) ?? []), e]);
    }

    for (const [name, group] of groups) {
      stillHeld();
      const existing = bundles.get(name);
      const mine = existing?.origin?.library === lib.name;
      const person: LibraryEntry[] = [];
      const bot: LibraryEntry[] = [];
      const not: LibraryEntry[] = [];
      for (const e of group) {
        if (!e.released) not.push(e);
        else if (await byBot(e)) bot.push(e);
        else person.push(e);
      }
      for (const e of not) if (!(person.length === 0 && bot.length === 0 && existing && mine)) add(e, "skipped");
      for (const e of bot) add(e, "issue", { issue: said("library.bot_edited") });
      if (person.length > 1) {
        // Two released at once: which one counts is unclear, so neither; the bundle stays as it is
        for (const e of person) add(e, "issue", { issue: said("library.duplicate", { name }) });
        continue;
      }
      const e = person[0];
      if (!e) {
        // No entry of the name released any more (a draft copy does not stop this); a bot's release keeps
        // the bundle as it is, neither saved nor withdrawn
        if (bot.length > 0 || not.length === 0) continue;
        if (existing && mine) {
          const which = not.find((x) => existing.origin?.entry === x.id) ?? not[0]!;
          for (const x of not) {
            if (x !== which) {
              add(x, "skipped");
              continue;
            }
            if (!existing.origin?.withdrawn) await registry.setSkillWithdrawn(name, lib.name, { at, reason: said("library.withdrawn_status", { status: x.status ?? "–", released }) }, lease);
            add(x, "withdrawn", { bundle_version: existing.version });
          }
        }
        continue;
      }
      if (existing && !mine) {
        // Never overwritten: a bundle made by hand, or by another library
        add(e, "issue", { issue: existing.origin ? said("library.other_library", { name, library: existing.origin.library }) : said("library.foreign_bundle", { name }) });
        continue;
      }
      let files;
      try {
        files = await e.files();
      } catch (err) {
        if (err instanceof EntryIssue) {
          add(e, "issue", { issue: err.text });
          continue;
        }
        throw err;
      }
      stillHeld();
      const res = await registry.saveSkill(files, {
        name,
        origin: { via: "library", library: { name: lib.name, entry: e.id, version: e.version } },
        library: { library: lib.name, kind: spec.kind, entry: e.id, version: e.version, ...(e.url ? { url: e.url } : {}) },
        lease,
      });
      if (!res.ok) {
        add(e, "issue", { issue: "conflict" in res ? said("library.foreign_bundle", { name }) : said("library.invalid", { reason: issuesText(res.issues) }) });
        continue;
      }
      const action: EntryAction = res.created ? "created" : res.changed ? "updated" : existing?.origin?.withdrawn ? "released" : "unchanged";
      add(e, action, { bundle_version: res.record.version });
    }
    // Entries gone (archived, deleted, no longer shared): their bundles are withdrawn; only a complete read knows
    const gone: string[] = [];
    if (complete) {
      for (const b of bundles.values()) {
        if (b.origin?.library !== lib.name || groups.has(b.name)) continue;
        stillHeld();
        if (!b.origin.withdrawn) await registry.setSkillWithdrawn(b.name, lib.name, { at, reason: said("library.withdrawn_gone") }, lease);
        gone.push(b.name);
      }
    }
    // The entries in the library's order, as before
    const order = new Map(entries.map((e, i) => [e.id, i]));
    states.sort((a, b) => (order.get(a.entry) ?? 0) - (order.get(b.entry) ?? 0));
    return { at, ms: 0, ok: true, counts, entries: states, gone, complete };
  }

  /** Syncs the libraries due, one after the other */
  async syncDue(): Promise<string[]> {
    const due = await this.deps.store.due(this.now());
    for (const name of due) await this.sync(name);
    return due;
  }

  /** Looks for libraries due every minute (the daemon) */
  start(everyMs: number = TICK_MS): void {
    if (this.timer) return;
    const tick = (): void => {
      if (this.running) return;
      this.running = this.syncDue()
        .then(() => undefined)
        .catch((err: unknown) => this.log(`⚠️  Bibliotheken nicht synchronisiert: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          this.running = null;
        });
    };
    this.timer = setInterval(tick, everyMs);
    this.timer.unref();
    tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }
}
