// What the assistant may do with each operation of the command catalog.
// Its tools are the catalog's operations under their MCP names, run
// through the same operation layer as REST and MCP with the caller's identity,
// and never with more than a standard token's rights (the cap in
// src/api/access.ts). On top of that every operation has one of three ways:
//
// - direct: reads (models.list too, which asks a provider for its models and
//   changes nothing), and changes that are versions a person can go back to
//   (agents create, update, disable, pause; skills upload; memory write and
//   going back to a version, which writes one; sources create and update,
//   which take no secrets without full rights) and the dry run, which changes
//   nothing. Of these, guard.ts decides each call against what is saved:
//   an agent the assistant creates is saved switched off, and an
//   update, a source's change or a bundle's new version that would start runs
//   or lift a person's guard becomes a proposal; so does a source with a
//   secret, whose value the person sets on the card;
// - propose: whatever deletes, starts a run, switches an agent on or brings an
//   older version back, costs money or acts outside Ergando (deletes,
//   agents.run, agents.enable, agents.restore, runs.retry, approve, deny,
//   answer, cancel, sources.backfill, tests of sources, providers and MCP
//   servers, adding an external MCP server, …): the call becomes a card in the
//   web UI and runs only when the person clicks "Run";
// - never: what a person keeps to themselves even with standard rights, or
//   what reaches secrets — tokens, the vault, model providers, runners, webhooks,
//   skills libraries as far as they change, changing, deleting, pinning and
//   signing in at an external MCP server, one-time uploads, and the
//   assistant's own operations. The model is not offered them.
//
// A new operation the catalog gains is direct only when it reads without
// costs and without reaching outside; any other is proposed until it is
// named here.

import { toolName, type Operation } from "../api/catalog.js";

export type ToolPolicy = "direct" | "propose" | "never";

/** Whole areas the assistant never touches: tokens, the vault, one-time uploads, itself, the tenants (the admin token's) */
const NEVER_AREAS = ["tokens.", "vaults.", "credentials.", "uploads.", "assistant.", "tenants."] as const;

/**
 * Single operations it never touches: changes of providers, webhooks and libraries, a bundle as a ZIP; of an external
 * MCP server everything but adding one (a proposal): signing in and pinning what agents see stay the person's
 */
const NEVER = new Set([
  "providers.create",
  "providers.update",
  "providers.delete",
  // Runners: where agents' commands run and where Ergando sends a runner's token
  "runners.create",
  "runners.update",
  "runners.delete",
  "webhooks.create",
  "webhooks.update",
  "webhooks.delete",
  "webhooks.test",
  "mcp_servers.update",
  "mcp_servers.delete",
  "mcp_servers.pin",
  "mcp_servers.login",
  "libraries.create",
  "libraries.update",
  "libraries.delete",
  "libraries.sync",
  // A whole bundle as Base64: of no use to a model, skills.file reads a file of it
  "skills.download",
]);

/**
 * Changes that are versions (a person can go back) and the dry run: run at once, as far as guard.ts lets them.
 * Switching an agent on (agents.enable) and bringing an older version back (agents.restore) are not among them:
 * either can start runs, so the person decides
 */
const DIRECT_CHANGES = new Set([
  "agents.create",
  "agents.update",
  "agents.disable",
  "agents.pause",
  "skills.upload",
  "memory.write",
  // Going back writes the old content as a new version: undone by going back again
  "memory.revert",
  "sources.create",
  "sources.update",
  "agents.dryrun",
]);

/** Reads that reach outside Ergando but change nothing there and cost nothing: the models a provider offers */
const DIRECT_OUTSIDE_READS = new Set(["models.list"]);

export function toolPolicy(op: Pick<Operation, "name" | "effect" | "costs" | "external">): ToolPolicy {
  if (NEVER.has(op.name) || NEVER_AREAS.some((area) => op.name.startsWith(area))) return "never";
  if (DIRECT_CHANGES.has(op.name) || DIRECT_OUTSIDE_READS.has(op.name)) return "direct";
  if (op.effect === "read" && !op.costs && !op.external) return "direct";
  return "propose";
}

/** The operation a tool call names: by its MCP name (agents_create), or by its own (agents.create) */
export function operationOf(operations: readonly Operation[], name: string): Operation | undefined {
  return operations.find((o) => toolName(o) === name || o.name === name);
}
