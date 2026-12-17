**🇬🇧 English** · [🇩🇪 Deutsch](ARCHITECTURE.de.md)

# Architecture — Ergando

## Big picture

```
  PEOPLE AND AGENTS                   INPUTS · sources, kept as data
  web UI with the assistant           IMAP mailbox (IDLE) · demo mailbox
  remote CLI · your own apps          SMTP receiver · Mailverse (signed)
  Claude and others over MCP          webhook · cron · Notion · by hand
                  │                               │
                  ▼                               │
         reverse proxy · TLS                      │
                  │                               │
┌─────────────────┼─ ERGANDO CORE (one container) ┼──────────────────┐
│                 ▼                               │                  │
│   ┌──────────────────────────┐                  │                  │
│   │ REST API · MCP server    │                  │                  │
│   │ web UI · remote CLI      │                  │                  │
│   └─────────────┬────────────┘                  │                  │
│                 │                               │                  │
│ ┌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┼╌╌╌╌╌ A RUNTIME PER TENANT ╌╌╌╌┼╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┐ │
│ ╎               ▼                               ▼                ╎ │
│ ╎ ┌──────────────────────────┐   ┌─────────────────────────────┐ ╎ │
│ ╎ │ REGISTRY                 │   │ SCHEDULER · TRIGGER PLUGINS │ ╎ │
│ ╎ │ agents with versions,    │   │ passes on the timer and on  │ ╎ │
│ ╎ │ sources, providers,      │   │ IDLE, mail and wake-ups     │ ╎ │
│ ╎ │ MCP servers, skills      │   └─────────────────────────────┘ ╎ │
│ ╎ └──────────────────────────┘                  ▼                ╎ │
│ ╎                                ┌─────────────────────────────┐ ╎ │
│ ╎ ┌──────────────────────────┐   │ INBOX · each item once      │ ╎ │
│ ╎ │ VAULT · write-only,      │   └─────────────────────────────┘ ╎ │
│ ╎ │ sealed per tenant        │                  ▼                ╎ │
│ ╎ └──────────────────────────┘   ┌─────────────────────────────┐ ╎ │
│ ╎                                │ ROUTER · a run per matching │ ╎ │
│ ╎ ┌──────────────────────────┐   │ trigger, within the group   │ ╎ │
│ ╎ │ MEMORY with versions     │   └─────────────────────────────┘ ╎ │
│ ╎ │ SKILL BUNDLES, also from │                  ▼                ╎ │
│ ╎ │ a Notion library         │   ┌─────────────────────────────┐ ╎ │
│ ╎ └──────────────────────────┘   │ WORKER POOL · leases and    │ ╎ │
│ ╎                                │ limits over all cores       │ ╎ │
│ ╎                                └─────────────────────────────┘ ╎ │
│ ╎                                               ▼                ╎ │
│ ╎ ┌──────────────────────────┐   ┌─────────────────────────────┐ ╎ │
│ ╎ │ HUMAN IN THE LOOP        ├◀─▶┤ RUNNER · fast path or the   ├─┼─┼─▶ MODEL PROVIDERS
│ ╎ │ approvals, questions,    │   │ agent loop; threads,        │ ╎ │   Anthropic, routers
│ ╎ │ escalations              │   │ batches, waits              │ ╎ │   Batches API
│ ╎ └──────────────────────────┘   └─────────────────────────────┘ ╎ │
│ ╎                                               ▼                ╎ │
│ ╎ ┌──────────────────────────┐   ┌─────────────────────────────┐ ╎ │
│ ╎ │ LIVE · AUDIT · COSTS     │   │ TOOL REGISTRY · policy      ├─┼─┼─▶ OUTPUTS
│ ╎ │ SSE from every core      │   │ mail storage notify memory  │ ╎ │   mail over SMTP
│ ╎ └──────────────────────────┘   │ notion sandbox schedule     │ ╎ │   Notion pages
│ ╎                                │ wait human agent.delegate   │ ╎ │   MCP servers
│ ╎                                │ mcp.<server>.<tool>         │ ╎ │   storage area
│ ╎                                └──────────────┬──────────────┘ ╎ │   signed webhooks
│ └╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┬╌╌╌╌ groups within a tenant ╌╌╌┼╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┘ │
│                 ▼                               │                  │
│   ┌──────────────────────────┐                  ▼                  │
│   │ MONGODB · replica set    │   ┌─────────────────────────────┐   │
│   │ built in, or a service   │ ┌─┤ RUNNER POOL · placement per │   │
│   │ of its own               │ │ │ agent, runners as data      │   │
│   │ one database for all     │ │ └─────────────────────────────┘   │
│   │ core processes,          │ │                                   │
│   │ separated by tenant      │ │ ┌─────────────────────────────┐   │
│   └──────────────────────────┘ │ │ EGRESS PROXY (allowlist)    ├───┼─▶ INTERNET
│                                │ │ only the run's hosts; vault │   │   only allowed hosts
│                                │ │ values replace placeholders │   │
│                                │ └─────────────────────────────┘   │
│                                │                ▲                  │
└────────────────────────────────┼────────────────┼──────────────────┘
                                 │ HTTP(S), token │ relay
                                 ▼                │
                    ┌─────────────────────────────┴──────────────┐
                    │ SANDBOX RUNNER · Sysbox                    │
                    │ next to the core, or on other hosts        │
                    │ runner API (token) · inner dockerd         │
                    │ a sandbox per agent, its own volume        │
                    └────────────────────────────────────────────┘
```

