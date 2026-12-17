// The login at an external MCP server: a human signs in once,
// in their browser, through a one-time link; the core keeps and renews the
// tokens. mcp_servers.login finds the authorization server, registers Ergando
// there if needed, and hands out a link to Ergando itself
// (ERGANDO_PUBLIC_URL/oauth/mcp-login/<key>), never the authorization
// server's address: the key is stored only as its hash, the link works once
// and for 15 minutes. Opening it makes the state and the PKCE verifier and
// sends the browser on to the authorization server; its answer comes back to
// ERGANDO_PUBLIC_URL/oauth/mcp-callback, where Ergando checks the state and
// `iss` (RFC 9207: it must be there and name the issuer asked, unless the
// server allows answers without it), exchanges the code and seals the tokens
// into the server's mcp_oauth entry.
//
//   mcp_logins   one per link: the hash of its key, then the hash of its state; gone after 15 minutes

import { createHash, randomBytes } from "node:crypto";
import { DEFAULT_TENANT, withTenant } from "../core/tenant.js";
import type { Collection, Db } from "mongodb";
import { WrongMasterKey, type SecretBox, type Sealed } from "../core/secret-box.js";
import { SaidError, said } from "../i18n/said.js";
import { oauthIssuer } from "../server/oauth-rules.js";
import { OAUTH_ANSWER_MAX_BYTES, OAUTH_TIMEOUT_MS, guardedFetch, type FetchLike } from "./fetch.js";
import {
  CALLBACK_PATH,
  CLIENT_DOCUMENT_PATH,
  OAuthAnswerError,
  authorizationUrl,
  cimdPossible,
  discover,
  exchangeCode,
  manualAuthMethod,
  pkcePair,
  registerClient,
  shortReason,
} from "./oauth.js";
import { entryRefOf, type ClientAuthMethod, type EntryRef, type OAuthEntries, type OAuthValue, type Registration } from "./oauth-entry.js";
import type { McpServer, McpServerStore } from "./store.js";
import { groupOfDoc } from "../core/groups.js";

/** A login link works this long, and the login it starts as long again */
export const LOGIN_TTL_MS = 15 * 60_000;

interface LoginDoc {
  /** SHA-256 of the link's key */
  _id: string;
  server: string;
  entry: EntryRef;
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  client_id: string;
  auth_method: ClientAuthMethod;
  registration: Registration;
  resource: string;
  scope?: string;
  redirect_uri: string;
  by: string;
  created_at: Date;
  expires_at: Date;
  opened_at?: Date;
  /** SHA-256 of the state, set when the link is opened */
  state_hash?: string;
  /** The PKCE verifier, sealed and bound to this login */
  verifier?: Sealed;
  used_at?: Date;
}

export interface LoginStart {
  link: string;
  expires_at: string;
  issuer: string;
  registration: Registration;
  scope?: string;
}

export type CallbackProblem = "state" | "unknown" | "denied" | "iss" | "code" | "changed" | "exchange" | "entry";

export type CallbackResult = { ok: true; server: string } | { ok: false; problem: CallbackProblem; server?: string; detail?: string };

export interface LoginDeps {
  db: Db;
  box: SecretBox | null;
  entries: OAuthEntries;
  servers: McpServerStore;
  publicUrl: () => string;
  allowLocal: boolean;
  /** false: dynamic registration even where the authorization server reads client metadata documents */
  cimd?: boolean;
  resolveSecret: (ref: string, group?: string) => Promise<string>;
  now?: () => number;
  /** Tests: the fetch of discovery, registration and the code exchange */
  fetch?: FetchLike;
  log?: (line: string) => void;
  /**
   * The tenant whose logins these are: its links and states name it, so the installation's one callback
   * address finds the login again; the default tenant's look as before
   */
  tenant?: string;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Whether two issuers name the same server (a trailing slash aside) */
const sameIssuer = (a: string, b: string): boolean => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

export class McpLogins {
  constructor(private readonly deps: LoginDeps) {}

