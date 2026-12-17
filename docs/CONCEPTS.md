**🇬🇧 English** · [🇩🇪 Deutsch](CONCEPTS.de.md)

# Concepts — agent, trigger, skill bundle, source, provider, run

This page answers the question you get stuck on first when you start using Ergando: **what actually is what?** It describes the registry model, in which agents are data, created through REST, MCP and the web UI. The big picture is in [ARCHITECTURE.md](ARCHITECTURE.md), execution at runtime in [RUNTIME.md](RUNTIME.md).

Model and validation live under `src/registry/`. Agents and sources are stored with versions in MongoDB. The core works only with these: on every pass it plans the runs from the agents' triggers and builds the sources from the registry. The model providers live there too, and every agent picks its own. Everything can be operated through REST and MCP from one command catalog ([API.md](API.md), [MCP.md](MCP.md)), including dry run and skill bundles.

The demo data lies as a seed under `demo/`, in English and German (`demo/en/`, `demo/de/`); `node dist/cli.js seed --demo` creates it (`--lang de` the German one), and in fake mode the daemon does so on start too, in the language of `ERGANDO_DEMO_LANG` ([CONFIGURATION.md](CONFIGURATION.md)). Your own agents and sources go into the registry through REST or MCP (`agents.create`, `sources.create`), with the remote CLI for example as `ergando agents create --agent @file.yaml` ([REMOTE-CLI.md](REMOTE-CLI.md)), and locally on the database also with `node dist/cli.js import <file.yaml>`.

## The terms in one sentence

| Term | Answers |
|---|---|
| **Source** | Where does the data come from? A connection with access, such as a mailbox or a webhook. |
| **Agent** | Who works with what? Instruction, tools, policy, model and budget — a role or a single assignment. |
| **Trigger** | When and what? Belongs to the agent, looks at a source, filters with `match` and carries the task (`task`) or a fast path. |
| **Skill bundle** | Which knowledge and which scripts? A folder in the open Agent Skills format: `SKILL.md`, plus `scripts/`, `assets/`, `references/`. |
| **Skills library** | Where do bundles come from, and which may run? A connected collection, a Notion database with one entry per skill, that Ergando synchronises with version and release. |
| **Provider** | Through which vendor does the model run? Anthropic Messages API or OpenAI-compatible. |
| **Memory** | What does an agent know across its runs? Stores with files that it reads or writes, every version with its origin. |
| **Vault** | Where do the credentials live? Named entries, sealed under the master key, that sources and providers refer to ([SECRETS.md](SECRETS.md)), or that an agent binds for its scripts (`vaults`). |
| **Tool** | What can the system do at all? The hands, in the code under `src/tools/`; the pinned tools of an external MCP server join them as `mcp.<server>.<tool>`. |
| **Run** | What actually happened? One item, one agent, one trigger — with events, cost and result. |
| **Assistant** | Who helps in the web UI? A conversation with a model that operates Ergando through the same operations as REST and MCP, with the person's token and never more than the rights of a standard client token, even for the start token; deletes, starting runs and decisions it only proposes, and the person runs them with a click ([MCP.md](MCP.md#the-assistant)). |
| **Tenant** | Whose is it? A company on a shared installation: everything above belongs to exactly one tenant, and a token sees its own tenant alone (see Tenants). |
| **Group** | Which part of the company? A team or department inside a tenant: agents, sources, external MCP servers, vaults and memory stores belong to one group each, an agent uses only what lies in its own group, and a token limited to groups sees only theirs (see Groups). |

The shortest rule of thumb: **the agent brings the means, the trigger says when and what.** An agent as a role has many triggers with a shared model, shared tools, a shared policy and a shared budget; an agent as a single assignment has exactly one.

## Anatomy of an agent

