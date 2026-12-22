<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ergando-logo-dunkel.svg">
    <img src="docs/assets/ergando-logo-hell.svg" alt="Ergando" height="72">
  </picture>
</h1>

**🇬🇧 English** · [🇩🇪 Deutsch](README.de.md)

[![Version](https://img.shields.io/badge/version-1.0.4-f5a623)](CHANGELOG.md) [![License](https://img.shields.io/badge/license-FSL--1.1--ALv2-0e2530)](LICENSE.md) ![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white) ![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white) ![MongoDB](https://img.shields.io/badge/MongoDB-8.0-47A248?logo=mongodb&logoColor=white) ![Docker](https://img.shields.io/badge/Docker-single--container-2496ED?logo=docker&logoColor=white) ![Status](https://img.shields.io/badge/status-active-success) [![Changelog](https://img.shields.io/badge/changelog-keep%20a%20changelog-blue)](CHANGELOG.md)

The name joins Greek *ergon* (work) with the Spanish progressive ending *-ando*: Ergando is at work right now, just like its agents.

**AI agents for the work that arrives in a company, on its own servers.** Mail, webhooks, schedules and Notion databases bring work in; Ergando's agents decide what happens — file, forward, ask or escalate — each within the tools, recipients, folders, hosts and budget it was given, in a sandbox of its own, with a human approving what must not happen unasked, and every step on record. A deliberate alternative to visual workflow builders such as n8n for work where something comes in and a few actions follow.

[Website](https://ergando.dev) · [Handbook](docs/handbook/en/getting-started.md) · [Documentation](#-documentation) · [Changelog](CHANGELOG.md)

## ✨ Features

- 🧩 **Agents are data, not code** — versioned documents in MongoDB, made in the web UI, over MCP and REST or with the remote CLI, and tried in a dry run before they act; a new automation is a new document, with no deployment, and every change a version to go back to. Sources, model providers and runners are data as well
- 🎯 **Agent = role, trigger = task** — an agent brings its instruction, model, tools, policy and budget; each trigger names one source, what it matches and its task or fast path, and may only narrow what its agent allows
- ⚡ **Fast path or model** — clear cases take a fast path without a model (save the attachments, forward, move, mark as read): free, instant and repeatable; whatever needs understanding goes to a model: Claude through the official Anthropic SDK, directly or through a router, or any OpenAI-compatible endpoint, with prompt caching, a thinking effort per agent, a fallback provider and runs without hurry as batches at half the price where the provider offers them
- 📥 **Many inputs** — IMAP mailboxes with IDLE; mail sent to Ergando itself, through its own SMTP receiver or the mail service Mailverse, with every sender checked (SPF, DKIM, DMARC); webhooks, schedules in a time zone of your choice, Notion databases and runs started by hand with files
- 📦 **A sandbox per agent** — a terminal and files for Python, Node and git in a container under Sysbox, on a runner that knows none of the core's secrets; no network, the public internet or an allowlist of hosts through Ergando's egress proxy, which puts keys into requests that the sandbox only knows as placeholders
- 🙋 **Human in the loop** — approvals before chosen tools (in the web UI or by mail), questions to people, escalations; a run sleeps without spending tokens until a timer, a watcher or a signal wakes it, and an agent can schedule itself
- 🤝 **Agents working together** — an agent hands subtasks of a run to threads that work in parallel, optionally in another agent's role, and never get more rights than the run; memory stores keep what agents share across runs, with a version of every change
- 🔐 **Vault** — credentials sealed with AES-256-GCM under a master key and write-only: they can be set, never read back; OAuth sign-ins at external MCP servers renewed by the core
- 🔌 **MCP both ways** — Ergando is an MCP server for Claude Code, claude.ai and other MCP clients such as ChatGPT or Open WebUI, with OAuth 2.1 and its handbook as an MCP resource, and an MCP client whose agents use the tools of external MCP servers
- 📡 **Live and on record** — every run with its steps, approvals, tokens and cost, live in the web UI and in the terminal; a process graph, a calendar of planned runs, an audit log, the export of a run as JSON and outgoing webhooks signed with HMAC
- 🖥️ **Web UI, assistant and CLI** — a glass-look web UI in English and German, light and dark, installable as an app, with an assistant that builds and checks agents with you; a remote CLI for every operation; a [`SKILL.md`](SKILL.md) that teaches Claude Code to operate Ergando
- 🏢 **Tenants and groups** — one installation serves several companies, each with its own data, vault key, tokens, addresses and limits, managed with an admin token; within a company, groups such as sales, accounting or a customer's project keep agents, sources, MCP servers, vaults and memory apart, and a token limited to groups sees only theirs
- 🛡️ **Security built in** — tool and path allowlists, pinned recipients, mail contents kept apart from instructions, every item worked once, agents and triggers marked `restricted` that never reach a model (more below)
- 🗄️ **Runners on further hosts** — an agent names its runners or asks for attributes such as a location; a new sandbox goes to the least loaded one (or the first that fits, or each in turn), an agent's sandbox stays where its files are, and the allowlist reaches the core's egress proxy through an authenticated tunnel
- 🐳 **Self-hosted** — Docker images for amd64 and arm64, from a single container to core and runner apart, and several core processes on one database as the work grows

## 📸 Glimpses

| Overview | Process |
|:--:|:--:|
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/en-overview-dark.webp"><img src="docs/assets/screenshots/en-overview-light.webp" alt="Overview with what waits for you, the day's runs, their status this week and the month's calendar" width="420"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/en-process-dark.webp"><img src="docs/assets/screenshots/en-process-light.webp" alt="The process as a graph: the demo mailbox, its triggers, the agents and the tools they used, with the run that waits for an approval" width="420"></picture> |
| **A run** | **Waiting for you** |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/en-run-dark.webp"><img src="docs/assets/screenshots/en-run-light.webp" alt="The runs with one opened beside them: its steps, the approval it waited for and the mail it then forwarded" width="420"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/en-waiting-dark.webp"><img src="docs/assets/screenshots/en-waiting-light.webp" alt="A run waiting for an approval of mail.forward, with its arguments, Deny and Approve" width="420"></picture> |
| **An agent** | **On a phone** |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/en-agent-dark.webp"><img src="docs/assets/screenshots/en-agent-light.webp" alt="The accounting agent with its instruction, tools, model, policy with the approval, sandbox, daily budget and latest runs" width="420"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/en-phone-dark.webp"><img src="docs/assets/screenshots/en-phone-light.webp" alt="The overview on a phone with the bar at the bottom" width="200"></picture> |

The pictures show the demo that a fresh installation starts with.

## How it works

Work arrives from **sources**: IMAP mailboxes, mail sent to Ergando, webhooks, schedules, Notion databases and runs started by hand. Every item lands once in the **inbox**, and the **router** hands it to each switched-on agent with a matching **trigger**; each of them gets a **run** of its own.

A run takes the trigger's **fast path** when it has one: a fixed action without a model. Otherwise the agent's **model** works on the item with the trigger's task, within the agent's tools, policy and budget. **Tools** file attachments, forward and move mail, write to Notion, keep memory and call external MCP servers; scripts run in the agent's own **sandbox**. Before a tool that needs approval, a **person decides**, in the web UI or by mail; an agent can also ask a question or hand a case over, and its run sleeps meanwhile without spending tokens.

Every run is **live and on record**: each model answer, tool call and decision is an event, written to the database as it happens, so every item is worked once per agent, also across restarts, and a forward goes out at most once. You follow it as it works, in the web UI or in the terminal, with its tokens and cost.

Everything is operated from **one catalog of operations**: each is a REST route, an MCP tool and a command of the remote CLI, and the web UI works over the same REST API. So Claude Code, claude.ai or another assistant builds, dry-runs and follows agents just as a person in the web UI does.

## 🏢 For companies (B2B)

Ergando is made for companies that want to run AI agents **on their own infrastructure**, for the work that arrives every day by mail, webhook or schedule, instead of handing mailboxes, documents and keys to a third-party platform.

- 🔒 **Data sovereignty and GDPR** — Ergando runs on your own servers; mail, documents, runs, memory and the vault stay with you. Models are reached directly or through a router and can be served from the EU, for example Claude on Amazon Bedrock in Frankfurt through a router such as Requesty.
- 🧩 **Integrates** — MCP for Claude, Claude Code and other assistants, a REST API with every operation, webhooks in and signed webhooks out, external MCP servers as tools for the agents.
- 📦 **Quick to roll out** — one container to try it, core and sandbox runner apart in production, more runners and core processes as the work grows; ready images for amd64 and arm64, the settings in one `.env`.
- 🎛️ **Customizable without code** — agents with their triggers, and skill bundles, are data, not code: made in the web UI, by an assistant over MCP or with the CLI, every change a version, and an agent tried in a dry run before it acts; new tools come from the MCP servers you connect.
- 🧠 **Model-flexible** — Claude through the official Anthropic SDK or any OpenAI-compatible endpoint (OpenRouter, LiteLLM, Ollama, vLLM), model and thinking effort per agent, a fallback provider, the cost of every run from your own price table.
- 🗂️ **For several companies or departments** — tenants keep companies apart, each with its own data, vault key, tokens and limits; groups divide a company into departments, teams or customer projects.

### 🎯 Typical use cases

- **Invoice intake** — invoices from a mailbox are filed and forwarded to accounting, and a person approves before anything leaves the house.
- **A shared inbox, sorted** — mail to info@ or support@ is classified, filed, forwarded to the right team or handed to a person, every case on record.
- **Minutes and reports from transcripts** — skill bundles with Python scripts turn a transcript into minutes or a report in the agent's sandbox and file the result.
- **Tasks from a Notion database** — a page that reaches a status starts a run; the agent works on it and writes its result back to the page.
- **Scheduled reports** — a schedule starts an agent every morning or every Monday; it gathers what it needs through its tools and MCP servers and writes the report.
- **Watching and waking up** — a run sleeps until a web page changes or a fitting mail arrives, then goes on, without spending tokens while it waits.
- **One installation for several companies** — tenants keep companies apart, for example those of a corporate group, each with its own data, keys and limits.

### ⚖️ Self-hosted instead of SaaS

| | Ergando (self-hosted) | Cloud SaaS |
|---|---|---|
| **Data** | ✅ mail, documents, runs and keys on your own servers | ❌ at a third party |
| **GDPR** | ✅ full control, models in the EU if you choose | ⚠️ data processing agreements, third-country transfers |
| **Cost model** | ✅ no license fee for your own use; your own model keys, paid per token; runs without hurry as batches at half the price | ⚠️ per seat, per task or per credit |
| **Customizability** | ✅ open: agents, skill bundles, MCP servers, the whole API | ⚠️ limited to what the platform offers |
| **Vendor lock-in** | ✅ low: your data in your own MongoDB, the source code public (Fair Source, each version Apache 2.0 after two years) | ❌ high |

**Consulting and implementation:** **Jungherz GmbH** helps with conception, customizing, operations and training — from the first agents and their sources through skill bundles, MCP servers and models to the installation on your own servers. 👉 Contact: **[Jungherz GmbH](https://www.jungherz.com/)** or open an issue in this repository. For teams who would rather not run it themselves, **Ergando Cloud** is planned: the same core, hosted in the EU.

## Architecture

<p align="center"><img src="docs/assets/ergando-architecture.svg" alt="Ergando's architecture: a core container with REST API, MCP server, web UI with the assistant and remote CLI; inside it a runtime per tenant with trigger plugins, inbox and worker pool, runner, tool registry, registry, vault, human in the loop, audit, skills and memory; MongoDB, the runner pool and the egress proxy; a separate sandbox runner container under Sysbox with a sandbox per agent; inputs and the waits and wake-ups of sleeping runs on the left, outputs and model providers on the right; below, several core processes on one database and a runner on another host" width="100%"></p>

The core and the sandbox runner are two containers from this repository: the core holds the API, the web UI, the MCP server, the engine and MongoDB; the runner holds the agents' sandboxes under Sysbox and knows none of the core's secrets. For small installations both fit into one container; further runners may stand on other hosts, and several core processes can share one database. In detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## 🚀 Quick start

### Try it

One container with the core and its MongoDB, starting with the demo: three agents and a mailbox with sample mails, in English (`-e ERGANDO_DEMO_LANG=de` for the German demo). Without a model key a demo heuristic answers, so everything works offline.

```bash
export API_TOKEN="$(openssl rand -base64 32)"; echo "$API_TOKEN"
docker run -d --name ergando -e API_TOKEN -p 127.0.0.1:8787:8787 \
  -v ergando-db:/data/db -v ergando-files:/data/files ghcr.io/jungherz/ergando
```

Open <http://localhost:8787/ui/> and sign in with the token. With a model key (`-e LLM_API_KEY=…` for the default provider, a router with the Anthropic Messages API, or `-e LLM_BASE_URL=https://api.anthropic.com` with an Anthropic key) the agents think with Claude; `-e MODE=imap` starts without the demo. This container has no sandboxes: they come with the runner below.

### Run it

In production, core and sandbox runner run apart, from [`deploy/compose.yaml`](deploy/compose.yaml) on a host with Docker and the [Sysbox](https://github.com/nestybox/sysbox) runtime; every release carries the file, so it fits the release's images:

```bash
curl -fsSLO https://github.com/JUNGHERZ/ergando/releases/latest/download/compose.yaml
cat > .env <<EOF
API_TOKEN=$(openssl rand -base64 32)
RUNNER_TOKEN=$(openssl rand -base64 32)
ERGANDO_MASTER_KEY=$(openssl rand -base64 32)
MODE=imap
EOF
docker compose up -d
```

The core listens on `127.0.0.1:8787`; put a reverse proxy with TLS in front and set `ERGANDO_PUBLIC_URL`. Every setting is in [docs/CONFIGURATION.md](docs/CONFIGURATION.md), operation, backups and updates in [docs/OPERATIONS.md](docs/OPERATIONS.md). Images: `ghcr.io/jungherz/ergando` (core), `ghcr.io/jungherz/ergando-runner` and `ghcr.io/jungherz/ergando-all` (both in one container), for amd64 and arm64.

### Work with it from a terminal

```bash
npm install -g @jungherz-de/ergando      # or: curl -fsSL http://localhost:8787/cli/install.sh | sh
ergando login --url http://localhost:8787   # asks for the token, hidden
ergando run                                 # one pass over all agents, followed to its end
ergando agents create --agent @my-agent.yaml
ergando agents dryrun my-agent              # works the newest items as it would for real; nothing changes
ergando help                                # every operation of the catalog
```

The remote CLI reads the operations from the server, so a new operation needs no new CLI: [docs/REMOTE-CLI.md](docs/REMOTE-CLI.md).

### Connect Claude Code

With `ERGANDO_PUBLIC_URL` set, Ergando signs in MCP clients with OAuth: `claude mcp add --transport http ergando https://<host>/mcp`, then `/mcp` → Authenticate; in claude.ai add `https://<host>/mcp` as a custom connector. Point Claude Code at [`SKILL.md`](SKILL.md), and it builds, dry-runs and follows agents for you. Details in [docs/MCP.md](docs/MCP.md) and the handbook chapter [Claude Code](docs/handbook/en/claude-code.md).

### From the source

```bash
npm install
npm run build                                      # core and remote CLI into dist/
npm run dev:mongo                                  # a local MongoDB replica set in Docker
API_TOKEN=dev-token DATA_DIR=./data npm run dev   # builds UI and core, starts the daemon with the demo
npm run check                                      # lint and the test suite against a test MongoDB
```

On macOS the test MongoDB runs in a container with its data in memory while Docker is up, and the suite takes minutes instead of half an hour; `ERGANDO_TEST_DB=disk` keeps it on the disk.

## 🛡️ Security

1. **Tool allowlist per agent and trigger** — an agent uses only its own tools, a trigger only a subset of them.
2. **Pinned recipients** — `mail.forward` sends only to the policy's addresses, never to one the model or a mail names; the demo carries an injection test mail for it.
3. **Path allowlist** — the storage tools write only below allowed folders; traversal and symlinks out are caught.
4. **Contents are data** — mails and items enter the prompt as a data block with a random marker per run, which a mail cannot close early.
5. **Once per item** — every item and agent is worked once, also across restarts; nothing is retried by itself.
6. **A trigger cannot exceed its agent** — a trigger that asks for more is refused when saved, and the fast path follows the same rights.
7. **Locked work stays away from models** — an agent or trigger marked `restricted` never reaches a model; only its fast path runs.
8. **Keys a sandbox never sees** — with the network allowlist a sandbox reaches only its hosts, through the egress proxy, and secrets only as placeholders; every access is an event of the run.
9. **On record** — every action with time, tool, status and reason, every run with its model, tokens and cost.

How to report a vulnerability: [SECURITY.md](SECURITY.md).

## 📚 Documentation

The documentation comes in English and German. The [handbook](docs/handbook/en/getting-started.md) explains how to use Ergando (the web UI and the MCP tool `handbook_search` serve it too); [`docs/`](docs/) describes how it works, each file as `<NAME>.md` in English and `<NAME>.de.md` in German.

- [Concepts](docs/CONCEPTS.md) — agent, trigger, source, provider, skill bundle, run
- [Architecture](docs/ARCHITECTURE.md) — components, data flow, the trigger plugins and the model router
- [Runtime](docs/RUNTIME.md) — scheduler, runs, sleep and wake-up, the live stream
- [Operations](docs/OPERATIONS.md) and [Configuration](docs/CONFIGURATION.md) — containers, split mode, every setting
- [Secrets](docs/SECRETS.md) — the vault and its master key
- [API](docs/API.md), [MCP](docs/MCP.md) and [Remote CLI](docs/REMOTE-CLI.md) — every operation, three ways
- [Web UI](docs/UI.md) — places, sheets and how it is built
- [CHANGELOG.md](CHANGELOG.md) · [SECURITY.md](SECURITY.md) · [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) · [ergando.dev](https://ergando.dev)

## License

Ergando is [Fair Source](https://fair.io): it is licensed under the Functional Source License, Version 1.1, with the Apache License 2.0 as its future license ([FSL-1.1-ALv2](LICENSE.md)). You may use, copy, modify and redistribute it for any purpose except a competing use, that is, making it available to others in a commercial product or service that substitutes for Ergando or offers the same or substantially similar functionality. Using it inside your own company, for non-commercial education and research, and providing professional services to those who use it are expressly permitted. Two years after a version is released, that version is also available under the Apache License 2.0.
