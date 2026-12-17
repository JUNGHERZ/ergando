// The tokens of OAuth servers: the core renews them, a human
// only logs in. An access token that runs out within a minute (one that lives
// less than two minutes: within half its life) is renewed before the call;
// one the server refuses with 401 is renewed once and the request sent again
// (it did not run, so even a call that may run at most once may go again).
//
// Renewing is the delicate part, because an authorization server may rotate
// the refresh token with every use (the MCP specification asks it to for
// public clients): two renewals with the same refresh token, and the second
// may end the whole grant, or the newer token may be lost. So:
// - one renewal per entry at a time in this process (single flight),
// - across processes a short lease on the entry (LEASE_MS); who does not get
//   it waits for the holder's result,
// - the write goes only over the revision it read, while holding the lease.
// A refresh token the authorization server refuses (invalid_grant) ends the
// login: the tokens go, the entry says needs_login, the call answers
// need_human. Any other failure keeps the tokens and says refresh_failed.

import { randomBytes } from "node:crypto";
import { said } from "../i18n/said.js";
import { VaultError } from "../core/vault.js";
import { McpNeedsHuman, McpRefreshFailed } from "./errors.js";
import { OAUTH_ANSWER_MAX_BYTES, OAUTH_TIMEOUT_MS, guardedFetch, type FetchLike } from "./fetch.js";
import { OAuthAnswerError, refreshTokens, resourceCovers, shortReason } from "./oauth.js";
import { entryRefOf, type EntryRef, type OAuthEntries, type OAuthEntry, type OAuthTokens, type OAuthValue } from "./oauth-entry.js";
import type { McpServer } from "./store.js";
import { groupOfDoc } from "../core/groups.js";

/** An access token running out within this is renewed before a call; one that lives less than twice as long, at half its life */
export const REFRESH_MARGIN_MS = 60_000;
/** After a renewal before the end failed, the old token is sent this long before the next attempt */
const RETRY_MS = 10_000;
/** How long a renewal holds the entry against renewals of other processes (a token request takes at most 10 s) */
export const LEASE_MS = 20_000;
/** How long a renewal waits for another process's before it gives up: longer than a lease, so a crashed holder's runs out */
const WAIT_MS = 25_000;
const POLL_MS = 200;

/** An access token, and the revision of the entry it was read at (a 401 renews only over it) */
export interface Grant {
  token: string;
  rev: number;
  /** Epoch ms from which it counts as running out and is renewed before a request; absent: it does not run out */
  until?: number;
}

/**
 * How long before its end a token is renewed: a minute, or half its life for
 * one that lives less than two minutes. A token of 60 seconds was never fresh
 * with a whole minute, and every request renewed it. A token
 * written before 0.8.3 says nothing of its life and keeps the minute.
 */
export function marginOf(tokens: Pick<OAuthTokens, "expires_at" | "issued_at">): number {
  if (tokens.expires_at === undefined || tokens.issued_at === undefined) return REFRESH_MARGIN_MS;
  const life = tokens.expires_at - tokens.issued_at;
  return life > 0 ? Math.min(REFRESH_MARGIN_MS, life / 2) : REFRESH_MARGIN_MS;
}

/** A grant of stored tokens: until when it may be sent before it is renewed */
function grantOf(tokens: OAuthTokens, rev: number): Grant {
  return { token: tokens.access_token, rev, ...(tokens.expires_at !== undefined ? { until: tokens.expires_at - marginOf(tokens) } : {}) };
}