```yaml
name: buchhaltung                    # required: a-z, 0-9, single hyphens, at most 64 characters
description: Document processing     # required
instruction: |                       # persona and base task; comes right after the harness frame
  You work for accounting. When in doubt, you escalate.
tools:                               # upper bound for all triggers and skill bundles
  - storage.save_attachments
  - mail.forward
  - notify.escalate
  - sandbox.exec                     # commands in the agent's sandbox; also sandbox.files, sandbox.upload, sandbox.download
  - mcp.wiki.suchen                  # a pinned tool of the external MCP server "wiki" (mcp.<server>.<tool>)
  - agent.delegate                   # hand a subtask to a thread of the run (see Delegation)
model:                               # optional; without it the default model applies
  provider: requesty                 # name of a provider; without it: the default provider from the ENV
  name: claude-opus-5-5
  effort: medium                     # low | medium | high | xhigh | max
  thinking: adaptive                 # adaptive | off (saving checks whether the model can do this)
  display: summarized                # summarized | omitted
  max_tokens: 64000                  # output limit per model call
policy:
  forward_recipients: [buchhaltung@example.de]
  allowed_paths: [rechnungen, lieferscheine]   # relative to the storage area, never ".."
  max_turns: 8                       # model turns per run (default 8)
  max_tokens: 200000                 # tokens per run, input and output together
  network: none                      # the sandbox's network: none | allowlist | public; only the start token or a token with full rights sets allowlist or public
  allow_hosts: [api.notion.com]      # with allowlist: the hosts the sandbox reaches through the egress proxy, up to 50, also *.example.com
  max_parallel: 1                    # concurrent runs of this agent (global ERGANDO_MAX_PARALLEL)
  approval: [mail.forward]           # tools that wait for an approval before every call (a trigger can add some; never human.ask)
  approvers: [chefin@example.de]     # then get a mail with “Approve” and “Deny” (empty: ESCALATION_NOTIFY_TO), and the questions of human.ask
  max_schedules: 5                   # self-scheduled runs (schedule.create): open schedules of the agent (default 5)
  min_schedule_interval: 15m         # the shortest time between two occurrences of one (default 15m)
  max_schedule_age: 30d              # a schedule ends this long after it was made at the latest (default 30d)
  notion_targets: [item, aufgaben]   # where the notion.* tools act: item = the item's page, a Notion source's name = every page of its database (default [item])
  delegate_to: [pruefer]             # saved agents whose role a thread of the run may borrow (agent.delegate with agent)
  max_threads: 3                     # threads of a run at once (1 to 8, default 3)
  max_delegations: 10                # threads of a run in all (1 to 50, default 10)
skills: [protokoll]                  # skill bundles by name
vaults: [notion]                     # vaults whose environment_variable entries the sandbox gets as placeholders (at most 10; only the start token or a token with full rights)
memory:                              # memory stores: read or write; their description is in the system prompt
  - { store: lieferanten, access: read }
  - { store: notizen, access: write }
triggers:
  - id: rechnungen                   # unique within the agent; runs remember which one fired
    source: eingang                  # name of a source
    match: { from_contains: ["@papeterie-mueller.example"] }
    task: File invoices and forward them to accounting.
  - id: lieferscheine
    source: eingang
    match: { subject_contains: [lieferschein], has_attachment: true }
    fast_path: { action: save_attachments, params: { folder: lieferscheine } }
sandbox: { cpus: 1, memory: 1g, idle_stop: 10m, scope: agent }   # cpus from 0.1, memory from 64m, idle_stop 0 never stops; image only for an image of your own that the sandbox's Docker already has
#  runners: [node2]                  # only these runners (one is a fixed runner); nothing set is any runner
#  requires: { location: home, labels: [gpu] }   # only runners with these attributes (node, location, arch, labels)
#  strategy: first_fit               # least_loaded (default ERGANDO_RUNNER_STRATEGY), first_fit or round_robin
budget: { max_runs_per_day: 200, max_tokens_per_day: 2000000 }
enabled: true
paused_reason: SMTP access expired   # optional: paused WITH a reason
restricted: { reason: AI ban in the contract }   # optional, see lock flag
```

**Paused instead of just “off”:** An agent is rarely simply switched off — it is switched off for a reason. `paused_reason` appears in the CLI and the web UI right next to the name, so that nobody has to guess why nothing has happened since yesterday.

**Budget:** The LLM router bills per token, and a run in a loop can silently burn money. When an agent reaches its daily limit, **its** triggers no longer start; the rest of the system keeps working.

**Self-scheduled runs:** With the tools `schedule.create`, `schedule.list` and `schedule.cancel` an agent sets itself a schedule during a run — every weekday at 9:00, once the day after tomorrow at 14:00 — with a task for its occurrences; the schedule outlives the run and a restart. An occurrence goes into the run that made the schedule while that is open, otherwise it starts a run of that run's trigger, with the rights the agent and the trigger have then; the runs count towards the daily budget. Three limits in the policy keep it small: `max_schedules`, `min_schedule_interval` and `max_schedule_age`; a trigger may only lower them, and without the tool in a run's tools there is no schedule. Humans see and end the schedules under the agent's triggers (“Self-scheduled”) and with `schedules.list`, `schedules.get` and `schedules.cancel`; how they fire is in [RUNTIME.md](RUNTIME.md).

## Anatomy of a trigger