The interfaces, the runners, the egress proxy, the SMTP receiver and the database belong to the installation; each tenant has a runtime of its own over its part of the database, with its registry, vault (sealed with its own key), scheduler, worker pool and live stream ([RUNTIME.md](RUNTIME.md#tenants-in-a-process)). Groups divide a tenant further: the router starts only agents of the source's group, and a token can be limited to groups ([CONCEPTS.md](CONCEPTS.md#groups)).

When one core or one host is no longer enough, several core processes work on one MongoDB, and sandboxes run on runners on other hosts ([OPERATIONS.md](OPERATIONS.md#several-core-processes), [OPERATIONS.md](OPERATIONS.md#runners-on-other-hosts)):

```
                         reverse proxy · TLS · spreads the requests
                                              │
                    ┌─────────────────────────┼─────────────────────────┐
                    ▼                         ▼                         ▼
            ┌───────────────┐         ┌───────────────┐         ┌───────────────┐
            │ core 1        │         │ core 2        │         │ core N        │
            └───────┬───────┘         └───────┬───────┘         └───────┬───────┘
                    └─────────────────────────┼─────────────────────────┘
                                              ▼
              ┌───────────────────────────────────────────────────────────────┐
              │ MONGODB · replica set, a service of its own                   │
              │ cores: who is alive · leases: who collects a source           │
              │ run_slots: limits over all cores · live: one live stream      │
              └───────────────────────────────────────────────────────────────┘
    The cores share the files volume, the master key, API_TOKEN and RUNNER_TOKEN.

  ┌────────────────────┐  HTTPS + token, through its proxy    ┌──────────────────────────┐
  │ CORE               ├─────────────────────────────────────▶┤ RUNNER ON ANOTHER HOST   │
  │ runner pool        │                                      │ Sysbox · inner dockerd   │
  │ egress proxy       ├◀╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┤ sandboxes · relay        │
  └────────────────────┘ wss://<core's domain>/egress/tunnel  └──────────────────────────┘
```

The cores need no sticky sessions: who is alive, who collects which source, the limits and the live stream are in the database, and any core answers any request. The core calls a runner on another host over HTTPS with that runner's token; for the network allowlist, the runner's relay reaches the core's egress proxy through a WebSocket on the core's domain. The allowlist, and with it this tunnel, works with a single core process for now; sandboxes with the network `none` or `public` work with several.

## Terms

Agent, trigger, source, tool and run are five different things — if you are looking at the model for the first time, start with [CONCEPTS.md](CONCEPTS.md). In short: **the agent is the role** (instruction, model, tools, policy, budget), **the trigger is the task** (source, criteria, its task, optionally a fast path), **the source is the input** (mailbox, webhook) and **the run is what actually happened**. Agents and sources live as data in MongoDB (see [Registry](#registry-srcregistry)).

## Core idea

Ergando is the central execution core of an in-house AI workforce: **the core is code, the tasks are data.** It stays small and stable; new automation = a new agent or another trigger on an existing one, saved in the registry. Humans are involved only when there is uncertainty (`notify.escalate`).

## The trigger plugin layer

Every data source is a **trigger plugin** (`src/triggers/`) with the interface `TriggerSource { name, kind, description, collect(), dispose() }`. `collect()` returns normalized `IncomingItem`s:

```ts
interface IncomingItem {
  source: string;          // name of the source in the registry
  kind: string;            // "email" | "webhook" | "cron" | "notion" | "manual"
  id: string;              // stable, source-qualified → idempotency
  folder: string;          // logical location (mail: folder; webhook: hooks/<name>)
  payload: PayloadEnvelope; // from/to/subject/date/bodyText/seen/attachments
  meta: Record<string, string>; // extensions (Notion: pageId; webhook: headers …)
}
```

There are plugins for mailboxes (`imap`, `fake`), webhooks, schedules (`cron`, `src/triggers/cron.ts`, with `croner`; the position of each source is kept in the collection `cursors`) and manual runs (`manual`, `src/triggers/manual.ts`, queue `manual_items`), and for mail that comes in by itself (`smtp` over Ergando's own SMTP receiver, `mailverse` over Mailverse's Mail-to-API; `src/triggers/inbound.ts`: they collect nothing, their mails are in the inbox before the transport answers). A pass fetches only from the sources that its planned triggers name, and posts to a hook that no agent uses wait in the queue. Because fetching consumes a source (webhook posts and manual items are taken, a due time fires once, processed mails count as read), a pass for a single agent takes along every other agent that listens on the same sources; sources that only other agents use stay untouched. A manual item from `agents.run` carries the agent it is meant for and goes only to that agent. Paused agents and those over budget get their runs too: the router queues a run from the inbox for every switched-on agent with a matching trigger ([RUNTIME.md](RUNTIME.md)).

This makes matching, idempotency, fast path, agent rail, policy and audit **source-agnostic**. A new source (e.g. native Notion) is just another plugin — the core stays unchanged. The registry (`buildTriggerRegistry`) builds the sources and reports their state for the API (`sources.list`), the web UI and the remote CLI (`ergando sources`).

### Sources as data (registry)

**Sources are not wired in the .env but saved as documents in the registry** (collection `sources`), as many as you like. They are created through REST and MCP (`sources.create`), with the remote CLI (`ergando sources create --source @file.yaml`) and locally on the database with `node dist/cli.js import <file.yaml>`:

```yaml
name: eingang               # required, a-z0-9-, unique
kind: imap                  # imap | fake | webhook | cron | manual | smtp | mailverse
enabled: true               # default true
params:
  host: imap.example.de
  port: 993                 # default 993
  tls: true                 # default true
  tls_verify: true          # default true: check the server's certificate; false only for a server with a certificate of its own
  starttls: true            # default true: with tls: false, STARTTLS before login, otherwise no login; false = explicitly plain text
  user: eingang@example.de
  password: ${env:EINGANG_PASSWORD}   # secret REFERENCE from ENV — never plain text
  folders: [INBOX]          # default [INBOX]
  max_emails: 25            # default: global MAX_EMAILS_PER_RUN
  idle: true                # default true: wait for news with IMAP IDLE where the server offers it; false = poll interval only
```

The registry checks every source strictly when it is saved (required fields, unknown fields, types; a password in plain text is rejected). When building, `specFromSource` (`src/triggers/specs.ts`) resolves the `${env:VAR}` references from `process.env`. If a variable is missing, the source stays disabled with that message instead of failing silently; `sources` in the CLI and `/stats` show this.

**Hot reload:** The trigger registry (`src/triggers/index.ts`) reads the sources afresh from the registry on every pass and compares them by fingerprint (spec without secrets). New and changed sources are built (the old instance is shut down cleanly, an IMAP connection closed), unchanged ones are reused (no TLS reconnect per poll). So a changed source takes effect **without a restart**.

**No fallback to the .env:** Without sources in the registry, Ergando collects nothing. In fake mode, startup creates the demo source, `demo-inbox` (with `ERGANDO_DEMO_LANG=de` the German demo's `demo-postfach`), a mailbox simulated in the file system under `DATA_DIR/mailbox/<source>`.

**Mail routing:** With several mailboxes, `mail.forward`/`move`/ `markSeen` route to the adapter instance of the item's source (`ctx.mail`), resolved through the registry (`resolveMail(sourceName)`) — afresh for every action, so also after a hot reload in the middle of a run. Sources without a mailbox (webhook) get a placeholder whose actions fail with a clear message; there is no fallback to another mailbox. Mail that came in by itself (`smtp`, `mailverse`) gets an adapter of its own (`src/tools/mail-stored.ts`): it forwards the stored raw mail over the SMTP of `SMTP_HOST`, marks nothing as read (and says so) and does not move. **Item IDs** are built by one function (`src/core/ids.ts`): `<kind>:<source>:<sha256(key)>`, for example `email:imap-eingang:…` — the same mail in two mailboxes is two items. Run IDs are UUIDv7 and sort by time. SMTP stays global in ENV; the IMAP adapter is given the SMTP config so that `mail.forward` works from an IMAP mailbox (original as an RFC822 attachment). Sending goes through `src/tools/smtp-send.ts`: nodemailer assembles the message, and a separate `SMTPConnection` per mail hands it over only after the 354 reply and so knows whether an error means “not sent” or “unclear” (see [RUNTIME.md](RUNTIME.md), Effects); escalation mails take the same path.

The **webhook** writes every accepted item to the inbox before the 202 reply (with `Idempotency-Key`, a repeat as the same item), token from `WEBHOOK_TOKEN`. `POST /trigger/webhook/<name>` accepts only names for which an active source with `kind: webhook` exists; otherwise it answers 404. Every item carries the name of that source so that triggers can assign it with `source:`; the token comes from ENV.

**Triggers name their source** with `source: <name>`; `match.folder` optionally picks a folder (mailbox folder or `hooks/<name>`). `payload.meta` goes into the prompt as a marked additional data block.

## The trigger concept (matching)

A trigger belongs to the agent (`triggers[]`) and is **declarative**:

| Field | Meaning | Default |
|---|---|---|
| `id` | Name of the trigger, unique per agent | Required |
| `source` | Name of the source in the registry | Required |
| `match.folder` | Mailbox folder / logical source | All folders of the source |
| `match.from_contains` | At least one matches the sender | Optional |
| `match.subject_contains` | At least one matches the subject | Optional |
| `match.from_regex` | At least one regex matches the sender | Optional |
| `match.subject_regex` | At least one regex matches the subject | Optional |
| `match.has_attachment` | Attachment present (true) / missing (false) | Either |
| `match.unseen_only` | Only unread mails | `true` |
| `match.sender_auth` | `pass`: only mails whose sender passed DMARC; `any`: every mail (only `smtp` and `mailverse` check a sender) | `pass` on `smtp` and `mailverse`, else every mail |
| `task` | This trigger's task for the agent | Empty |
| `fast_path` | Deterministic action without a model | None |
| `tools`, `policy`, `model` | Only narrow, or override for this trigger | From the agent |
| `restricted` | Lock with a reason: no model, only the fast path | From the agent |
| `enabled` | `false` = trigger paused | `true` |

**Pre-filter:** The agent (LLM) starts only when the match applies — the regex fields are free pre-filters too. No match, no token.

No match → the item is ignored for this agent (no state entry). Per agent and item, only the first matching trigger runs, in the order of `triggers[]`. After that, the **idempotency gate** `(item ID, agent)` in MongoDB applies — restarts and repeated polls are therefore harmless, and two agents each process the same item once.

**Important:** The matching trigger is the *entry point*. Whether the fast path or the agent runs afterwards depends on whether the trigger has `fast_path:` — both can be chosen freely per trigger.

## Anatomy of an agent

```yaml
name: buchhaltung            # required, a-z0-9-
description: ...             # required
instruction: |               # persona and base task
  You work for accounting …
model:                       # optional: name, effort, max_tokens
  name: claude-opus-5-5
tools: [...]                 # allowlist; missing → no tools
policy:
  forward_recipients: [...]  # the only allowed forward targets
  allowed_paths: [...]       # allowed folders of the storage area; empty → write nothing
  max_turns: 8               # turns per run, then escalation
budget: { max_runs_per_day: 200, max_tokens_per_day: 2000000 }
enabled: true                # false = agent paused
triggers:
  - id: lieferscheine
    source: demo-postfach
    match: { subject_contains: [Lieferschein], has_attachment: true }
    task: |                  # this trigger's task
      …
    fast_path:               # optional: deterministic execution
      action: save_attachments
      params: { folder: lieferscheine }
```

The registry checks on saving (unknown fields at every level, types, name format, references to sources, the narrowing rule) and reports every error with path and reason instead of failing silently. A run's system prompt is built in a fixed order: the frame, then `# ROLLE` with the agent's instruction, then `# AUFTRAG` with the trigger's task, then, for each of the agent's skill bundles, `# SKILL` with the text of its `SKILL.md`. It contains nothing that changes from run to run, so that the prompt cache applies.

## LLM integration (LLM router)

The agent rail talks to its models through two lean adapters on official SDKs, both behind the same narrow interface (`src/model/types.ts`): the loop in the runner knows only “one turn in, one answer out”. `src/model/anthropic.ts` uses `@anthropic-ai/sdk` for the Anthropic Messages API (Anthropic directly, Requesty and any compatible router), `src/model/openai.ts` the official `openai` SDK for Chat Completions (OpenAI, OpenRouter, LiteLLM, Ollama, vLLM). Which adapter serves an agent, and with which key, is decided by the router (`src/model/router.ts`).

- **Providers as data:** Providers live in the registry (collection `providers`, see [CONCEPTS.md](CONCEPTS.md#sources-and-providers)) and are created like sources (`providers.create`, with the remote CLI `ergando providers create --provider @file.yaml`, locally `node dist/cli.js import <file.yaml>`); `ergando providers list` shows them with their state, `ergando providers test --name <provider> [--model <model>]` makes a small call with response time, tokens and cache, `ergando models list --provider <provider>` lists the models. The router builds one adapter per provider and renews it on a pass only if the provider or its key has changed. Without `provider` on the agent, the default provider applies, from `LLM_API_KEY` (alias `REQUESTY_API_KEY`) and `LLM_BASE_URL` (default `https://router.requesty.ai`, EU: `https://router.eu.requesty.ai`, direct: `https://api.anthropic.com`). The Anthropic adapter tells Requesty from Anthropic directly by the host name: with Requesty, model names without a prefix get `anthropic/` in front. In both cases the key goes as `Authorization: Bearer`.
- **Without a provider:** If an agent's provider cannot answer (unknown, key variable missing), the run escalates. If there is no provider at all, only demo mode (`MODE=fake`) falls back to the demo heuristic; on a real mailbox the run escalates instead of acting by rules.
- **Model and effort level:** `LLM_MODEL` is the default (`claude-opus-5-5`), which can be overridden per agent or trigger with `model:` (provider, name, `effort`, `thinking`, `display`, `max_tokens`). Models with adaptive thinking get `thinking: {type: "adaptive", display}` (default `summarized`) and `output_config.effort` from the agent or `LLM_EFFORT` (default `medium`). `thinking: off` goes out in the form the model knows: `{type: "disabled"}`, for Sonnet 5.5 `{type: "between_tools"}`, and not at all for models that think only on request. What a model can do is in `src/model/capabilities.ts`; if a provider's Models API reports more (Anthropic directly, not Requesty), its answer applies. With the OpenAI adapter, the effort level becomes `reasoning_effort`, but only for models whose levels the provider declares. The summary of the thinking appears in the run as the event `agent.thinking`. If a run's model cannot turn thinking off (for example after a change of `LLM_MODEL`), the turn fails before the request with a message instead of thinking silently.
- **Cost:** Every turn records the provider and the model that answered, and its cost from their price table (input, output, cache write, cache read); the run stores provider, model and the total (`provider`, `model`, `cost_usd`), and after a fallback all that answered, in order. If a needed price is missing or a provider reports no usage (`usage`), the cost stays unknown (`null`); such a turn does not count toward the budget tokens. Measured through Requesty (2026-12-08) with the demo agent `buchhaltung`: three runs for 0.066 USD together, the prefix of 2591 tokens written once and read in all later turns.
- **Fallback provider:** `fallback` names a provider of the same kind. It takes over a turn on connection errors, 408, 429 and 5xx after the SDK itself has retried, on an error event in the middle of the stream (`overloaded_error`, `api_error`, `rate_limit_error`, `timeout_error`) and on a stream that still breaks off after two new attempts; errors in the request (400, 401, 403, 404, 413, also as an error event) and refusals stay visible.
- **Streaming:** Every turn runs via `messages.stream()` and `finalMessage()`; `LLM_MAX_TOKENS` limits the output (default 64000). The SDK handles retries on 429 and 5xx before the stream begins; if a running stream breaks off (connection lost or end without `message_stop`), the turn is sent again at most twice; an error event in the stream is not.
- **Prompt caching:** Tools are sorted by name, and the system prompt contains nothing that changes. Two cache breakpoints: one at the end of the system prompt makes tools and system reusable across all runs of an agent, and one on the last block of the history lets every turn of a run read the turns before it from the cache (on a block that may carry one: not a thinking block, not an empty text; the run's own messages stay unchanged, only the request carries the mark). The second one is set explicitly instead of the automatic caching (a top-level `cache_control`): Requesty drops the top-level field, and Bedrock refuses it. Claude caches only where a request marks it, also behind an OpenAI-compatible router; the `openai` adapter therefore sets the same two breakpoints for models with “claude” in their name (`anthropic/claude-sonnet-5-5`, `bedrock/claude-haiku-5-5@eu-central-1`), as `cache_control` on text parts: on the system prompt and on the last message (the item, a tool result, a message to the run). OpenRouter, Requesty and LiteLLM pass them on to Claude; other models cache on their own and get none. `cache_control` under `models` of a provider switches this on or off for one model (an alias at LiteLLM that routes to Claude, a gateway that refuses the field). For each turn, the event `agent.turn` logs input, output, and cache tokens read and written; the `openai` adapter reads the written ones where a router reports them: OpenRouter as `prompt_tokens_details.cache_write_tokens`, Requesty as `prompt_tokens_details.caching_tokens`, LiteLLM as `cache_creation_input_tokens`. Measured through Requesty (2026-12-10, Haiku 5.5, a run of three turns with a prefix of about 2800 tokens): with the automatic caching, later turns read only the system prompt from the cache and sent 1542 tokens uncached every time; with the explicit breakpoint, the second turn read 3674 tokens and wrote 668, and the third read 4342 and sent 2 uncached; through the OpenAI-compatible endpoint (also `bedrock/…@eu-central-1`) the same: 3674 written, then 3674 read and 625 written, then 4299 read.
- **Refusal fallback:** With Anthropic directly and models that support it (Opus 5/5.5, Sonnet 5.5, Fable 5.1/5.2), the provider sends `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`): if the model refuses, a fallback model answers the same request; the turn then records the model that answered (a dated ID such as `…-20261201` without the date) and is charged at that model's price. If the switch comes in the middle of the output, the blocks before the last `fallback` block belong to the refused partial answer: their tool calls do not run, and their `thinking` and `tool_use` blocks do not go back into the history; text and the `fallback` block stay in place, as the API requires. Open: refused attempts from `usage.iterations` do not count toward the cost yet. Through Requesty this is not switched on.
- **Budget tokens:** Uncached input plus cache writes count in full; cache tokens read cost only a fraction and do not count.
- **Without a key in demo mode:** rule-based demo heuristic (`demoAgentRun`) — the whole flow can be tested offline; the demo agents are designed for this.

The history is only appended to, never rewritten: every answer of the model goes back into the next request exactly as it came — with the wire names of the tools (`mail__forward`) and with thinking blocks including their signature. Current models check this; only for dispatch is the wire name mapped back to the registry name (`mail.forward`). Tool results go back together as one `user` message with `type: "tool_result"`, errors with `is_error: true`.

How a turn ends is decided by the `stop_reason`: `tool_use` runs the tools, `end_turn` ends the run with “ok”. `refusal` (with a category) and `max_tokens` escalate — no tool from a truncated answer is run. An escalation ends the run at once; further tool calls of the same turn are logged as skipped. After `policy.max_turns` turns (default 8) without an end, the run escalates (“Turn-Limit”) instead of silently counting as done. If the policy sets `max_tokens`, the run also escalates as soon as its tokens reach that limit. `LLM_MAX_TOKENS` limits the output per call (default 64000, streamed).

## Run and states

A **run** = an (item, agent) pair that has passed matching and idempotency. It carries the label `agent/trigger`, the trigger and the version of the agent it ran with (`agent_version`):

- `ok` — action(s) carried out, audit events written
- `escalated` — a tool reported `need_human` (for example `notify.escalate`), the model refused, a limit applied, or the agent is locked (`restricted`) and has no fast path; entry in the HITL queue, escalation mail sent (if `ESCALATION_NOTIFY_TO` is set), the item stays unprocessed and waits for a human
- `error` — tool/API error; the item counts as processed (deliberately no retry loop), the reason is in the audit log; `runs.retry` creates a new attempt
- `skipped` — no match or already processed (no run)

**A run's log** is written by the runner alone. Tools only return a `ToolResult` and know neither the log nor the escalation queue (`ToolContext` has nothing for that). So every tool call appears exactly once in the log: with status, result as `detail` and the arguments as the model or the fast path passed them (`args`, cut from 8000 characters on). A rejected call (policy, unknown tool) likewise appears once, as an error. If a tool reports `need_human`, the runner creates the escalation (reason from `summary` or `error`) and ends the run. Tools that change something carry a class (`delivery`: `idempotent` or `at_most_once`, plus a lock per item and recipient for `mail.forward`); the runner executes them as effects so that a run can be resumed after a crash without sending anything twice ([RUNTIME.md](RUNTIME.md)). Fast path and agent rail write into the same log: if a fast path falls back to the agent rail, its error stays in the run. It may fall back only as long as it has done nothing yet; if a step fails after an action (for example marking as read after the forward), the run escalates, because the model would know nothing about the forward and might repeat it. The fast path calls the same tools through the tool registry as the agent rail; policy, allowlist and dry run therefore apply to it in the same way. It marks an item as read only if the item's source has a mailbox and the agent is allowed `mail.mark_seen`.

## Store (`StateStore`)

Everything that must outlive a process goes through one interface: `StateStore` in `src/core/store.ts` (idempotency, runs, log, escalations, webhook queue, statistics). It is asynchronous, because the store is MongoDB, and there every access is a network call. The rows carry the database's field names (snake_case) and go over the API as they are.

The implementation is `MongoStateStore` (`src/core/store-mongo.ts`, official driver, no ODM). It has the collections `processed` (unique by `item_id` and `skill`; the field holds the agent's name), `runs`, `events`, `escalations`, `webhook_items` and `counters`; the field names are the same as in the API. `counters` hands out consecutive numbers for escalations atomically. A run is written only through its events: `createRun`, `claimRun` (new epoch) and `appendEvent`, which writes an event and the run's new state in one transaction, only with the current epoch (otherwise `LeaseLost`) and only along the status model (otherwise `IllegalTransition`); the events are numbered per run without gaps (`seq`, unique with `run_id`), and data over 256 KB lives in GridFS (`event_data`). Types, status model, view and the rebuilding of a model request are in `src/core/run-log.ts`, the details in [RUNTIME.md](RUNTIME.md). An event's data is stored as JSON text in the event, not as a subdocument: it also comes from the model, and its keys (such as `$where`) must never become field names in the database. `init()` converts runs and events of older versions to the current form on opening. Every collected item lands first in the `inbox` (`src/core/inbox.ts`, GridFS `inbox_data` for larger ones), the router (`src/engine/router.ts`) turns it into queued runs, and a pool of workers works them off (`src/engine/dispatcher.ts`): several at once within the limits over all core processes and per agent, runs for the same item one after the other, each run with a lease (`lease_until`) that its worker extends by heartbeat, and with its place in the daily budget, which the claim reserves in `budget_days`; mailboxes keep their mark (UIDVALIDITY, last UID) in `cursors`, and what each source's last fetch brought is in `source_fetches` (`src/triggers/fetches.ts`). MongoDB always runs as a replica set (locally `npm run dev:mongo`, built into the container), because transactions and change streams need one. Startup opens the store (`init()`: connection and indexes) and aborts with a clear message if it cannot be reached after 10 s.

What every implementation must deliver is laid down by the contract test `src/testing/store-contract.ts`: orderings (runs and escalations newest first, the log per run in write order), defaults and truncations (detail at most 500 characters), arguments as an object, opening without cleanup, and the webhook fetch exactly once, even with two concurrent fetches. It runs in `store-mongo.test.ts`; if another store were added, it would run against that one too. With `makeTestStore()` (`src/testing/store.ts`), tests get a fresh, empty store in a database of their own on the test replica set and do not know which store is behind it.

A forgotten `await` on a store access would be a silent error. There are two safety nets against it: ESLint (`npm run lint`) reports promises without `await`, in conditions and in callbacks; the server checks every response for a promise before serializing it (`src/server/payload-guard.ts`) and then answers 500 with the path to the field instead of silently delivering `{}`.

### Registry (`src/registry/`)

Agents and sources are data in MongoDB, described in [CONCEPTS.md](CONCEPTS.md). `MongoRegistry` (`src/registry/store-mongo.ts`) uses the same connection as the `MongoStateStore` and has the collections `agents` (current state per agent), `agent_versions` (every state ever saved, unique by `name` and `version`) and `sources`. Every save checks the whole document, its references and the narrowing rule, and then writes the new version and the current state in one transaction; a save without a change in content creates no version. With `expectedVersion`, a save fails if someone else has saved in the meantime; of two concurrent saves of the same version, the unique index lets only one through. Archived agents lie in the trash; their versions remain. Every new version keeps who saved it (`by` with channel and token; the caller passes it with `SaveOptions.origin`, the catalog's operations pass their channel and their token, the demo seed passes `seed`), and an archived agent keeps who put it in the trash (`archived_by`); the versions of skill bundles likewise. `agents.restore` brings an agent back from there switched off, or saves an older version as a new one; it takes on/off, pause reason and lock from the current state, not from the old version, because they are state, not content; the same holds for every trigger the agent still has, and a trigger it no longer has comes back switched off. Saving again with `agents.update` also brings an agent back and writes exactly the document sent. A source cannot be deleted while a trigger uses it. `node dist/cli.js seed --demo` creates the demo data under `demo/`, and in fake mode the daemon does so on start too. The core reads only from the registry: on every pass `planJobs` (`src/engine/jobs.ts`) plans the active agents with their effective rights (`effectiveTrigger` in `src/registry/narrow.ts`) and leaves out paused ones and those over their daily budget; the trigger registry rebuilds changed sources.

### Command catalog (`src/api/`)

`src/api/operations.ts` describes every operation exactly once: name (`area.verb`), English description, zod schema of the input, HTTP method and path, effect (read, change, delete) and handler. From this, `src/server/rest.ts` makes routes under `/api` (input from path, query and JSON body, checked before the handler), `src/server/mcp.ts` the tools of an MCP server under `/mcp` (Streamable HTTP, stateless, official `@modelcontextprotocol/sdk`) and `src/api/openapi.ts` the description under `/api/openapi.json`. Errors have the form `{ error, code }`; the message follows `Accept-Language` (`src/i18n/`, English as the base, German complete). Deleting takes two calls; the `confirm_token` is an HMAC over operation, target and expiry time with a key that lives only in the process (`src/api/confirm.ts`). API tokens per client are stored in `api_tokens` (`src/core/tokens.ts`) only as a SHA-256 hash with prefix, last use and revocation. The dry run (`src/engine/dryrun.ts`) works through the newest items of the agent's sources from the inbox (it fetches nothing itself) and uses the same runner with `dryRun`: the changing tools check as always and only report what they would do, the tool registry also gives them a mailbox without effect, and a proxy in front of the store holds back all writes. What the catalog does not cover yet (live stream, audit log, the routes `/api/run` and `/api/reload`, the read-only trigger view) is in `src/server/routes-api.ts`.

### Sandboxes (`src/sandbox/`)

Every agent has a sandbox: a Docker container in which it runs scripts. The core knows only the interface `SandboxProvider` (`src/sandbox/types.ts`): create or start (`ensure`), commands (`exec` with separate streams, deadline, cancellation and output as it comes), list, read, write and collect files, place skill bundles, state, stop, delete. Which provider applies is decided by `ERGANDO_MODE` (`src/sandbox/index.ts`): `dev` uses the Docker of this machine (`DOCKER_HOST`, otherwise the sockets of Docker, OrbStack or Docker Desktop), `single` the inner `dockerd` of the one container, `split` the separate runner (see below). Without Docker there is no provider; the operations then say why.

The provider `local` is the `DockerEngine` (`src/sandbox/engine.ts`, on dockerode). Each sandbox ID has one container (`agent-<name>` for a per-agent sandbox without network, `agent-<name>--net` for the one with public network, `agent-<name>--egress` for the one with the network allowlist, `run-<run>` for one per run; an agent has a sandbox of its own per network, with its own home, and a sandbox that ran without network never gets one, so that nothing a run without network left there runs with network), marked with labels (`ergando.instance`, `ergando.sandbox`, `ergando.agent` and the settings); it runs as the user `agent` with `sleep infinity` under docker-init: without capabilities, without new privileges, with a read-only root file system, `/tmp` as tmpfs, limits for CPU, memory (without swap) and processes, without network or in a bridge network of its own with no traffic between sandboxes. `/home/agent` and `/skills` are volumes of their own: the files remain when the container stops or is recreated with new settings, and go only with `remove`. Every command runs through `ergando-run` (`docker/sandbox/`) as a process group of its own whose number is written to a file under `/tmp`; a deadline or a cancellation thus ends the whole group, and as soon as nothing runs in the sandbox anymore, its container restarts: this also ends whatever detached from the group with `setsid`, and frees a full process table in which not even the kill could start. Ergando's own commands in the sandbox (the kill, reading the cgroup, `find`, `tar`, placing the bundles as root) call their programs by absolute path under a PATH made of the system folders; the image's PATH begins with the agent's `~/.local/bin`, and whatever is placed there runs only in the agent's own commands. Limits have lower bounds (at least 0.05 CPUs, 32 MB, 16 processes; 0 would mean unlimited for Docker). Below `SANDBOX_DISK_FLOOR` of free space on the sandboxes' disk (default 10 %, measured at `SANDBOX_DATA_ROOT`, in the runner and in mode `single` at `/var/lib/docker`), no command starts, and a running one ends with the reason `disk`. The cgroup's `oom_kill` counter shows that the kernel ended a command at the memory limit. The engine reads and writes files in the container as `agent` (tar over stdin and stdout); it writes only the skill bundles under `/skills` as root, read-only for the agent; a file access counts as use like a command, and the idle stop waits for it. When collecting, whatever cannot be read, disappears, grows or does not fit within the limits is skipped and named, instead of losing everything; names that are not UTF-8 come as Latin-1. The engine builds the image itself from `docker/sandbox/`, tagged with a hash of the folder (`ergando-sandbox:<hash>`); a change there yields a new image, and a sandbox with a different image or different settings is recreated as soon as no command runs in it anymore. A sandbox without a command stops after its idle time (`idle_stop`, default 10 minutes); the next command starts it again.

The provider `runner` (`src/sandbox/remote.ts`) speaks the same interface over HTTP with the runner (`src/runner/server.ts`): a separate process (`node dist/main.js runner`) next to the core that offers the `DockerEngine` on its inner `dockerd` under Sysbox. Commands run as an NDJSON stream (output, then the result), a cancellation goes to the command as a request of its own, files and bundles go back and forth as tar; errors come back as the same errors (`SandboxNotFound`, `SandboxRefusal`, `SandboxUnavailable`). The runner checks only its token (`RUNNER_TOKEN`, in constant time) and knows neither the database nor Ergando's secrets; the core computes a sandbox's limits. A runner may also stand on another host behind that host's reverse proxy, so its API holds up on the internet: without the token, `/health` says only `{"status":"ok"}` (for the Docker health check), with it also the version and the engine's health; `GET /v1/load` reports its sandboxes, the commands running and the machine's processors, load, memory and disk; an address with 20 wrong tokens within a minute gets 429 before anything is compared, also for the right one (`RUNNER_TRUST_PROXY` says whose `X-Forwarded-For` counts, with the syntax of `ERGANDO_TRUST_PROXY`); a JSON body is at most 8 MiB (files as tar up to 160 MB), at most 128 commands run at once, and a command's output goes over the stream up to 2 MiB while it runs (the core keeps 1 MiB of it in the run's log; the result still carries the end of each stream). `node dist/main.js all` is the core with the inner `dockerd` of the same container (`ERGANDO_MODE=single`).

**Runners as data** (`src/sandbox/runners.ts`, `src/sandbox/pool.ts`, the operations in `src/api/runners-ops.ts`): the sandboxes may run on several runners. The runner of `RUNNER_URL` (or the Docker of this machine) is the implicit runner `default`, so an installation without further runners runs all its sandboxes there; further runners are documents of the collection `runners`, like model providers: a name, the https address, the token as a reference (`${vault:…}` or `${env:…}`, never a value), `enabled`, the attributes `node`, `location` and `labels`, `max_sandboxes` and `priority`; only the start token or a token with full rights writes them, and the assistant never does. The `RunnerPool` is the one `SandboxProvider` the core uses: it reads the collection at the start, after every change of a runner or the vault and every 20 s, opens each token and reaches each runner through a `RemoteProvider` of its own, and looks at each one's health and load (`GET /v1/load`) at most every 20 s. Where a sandbox lives is in the collection `sandbox_placements` (the sandbox ID as `_id`, the runner, agent, scope and since when), stored before the sandbox is made, and every call for it goes there. A new sandbox goes to a runner the agent's placement allows: `sandbox.runners` (by name; one name is a fixed runner) and `sandbox.requires` (`node`, `location`, `labels`, and `arch` as the runner reports it); a trigger may only narrow them (`triggers[].sandbox`, as for every policy field). Of the runners switched on, reachable, below their `max_sandboxes` (the more of the sandboxes the runner reports and those placed on it) and offering the sandbox's network (the allowlist only where the runner reaches the egress proxy, `egress.state` not `off`; the public network where it does not say `public: false`), the strategy chooses: `least_loaded` (the default; `ERGANDO_RUNNER_STRATEGY`, per agent `sandbox.strategy`) the lowest pressure, which is the highest of load per processor, memory and disk in use, and sandboxes against the most; `first_fit` the first in the agent's order whose pressure is below 0.9, the next when it is full; `round_robin` each in turn (counted per process). Ready runners come first with every strategy. An agent's sandbox (scope `agent`) stays where it was made, its home is there: while its runner is unreachable the tools say so; after five minutes, or at once when its runner was deleted or the agent no longer allows it, the sandbox is stranded: the tool answers with `need_human`, the run escalates, `sandboxes.list` names it under `stranded`, and a human decides with `sandboxes.reset` (two steps), which removes it where its runner answers and forgets the placement in any case, so the next run makes it anew where the strategy says, without the files of its home. A run's sandbox (scope `run`) whose runner fails begins anew on another one, as after a crash. A runner switched off takes no new sandboxes and keeps serving those it has. A sandbox made before there were placements has none: the pool finds it on the implicit runner and places it there. The runner sends a command's response headers at once, so the core knows the runner took the command: a connection that breaks after that is `SandboxLost`, and a command with a network is then uncertain (`uncertain`, never repeated) and escalates, while one without a network is an error the model reads. A command goes over a connection of its own and counts as possibly taken once its request went out whole, so a break before the headers came is `SandboxLost` too, and only one that never got there says the runner is not reachable. A runner that goes silent ends a command on the core's side after its own time and five minutes (a cancel goes to the runner), a cancelled one after 30 s without the runner's answer, both `SandboxLost`. A runner on another host is not the core's equal: the core reads at most 16 MiB of an answer (its health and load 256 KiB; a file and the files of a run as large as asked, the look at a memory 64 MiB), and a command's stream line by line, at most 4 MiB a line and 32 MiB in all. The egress tunnel takes the key of every runner of the pool (each derived from its own token), and only those.

What a run does with its sandbox is in [RUNTIME.md](RUNTIME.md) (The sandbox in a run): the tools `sandbox.*` (`src/tools/sandbox.ts`) open it through `RunSandbox` (`src/sandbox/run.ts`), the runner writes a command's output as events into the log, and before a run ends, the files from its folder `output` become artifacts: in GridFS (bucket `artifacts`, `src/core/artifacts.ts`), through `runs.artifacts`, a download under `/api/runs/<run>/artifacts/file` and as MCP resources (`ergando://runs/<run>/artifacts/<path>`, `src/core/artifact-links.ts`). A watcher can check inside the sandbox (`src/sandbox/watch.ts`).

### Egress proxy and relay (`src/egress/`)

A sandbox has one of three networks, each its own Docker network of the instance, with no traffic between sandboxes (`enable_icc=false`):

| Network | Docker network (bridge) | Reaches |
|---|---|---|
| `none` | none | nothing |
| `public` | `<instance>-sandbox-public` (`<instance>-pub0`) | the internet, no internal address (iptables of the entrypoint in `runner` and `all`) |
| `allowlist` | `<instance>-sandbox-egress` (`<instance>-egr0`) | only the egress proxy of the core, which lets through the run's `allow_hosts` |

The **egress proxy** (`proxy.ts`) is a forward proxy in the core process with a listener of its own (`ERGANDO_EGRESS_PORT`, default 8790). It knows runs by their token (`run.ts`: a lease per run while it works with its sandbox, the variables of its commands), asks the run for its hosts and entries at every connection and every request in it (the run answers from its rights at most a second old, brought up to date from the agent and trigger as they are now, also during a command), resolves names itself and connects only to public addresses, opens TLS only where a value of an `environment_variable` entry could go in (leaf certificates from the egress CA, `ca.ts`) and otherwise tunnels, swaps values for placeholders and back (`swap.ts`), and hands every access to the run's journal (`journal.ts`), which the runner writes as events `sandbox.egress` ([RUNTIME.md](RUNTIME.md), The egress proxy). Values come from the vault (`VaultStore.openEnvValues`), only for the entries of the run that asks, only at the moment they go in. `service.ts` holds proxy and CA together and says in `/health` what holds (`sandbox.egress`: `enforced`, `cooperative` or `off` with the reason, and `mitm`).

**How the traffic gets there.** In `runner` (split) and `all` (single) the network `<instance>-sandbox-egress` is `Internal`: Docker gives it no route out and answers no name from outside in it. On its gateway the engine starts the **relay** (`relay.ts`, port 3128): a TCP relay without any secret that passes bytes on to the proxy (at most 64 connections per sandbox, `SANDBOX_EGRESS_PER_SANDBOX`, of 512 in all), in the runner to `SANDBOX_EGRESS_UPSTREAM` (`core:8790` in `compose.split.yaml`), in `all` to the core's listener in the same container (`127.0.0.1:8790`). The entrypoint fences the bridge in by its name: from it, only the relay's port on the gateway is accepted (`INPUT`), nothing is forwarded (`DOCKER-USER`), the same for IPv6; the runner's API (8788) and the core (8787) stay out of reach. If the rules cannot be set, the runner offers no `allowlist` (`SANDBOX_EGRESS_NETWORK=off`) and says why. So in these modes a program that ignores `HTTPS_PROXY` reaches nothing, not even a name server: the allowlist is **enforced**. Checked with the target `runner` under Docker 29 (`docker.io` of Ubuntu 24.04): an internal network keeps its gateway reachable for the relay, and outside names do not resolve.

**Across hosts** the relay of a runner on another host reaches the proxy through the **egress tunnel** (`tunnel.ts`, `ws.ts`): the reverse proxy in front of the core (Traefik) carries no `CONNECT`, but it carries WebSocket, so with `SANDBOX_EGRESS_UPSTREAM=wss://<core's domain>/egress/tunnel` every connection of a sandbox becomes one WebSocket on the core's HTTPS domain. TLS ends at the reverse proxy as for every request; the core takes the tunnel on its HTTP port beside `/api` (the server's `upgrade` event, every other path gets 404), checks the key and passes the bytes to its own proxy listener on loopback, nowhere else. The key is derived from the runner's token (`HMAC-SHA256(RUNNER_TOKEN, "ergando egress tunnel v1")`), so a key that gets out opens no runner API; the core knows every runner's token and compares all keys in constant time, wrong ones count in the table of wrong tokens of `/api` (20 a minute per address, `ERGANDO_TRUST_PROXY` says whose address). At most 512 tunnels per runner and 2048 in all, one without traffic ends after 120 s; a handshake holds its place from the moment its key is taken, so handshakes at the same moment count each other, and a tunnel ends when its runner is deleted or gets a new token (the core holds the open tunnels against the runners' keys every 5 s). A peer that pings without reading gets the pong of its last ping once it reads again, not one per ping held in memory. Binary messages carry the bytes, a text message `end` ends one direction (TCP's half-close), the close frame both; a frame carries at most 1 MiB. Nothing changes behind the tunnel: the proxy asks every connection for a run's token, keeps its limits and puts values in only where it opens TLS itself, and what comes back carries placeholders, so no value ever reaches the runner. The runner probes the tunnel at its start and every 30 s (`X-Ergando-Probe`: the core opens it, reaches its proxy and closes it again); while a probe does not get through, its health says `egress.state: off` with why (key not taken, not reachable, no proxy in the core), and it takes no sandbox with the network allowlist.

In mode **`dev`** the network is an ordinary bridge, and the sandbox reaches the proxy on the machine at `host.docker.internal`. Nothing stops a program that goes past the proxy: the allowlist is only **cooperative** there, and the daemon says so once in its log and in `/health`.

The **egress CA** (ECDSA P-256, `@peculiar/x509` with WebCrypto) is made once and kept in MongoDB (`egress_ca`), its key sealed with `ERGANDO_MASTER_KEY`; the sandbox gets only the certificate, as part of the spec (`egress_ca`), which the engine places under `/skills/.ergando`, beside a bundle with the system's CAs.

### Vault (`src/core/vault.ts`)

Credentials live in the vault ([SECRETS.md](SECRETS.md)): `VaultStore` has the collections `vaults` (named folders) and `credentials` (one entry per `<vault>/<name>` with kind, who set it and when, and the value, sealed with AES-256-GCM under `ERGANDO_MASTER_KEY` through `SecretBox` from `src/core/secret-box.ts`, bound to the entry). A value is opened only in `resolveSecretRefs` (`src/triggers/specs.ts`), when the trigger registry builds a source or the model router builds a provider, and, for entries of the kind `environment_variable`, in the egress proxy (`openEnvValues`); the fingerprint in every build plan is an HMAC over the value, so a new value rebuilds the source without the value being written anywhere. The operations `vaults.*` and `credentials.*` accept values and never give one out; after every set and every archive they rebuild sources and providers.

### Memory (`src/core/memory.ts`)

`MemoryStore` holds the stores of the memory ([CONCEPTS.md](CONCEPTS.md)): the collections `memory_stores` (name, description), `memory_files` (the current state per `<store>/<path>` with version, SHA-256, size, content and origin; a deleted file keeps its count) and `memory_versions` (every version with content and origin). A write is one transaction over file and version, with the check whether the named version is still the current one, and the store's limits. The binding `memory` on the agent goes through narrowing like the other rights (`EffectivePolicy.memory`, `Rights.memory`, in the snapshot `policy.memory`) down to the `ToolContext`, where the tools `memory.*` (`src/tools/memory.ts`) check it; the runner fetches the descriptions of the bound stores when building the system prompt of a new run. `src/sandbox/memory-mirror.ts` mirrors the stores into the sandbox: every sandbox has the volume `/memory` for this. The provider has three methods for it: `surveyMemory` (one look by the agent at `/memory`, listed completely and with checksums, on request also root's check of the read stores), `stageMemory(id, store, op)` with the steps `lay-read` (Docker unpacks the store under a random name into root's `/memory`, root checks it and swaps it in), `lay-write` (an empty folder of the agent), `update` (the agent changes only single paths in its store, each only while it still holds what the look saw), `manifest` and `remove`, and `collectFiles` with a list that fetches only changed files; through the runner as `POST /v1/sandboxes/:id/memory` and `POST /v1/sandboxes/:id/memory/:name` (core and runner must be rolled out together). For this, `MemoryStore.index()` returns path, version and checksum without content, and `contents(paths)` only what must be placed; the store's document counts a store's files and bytes in the same transaction, and every file is also looked up through its store. The checkpoint writes back through `MemoryStore` and keeps conflicts in `memory_conflicts`, with a reason (`cause`).

### Several core processes (`src/core/cluster.ts`)

Several core processes may work on one database. `Cluster` keeps the registry of the processes alive (collection `cores`, a beat every 10 s, gone after 45 s without one) and leases with an owner, heartbeat and takeover after expiry (collection `leases`, 60 s); a source is collected on the timer and watched with IDLE only by the process that holds its lease. Everything else is coordinated in the store, by unique keys, atomic claims and transactions: limits of the pool over all processes in the claim (`run_slots`), outbox and webhook deliveries taken atomically, watchers and batches claimed by moving their due time, effects of ended runs settled once, the tokens of two-step deletes with a shared key (`confirm_tokens`), and the global live stream through the capped collection `live` (`src/server/live-feed.ts`, numbers from `counters` under `live`). Details in [RUNTIME.md](RUNTIME.md#several-core-processes), operation in [OPERATIONS.md](OPERATIONS.md#several-core-processes).

## Extension points

- **New trigger sources:** a plugin in `src/triggers/` (interface above). The loop knows only `collectAll()` — webhook, schedules and Notion are add-on plugins, not a rebuild of the core.
- **New action types:** register a small function in `src/tools/…` (schema + handler). The handler only returns a `ToolResult` (`summary` becomes the log text, `need_human` an escalation); it does not have to log anything. From then on it can be assigned to any agent with `tools:`.
- **MCP:** The agent level is where external MCP servers attach (an agent gets their tools as `mcp.<server>.<tool>`, its triggers only narrow them; see [CONCEPTS.md](CONCEPTS.md#external-mcp-servers)). The registry keeps tools in the same schema that Anthropic tool use and MCP use. Ergando's own MCP server exposes the command catalog under `/mcp` ([MCP.md](MCP.md)); Notion has a tool module of its own, `notion.*`, on Notion's REST API — Notion source or webhook trigger → agent → `notion.*` tool writes back to pages/databases.
- **Live operation:** Passes go through a scheduler (one pass at a time) and runs through a worker pool (several at once), runs are an entity of their own with a lifecycle, and an event bus feeds the SSE streams for web UI and CLI; two change streams (on `events` and `runs`) carry into the bus whatever any process has written — see [RUNTIME.md](RUNTIME.md).
- **New operations:** describe them once in the command catalog (`src/api/operations.ts`) — name, zod schema, effect, handler. REST route, MCP tool and OpenAPI follow from that; `npm run docs:api` rewrites the table in [API.md](API.md).
- **Web UI / remote CLI / API / MCP:** The [API](API.md) is the data foundation; the [web UI](UI.md) (GlassKit Elements + Hybrids) and the [remote CLI](REMOTE-CLI.md) build on it, and Claude Code and other agents dock on through [MCP](MCP.md).

## Further documents

- **Concepts:** [CONCEPTS.md](CONCEPTS.md) — agent, trigger, skill bundle, source, provider, run and the narrowing rule
- **API:** [API.md](API.md) — Fastify routes, auth, inject tests
- **Runtime:** [RUNTIME.md](RUNTIME.md) — scheduler, run lifecycle, event bus, change streams, SSE
- **Remote CLI:** [REMOTE-CLI.md](REMOTE-CLI.md) — login, every operation of the catalog, `--json`, confirmations, German and English, menu, live; the local CLI
- **Web UI:** [UI.md](UI.md) — views, GlassKit/Hybrids mapping, build
- **Secrets:** [SECRETS.md](SECRETS.md) — references, vault, master key, keys for scripts in the sandbox
- **Operations:** [OPERATIONS.md](OPERATIONS.md) — daemon, hot reload, live test, troubleshooting
- **MCP:** [MCP.md](MCP.md) — Ergando as an MCP server for Claude Code and other agents, the handbook as resources
- **Handbook:** [handbook/en/getting-started.md](handbook/en/getting-started.md) — how to use Ergando, chapter by chapter, in English and German; also over MCP (`handbook.search`)

## Operations

See [OPERATIONS.md](OPERATIONS.md).
