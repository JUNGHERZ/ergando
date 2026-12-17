# Claude Code

Ergando is built for agents: everything the web UI can do is also a tool of its MCP server. This chapter shows how to connect Claude Code or another MCP client, how the tools behave and how an agent builds, tests and follows Ergando agents and looks things up in this handbook.

## Connecting {#connect}

There are two ways. claude.ai and Claude Code can sign in with OAuth in the browser, without a token copied by hand; see [Signing in with OAuth](claude-code.md#oauth). Any MCP client, Claude Code too, connects with a token of its own in the header:

1. Signed in with the start token, open "Connections" → "MCP and tokens" and choose "New token". Name it after the client, for example "Claude Code", leave "Full rights like the start token" unticked unless Claude Code should also set up providers, webhooks, the vault or external MCP servers (see [What a client token may not do](#limits)), and choose "Create token". Copy the token; it is shown only now.
2. Copy the command under "Set up in Claude Code" and run it in your terminal with the token in `ERGANDO_TOKEN`:

   ```bash
   export ERGANDO_TOKEN=erg_…
   claude mcp add --transport http ergando "https://ergando.example.com/mcp?lang=en" \
     --header "Authorization: Bearer $ERGANDO_TOKEN"
   ```

3. In Claude Code, `/mcp` shows `ergando` with its tools.

The address carries the language of the web UI (`?lang=en`): the tools then have English titles, such as "List agents", and errors explain themselves in English. Keep the quotes; without them zsh reads `?` as a pattern. Clients that show a server's icon show the Ergando logo.

Every change Claude Code makes names its token, for example "MCP · token “Claude Code”" at an agent's version. "Revoke" under "MCP and tokens" ends its access at once; see [Connections](connections.md#mcp-and-tokens).

## Signing in with OAuth {#oauth}

claude.ai (web, desktop and phone) and Claude Code can connect without a token copied by hand: Ergando asks for the start token on a page of its own and gives the app an access of its own. This needs the server's public address in `ERGANDO_PUBLIC_URL`, https without a path, or http on `localhost` for a test. Without it, "MCP and tokens" says so, and only the way with a token is open.

In claude.ai:

1. Open Settings → Connectors → "Add custom connector".
2. Enter "Ergando" as the name and the "Address" from "MCP and tokens", for example `https://ergando.example.com/mcp?lang=en`.
3. Choose "Connect". Ergando's page opens and asks whether to connect the app; enter the start token and choose "Allow".

In Claude Code:

1. Under "Set up in Claude Code", copy the command "Without a token: sign in in the browser" and run it:

   ```bash
   claude mcp add --transport http ergando "https://ergando.example.com/mcp?lang=en"
   ```

2. In Claude Code, run `/mcp`, choose `ergando` and "Authenticate". The browser opens the same page; enter the start token and choose "Allow".

Before you allow, read the page. Leave "Full rights like the start token" unticked unless you trust the app like the start token; see [What a client token may not do](#limits). "App" says what the app calls itself, or, if Ergando could check its description at its own address, that address with "(checked)". "Returns to" names the host the browser goes back to; for a program on your own computer, such as Claude Code, the page says so. A host you do not know means that someone else is asking: choose "Deny". "Gets" and "Lasts" say what the app may do and for how long.

A request is valid ten minutes, and after five wrong start tokens it ends; the app then starts anew. The start token stays on the page: the app never sees it.

The app then appears under "API tokens" with the badge "OAuth" and its host, and "full rights" when you ticked the box. Its access works only for MCP, may do what a client token with those rights may, renews itself while the app is in use and ends after 30 days without use. "Revoke" ends it at once with all its tokens; to use Ergando again, the app connects anew.

## The tools {#tools}

- **Names:** each operation is a tool, with `_` instead of `.`: `agents.create` is `agents_create`, `runs.approve` is `runs_approve`.
- **Titles** are in the language of the address, for example "List agents" or "Agenten auflisten".
- **Descriptions** come in English with the input schema. Hints mark tools that only read and tools that delete, so a client can ask before deleting.
- **Answers** are the JSON of the operation.
- **Errors** come as a tool result with `isError`, a fixed `code` and a hint in the language of the request; invalid input also lists `issues` with field and reason, so the model can correct itself.
- **Deleting** takes two calls: the first returns a preview and a `confirm_token`, the second passes that token within five minutes.

## A round trip {#round-trip}

This is how an agent like Claude Code sets up an Ergando agent without the UI:

1. `sources_create`: a source, for example `kind: manual`, `cron` or `webhook`. A mailbox with a password needs the start token.
2. `providers_list`: which model providers exist.
3. `tools_list` and `agents_validate`: which tools exist, and whether a draft would save. The check is the same as saving, with field and reason.
4. `agents_create`: the agent with `enabled: false`, instruction, tools, policy and a trigger on the source.
5. `agents_dryrun`: the agent works through the newest items for a test; nothing changes, and each item shows turns, tokens, cost and duration. With `text` and `files` it tests a task instead; with `agent` it tests a draft.
6. `agents_enable`, then `agents_backfill` with the `since` of the dry run, if the items shown should be processed for real.
7. `agents_run`: start a run, with `text` and `files` for a manual trigger.
8. `runs_list` with `agent`, then `runs_get`: what happened, every tool call with its arguments and the cost.

## Following runs {#follow}

The MCP server keeps no open stream. A client asks instead:

- `runs_get` shows a run as it is: status, current step, tokens, cost, the rows of its newest 200 events and `last_seq`.
- `runs_events` with `after` set to `last_seq` returns the rows after it, while `more` is true or until the run has ended.
- `runs_export` gives the whole log as JSON, secrets blacked out and outside content cut.
- `runs_summary` and `system_metrics` sum up runs, costs and the cache.
- `runs_approve`, `runs_deny`, `escalations_resolve`, `runs_message`, `runs_wake` and `runs_signal` act on runs as the UI does; see [Runs](runs.md#operations).
- For pushes instead of asking, `webhooks_create` (start token) subscribes an address; see [Connections](connections.md#webhooks).

## Files and results {#files}

`agents_run` takes files as Base64: `files: { "agenda.xlsx": "<base64>" }`, up to 100 files and 10 MB. A file too large for one tool call goes through `uploads_create`: the client sends it with PUT to the one-time address it returns (within 15 minutes, at most 10 MB), then names it in `agents_run` as `files: { "agenda.xlsx": { "upload": "<upload_id>" } }` within the hour.

The files a run left in `output/` come back with `runs_artifacts`, and each is a resource `ergando://runs/<run>/artifacts/<path>`; see [Sandbox](sandbox.md#results).

## The handbook over MCP {#handbook}

This handbook is available to agents too:

- `handbook_list`: the chapters with title, summary and sections.
- `handbook_get`: one chapter as Markdown.
- `handbook_search`: the sections that contain all search words, the best first.
- Each chapter is also a resource `ergando://handbook/<lang>/<chapter>`, for example `ergando://handbook/en/runs`.

The language follows the request or the parameter `lang`; a chapter missing in one language comes in the other. So you can ask Claude Code "How do I approve a run by mail?", and it looks it up here instead of guessing. The remote CLI has the same as `ergando handbook list`, `ergando handbook get` and `ergando handbook search`.

## What a client token may not do {#limits}

A client token such as the one for Claude Code has standard rights: it may not create or revoke tokens, write model providers or webhook subscriptions, set vault values, save sources with references, grant a sandbox network, add external MCP servers or write libraries; it gets `forbidden`. This keeps a talked-into client from giving itself more power.

If Claude Code, or an app connected with OAuth, should set up such things too, give it full rights: a new token with the box "Full rights like the start token" ticked (then revoke the old one), or for an app, revoke its access and connect it again with the box ticked on Ergando's page. It may then do what the start token may, except creating or revoking tokens and `rekey`. A client with full rights can set secrets and make the server send data anywhere, and a chat can be talked into things by what it reads: give full rights only to a client you trust like the start token. Agents never see the values in the vault, and the content of mails and files reaches models only as marked data, not as instructions. The full list is under [Connections](connections.md#start-token).
