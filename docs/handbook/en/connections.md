# Connections

Under "Connections" you set up the model providers your agents use, the access for MCP clients with their API tokens, webhook subscriptions that tell other systems about runs, the external MCP servers whose tools your agents use, and the runners their sandboxes run on. Most changes here need the start token.

## Models {#models}

The tab "Models" lists the model providers on the left. The default provider from the server's environment comes first and is view only: agents without a provider use it, and it is changed in the server's environment, not here.

To add a provider:

1. Choose "New provider", pick the kind and a name, then "Next".
   - "Anthropic Messages": Anthropic directly, Requesty and any router for the Anthropic Messages API, with thinking, effort and prompt caching in full.
   - "OpenAI-compatible": OpenAI, OpenRouter, LiteLLM, Ollama, vLLM; tools as function calling, effort as `reasoning_effort` where the model knows it. A Claude model there (its name contains "claude") gets the same cache breakpoints as on the Anthropic route, so prompt caching works through OpenRouter, Requesty and LiteLLM too; enter "Cache write" in its prices.
2. Fill in "Address (base_url)" (https; plain http only for local endpoints) and "Key (api_key)". The key goes into the vault "anbindungen" on saving; the provider keeps only the reference. Leave it empty for local endpoints without a key.
3. If needed: "Model prefix" (only for routers, for example `anthropic/` at Requesty) and "Fallback provider" (of the same kind; it takes over a turn when this one does not answer).
4. Under "Prices per model" choose "Add a model" and enter "Input", "Output", "Cache write" and "Cache read" in US dollars per million tokens. Without prices the cost of runs stays unknown.
5. Choose "Create".

The head of a provider says how many agents use it. "Test" makes one small call ("The test asks the model briefly; that costs a few tokens.") and shows answer time, how many models `models.list` reports, the share of input from the cache and the answer. A provider that agents still use cannot be deleted. In the agent's form you then pick provider, model and thinking level; see [Agents](agents.md#form).

## MCP and tokens {#mcp-and-tokens}

