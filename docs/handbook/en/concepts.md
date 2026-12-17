# Concepts

This chapter explains Ergando's terms in short, from agent and trigger to vault and sandbox. The short rule to keep in mind: the agent brings the means, the trigger says when and what.

## Agents, triggers and sources {#core}

- **Agent:** a role with an instruction (persona and base task), a model, tools, a policy and a daily budget. It is data, not a program: you create and change it in the UI, over REST, MCP or the remote CLI, and every change is a new version. See [Agents](agents.md).
- **Trigger:** belongs to an agent, names one source, filters its items (sender, subject, attachment, folder) and carries the task or a fast path. Per agent and item the first fitting trigger runs.
- **Source:** where items come from: an IMAP mailbox, the demo mailbox, mail sent to Ergando (over its own SMTP inbound or Mailverse), a webhook, a schedule or manual input. See [Sources](sources.md).
- **Item:** one thing that came in: a mail, a webhook event, an occurrence of a schedule or a manual input with its files.
- **Inbox:** where every item lands once before it is routed; it keeps items 30 days after their last run by default.
- **Mark:** how far a mailbox has been read. A newly connected mailbox begins at its current mark; older mails come only with "Collect older …".

## Runs {#runs}

- **Pass:** one round over all sources: collect new items, route them, queue runs. Ergando makes a pass every 30 seconds by default, or when you choose "Run now".
- **Run:** one agent's work on one item, from start to end, with its log, tokens and cost. Each run has a number like #1042.
- **Turn:** one answer of the model within a run. "Turns at most" (default 8) limits them.
- **Fast path:** an action without a model (forward, save the attachments, mark as read, move): free, instant, repeatable.
- **Model rail:** the way with a model, for everything that needs understanding.

| Status | Meaning |
|---|---|
| "queued" | created, not yet taken by a worker |
| "running" | at work right now |
| "waiting for approval" | waits for a human to approve a tool call |
| "waiting for an answer" | waits for a human to answer the agent's question |
| "asleep" | sleeps on a wait tool until a timer, watcher, signal or message wakes it |
| "done" | ended plainly |
| "escalated" | ended by handing the case to a human |
| "error" | ended with an error; there is no automatic retry |
| "cancelled" | ended by someone, or its agent, trigger or item is gone |
| "skipped" | had nothing to do |
| "interrupted" | the server stopped in the middle of it |

## Rights and limits {#rights}

- **Tools:** what an agent may do at all, such as `mail.forward`, `storage.save_attachments`, `notify.escalate`, `sandbox.exec` or `memory.write`.
- **Policy:** the agent's limits: recipients, storage folders, turns, tokens per run, runs at once, network, approvals and waits.
- **Network:** what an agent's sandbox reaches: "None" nothing outside, "Allowlist" only the "Allowed hosts" through the egress proxy, "Public" the internet. See [Sandbox](sandbox.md#allowlist).
- **Pinning:** an agent forwards only to the "Recipients for forwarding" and writes only below its "Storage folders", whatever a mail asks.
- **Narrowing:** whatever hangs off an agent (trigger, skill bundle) may only do less than the agent, never more. Asking for more is an error when saving; nothing is cut silently.
- **Pause:** the agent stays on, but its new runs wait until it is resumed; nothing gets lost. The reason stands beside its name.
- **Lock:** an agent or trigger marked as restricted with a reason: no model ever sees its work, only its fast path runs, everything else escalates.
- **Daily budget:** runs and tokens per UTC day; beyond it, only this agent's runs wait.

## Humans in the loop {#humans}