| Field | Meaning |
|---|---|
| `id` | Unique within the agent, stable across versions. |
| `description` | Optional: what the trigger is for, for the web UI and the overview. |
| `source` | The source whose items the trigger looks at. Several sources mean several triggers. |
| `match` | Filter on the item's envelope: `folder`, `from_contains`, `subject_contains`, `from_regex`, `subject_regex`, `has_attachment`, `unseen_only`, `sender_auth` (`pass` or `any`, see below). All criteria given must apply; an empty `match` takes every item of the source — on sources of kind `smtp` and `mailverse` only those whose sender passed DMARC. `from_contains` and `subject_contains` look for text, case ignored; a text in `from_contains` with a domain after the `@` (`@bank.example`, `invoice@bank.example`) must end the address, so its domain counts whole: `@bank.example` does not take `x@bank.example.evil.example`, whose DMARC passes for the attacker's domain. |
| `task` | The task for this trigger; in the prompt after the agent's `instruction`. |
| `fast_path` | An action without a model: `forward` (`to`, `comment`, `then_mark_seen`), `save_attachments` (`folder`), `mark_seen`, `move` (`folder`). |
| `model` | Overrides single model values of the agent, for example only `effort`. |
| `batch` | `true` takes the trigger's runs without hurry (“No hurry” in the trigger editor): each model turn goes as a request into a batch of Anthropic's Batches API, at half the price, the answer mostly within an hour and at the latest after 24 hours; tool calls run at once. Only where the trigger's model runs on a provider with batches (see below), never with `fast_path`; a dry run and a thread never batch. See RUNTIME, “Runs without hurry (batches)”. |
| `tools`, `policy` | Narrow the agent's equipment — never widen it. |
| `sandbox` | `runners` and `requires` narrow where the trigger's runs place a new sandbox (a subset of the agent's runners, more attributes, never other ones); an agent's sandbox stays on the runner it was made on. |
| `restricted` | Sets the lock flag for this trigger. |
| `delivery` | `new_run` (default) gives every item a run of its own; `join_running` puts an item whose conversation has an open run of the agent on the model rail into that run (mail: In-Reply-To and References; webhook: the value under `delivery_key`; Notion: the page), and only if there is no open run does a new one begin. See RUNTIME, “Messages into running runs”. |
| `delivery_key` | For webhook sources with `join_running`: the path in the posted JSON whose value names the conversation, for example `order.id`. |
| `overlap` | `queue` (default) queues another run for a new item; `skip` leaves the item for this agent as long as a run of this trigger has not ended (for example for a schedule). |
| `enabled` | Switches off only this trigger. |

## The narrowing rule

Whatever hangs on the agent — triggers, skill bundles and the threads a run delegates to — may never do more than the agent. If it asks for more, that is an **error**: the agent is not saved with this trigger, and the error names the problem with its path. Nothing is ever trimmed silently, because otherwise someone could tighten the agent's policy and believe for weeks that a trigger still works as before.

| Field | Rule for the trigger |
|---|---|
| `tools` | Subset of the agent's tools |
| `policy.forward_recipients` | Subset of the agent's recipients |
| `policy.allowed_paths` | Every path lies in one of the agent's folders or below it (`rechnungen/2026` yes, `rechnungen-alt` no) |
| `policy.max_turns` | At most the agent's value; if the agent has none, at most 8 |
| `policy.max_tokens` | At most the agent's value; if the agent has none, the trigger may set one |
| `policy.network` | Never more than the agent (`none` < `allowlist` < `public`; without a value, `none` applies) |
| `policy.allow_hosts` | Every host covered by the agent's hosts (`*.example.com` covers `api.example.com`, not `example.com`); with an agent with `public`, a trigger with `allowlist` narrows to its own hosts |
| `policy.max_wait` | At most the agent's value, if the agent has none at most 7d: how long a run may sleep on a wait tool or wait for the answer to a question of `human.ask` |
| `policy.watch_hosts` | Subset of the agent's hosts: which hosts a watcher (`wait.until`) may check over https |
| `policy.min_check_interval` | At least the agent's value, if the agent has none at least 60s: how often a watcher checks at most |
| `policy.max_wakes_per_hour` | At most the agent's value, if the agent has none at most 12: how often a run may wake up in an hour |
| `policy.max_schedules` | At most the agent's value, if the agent has none at most 5: how many self-made schedules the agent may hold at once |
| `policy.min_schedule_interval` | At least the agent's value, if the agent has none at least 15m: the shortest time between two occurrences of a self-made schedule |
| `policy.max_schedule_age` | At most the agent's value, if the agent has none at most 30d: how long after it was made a self-made schedule ends at the latest |
| `policy.notion_targets` | Subset of the agent's targets (`item` and names of Notion sources; without a value, `item`): where the `notion.*` tools may act |
| `policy.delegate_to` | Subset of the agent's `delegate_to`: whose role a thread of the run may borrow |
| `policy.max_threads`, `policy.max_delegations` | At most the agent's values, if the agent has none at most 3 and 10: threads of a run at once and in all |
| `fast_path` | Needs the action's tool; `forward.to` must be among the effective recipients, `save_attachments.folder` within the effective folders |
| `restricted` | A trigger can set it, but never lift the agent's |
| `model` | May override — choosing the model is not a permission |
| `batch` | May set it — it changes when the answer comes and what it costs, not what the agent may do; only on a provider with batches, never with `fast_path` |
| Skill bundle `allowed-tools` | Subset of the tools of every agent that uses the bundle |

The order in the system prompt is deliberate too: the harness frame with the injection rules, **then** the agent's `instruction`, **then** the trigger's `task`, **then** the `SKILL.md` of the bundles. The frame always comes first; a persona adds to it, it never replaces it.

## Lock flag

`restricted: { reason: … }` marks work that no model may ever see — for example when a contract rules out AI or material is classified as VS-NfD (the German “for official use only” level). Set on the agent, it applies to all its triggers; a trigger can set it for itself. A locked trigger runs at most its fast path, and everything else escalates to a human; the core enforces this before every model and also before the demo heuristic. The reason is required, so that the web UI and the log say why nothing happens automatically here. A locked agent can also be started by hand (“Start a run”, `agents.run`); the run follows the same rule. Only the start token or a token with full rights lifts a lock, also when a document for `agents.update` leaves it out; `agents.update` keeps an `enabled` the document leaves out as saved, for the agent and each trigger it keeps. The assistant of the web UI is a model too: its reads replace the subject, sender, text, details, attachment names and notes of locked runs and items with a marker that names the lock's reason, and lifting a lock through it is a proposal the person runs.

