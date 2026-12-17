// What can go wrong when Ergando calls an external MCP server,
// said so that the run, the API and the UI can tell a human what to do.

import { SaidError, type Said } from "../i18n/said.js";

/**
 * A human has to sign in (again): no tokens, the refresh token refused
 * (invalid_grant), the key refused, the entry archived or sealed under another
 * master key. A call answers need_human with it; the login link goes only to
 * humans, never into the run.
 */
export class McpNeedsHuman extends SaidError {
  constructor(said: Said) {
    super(said);
    this.name = "McpNeedsHuman";
  }
}

/** The tokens could not be renewed for a reason that may pass (the authorization server not reachable, an error of its own) */
export class McpRefreshFailed extends SaidError {
  constructor(said: Said) {
    super(said);
    this.name = "McpRefreshFailed";
  }
}

/**
 * Connecting to a server or initializing failed, so the call itself never
 * went out, whatever the cause was (a 502 of a load balancer, a deadline):
 * even a tool that runs at most once did not run. The message
 * is the cause's.
 */
export class McpConnectFailed extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "McpConnectFailed";
  }
}