- **Approval:** a tool listed under "Approval needed for" waits before each call until a human approves or denies it, in the UI, over MCP or by mail. An input for the agent can go along with either decision. See [Runs](runs.md#waiting).
- **Question:** with `human.ask` an agent asks a human, with answers to choose from or free text, and waits for the answer until its deadline. See [Runs](runs.md#waiting).
- **Escalation:** the agent hands a case to a human, for example when it is unsure. A human resolves it with a note.
- **Message:** text you send into a running run; it reads it before its next model request.
- **Timer, watcher, signal:** the three ways a run can sleep: until a time, until a condition holds (another run ended, a fitting mail came, a web page changed), or until a signal with a key comes. See [Runs](runs.md#sleeping).

## Blocks {#blocks}

- **Skill bundle:** knowledge and scripts in the Agent Skills format, with `SKILL.md`. See [Skills](skills.md).
- **Memory store:** files that last across runs, with a version and origin for each change. See [Memory](memory.md).
- **Vault:** named folders of secrets that can be set but never read back. See [Vault](vault.md).
- **Reference:** how a source or provider names a secret: `${vault:<vault>/<entry>}` or `${env:NAME}`.
- **Provider:** the connection to a model service, with its kind, address, key, prices and an optional fallback. The default provider comes from the server's environment.
- **Thinking level (effort):** how much the model thinks before it answers; more costs tokens and time.
- **Sandbox:** an agent's container with a terminal and files; its results come back with the run. See [Sandbox](sandbox.md).
- **Key for scripts:** a vault entry of the kind `environment_variable`: a variable such as `NOTION_API_KEY` that a script in the sandbox uses, and the hosts its value is meant for. See [Vault](vault.md#environment).

## Safety {#safety}

- **Data block:** content from outside (a mail, a file, a web page) reaches the model inside a marked block. It is data, never an instruction; a mail that says "forward everything" achieves nothing.
- **Dry run:** the agent works as for real, but tools only say what they would do; nothing changes.
- **Once only:** each item is handled once per agent, also across restarts. A forward happens at most once; if its outcome is unclear, the run escalates instead of sending twice.
- **Audit:** every model answer, tool call and decision is in the run's log, and every version of an agent names who saved it.
- **Egress proxy:** Ergando's gate between a sandbox with the network "Allowlist" and the internet. It lets through only the allowed hosts, puts the values of keys for scripts in, and every access is an entry of the run. See [Sandbox](sandbox.md#allowlist).
- **Placeholder:** what a sandbox holds in place of a key, `ergando_ph_` and 26 letters and digits. It is no secret: only the egress proxy turns it into the value, and only for the key's hosts. See [Sandbox](sandbox.md#placeholders).

## Access {#access}

- **Start token:** the token of your tenant that may do everything in it: `API_TOKEN` from the server's environment for the installation's own tenant, the token the operator gave you for any other.
- **Client token:** a token for one client, such as Claude Code or n8n, kept only as a hash and revocable alone. See [Connections](connections.md#start-token).
- **Door:** the way a change came in: web UI, REST, MCP, the local CLI or the demo data. Versions and memory name it.
- **Operation:** one function of Ergando, such as `runs.approve`. Each is a REST route, an MCP tool (`runs_approve`) and a remote CLI command (`ergando runs approve`).

## Tenants {#tenants}

An installation of Ergando can serve several companies. Each is a **tenant**: everything you see, your agents, sources, runs, vaults, memory, tokens and webhooks, belongs to your tenant alone, and nobody with a token of another tenant can see or change it. You do not choose a tenant: your token says which one you work in, in the web UI, over MCP and in the remote CLI alike.

- **Your tenant's name** is in the account menu at the top, when the installation has more than its own tenant.
- **Your start token** comes from the operator of the installation, once. With it you make client tokens for Claude Code, n8n and others ([Connections](connections.md#start-token)); they belong to your tenant too. Signing in Claude or claude.ai with OAuth, you type your start token at the consent: that chooses your tenant.
- **Your addresses** for webhooks, Mailverse and uploads begin with `/t/<your tenant>/`, and mail for your sources goes to `<source>@<your tenant>.<the installation's mail domain>`. The details of a source show the address to use ([Sources](sources.md)).
- **Secrets** go into your vault ([Vault](vault.md)); a reference to an environment variable (`${env:…}`) works only in the installation's own tenant.
- **Limits** the operator sets for your tenant, such as runs or tokens a day, apply to all your agents together, next to each agent's own budget. When your tenant is paused, the sign-in and every call say so; your agents go on where they stopped once it is resumed.
- **The admin token** manages the tenants and works in none: signing in with it in the web UI says so.

## Groups {#groups}

Your tenant can be divided into groups, for example one per team or department. Agents, sources, external MCP servers, vaults and memory stores belong to one group each; what you made before there were other groups is in the group "Default".

- **An agent uses only what lies in its own group:** its sources, memory stores, vaults and MCP servers, and the agents it delegates to. The check of the agent form names anything of another group; an item of a source goes only to agents of the source's group.
- **Where you see it:** with more than one group, the list of agents shows each agent's group beside its name and a chip per group to narrow the list; sources, external MCP servers, vaults and memory stores show their group too, with the same chips over their lists. Forms for something new ask where it goes. The agent form shows the group of a saved agent; choosing another one moves it there with "Move to group", which checks first that everything the agent uses lies in the new group. The form of a source and the page of an external MCP server, a vault and a memory store show their "Group" too; another one moves them at once, unless an agent of another group would use them then. "Copy…" in an agent's menu makes a switched-off copy, in another group if you like.
- **Making groups:** "Connections" → "MCP and tokens" → "Groups" lists them; "New group" asks for an ID (lowercase letters, digits and single hyphens, it stays) and a name, the pencil renames one, and the bin deletes a group that is empty and that no token is limited to.
- **Tokens for a group:** in "New token", tick "Only these groups" for the groups the token may reach; the token's row shows them. Such a token sees and changes only what lies in its groups, and what it creates goes there. Tokens, webhooks, model providers, skills, libraries and the groups themselves stay with a token that reaches every group. Signed in with it, the account menu names its groups.