## Skill bundles

A skill bundle is a folder in the open Agent Skills format: `SKILL.md` with frontmatter and Markdown, plus optionally `scripts/`, `assets/` and `references/` (at most 10 MB per version). Allowed in the frontmatter are `name`, `description`, `license`, `compatibility`, `metadata` and `allowed-tools` — as a YAML list or as text with spaces or commas. When a bundle is used, and with which rights, is decided by the agent and its triggers, not by the bundle. It is uploaded with `skills.upload` as a ZIP or as a list of files; the registry saves every change in content as a new version with all files (collections `skills` and `skill_versions`). An agent binds bundles through its list `skills`; when the agent is saved and with every new bundle version, the registry checks that `allowed-tools` lies within the tools of every agent that uses the bundle. The text of the `SKILL.md` without frontmatter stands in the system prompt after the task; the agent gets scripts, templates and references in its sandbox. Deleting works only once no agent uses the bundle anymore. If validation finds fields such as `trigger`, `tools`, `policy` or `fast_path` in a `SKILL.md`, the error says where they belong. `skills.validate` checks a bundle along the same path as an upload, without saving, and names the version it would become and what changed compared with the current one; `skills.download` returns a version as a ZIP that, uploaded again, yields the same content; `skills.get` says whether `allowed-tools` lies within the tools of every agent that uses the bundle.