  private get col(): Collection<LoginDoc> {
    return this.deps.db.collection<LoginDoc>("mcp_logins");
  }

  async init(): Promise<void> {
    await this.col.createIndexes([{ key: { expires_at: 1 }, expireAfterSeconds: 0 }, { key: { state_hash: 1 }, sparse: true }]);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private fetch(): FetchLike {
    return this.deps.fetch ?? guardedFetch({ allowLocal: this.deps.allowLocal, deadlineMs: OAUTH_TIMEOUT_MS, maxBytes: OAUTH_ANSWER_MAX_BYTES });
  }

  /** Where Ergando is reached for logins, or why there is no such place */
  origin(): string {
    const issuer = oauthIssuer(this.deps.publicUrl());
    if (!issuer) throw new SaidError(said("mcp_client.no_public_url"));
    return issuer;
  }

  /** Ergando's client metadata document (CIMD), as the authorization server reads it */
  clientDocument(): Record<string, unknown> | null {
    const origin = oauthIssuer(this.deps.publicUrl());
    if (!origin || !cimdPossible(origin)) return null;
    return {
      client_id: `${origin}${CLIENT_DOCUMENT_PATH}`,
      client_name: "Ergando",
      client_uri: origin,
      redirect_uris: [`${origin}${CALLBACK_PATH}`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  /**
   * Starts a login: the authorization server found and checked, Ergando
   * registered there if needed, and a one-time link for a human.
   */
  async start(server: McpServer, by: string): Promise<LoginStart> {
    const origin = this.origin();
    if (!this.deps.box) throw new SaidError(said("mcp_client.no_master_key", { server: server.name }));
    if (server.auth.type !== "oauth") throw new SaidError(said("mcp_client.not_oauth", { server: server.name }));
    const ref = entryRefOf(server.auth.credential);
    if (!ref) throw new SaidError(said("mcp_client.not_oauth", { server: server.name }));
    await this.deps.entries.ensure(ref, server.name, by);
    const fetchFn = this.fetch();
    const found = await discover(server.url, fetchFn, server.auth.scope ? { scope: server.auth.scope } : {});
    const redirectUri = `${origin}${CALLBACK_PATH}`;
    const { metadata } = found;
    let clientId: string;
    let method: ClientAuthMethod;
    let registration: Registration;
    if (server.auth.client_id) {
      clientId = server.auth.client_id;
      method = manualAuthMethod(metadata, Boolean(server.auth.client_secret_ref));
      registration = "manual";
    } else if (metadata.client_id_metadata_document_supported === true && this.deps.cimd !== false && cimdPossible(origin)) {
      clientId = `${origin}${CLIENT_DOCUMENT_PATH}`;
      method = "none";
      registration = "cimd";
    } else if (metadata.registration_endpoint) {
      const entry = await this.deps.entries.read(ref).catch(() => null);
      const kept = entry && !entry.wrongKey ? entry.value.client : undefined;
      const valid =
        kept &&
        kept.registration === "dcr" &&
        sameIssuer(kept.issuer, metadata.issuer) &&
        kept.redirect_uri === redirectUri &&
        !(kept.client_secret_expires_at && kept.client_secret_expires_at * 1000 < this.now() + 60_000);
      if (valid) {
        clientId = kept.client_id;
        method = kept.auth_method;
      } else {
        const client = await registerClient(metadata, origin, redirectUri, found.scope, fetchFn);
        // The entry keeps the client for the next login and every refresh; its tokens stay as they are,
        // the newest ones: a refresh that wrote meanwhile is read again
        await this.keepClient(ref, client, by);
        this.deps.log?.(`🔑 MCP-Server ${server.name}: bei ${metadata.issuer} als Client registriert (DCR)`);
        clientId = client.client_id;
        method = client.auth_method;
      }
      registration = "dcr";
    } else {
      throw new SaidError(said("mcp_client.no_registration", { issuer: metadata.issuer }));
    }
    const key = withTenant(this.deps.tenant ?? DEFAULT_TENANT, randomBytes(32).toString("base64url"));
    const now = this.now();
    const expires = new Date(now + LOGIN_TTL_MS);
    await this.col.insertOne({
      _id: sha256(key),
      server: server.name,
      entry: ref,
      issuer: metadata.issuer,
      authorization_endpoint: metadata.authorization_endpoint,
      token_endpoint: metadata.token_endpoint,
      client_id: clientId,
      auth_method: method,
      registration,
      resource: found.resource,
      ...(found.scope ? { scope: found.scope } : {}),
      redirect_uri: redirectUri,
      by,
      created_at: new Date(now),
      expires_at: expires,
    });
    return {
      link: `${origin}/oauth/mcp-login/${key}`,
      expires_at: expires.toISOString(),
      issuer: metadata.issuer,
      registration,
      ...(found.scope ? { scope: found.scope } : {}),
    };
  }

  /** A client registered by DCR into the entry, beside the newest tokens */
  private async keepClient(ref: EntryRef, client: NonNullable<OAuthValue["client"]>, by: string): Promise<void> {
    for (let i = 0; i < 5; i++) {
      const entry = await this.deps.entries.read(ref).catch(() => null);
      const value: OAuthValue = { ...(entry && !entry.wrongKey ? entry.value : { v: 1 }), client };
      if (await this.deps.entries.write(ref, value, {}, { by, ...(entry ? { rev: entry.meta.rev } : {}) })) return;
    }
    throw new SaidError(said("mcp_client.registration_failed", { issuer: client.issuer, reason: "Der Eintrag änderte sich während der Registrierung immer wieder." }));
  }

  /** Opening the link: once, within its time; the browser goes on to the authorization server */
  async open(key: string): Promise<{ redirect: string } | { problem: "unknown" | "used" | "expired" }> {
    // A tenant other than the default one names itself before a dot
    if (!this.deps.box || !/^(?:[a-z0-9-]{2,32}\.)?[A-Za-z0-9_-]{20,100}$/.test(key)) return { problem: "unknown" };
    const id = sha256(key);
    const now = this.now();
    const state = withTenant(this.deps.tenant ?? DEFAULT_TENANT, randomBytes(32).toString("base64url"));
    const { verifier, challenge } = pkcePair();
    const doc = await this.col.findOneAndUpdate(
      { _id: id, opened_at: { $exists: false }, expires_at: { $gt: new Date(now) } },
      { $set: { opened_at: new Date(now), state_hash: sha256(state), verifier: this.deps.box.seal(verifier, `mcp-login:${id}`), expires_at: new Date(now + LOGIN_TTL_MS) } },
      { returnDocument: "after" },
    );
    if (!doc) {
      const there = await this.col.findOne({ _id: id }, { projection: { opened_at: 1, expires_at: 1 } });
      return { problem: !there ? "unknown" : there.opened_at ? "used" : "expired" };
    }
    return {
      redirect: authorizationUrl(
        { issuer: doc.issuer, authorization_endpoint: doc.authorization_endpoint, token_endpoint: doc.token_endpoint },
        { clientId: doc.client_id, redirectUri: doc.redirect_uri, state, challenge, ...(doc.scope ? { scope: doc.scope } : {}), resource: doc.resource },
      ),
    };
  }

  /** The authorization server's answer: checked, the code exchanged, the tokens sealed into the entry */
  async callback(query: Record<string, unknown>): Promise<CallbackResult> {
    const text = (name: string): string | undefined => (typeof query[name] === "string" ? (query[name] as string) : undefined);
    const state = text("state");
    if (!state || state.length > 200) return { ok: false, problem: "state" };
    const now = this.now();
    const doc = await this.col.findOneAndUpdate(
      { state_hash: sha256(state), used_at: { $exists: false }, expires_at: { $gt: new Date(now) } },
      { $set: { used_at: new Date(now) } },
      { returnDocument: "after" },
    );
    if (!doc) return { ok: false, problem: "unknown" };
    const error = text("error");
    if (error) {
      const description = text("error_description");
      return { ok: false, problem: "denied", server: doc.server, detail: `${error.slice(0, 64)}${description ? `: ${description.slice(0, 200)}` : ""}` };
    }
    // RFC 9207: an iss that is there must be the issuer asked
    const iss = text("iss");
    if (iss !== undefined && iss !== doc.issuer) return { ok: false, problem: "iss", server: doc.server };
    const code = text("code");
    if (!code || code.length > 4096) return { ok: false, problem: "code", server: doc.server };
    const server = await this.deps.servers.get(doc.server);
    const ref = server?.auth.type === "oauth" ? entryRefOf(server.auth.credential) : null;
    if (!server || server.auth.type !== "oauth" || !ref || ref.vault !== doc.entry.vault || ref.name !== doc.entry.name) return { ok: false, problem: "changed", server: doc.server };
    // One that is missing fails the login too, whatever the metadata announce: a server whose
    // metadata send the browser to another authorization server would get that one's code and the verifier.
    // Only the login's own server may allow it (auth.iss_optional, set by the start token).
    if (iss === undefined && server.auth.iss_optional !== true) return { ok: false, problem: "iss", server: doc.server };
    if (!this.deps.box || !doc.verifier) return { ok: false, problem: "unknown", server: doc.server };
    let verifier: string;
    try {
      verifier = this.deps.box.open(doc.verifier, `mcp-login:${doc._id}`);
    } catch (err) {
      if (err instanceof WrongMasterKey) return { ok: false, problem: "unknown", server: doc.server };
      throw err;
    }
    const entry = await this.deps.entries.read(ref).catch(() => null);
    if (!entry) return { ok: false, problem: "entry", server: doc.server };
    const kept = entry.wrongKey ? undefined : entry.value.client;
    let secret: string | undefined;
    try {
      if (doc.auth_method !== "none") {
        if (doc.registration === "dcr") secret = kept?.client_id === doc.client_id ? kept.client_secret : undefined;
        else if (server.auth.type === "oauth" && server.auth.client_secret_ref) secret = await this.deps.resolveSecret(server.auth.client_secret_ref, groupOfDoc(server));
      }
    } catch (err) {
      return { ok: false, problem: "exchange", server: doc.server, detail: shortReason(err) };
    }
    let tokens;
    try {
      tokens = await exchangeCode(
        doc.token_endpoint,
        { client_id: doc.client_id, ...(secret ? { client_secret: secret } : {}), auth_method: doc.auth_method },
        { code, verifier, redirectUri: doc.redirect_uri, resource: doc.resource },
        this.fetch(),
        now,
      );
    } catch (err) {
      return { ok: false, problem: "exchange", server: doc.server, detail: err instanceof OAuthAnswerError ? err.message : shortReason(err) };
    }
    const value: OAuthValue = {
      v: 1,
      ...(doc.registration === "dcr" && kept?.client_id === doc.client_id ? { client: kept } : {}),
      tokens,
      token_endpoint: doc.token_endpoint,
      client_id: doc.client_id,
      auth_method: doc.auth_method,
    };
    const written = await this.deps.entries.write(
      ref,
      value,
      {
        state: "ok",
        issuer: doc.issuer,
        resource: doc.resource,
        registration: doc.registration,
        logged_in_at: new Date(now),
        ...(tokens.scope || doc.scope ? { scope: tokens.scope ?? doc.scope } : {}),
        ...(tokens.expires_at !== undefined ? { expires_at: new Date(tokens.expires_at) } : {}),
      },
      { by: doc.by, unset: tokens.expires_at === undefined ? ["error", "expires_at", "refreshed_at"] : ["error", "refreshed_at"] },
    );
    if (!written) return { ok: false, problem: "entry", server: doc.server };
    this.deps.log?.(`🔑 MCP-Server ${doc.server}: angemeldet bei ${doc.issuer} (${doc.registration})`);
    return { ok: true, server: doc.server };
  }
}
