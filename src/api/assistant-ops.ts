// The assistant's operations, MCP-first like every other
// function: assistant.status, assistant.ask, assistant.conversation and
// assistant.filter, each a REST route, an MCP tool and a command of the remote
// CLI. The assistant's own tools are the other operations of the catalog
// (src/assistant/policy.ts); these four are never among them.

import { z } from "zod";
import { OpError, op, type OpContext, type Operation } from "./catalog.js";
import { FILTER_PLACES } from "../assistant/filter.js";
import { MESSAGE_MAX, type AssistantService } from "../assistant/service.js";
import { say } from "../i18n/said.js";

/** An IANA time zone the runtime knows (Europe/Berlin, UTC) */
function knownZone(s: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: s });
    return /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(s);
  } catch {
    return false;
  }
}

const Zone = z.string().max(64).refine(knownZone, "issue.time_zone");
const ConversationId = z.string().min(1).max(64);

function service(ctx: OpContext): AssistantService {
  if (!ctx.rt.assistant) throw OpError.translated(503, "unavailable", ctx.locale, "error.unavailable", { reason: "no assistant in this process" });
  return ctx.rt.assistant;
}

/** The four operations; `all` is the whole catalog, read when a call comes (the assistant's tools are its operations) */
export function assistantOps(all: () => readonly Operation[]): Operation[] {
  return [
    op({
      name: "assistant.status",
      description:
        "Whether the assistant of the web UI can run here, and with which model: ERGANDO_ASSISTANT names it as <provider>/<model> (a model alone runs on the default provider), empty means the default provider with LLM_MODEL. available: false with code and reason when no model can run (no key, a provider that is not ready); the web UI then hides the assistant and the fields \"Filter with a sentence\". provider \"\" is the default provider.",
      method: "GET",
      path: "/api/assistant",
      effect: "read",
      input: z.object({}),
      async run(ctx) {
        await ctx.rt.models.refresh();
        const status = await service(ctx).status(ctx.rt.config.assistant);
        if (status.available) return status;
        return { available: false, code: status.code, reason: say(ctx.locale, status.reason), setting: status.setting };
      },
    }),
    op({
      name: "assistant.ask",
      description:
        "Send the assistant a message and get its answer. The assistant is a model with the catalog's operations as its tools, run with the caller's identity but never with more than a standard token's rights. It reads, writes memory, creates sources without secrets and runs dry runs at once; it creates agents switched off and changes agents, sources and skill bundles at once only when the change, compared with what is saved, starts nothing and lifts no person's guard. A change that switches an agent or a trigger on, lifts a pause, a lock (restricted) or an approval, changes who approves, widens what an agent may do (tools, recipients, paths, network, hosts, Notion targets, memory, vaults, delegation, MCP tools, limits, budget), changes the work of an agent that is on, changes a source that switched-on triggers listen to, or makes a new version of a skill bundle agents bind becomes a proposal whose `why` names the reasons; agents.enable and agents.restore are always proposals. Whatever deletes, starts a run, costs money or acts outside Ergando (deletes, agents.run, agents.backfill, runs.retry, approve, deny, answer, cancel, sources.backfill, tests) it only proposes too: an entry of kind proposal with the operation, its arguments (whole) and the REST route to call (a delete in two steps), which the person runs; a proposal whose body is larger than 64 KB is not made (the person makes the change in the web UI). A secret never passes through its model: a source with a secret (imap, mailverse, notion) and an external MCP server it only proposes (mcp_servers.create and .test); the model leaves the secret out, the document names the thing's own entry of the vault (${vault:quellen/<source>-passwort}, ${vault:anbindungen/<server>-schluessel}, as the web UI's forms name them), and the proposal's `secrets` (field, vault, entry, type) are what the person sets with credentials.set before or after running it; `reach` names the host an MCP server proposal connects to. A value or a reference of the model's choosing in a secret field is refused. Tokens, the vault, providers, webhooks and libraries are never its tools, nor changing, signing in at or pinning an external MCP server. Locked work (an agent or a trigger with restricted) reaches its model only as a marker that names the lock's reason. Without `conversation` a new conversation begins; with an id of the caller's token it goes on, and a new UUID of the client's choosing begins one under that id (so the client can read it with assistant.conversation while the first message runs). `place` says where the person is in the web UI (e.g. agents/rechnungseingang), `tz` their time zone. `outcome` reports what came of a proposal (done, failed or dismissed, with result or error): its card shows it at once, also while a message is at work, and the model reads it with the next message; an outcome without a message calls no model, and the same outcome reported again is answered the same (409 for another one of a decided proposal). Answers with the conversation (its entries: user, assistant, tool, proposal, notice), the reply and what the message cost (turns, tool_calls, tokens, cost_usd; null when unknown; `dryrun` with what the dry runs it ran cost); costs count in system.metrics under assistant, never in an agent's budget. At most 20 tool calls and 5 minutes per message, and its tool calls get only what is left of the 5 minutes; every tool result reaches the model as data in a block with a random nonce. Conversations belong to the token that began them and go 30 days after their last message. 409 assistant_busy while another message of the conversation is worked on; 409 assistant_superseded when a message that ran past its time lost the conversation to the next one (nothing more of it was kept); 503 when no model can run (assistant.status); 502 when the model failed (the conversation keeps a notice).",
      method: "POST",
      path: "/api/assistant/ask",
      effect: "write",
      costs: true,
      input: z
        .object({
          conversation: ConversationId.optional(),
          message: z.string().trim().min(1).max(MESSAGE_MAX).optional(),
          place: z.string().max(200).optional(),
          tz: Zone.optional(),
          outcome: z
            .object({
              proposal: z.string().min(1).max(64),
              state: z.enum(["done", "failed", "dismissed"]),
              result: z.unknown().optional(),
              error: z.string().max(4000).optional(),
            })
            .optional(),
        })
        .refine((v) => v.message !== undefined || v.outcome !== undefined, "give a message, an outcome, or both")
        .refine((v) => v.outcome === undefined || v.conversation !== undefined, "an outcome belongs to a conversation: give its id"),
      async run(ctx, input) {
        if (input.message !== undefined) await ctx.rt.models.refresh();
        return service(ctx).ask(ctx, input, all());
      },
    }),
    op({
      name: "assistant.conversation",
      description:
        "Read a conversation with the assistant back: its entries in order (user, assistant with Markdown text, tool with the operation, whether it worked and the object it named, proposal with operation, arguments, route and state, notice), whether a message is being worked on (busy), the model and what it cost so far. Only the token that began it reads it; 404 for any other, and once it has run out (30 days after its last message).",
      method: "GET",
      path: "/api/assistant/conversations/:id",
      effect: "read",
      input: z.object({ id: ConversationId }),
      async run(ctx, input) {
        return { conversation: await service(ctx).conversation(ctx, input.id) };
      },
    }),
    op({
      name: "assistant.filter",
      description:
        "\"Filter with a sentence\": turn a sentence into a filter of runs.list (place runs: agent, trigger, status, step, outcome, skill, tool, since, until, sort, direction) or of agents.list (place agents: state, source, tool, skill, model, q). The model is asked once, with one tool whose schema is the list's filter; its answer is checked against that schema and the list's input, so the filter is one the list takes as it is. Answers with the filter, a one-line explanation in the caller's language and what it cost (counted in system.metrics under assistant). Changes nothing. 422 filter_none when the model gave no filter, 422 filter_invalid with the issues when its filter is not valid; 503 when no model can run.",
      method: "POST",
      path: "/api/assistant/filter",
      effect: "read",
      costs: true,
      input: z.object({ place: z.enum(FILTER_PLACES as [string, ...string[]]), sentence: z.string().trim().min(1).max(500), tz: Zone.optional() }),
      async run(ctx, input) {
        await ctx.rt.models.refresh();
        return service(ctx).filter(ctx, { place: input.place as (typeof FILTER_PLACES)[number], sentence: input.sentence, ...(input.tz ? { tz: input.tz } : {}) }, all());
      },
    }),
  ];
}