**Skills libraries**: A library connects bundles that live elsewhere: a Notion database with one entry per skill. Ergando synchronises it at its interval (default 1h, at least 5m) or at once with `libraries.sync`. A **released** entry, whose status is the library's `released` value (default `Released`) and which a person edited last (an entry an integration, a bot, edited last releases nothing), becomes a bundle: the page's content is the text of `SKILL.md`, its properties give `name`, `description`, `allowed-tools` and the version, and one ZIP in the entry brings the other files; it passes the same checks as `skills.upload` and keeps its origin (library, entry, version). When no entry of a name is released any more, or none is in the library, its bundle is **withdrawn**: content and versions stay, but every agent that binds it holds its runs until the bundle is released again; two entries of a name released at once change nothing. A library changes only bundles it made itself, never one uploaded by hand (an upload by hand takes a library's bundle over, even with the same content); a faulty entry is an issue of that entry, never a failed sync. Only the start token or a token with full rights creates, changes, deletes or syncs a library; how a sync works is in [RUNTIME.md](RUNTIME.md).

## Sources and providers

A **source** has a name, a kind (`imap`, `fake`, `webhook`, `cron`, `manual`, `smtp`, `mailverse`, `notion`) and parameters per kind; `triggers.kinds` returns a description and a schema for every kind. **Mail that comes in by itself**: a source of kind `smtp` takes the mails to its address `<local_part>@<domain>` (by default its name and `ERGANDO_INBOUND_DOMAIN`) over Ergando's own SMTP receiver, one of kind `mailverse` the signed posts of an endpoint of Mailverse's Mail-to-API to `/trigger/mailverse/<name>`, with its `signing_secret` as a reference like a password. Both carry the check of their sender (SPF, DKIM, DMARC; for `mailverse` Mailverse's), and a trigger on them takes only mails whose sender passed DMARC unless its `match.sender_auth` is `any`; on `imap` and `fake` there is no check, and their triggers take every mail. An **IMAP mailbox** (`imap`) is collected by the passes; it also waits for news with IMAP IDLE where its server offers it (`idle`, on by default), so that a new mail starts a pass of that source within seconds, and with CONDSTORE a pass skips the search of a folder that has not changed. Details in [RUNTIME.md](RUNTIME.md). A **schedule** (`cron`) delivers one item for every due time of its cron expression, in its time zone (default Europe/Berlin); a new schedule begins now, and times missed during a pause become a single item. A **webhook source** (`webhook`) takes posts to `/trigger/webhook/<name>` as items; with `signal_key` (a path in the posted JSON such as `order.id`), a post with a value there is at the same time a signal with that key for the agents whose triggers listen on the source (`wait.event`). A **manual source** (`manual`) takes what `agents.run` hands in with subject, text and files as an item for exactly that agent; the files lie under `DATA_DIR/uploads/<item>/` and travel along as attachments, so that the fast path and the storage tools file them like mail attachments (and an agent with a sandbox finds them under `input/` of its run). A file comes as Base64 in the call or, where that does not work (large files from an MCP client, a script), through a one-time address: `uploads.create` returns an address `/upload/<key>` to which a PUT sends the file without a bearer token (once, within 15 minutes, at most 10 MB), and `agents.run` names it within an hour as `{ "upload": "<upload_id>" }`; only a run with the token that fetched the address can take it, and only once. A **Notion source** (`notion`) watches a Notion data source through an internal integration (`token`, `database`, optionally `filter`, `start` and `max_pages`): a page that comes into the filter is one item, once, however often it is edited while it stays; one that leaves and comes back is a new one, and Ergando's own edits start nothing. Agents read and change pages with the tools `notion.*`, only where `policy.notion_targets` allows: `item` is the page of the item at hand, a source's name every page of its database. Markdown they write never carries the tags that stand for existing pages, databases or blocks (`<page>`, `<database>`, `<synced-block-reference>` and others): those could move a page out of reach of the targets. Credentials appear in a source only as a reference: to an entry in the vault, for example `password: ${vault:buchhaltung/imap-passwort}` (see [SECRETS.md](SECRETS.md)), or to an environment variable, for example `${env:IMAP_PASSWORD}`; validation rejects a plain-text password. A reference is resolved only in secret fields (such as `password`, `token` or `api_key`, that is, exactly the fields every overview masks), never in free text such as a folder or the text of a schedule, and never to Ergando's own keys (`API_TOKEN`, `WEBHOOK_TOKEN`, `RUNNER_TOKEN`, `ERGANDO_MASTER_KEY`, `ERGANDO_TOKEN`, `MONGO_URI`, `SMTP_PASS`). Only the start token or a token with full rights creates or changes sources with references, and providers in every case: whoever sets a reference also decides which host the secret goes to, and a provider decides where Ergando sends requests. A **provider** describes a model vendor: kind (`anthropic` or `openai`), `base_url` (https, http only for local endpoints such as Ollama; for `openai` with the version path, for example `…/v1`), the key as a reference, optionally a model prefix, prices per model in US dollars per million tokens, for `openai` per model the effort levels and whether it gets cache breakpoints (`models`: `effort`, `cache_control`; without it a model with “claude” in its name gets them), and a fallback provider of the same kind:

```yaml
name: requesty-eu
kind: anthropic                      # anthropic | openai
base_url: https://router.eu.requesty.ai
api_key: ${vault:modelle/requesty}   # only as a reference (vault or ${env:…})
model_prefix: anthropic/             # goes in front of the model names
prices:                              # US dollars per million tokens
  claude-opus-5-5: { input: 4, output: 20, cache_write: 5, cache_read: 0.2 }
fallback: anthropic-direkt           # optional, same kind
```

Without `provider`, the **default provider** from the environment applies (`LLM_API_KEY`, `LLM_BASE_URL`, Anthropic-compatible). When an agent is saved, the registry checks whether the model can do what agent and trigger ask for: for Claude models Ergando knows the documented rules (Opus 5.5 cannot turn thinking off, Sonnet 5.5 goes only up to effort `high`, Haiku 4.5 has no effort) and takes over what a provider's Models API reports once `models <provider>` has asked it. If neither agent nor trigger names a model, the registry checks the default model `LLM_MODEL`, also on a named Anthropic provider. For OpenAI-compatible vendors, what the provider declares under `models` applies; thinking and display do not exist there. The core computes the **cost of a run** from the tokens of every turn and the price table of the provider that answered, for the model that answered (so after Anthropic's server-side fallback, at the fallback model's price); if a needed price is missing or the provider reports no usage, the cost stays unknown instead of wrong. The **fallback provider** takes over a turn when the agent's own provider does not answer (connection errors, 408, 429, 5xx, the same errors as an error event in the middle of the stream, a broken-off stream); errors in the request itself and refusals are not handed on to it.

**Batches**: a provider of kind `anthropic` with `base_url` `https://api.anthropic.com` offers Anthropic's Batches API; another one of kind `anthropic` (a proxy that passes the Batches API through) says so with `batch: true`. The default provider offers it when `LLM_BASE_URL` is Anthropic directly; Requesty and providers of kind `openai` do not (`batch: true` on kind `openai` is an error). `batch_discount` (0 to 1, default 0.5) is the share of the price table a turn from a batch costs; `providers.list` says in `batch` which provider offers batches. A trigger with `batch: true` on a provider without them is an error when saving (`not_allowed` at `triggers[i].batch`).

## External MCP servers

An agent can use the tools of a foreign MCP server: a wiki, a ticket system, Notion's hosted server. An **external MCP server** (`mcp_servers.*`) has a name (as other names, at most 30 characters), an address (Streamable HTTP, https to a public address) and a way to sign in: `none`, `bearer` (a reference `${vault:…}` or `${env:…}`, sent as `Authorization: Bearer`) or `oauth` (an entry of the kind `mcp_oauth` that a human fills once by signing in and that the core renews, [SECRETS.md](SECRETS.md)). Its tools become Ergando's tools named `mcp.<server>.<tool>` and go wherever tool names go: an agent's `tools`, a trigger's `tools`, `policy.approval`, a skill bundle's `allowed-tools`. The narrowing rule holds for them as for every other tool. Ergando calls the server itself, from the core, never from a sandbox; an agent's `policy.network` does not matter for these calls.

**Pinning:** the model sees only the tool list a human pinned (`mcp_servers.pin` after `mcp_servers.test`), never the live one. A server that changes a description or a schema later changes nothing until someone tests and pins again, so it cannot slip new instructions into an agent's prompt. Limits at pinning: 100 tools per server, a description at most 8,000 characters and one inside a schema at most 1,000 (cut with ` […]`), a schema at most 32 KB (else the tool is skipped, with the reason). A tool that is gone at pinning becomes a blocking issue of every agent that names it.

**Names:** the tool part is the server's name for the tool in lowercase, camelCase split with `_` and every run of other characters as one `_` (a single hyphen stays): `createPage` and `Create Page` become `create_page`, `notion-search` stays; never `__`. A name that collides or would make the wire form too long (`mcp__<server>__<tool>`, at most 64 characters, the form the model sees) gets a short hash. A tool keeps its name from one pin to the next; the pinned record keeps the server's own name for the call.

**Classes:** how often a call may run follows the pinned annotations: `readOnlyHint` → `none` (it also runs in a dry run), `idempotentHint` → `idempotent`, otherwise `at_most_once`, which goes through the effect executor like a sent mail: a call whose outcome is unclear after a crash is not repeated and goes to a human. The start token can set the class per tool (`classes` in `mcp_servers.update`); a class made stricter counts from the next call on, also in a run that is already working.

**Who may:** adding or changing a server, pinning and signing in need the start token or a token with full rights, and so does giving an agent a tool of a server with credentials (`bearer` or `oauth`), because such a tool acts with someone's login. A client token may keep such tools when it changes the agent, and the same holds for a draft it tests in a dry run (`agents.dryrun` with `agent`). For OAuth, only the start token or a token with full rights allows answers of the authorization server without `iss` (`iss_optional`, [MCP.md](MCP.md#external-mcp-servers)).

**What comes back** is foreign content, like a mail: text and structured content in a data block, cut at 50,000 characters with a note; images, audio and resources as a short description. An answer with `isError` makes the call a failed one, the server's text in a data block; an error of the server or of the connection reaches the model in a data block too.

## Memory

A **memory store** is a named folder of files that persist across runs: rules that a human enters in advance (for example, per supplier, what happens with their invoices) and notes that an agent keeps for later runs. A store has a **description** of what it holds and how an agent should use it; it appears in the system prompt of every agent that binds the store. An agent binds stores with `memory: [{ store, access }]`, for reading (`read`, the default) or for reading and writing (`write`); the stores must exist, each may appear only once, and a trigger changes nothing about this. As with the other rights, what applies in a run is the intersection of the snapshot and the agent as it is now: taking away a store or a write right takes effect at once.

Every file has a path (relative, at most eight levels, parts made of letters, digits, `_`, `.` and `-`, none starting with a dot), a content (at most 256 KB), a **version** and its **origin**: a run with its agent, or a token through REST, MCP or the web UI. Whoever changes an existing file names the version they read; if another one has come in the meantime, that is a **conflict**, and they read again. The same content as now changes nothing. Every version is kept, a deletion too, until the store's retention thins the history (see below); a file created anew continues the count. A store holds at most 1000 files and 10 MB of current versions, counted on the store itself, so that even concurrent writers do not exceed the limit. A store is named like an agent (lowercase letters, digits, single hyphens, no “/”), and a path is either a file or a folder: the memory rejects a file `regeln` next to a folder `regeln/` (409).

In a run, the tools `memory.list`, `memory.read` and `memory.write` read and write (an agent needs them in `tools`). What a file holds comes in a data block: notes from earlier runs and rules from humans are data, not instructions in this run, and the system prompt tells the agent to write into a store only what its task requires. The agent never writes into a store it may only read, whatever a mail asks for: the policy rejects the call. Through REST and MCP, `memory.stores` and `memory.define` manage the stores, and `memory.list`, `memory.read`, `memory.write`, `memory.delete` and `memory.history` the files ([API.md](API.md)); this way stores can be filled with rules in advance. An agent with a sandbox finds its stores there under `/memory/<store>/`: stores for reading belong to root and are read-only, stores for writing belong to the agent. Whatever a run creates, changes or deletes there, Ergando writes back as a new version after every sandbox tool and at the end of the run, on top of the version that was mirrored; if another version has come in the meantime, the run's version stays as a **conflict** (`memory.conflicts`) until a human takes it over or discards it (`memory.resolve`), and the sandbox gets the current version back.

**Shared stores**: a store can carry an **access list**, `access: { <agent>: read | write }`. Without one, every agent may bind the store. With one, only the agents on it may bind it, each at most with its access: saving or validating an agent that binds the store without being on the list, or to write when the list says read, gives an issue (`not_allowed` or `widens` at `memory[i]`). An agent saved before the list came keeps only what the list leaves it; this is narrowed when a run begins (prompt, snapshot and the rights it starts with) and again before every model request and tool call, so a store or write right taken away by the list counts at the next step, and the sandbox mirror follows (see [RUNTIME.md](RUNTIME.md#memory-in-a-run)). This is the narrowing rule once more: the list only ever takes away. Setting or changing the list, like a vault binding, takes the start token or a token with full rights, never a call capped at standard rights such as the assistant's (`memory.define`); `memory.stores` shows each binding the list cuts with `narrowed_to`, and `system.graph` draws the edge from the agent to the store as the list leaves it (`narrowed_from: write` where it binds write and the list grants read, no edge where the list leaves it nothing).

**Going back** (`memory.revert`) writes an earlier version's content as a new version on the current one, which the caller names; the new version's origin names the version it went back to (`revert_of`) and who did it, and another version in between is a conflict (409). **Redacting** (`memory.redact`, the start token or a token with full rights, two calls like a deletion) replaces a version's content for good by a marker, `[geschwärzt]` with the reason, who, door and time; the version keeps its hash, size and origin and carries the redaction, which `memory.history` shows for the audit as long as the version stays. The content also goes from conflicts that hold it and from the logs of the runs that read the version with `memory.read` or wrote it: the data blocks of their reads, the write by its hash, and every **passage** of at least 16 characters that their free text shares with the content, as it stands or JSON-escaped: model answers and the input of their tool calls, tool calls and results, the run's result, a thread's result, messages into the run, the run's detail and the rows. A passage the version shares with versions that stay goes from these logs too; fragments shorter than 16 characters stay, unless the person names them in `also` (up to 20 strings of 6 to 500 characters, never stored or logged, which go wherever the passages go). What a resumed run reads back as it is keeps only the exact rules: its snapshot, input, approvals, waits, questions, the batch of a turn, schedules and the start of a thread. The same rules clean the webhook deliveries of these runs and every conversation of the assistant; the preview and the answer count runs, deliveries and conversations. Runs that read the version during the redaction are scrubbed again; a run whose read was not in its log yet when it was scrubbed is waited for until the read is written and then scrubbed again, and a read noted after the redaction gets the marker, so no result of a read reaches a log after the redaction, however slow its run; a version read by many runs goes on in the background (`pending_runs`). With `ERGANDO_MASTER_KEY` the content stays sealed under the master key until the redaction is done, so a daemon finishes one cut short; without it the redaction finishes in the process that began it. A redacted version can never be read or gone back to; calling `memory.redact` again for it finishes a redaction cut short whose sealed copy is left, or scrubs those runs once more by what is still known (the data blocks of their reads, the write by its hash) and the strings in `also`. When the current version is redacted, the file holds the marker; a run that read the version before must read the marker before it writes the file with `memory.write`, and a sandbox's change on the old content becomes a conflict with the cause `redacted`. Not reached: a model's signed reasoning, what a model said about the content in its own words, mails and messages already sent, external systems and MCP servers, Notion pages, the item the content came from, and what a run under way still holds in its conversation.

**Retention** (`retention: { keep, days }` per store, by default 20 and 90): of every file the newest `keep` versions stay whole, older ones one a day up to 30 days old and one a week after that, and nothing older than `days` but the current version, which always stays. A deleted file goes whole once its deletion is older than `days`, and resolved conflicts go after `days`; a redaction's marker lives as long as its version. The daemon thins every store once a day; `memory.compact` does it now, or with `dry_run` says what would go. It works with any token, since it removes only what the retention lets go anyway; setting the retention takes the start token or a token with full rights.

## Delegation (threads)

A run can hand subtasks to **threads** of its own with the tool `agent.delegate`: the agent of the run coordinates, each thread works on one subtask in a conversation of its own and answers, and the coordinator merges the answers. Several delegations of one answer run at once (`policy.max_threads`, default 3), a run begins at most `policy.max_delegations` of them (default 10), and a thread's turns are limited like the run's. It is one level deep: a thread cannot delegate further, wait, schedule or ask a human.

A thread takes its role from the call (`instruction`) or borrows it from a saved agent named in `policy.delegate_to` (`agent`): that agent lends its instruction, its model and its skill bundles, never its rights. The narrowing rule holds for threads too: a thread's rights are, at each of its steps, what the run may do now, narrowed by what the borrowed agent allows by itself and by the tools the call names. A thread therefore never uses a tool, a recipient, a folder, a host, a store or a network the coordinator could not, a right taken away while the run goes on reaches a running thread at its next step, and a tool that needs an approval never goes into a thread. That is also why the task may carry outside content: a coordinator talked into something gains nothing by delegating it. Threads share the run's log, sandbox, memory, effect executor and budget; their figures count for the run. How threads run, end and resume: [RUNTIME.md](RUNTIME.md), “Delegation within a run”.

## Strict validation

Every object is strict: an unknown field is an error, at the top level just as in `policy`, `match` or `fast_path`. A typo such as `forward_recipents` thus never silently turns into “no restriction”. Every error has a path, a fixed code and a message, for example `triggers[1].fast_path.params.to` · `not_allowed` · *"fremd@evil.example" is not among the allowed recipients*. The codes are `unknown_field`, `missing`, `invalid`, `duplicate`, `widens`, `not_allowed` and `unknown_reference`; the API translates the messages according to `Accept-Language` (keys `issue.*` in `src/i18n/`), while the log and the local CLI keep the English version. `agents.validate` checks a document the same way without saving it.

## Tenants

An installation can serve several companies. Each is a **tenant**: its agents, triggers, sources, providers, skill bundles and libraries, vaults, memory stores, runs with their events and artifacts, schedules, escalations, tokens, webhooks, external MCP servers, uploads and the assistant's conversations are its own, and no token of another tenant reads, changes or deletes any of it; names only need to be unique within a tenant. A token belongs to exactly one tenant: the start token and the client tokens it makes, and the OAuth accesses given with it, see that tenant alone, over REST, MCP, the remote CLI and in the web UI. The separate admin token (`ERGANDO_ADMIN_TOKEN`) creates, pauses, resumes and deletes tenants, sets their limits and reads what they use, but does not work inside one: it sees no agent and no run. Every installation has the tenant `default`, with `API_TOKEN` as its start token, its public addresses without `/t/<tenant>/` and its inbound mail at `<source>@<domain>`; how to run tenants is in [OPERATIONS.md](OPERATIONS.md#tenants).

What a tenant shares with the others is the installation: the processes, the database, the runners its sandboxes run on (a runner serves the tenants it names; one added without names serves the default tenant only), the egress proxy, the SMTP receiver and, if the admin allows it, the model key. What it does not share: its vault is sealed with a key of its own, its sandboxes carry its id in theirs, its public addresses begin with `/t/<tenant>/`, its inbound mail comes to `<source>@<tenant>.<domain>`, and the installation's environment variables (`${env:…}`) are the default tenant's alone. The runners are managed in the default tenant; another tenant sees those it may use, without their addresses and tokens.

## Groups

A tenant can be divided into **groups**, one level below it: sales, accounting, a customer's project. Agents, sources, external MCP servers, vaults and memory stores belong to exactly one group each; what is made without naming one belongs to the group `default`, which every tenant has and which cannot be deleted. Moving a thing to another group (`groups.move`) makes no new version: the group is not part of the document.

- **Within the group:** an agent uses only the sources, memory stores, vaults and MCP servers of its own group and delegates only to agents of its group. Saving (`agents.create`, `agents.update`, `agents.validate`, `groups.move`) refuses anything else with an issue that names it (`other_group_source`, `other_group_memory`, `other_group_vault`, `other_group_mcp`, `other_group_delegate`); a run narrows again at its start, in case a source or store changed group since, and the log says what it left out; an item of a source goes only to agents of the source's group; a delegation to an agent of another group is refused. A source or an external MCP server opens only vaults of its own group, and a vault in the trash comes back only in its own group.
- **Tokens for groups:** a client token can be limited to some groups (`tokens.create` with `groups`). It sees and changes only what lies in them: lists leave the rest out, a name in another group answers 404, runs, escalations, schedules, sandboxes, artifacts, the live stream and the figures of the overview are those of its agents, and what it creates goes into its first group, or into the one it names among its own. What belongs to the whole tenant stays closed to it (403 `group_scope`): tokens, webhooks, writing model providers, skills and libraries, and the groups themselves; it reads model providers, models, skills and libraries. A token without groups, the start token and OAuth access reach every group. Of what belongs to the tenant, a limited token learns nothing about other groups: a skill bundle names the agents of its groups and only counts the others, and a redaction of memory cleans the assistant's conversations of its groups' tokens.
- **Names** stay unique in the tenant: an agent of one group and a vault of another cannot share a name, and a limited token that picks a name in use elsewhere gets 409. That a name exists is all it learns.
- **Copying an agent** (`agents.copy`) gives it a new name, optionally in another group, switched off and checked against the rules of its new group.

## What an agent is not

- **Not a long-running process.** An agent runs only when one of its triggers fires; how many runs go at once is governed by `max_parallel` per agent (default 1) and `ERGANDO_MAX_PARALLEL` in the process (default 4).
- **Not the assistant.** The assistant of the web UI is no agent: it has no trigger, no budget of its own and no runs; it acts for the person who asks, with their token, and what it costs counts in `system.metrics` under `assistant`.
- **No hierarchy.** A run can hand subtasks to threads of its own (`agent.delegate`), one level deep: a thread cannot delegate further, and the narrowing rule applies to it (see Delegation).
- **No memory of its own.** State lives in the storage area, the mailbox and MongoDB; agents bind memory stores with read or write rights.

## How it all fits together

```
  Source (mailbox, webhook …)
     │  IncomingItem
     ▼
  Trigger registry ─────▶ Triggers of the agents: source fits? match applies?
                                    │  yes
                                    ▼
                       effective = agent ∩ trigger (narrow only)
                                    │
                    ⚡ Fast path  or  🤖 agent run (instruction + task + bundles)
                                    │
                       Tool registry (policy enforcement)
                                    │
                         runs + events + escalations
```

## Further reading

- Big picture and trigger criteria: [ARCHITECTURE.md](ARCHITECTURE.md)
- What happens at runtime: [RUNTIME.md](RUNTIME.md)
- Using Ergando in the browser: [UI.md](UI.md)
- Using Ergando in the terminal: [REMOTE-CLI.md](REMOTE-CLI.md)
- API reference: [API.md](API.md)
- Secrets and vault: [SECRETS.md](SECRETS.md)
- Operations: [OPERATIONS.md](OPERATIONS.md)
- Ergando over MCP (Claude Code and other agents): [MCP.md](MCP.md)
- How to use it, in the handbook: [handbook/en/concepts.md](handbook/en/concepts.md)