export interface TokenDeps {
  entries: OAuthEntries;
  allowLocal: boolean;
  /** The secret of a client set by hand: its reference opened (vault or environment), in the server's group */
  resolveSecret: (ref: string, group?: string) => Promise<string>;
  /** This process, for the lease */
  owner: string;
  now?: () => number;
  /** Tests: the fetch of renewals */
  fetch?: FetchLike;
  log?: (line: string) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class McpTokens {
  private readonly flights = new Map<string, Promise<Grant>>();

  constructor(private readonly deps: TokenDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private fetch(): FetchLike {
    return this.deps.fetch ?? guardedFetch({ allowLocal: this.deps.allowLocal, deadlineMs: OAUTH_TIMEOUT_MS, maxBytes: OAUTH_ANSWER_MAX_BYTES });
  }

  private refOf(server: McpServer): EntryRef {
    const ref = server.auth.type === "oauth" ? entryRefOf(server.auth.credential) : null;
    if (!ref) throw new McpNeedsHuman(said("mcp_client.not_oauth", { server: server.name }));
    return ref;
  }

  /** The entry as it is, or why a human has to log in */
  private async readEntry(server: McpServer, ref: EntryRef): Promise<OAuthEntry> {
    let entry: OAuthEntry;
    try {
      entry = await this.deps.entries.read(ref);
    } catch (err) {
      if (err instanceof VaultError && err.code === "no_master_key") throw new McpNeedsHuman(said("mcp_client.no_master_key", { server: server.name }));
      if (err instanceof VaultError) throw new McpNeedsHuman(said("mcp_client.needs_login", { server: server.name }));
      throw err;
    }
    if (entry.wrongKey) throw new McpNeedsHuman(said("mcp_client.wrong_key", { server: server.name }));
    if (entry.meta.server && entry.meta.server !== server.name) throw new McpNeedsHuman(said("mcp_client.entry_other_server", { server: server.name, other: entry.meta.server }));
    return entry;
  }

  /** The tokens of an entry if they can serve this server: there, and for its address */
  private usable(server: McpServer, entry: OAuthEntry): OAuthValue["tokens"] | null {
    const tokens = entry.value.tokens;
    if (!tokens || entry.meta.state === "needs_login") return null;
    if (entry.meta.resource && !resourceCovers(entry.meta.resource, server.url)) return null;
    return tokens;
  }

  private fresh(tokens: NonNullable<OAuthValue["tokens"]>): boolean {
    return tokens.expires_at === undefined || tokens.expires_at - this.now() > marginOf(tokens);
  }

  /** A token for a call: the stored one, renewed first when it runs out within its margin */
  async access(server: McpServer): Promise<Grant> {
    const ref = this.refOf(server);
    const entry = await this.readEntry(server, ref);
    const tokens = this.usable(server, entry);
    if (!tokens) throw new McpNeedsHuman(said("mcp_client.needs_login", { server: server.name }));
    if (this.fresh(tokens)) return grantOf(tokens, entry.meta.rev);
    return this.renew(server, ref, entry.meta.rev, true);
  }

  /** After the server refused `used` with 401: a renewed token, or the one another renewal wrote meanwhile */
  async afterRefusal(server: McpServer, used: Grant): Promise<Grant> {
    return this.renew(server, this.refOf(server), used.rev, false);
  }

  /** The server refused a token that was just renewed: a human has to log in again */
  async refused(server: McpServer): Promise<never> {
    const ref = this.refOf(server);
    await this.deps.entries.mark(ref, { state: "needs_login", error: "Der Server lehnt auch das erneuerte Token ab (401)." }).catch(() => undefined);
    throw new McpNeedsHuman(said("mcp_client.token_refused", { server: server.name }));
  }

  /** One renewal per entry in this process: a second caller waits for the first one's result */
  private renew(server: McpServer, ref: EntryRef, seenRev: number, proactive: boolean): Promise<Grant> {
    const id = `${ref.vault}/${ref.name}`;
    const running = this.flights.get(id);
    if (running) return running;
    const flight = this.renewOnce(server, ref, seenRev, proactive).finally(() => this.flights.delete(id));
    this.flights.set(id, flight);
    return flight;
  }

  private async renewOnce(server: McpServer, ref: EntryRef, seenRev: number, proactive: boolean): Promise<Grant> {
    const { entries } = this.deps;
    const owner = `${this.deps.owner}:${randomBytes(4).toString("hex")}`;
    const waitUntil = this.now() + WAIT_MS;
    // The lease, or the result of whoever holds it
    for (;;) {
      if (await entries.lease(ref, owner, LEASE_MS, this.now())) break;
      await sleep(POLL_MS);
      const seen = await this.readEntry(server, ref);
      const tokens = this.usable(server, seen);
      if (seen.meta.rev > seenRev && tokens && this.fresh(tokens)) return grantOf(tokens, seen.meta.rev);
      if (this.now() > waitUntil) throw new McpRefreshFailed(said("mcp_client.refresh_failed", { server: server.name, reason: "eine andere Erneuerung hält den Eintrag" }));
    }
    try {
      // With the lease: the newest state, and maybe another renewal's result
      const entry = await this.readEntry(server, ref);
      const tokens = this.usable(server, entry);
      if (!tokens) throw new McpNeedsHuman(said("mcp_client.needs_login", { server: server.name }));
      if (entry.meta.rev > seenRev && this.fresh(tokens)) return grantOf(tokens, entry.meta.rev);
      if (!tokens.refresh_token) {
        await this.endLogin(ref, entry, owner, "Kein Refresh-Token: Das Token lief ab.");
        throw new McpNeedsHuman(said("mcp_client.needs_login", { server: server.name }));
      }
      const client = await this.clientOf(server, entry.value);
      if (!entry.value.token_endpoint || !client) {
        await this.endLogin(ref, entry, owner, "Anmeldedaten unvollständig.");
        throw new McpNeedsHuman(said("mcp_client.needs_login", { server: server.name }));
      }
      let next: NonNullable<OAuthValue["tokens"]>;
      try {
        next = await refreshTokens(entry.value.token_endpoint, client, { refreshToken: tokens.refresh_token, resource: entry.meta.resource ?? server.url }, this.fetch(), this.now());
      } catch (err) {
        if (err instanceof OAuthAnswerError && (err.code === "invalid_grant" || err.code === "invalid_client" || err.code === "unauthorized_client")) {
          // The login is over: a human signs in again (a client the server no longer knows is registered anew)
          await this.endLogin(ref, entry, owner, `Erneuerung abgelehnt: ${err.code}`, err.code !== "invalid_grant");
          this.deps.log?.(`⚠ MCP-Server ${server.name}: Erneuerung abgelehnt (${err.code}); Anmeldung nötig`);
          throw new McpNeedsHuman(said("mcp_client.refresh_rejected", { server: server.name, code: err.code }));
        }
        const reason = shortReason(err);
        await entries.mark(ref, { state: "refresh_failed", error: reason.slice(0, 300) }, owner).catch(() => undefined);
        this.deps.log?.(`⚠ MCP-Server ${server.name}: Token-Erneuerung fehlgeschlagen (${reason})`);
        // Before it runs out, the old token still serves; a connection tries again in a while, not with every request
        if (proactive && tokens.expires_at !== undefined && tokens.expires_at > this.now()) {
          return { token: tokens.access_token, rev: entry.meta.rev, until: Math.min(tokens.expires_at, this.now() + RETRY_MS) };
        }
        throw new McpRefreshFailed(said("mcp_client.refresh_failed", { server: server.name, reason }));
      }
      const value: OAuthValue = { ...entry.value, tokens: next };
      const written = await entries.write(
        ref,
        value,
        {
          state: "ok",
          ...(next.expires_at !== undefined ? { expires_at: new Date(next.expires_at) } : {}),
          ...(next.scope ? { scope: next.scope } : {}),
          refreshed_at: new Date(this.now()),
        },
        { by: "ergando", rev: entry.meta.rev, lease: owner, unset: next.expires_at === undefined ? ["error", "expires_at"] : ["error"] },
      );
      if (!written) {
        // A login wrote meanwhile (it does not wait for the lease): its tokens are the newer ones
        const now = await this.readEntry(server, ref);
        const fresh = this.usable(server, now);
        if (fresh) return grantOf(fresh, now.meta.rev);
        throw new McpNeedsHuman(said("mcp_client.needs_login", { server: server.name }));
      }
      this.deps.log?.(`🔑 MCP-Server ${server.name}: Token erneuert`);
      return grantOf(next, entry.meta.rev + 1);
    } finally {
      await entries.release(ref, owner).catch(() => undefined);
    }
  }

  /** The tokens go (and with `client` the registered client too); the entry waits for a login */
  private async endLogin(ref: EntryRef, entry: OAuthEntry, owner: string, error: string, client = false): Promise<void> {
    const { tokens: _tokens, ...rest } = entry.value;
    const value: OAuthValue = client ? { v: 1 } : rest;
    await this.deps.entries
      .write(ref, value, { state: "needs_login", error }, { by: "ergando", rev: entry.meta.rev, lease: owner, unset: ["expires_at"] })
      .catch(() => false);
  }

  /** The client the tokens were issued to, with its secret where it has one */
  private async clientOf(server: McpServer, value: OAuthValue): Promise<{ client_id: string; client_secret?: string; auth_method: "none" | "client_secret_basic" | "client_secret_post" } | null> {
    const clientId = value.client_id ?? value.client?.client_id;
    const method = value.auth_method ?? value.client?.auth_method ?? "none";
    if (!clientId) return null;
    if (method === "none") return { client_id: clientId, auth_method: "none" };
    if (value.client?.client_secret && value.client.client_id === clientId) return { client_id: clientId, client_secret: value.client.client_secret, auth_method: method };
    // A client set by hand: its secret from its reference, as it is now
    const ref = server.auth.type === "oauth" ? server.auth.client_secret_ref : undefined;
    if (!ref) return { client_id: clientId, auth_method: "none" };
    try {
      return { client_id: clientId, client_secret: await this.deps.resolveSecret(ref, groupOfDoc(server)), auth_method: method };
    } catch (err) {
      throw new McpRefreshFailed(said("mcp_client.refresh_failed", { server: server.name, reason: shortReason(err) }));
    }
  }
}