The card "Ergando as an MCP server" says: "Everything this UI can do, an MCP client can do too". It shows the "Address" of `/mcp`, the command under "Set up in Claude Code" to copy (both with the language of the UI, `?lang=en`), the "Language" of the tool titles, the "Parity" (how many operations, each a REST route and an MCP tool) and where they are described. How to connect Claude Code is in [Claude Code](claude-code.md#connect).

With `ERGANDO_PUBLIC_URL` set, the card also shows the steps "In claude.ai (web, desktop, phone)", and under "Set up in Claude Code" first the command "Without a token: sign in in the browser", then the one "Or with a token of its own (right)". Both sign in with OAuth on a page of Ergando that asks for the start token; see [Signing in with OAuth](claude-code.md#oauth). Without the address a note says that only the way with a token is open.

"API tokens" lists the client tokens with "Name", "Created" and "Last used", including the door: REST, MCP or web UI.

1. Choose "New token" and enter who uses it, for example "Claude Code" or "n8n".
2. Leave "Full rights like the start token" unticked, unless the client should also change model providers, webhooks, the vault, networks for sandboxes, external MCP servers and libraries. Ticked, a warning says what that means; see [Start token and client tokens](#start-token).
3. With more than one group, tick under "Only these groups" the ones the token may reach; without a choice it reaches every group. See [Groups](concepts.md#groups).
4. Choose "Create token". The token is shown only now; copy it into its client and confirm with "I have copied it". A token with full rights says so once more: keep it like the start token.

"Revoke" in a row asks first. Then calls with this token are refused, and an open live stream ends; it cannot be undone. Give every client a token of its own: versions and the audit then name it, and you can revoke it alone. Ergando keeps tokens only as a hash.

A token with full rights carries the badge "full rights" in the list, one limited to groups the names of its groups. A token keeps the rights and groups it was made with: for others, create a new token and revoke the old one.

Below the card "Ergando as an MCP server", "Groups" lists the tenant's groups with "Name" and "ID". "New group" asks for "ID" and "Name" and creates it with "Create group"; the pencil renames a group, the bin deletes an empty one no token is limited to. Signed in with a token limited to groups, you see neither "Groups" nor "New token", but a note that a token reaching every group manages both.

An app connected with OAuth stands in the same list, with its name, the badge "OAuth" ("full rights" too when the box was ticked on Ergando's page) and the host it returns to ("checked" when Ergando checked the app's description at its address). Its access lasts while the app uses it, up to 30 days after the last use; an ended one says "expired". "Revoke" asks "Revoke the access of …?" and ends the access with all its tokens; the app then has to connect anew.

## Webhooks {#webhooks}

The tab "Webhooks" holds the "Webhook subscriptions". A subscription tells an address when runs end, fail, escalate or wait for an approval.

1. Choose "New subscription".
2. Enter the "Address" (https only; internal addresses are refused) and a "Description".
3. Choose the "Events": `run.finished` (any end), `run.failed`, `run.escalated`, `run.waiting_approval`. Under "Only for agents" pick agents, or none for every agent.
4. Choose "Create subscription". The "Signing secret" is shown only now; copy it into the receiving system and confirm with "I copied it".

A chosen subscription shows "Send test" (a signed ping with one try, for example "Ping delivered: 200 in 85 ms") and "Delete subscription". Events and agents are chips that save when you switch them; "For all agents" makes the subscription hold for every agent. "Deliveries" lists "Time", "Event", "Run", "Answer", "Tries" and "delivery_id", read anew every 10 seconds. A failed try comes again, waiting longer each time, for up to 24 hours. In the list a dot shows the newest delivery: green arrived, red failed, yellow on its way.

Each delivery is a POST with the run's snapshot, signed with HMAC-SHA256 in the header `X-Ergando-Signature` (with a timestamp); `X-Ergando-Delivery` stays the same in every try, so the receiver can spot doubles.

## External MCP servers {#external-mcp-servers}

The tab "External MCP servers" lists the MCP servers whose tools your agents use: a wiki, a ticket system, a service of your own. It is the other direction from "MCP and tokens": there a client uses Ergando, here Ergando is the client. Ergando calls these servers itself, from the core, never from a sandbox; an agent's sandbox network does not matter for them. In the list a dot shows the state: green ready, yellow a sign-in or the pinned tools missing, red a login that could not be renewed.

To add a server:

1. Choose "New MCP server" (the + above the list).
2. Enter a "Name" (lowercase letters, digits and hyphens, at most 30 characters; its tools are called `mcp.<name>.<tool>`), the "Address" (the server's Streamable HTTP address, https only; the old HTTP+SSE transport is not supported) and a "Description".
3. Choose the "Sign-in":
   - "No sign-in" for a server that needs none.
   - "Key": type the key, or a reference `${vault:…}` or `${env:NAME}`. A typed key goes into the vault "anbindungen" as `<name>-schluessel` on saving; the server keeps only the reference.
   - "OAuth" for a server with a sign-in of its own (Notion, for example). "Scope" is optional. "Client id" and "Client secret" only for a server that offers no registration: the client you registered there by hand, with the redirect address `ERGANDO_PUBLIC_URL/oauth/mcp-callback`. Leave "Allow answers without iss" off unless the server's authorization server sends no `iss` ("Test" tells you) and you trust the server: without `iss`, Ergando cannot tell its answer from that of another authorization server, and a server with false directions could get the code and verifier of a sign-in there. With the box off, such a sign-in fails and the tab says why.
4. Choose "Add server".

**Signing in (OAuth):** "Sign in" opens the server's sign-in page in a new tab. Ergando finds the server's authorization server, registers itself there where the server allows it, and keeps the login in the vault entry `anbindungen/mcp-<name>` (kind `mcp_oauth`, see [Vault](vault.md)); it renews the access by itself. The link behind the button works once and for 15 minutes, and it is meant for you, never for an agent. After the sign-in the tab says so, and the server's page shows "Signed in" with the authorization server, the scope and how long the access is valid. If the sign-in fails, because the authorization server refuses or its answer does not fit, the page says so with the reason, and the server keeps "The last sign-in failed" with the time and the reason above its facts until a sign-in succeeds (`last_login` in `mcp_servers.get`). When you come back to Ergando's window, the page reads the server anew. If the server's page shows "answers without iss allowed" under "Sign-in", the box above is on. If renewing fails ("Renewal failed"), choose "Sign in again"; until then a run that calls one of its tools stops and waits for a human, with the reason. Signing in needs `ERGANDO_PUBLIC_URL` and the master key.

**Test and pin:** "Test" connects to the server and lists its tools: the server's name and version, how many tools it offers, and against the pinned list what is "New", "Changed" and "Gone". For each new or changed tool it shows whole what a model gets after the pin: the description with its line breaks and the input schema as code; for a changed tool the pinned version ("before") and the server's ("now") side by side. Agents never see the server's live list, only the **pinned** one: "Pin" takes the list the test showed. A server that changes a tool or its description later changes nothing for your agents until you test and pin again, so it cannot slip new instructions into an agent unseen. If the list changed between the test and the pin, nothing is pinned and the page shows the new list. A tool that is gone at the pin becomes a finding of every agent that names it.

"Pinned tools" lists each tool with Ergando's name, its class and its description (two lines; "Show more" shows the rest). The class says how often a call may run: "read only" (it also runs in a dry run), "repeatable" (it may run again) and "at most once" (it never runs twice, like a sent mail; a call whose outcome is unclear after a crash goes to a human). The server's annotations decide the class; over the API (`classes` in `mcp_servers.update`) you can set one per tool ("set by hand"). A description longer than 8,000 characters is cut with a visible mark ("cut"). "Used by" names the agents with its tools. Without "Switched on" agents do not see the server's tools, and nothing is deleted.

**In the agent's form** the pinned tools of each server stand under "Tools" in a field of their own, "MCP server “<name>”". They count like other tools: a trigger and a skill bundle can only narrow them, and "Approval needed for" offers them too, with the server's name. Only the start token or a token with full rights gives an agent tools of a server that signs in (key or OAuth); a client token may keep them when it changes the agent. See [Agents](agents.md#form).

"Delete server" first asks the server what deleting takes and shows it: the agents whose tools name it now, with the tools, and the login's vault entry; it then deletes exactly what it showed. Agents that name its tools keep the names; saving them shows the tools as unknown until they are removed. The login's vault entry is archived with the server.

## Runners {#runners}

The tab "Runners" lists the machines your agents' sandboxes run on. The first is always the implicit runner `default`: the runner of `RUNNER_URL`, or the Docker of this machine. Its address and token come from the server's environment; here you can give it a description, attributes and limits, but you cannot delete it. Every other runner is a runner process on another host that Ergando reaches over HTTPS with a token of its own; how to set one up is in the operations guide (OPERATIONS, "Runners on other hosts"). In the list a dot shows the state: green ready, yellow its sandbox image being built, red unreachable or unusable (its token cannot be opened), grey switched off or not looked at yet. Below the list stands how a new sandbox chooses among the runners an agent allows: "least loaded" (the default), "first that fits" (in the order the agent names its runners, otherwise by priority, then name; when it is full, the next one) or "in turn". `ERGANDO_RUNNER_STRATEGY` sets it for the installation; an agent can choose its own.

To add a runner:

1. Choose "New runner" (the + above the list).
2. Enter a "Name" (lowercase letters, digits and hyphens; agents name it so), the "Address" (https, the reverse proxy on its host ends TLS; plain http only inside a private network) and the "Token": the runner's `RUNNER_TOKEN`. A typed token goes into the vault "anbindungen" as `<name>-token` on saving; the runner keeps only the reference. `${vault:…}` or `${env:NAME}` stays a reference.
3. If you like, "Location" and "Node" (where it stands and on which machine), "Labels" (what it offers besides, for example `gpu`), "Sandboxes at most" (empty: no limit but its load) and "Priority" (lower first where the order counts; empty 100).
4. Choose "Add runner".

The runner's page shows what its last look found: the state with the reason, the version, the architecture, whether it offers the network allowlist ("enforced", "cooperative", or "off" with the reason; only a runner that reaches Ergando's egress proxy takes sandboxes with the allowlist) and the public network, and under "Load" its sandboxes (placed here, running, and the limit), the commands running now, the processors with their load, memory and disk. Ergando looks at every runner every 20 seconds; "Test" looks now and says how long the answer took. "Sandboxes here" lists the sandboxes placed on it, "Named by" the agents whose sandbox or trigger names it.

With "Takes new sandboxes" switched off the runner drains: it takes no new sandboxes, and those it has keep running; an agent's sandbox stays where its home is. "Delete runner" is refused while an agent or a trigger names the runner; otherwise the dialog names the agents' sandboxes that live there. They are stranded afterwards: their agent's runs escalate until you start each anew on its card (see [Sandbox](sandbox.md#runners)). A run's sandbox there begins anew elsewhere. The runner itself and its sandboxes' files stay on its host.

Runners belong to the whole installation and are managed in the default tenant. There the form also has “All tenants” and “Tenants”: with “All tenants” switched on, every tenant may place sandboxes on the runner; otherwise only the tenants you name, and with none named only the default tenant (the implicit runner `default` serves every tenant until you name some). An agent's sandbox of a tenant the runner no longer serves is stranded then (see [Sandbox](sandbox.md#runners)). A runner sees the data and the run tokens of the tenants it serves, so name only those whose data its host may see. “Delete runner” is refused as well while an agent of another tenant names the runner; the message counts such agents without naming them. In another tenant, and with a token limited to groups, the tab only shows the runners you may use, with their state, attributes and load, without address and token, and with a token limited to groups only the agents and sandboxes of your groups on them; adding, testing, editing, switching and deleting are not there.

## Start token and client tokens {#start-token}

The start token (`API_TOKEN` in the server's environment) may do everything. A client token has standard rights: it may read everything and change agents, triggers, runs, skill bundles and memory. Only the start token, or a token with full rights, may:

- create, change and delete model providers,
- create, change, test and delete webhook subscriptions,
- add, change, pin and delete external MCP servers and sign in to them, and give an agent tools of a server that signs in,
- add, change and delete runners,
- create and archive vaults, and set and archive values,
- save sources and providers with a password or another reference (`${vault:…}`, `${env:…}`),
- give an agent or a trigger a network for its sandbox (a list of hosts or public) or vaults,
- create, change, delete and sync skills libraries.

Only the start token, never a token with full rights, may create and revoke tokens, give full rights and set values under a new master key (`rekey`). So no token can make itself a spare that outlives its revocation.

A standard client token that falls into the wrong hands can neither make itself a new token nor send secrets to a host of its choosing. A token with full rights can do the latter: whoever holds it, or talks its client into it, may set secrets and make the server send data anywhere, and a chat can be talked into things by what it reads. Give full rights only to a client you trust like the start token, for example your own Claude Code, and revoke its token when it no longer needs them. Versions and the audit name such a token with "(full rights)".

## Over MCP and the CLI {#operations}

| What | Operation | Remote CLI |
|---|---|---|
| Providers | `providers.list`, `providers.create`, `providers.update`, `providers.delete` | `ergando providers create --provider @provider.yaml` |
| Test, models | `providers.test`, `models.list` | `ergando providers test --name <provider>` |
| Tokens | `tokens.list`, `tokens.create`, `tokens.revoke` | `ergando tokens create --name claude-code` (`--rights full` for full rights) |
| Webhooks | `webhooks.list`, `webhooks.create`, `webhooks.update`, `webhooks.delete` | `ergando webhooks create --url https://hooks.example.com/ergando --events run.failed` |
| Test, deliveries | `webhooks.test`, `webhooks.deliveries` | `ergando webhooks deliveries` |
| External MCP servers | `mcp_servers.list`, `mcp_servers.get`, `mcp_servers.create`, `mcp_servers.update`, `mcp_servers.delete` | `ergando mcp_servers create --name wiki --url https://mcp.example.com/mcp --auth oauth` |
| Test, pin, sign in | `mcp_servers.test`, `mcp_servers.pin`, `mcp_servers.login` | `ergando mcp_servers test wiki` |
| Runners | `runners.list`, `runners.get`, `runners.create`, `runners.update`, `runners.delete` | `ergando runners create --name home --url https://runner.example.com --token '${vault:anbindungen/home-token}'` (`--tenants '*'` for every tenant) |
| Test a runner | `runners.test` | `ergando runners test home` |

The MCP tools have the same names with `_`, for example `providers_test`.
