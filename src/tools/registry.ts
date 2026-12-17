// Central tool registry. All tools available to the agent are registered
// here. The registry takes care of policy enforcement (recipient pinning,
// path allowlist) so that triggers / the model cannot get around it.

import type {
  MailAdapter,
  RegisteredTool,
  ToolClass,
  ToolContext,
  ToolDefinition,
  ToolHandler,
  ToolResult,
} from "../core/types.js";
import { PolicyRefusal } from "./util.js";
import { ASK_TOOL } from "../registry/names.js";
import { rowLine } from "../core/row-lines.js";

/** A mailbox that reads like the real one but whose actions do nothing. */
function inertMail(mail: MailAdapter): MailAdapter {
  return {
    mode: mail.mode,
    list: (folder, unseenOnly, limit) => mail.list(folder, unseenOnly, limit),
    forward: async () => {},
    // Nothing moves; it says where the mail would lie
    move: async (_msg, toFolder) => ({ folder: toFolder }),
    markSeen: async () => {},
    dispose: async () => {},
  };
}

/** What tools.list says of a tool of an external MCP server, beside its name and description */
export interface ExternalToolInfo {
  server: string;
  original: string;
  title?: string;
  class: ToolClass;
}

export interface ToolRow {
  name: string;
  description: string;
  /** A tool of an external MCP server: which one, its own name, its class */
  mcp?: ExternalToolInfo;
}

export type ExternalTool = RegisteredTool & { info: ExternalToolInfo };

export class ToolRegistry {
  private tools = new Map<string, RegisteredTool>();
  /**
   * The tools of external MCP servers: they come and go with
   * the servers and their pins, so they are replaced as a whole, never
   * registered one by one; a name of Ergando's own tools never comes here.
   */
  private external = new Map<string, ExternalTool>();

  register(def: ToolDefinition, handler: ToolHandler): void {
    if (this.tools.has(def.name)) {
      throw new Error(`Tool bereits registriert: ${def.name}`);
    }
    this.tools.set(def.name, { def, handler });
  }

  /** Replaces the tools of external MCP servers */
  replaceExternal(tools: readonly ExternalTool[]): void {
    this.external = new Map(tools.filter((x) => !this.tools.has(x.def.name)).map((x) => [x.def.name, x] as const));
  }

  private get(name: string): RegisteredTool | undefined {
    return this.tools.get(name) ?? this.external.get(name);
  }

  names(): string[] {
    return [...this.tools.keys(), ...this.external.keys()];
  }

  /** Name and description of every tool, sorted by name (tools.list); those of external MCP servers with their server */
  list(): ToolRow[] {
    const own: ToolRow[] = [...this.tools.values()].map(({ def }) => ({ name: def.name, description: def.description }));
    const external: ToolRow[] = [...this.external.values()].map(({ def, info }) => ({ name: def.name, description: def.description, mcp: info }));
    return [...own, ...external].sort((a, b) => a.name.localeCompare(b.name));
  }

  has(name: string): boolean {
    return this.tools.has(name) || this.external.has(name);
  }

  /** A tool's definition, with its effect and delivery class */
  definition(name: string): ToolDefinition | undefined {
    return this.get(name)?.def;
  }

  /**
   * The class of one call: `none` for a tool that changes nothing outside, else its delivery as
   * the tool decides it for these arguments (sandbox.exec: at most once with a network), `idempotent` by
   * default. The effect executor runs the call by it, and the run's log names it.
   * Undefined for a tool the registry does not know.
   */
  classOf(name: string, args: Record<string, unknown>, ctx: ToolContext): ToolClass | undefined {
    const def = this.get(name)?.def;
    if (!def) return undefined;
    if (def.effect !== "write") return "none";
    return def.deliveryFor?.(args, ctx) ?? def.delivery ?? "idempotent";
  }

  /** Anthropic tool schema for the given allowlist */
  definitionsFor(allowlist: string[] | undefined): ToolDefinition[] {
    const allowed =
      allowlist && allowlist.length > 0
        ? allowlist
        : this.defaultAllowlist();
    const out: ToolDefinition[] = [];
    for (const name of allowed) {
      const t = this.get(name);
      if (t) out.push(t.def);
    }
    return out;
  }

  /**
   * Harness default: everything except the special cases that require escalation; never a tool of an external
   * MCP server, which an agent names, nor the question to a human, which only an agent that lists it has
   */
  defaultAllowlist(): string[] {
    return [...this.tools.keys()].filter((n) => n !== "notify.escalate" && n !== ASK_TOOL);
  }

  async dispatch(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.get(name);
    if (!tool) {
      return { ok: false, error: `Unbekanntes Tool: ${name}` };
    }
    const allowedTools = ctx.policy._allowedTools ?? [];
    if (!allowedTools.includes(name)) {
      // No log entry of its own: the runner records the rejection as the result
      // of this call, exactly once.
      return {
        ok: false,
        error: `Policy: Tool "${name}" ist für diesen Agenten nicht erlaubt. Erlaubt: ${allowedTools.join(", ")}`,
        policy: true,
        line: rowLine("tool.not_for_agent", { tool: name, allowed: allowedTools.join(", ") }),
      };
    }
    try {
      // A dry run changes nothing: besides each tool's own check, the mailbox it
      // gets cannot send, move or mark (the safety net if a tool forgets).
      return await tool.handler(args, ctx.dryRun ? { ...ctx, mail: inertMail(ctx.mail) } : ctx);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), ...(err instanceof PolicyRefusal ? { policy: true } : {}) };
    }
  }
}
