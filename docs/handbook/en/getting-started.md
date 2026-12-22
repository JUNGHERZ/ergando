# Getting started

This chapter shows how to sign in to Ergando, how the web UI is laid out and how to take a first agent from its source to its first run. It ends with where to find help and the other chapters.

## Signing in {#sign-in}

Ergando's web UI lives at the address of your server with `/ui/`, for example `https://ergando.example.com/ui/`.

1. Enter your token under "API token". Two kinds work: the start token (`API_TOKEN` from the server's environment) or a client token from "Connections" → "MCP and tokens".
2. Choose "Sign in".

Good to know:

- The token stays in this browser only. "Sign out" in the account menu removes it.
- Below the sign-in card you switch the language between DE and EN; later the account menu has "Language".
- If the server rejects the token, you see "Token invalid or expired — please sign in again."
- The start token may do everything. A client token may do less: it cannot create or revoke tokens, write model providers or webhook subscriptions, set values in the vault, save a source with a password or a signing secret, or give an agent the public sandbox network. The UI then shows the server's refusal. A token with full rights, which only the start token gives, may do all of this except managing tokens. Details are in [Connections](connections.md#start-token).

## The layout {#layout}

Ergando has five places: "Overview", "Agents", "Runs", "Blocks" and "Connections".

- From 1100 px wide, a rail with the names sits at the left. Narrower, a floating bar sits at the bottom.
- Each page has a head in one line: the title, what it counts (for example "3 agents · 3 active"), the tabs of the place, the dot "Live connected" and the main action, such as "New agent" or "Start a run".
- On "Runs" a badge counts what waits for you, for example "2 waiting for you".
- Where a model can run it, "Assistant" sits beside the "?" in each head: ask it about Ergando, or have it create an agent and try it in a dry run. Above the runs and the agents, "Filter with a sentence" filters the list. See [Assistant](assistant.md).
- At the bottom of the rail are the theme switch ("Light", "Dark", "Auto") and the account menu with "Language", "Opaque surfaces", "Install app" and "Sign out". With the bar at the bottom, both sit in the head of the overview. As long as you have not switched "Opaque surfaces" on or off yourself, Ergando follows your system: if it asks for less transparency and your browser passes that on (Chrome and Edge do, Safari and Firefox do not), the surfaces are opaque.
- If the live connection breaks, the dot says "Not connected". The list of runs then says which state it shows and offers "Connect now".

Places with a list show it on the left, the chosen item in the middle and a test, version or "Today" on the right. On a phone each opened item is a page of its own; "Back to the list" leads back.

## Your first agent {#first-agent}

The shortest way from nothing to a working agent:

1. **Source:** Open "Blocks" → "Sources" → "New source". For a first try choose "Manual" or "Fake (demo)", give it a name, choose "Next" and then "Create". See [Sources](sources.md#create).
2. **Agent:** Open "Agents" → "New agent". Fill in "Name", "Description" and "Instruction (instruction)" and pick the tools under "Tools and policy". "Create" saves version 1; the agent starts switched off. See [Agents](agents.md#form).
3. **Trigger:** On the agent's tab "Triggers", add a trigger with "Trigger". Choose your source, write the task and choose "Apply". See [Agents](agents.md#triggers).
4. **Dry run:** Choose "Dry run" in the agent's head. The agent works on the newest items as it would for real, but nothing changes. See [Agents](agents.md#dry-run).
5. **Switch on:** Choose "Switch on" in the dry run, or in the notice above the agent's tabs.
6. **Watch:** Choose "Start a run". With a manual source you give a task and files. The run appears under "Runs". See [Runs](runs.md#run).

## Help in the handbook {#handbook}

This handbook is part of Ergando:

- The "?" in the head of each place opens the chapter for that place and tab in a sheet at the side, without leaving the place. Links to other chapters open in the same sheet.
- From there you reach the handbook page with all chapters and a search. The account menu opens it too.
- The [assistant](assistant.md#ask) searches the same chapters for you and names the one that answers your question.
- Agents read the same chapters over MCP: the operations `handbook.list`, `handbook.get` and `handbook.search` and the resources `ergando://handbook/<lang>/<chapter>`. See [Claude Code](claude-code.md#handbook).

## Ergando as an app {#app}

Ergando can be installed as an app with a window of its own.

- In Chrome and Edge choose "Install app" in the account menu. After the first sign-in on a device, Ergando also offers "Install" once; "Not now" dismisses it.
- In Safari the same menu entry shows the steps: on iPhone and iPad tap Share and then "Add to Home Screen"; on the Mac choose File → Add to Dock…. The app keeps its own storage, so you sign in there once.
- If the server does not answer, Ergando shows "No connection to Ergando" and tries again by itself. "Reconnect" tries at once.
- When a new version is out, Ergando offers "A new version of Ergando" with "Reload".

## Where to find what {#where-to-find}

- [Overview](overview.md): the start page with today's figures, what waits for you, budgets and the month.
- [Agents](agents.md): the list, one agent, the form, triggers, dry run, versions and the trash.
- [Runs](runs.md): the list of runs, one run, starting runs, live view, approvals, escalations and sleeping runs.
- [Sources](sources.md): mailboxes, mail sent to Ergando, webhooks, schedules and manual input.
- [Skills](skills.md): skill bundles with knowledge and scripts.
- [Vault](vault.md): passwords and keys that nobody can read back.
- [Memory](memory.md): files that last across runs.
- [Sandbox](sandbox.md): the container in which an agent runs commands and keeps files.
- [Connections](connections.md): model providers, MCP access, API tokens and webhooks.
- [Assistant](assistant.md): questions and tasks in a conversation, and "Filter with a sentence".
- [Remote CLI](remote-cli.md): Ergando from the terminal.
- [Claude Code](claude-code.md): Ergando from an AI agent over MCP.
- [Concepts](concepts.md): the terms in short.
