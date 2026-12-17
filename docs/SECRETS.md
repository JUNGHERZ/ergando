**🇬🇧 English** · [🇩🇪 Deutsch](SECRETS.de.md)

# Secrets and the vault

This page describes how Ergando keeps credentials: passwords of mailboxes, keys of model providers, tokens of Notion integrations and the signing secrets of outgoing webhooks. The concepts are in [CONCEPTS.md](CONCEPTS.md), operations in [OPERATIONS.md](OPERATIONS.md).

## The rule

A secret never stands as a value in a document that Ergando stores, shows or logs. A source or provider names it only as a **reference**, and Ergando opens the value only where it builds the source or provider:

| Reference | Where the value comes from |
|---|---|
| `${vault:<vault>/<entry>}` | from the vault, sealed in the database (recommended) |
| `${env:NAME}` | from the core's environment (the `.env`) |

A reference counts only in secret fields whose name contains `pass`, `token`, `secret` or `key` (such as `password` of an IMAP source, `signing_secret` of a Mailverse source, `token` of a Notion source or a skills library, or `api_key` of a provider), that is, exactly the fields every overview masks. In other fields it stays text, and the source says why it does not start. The check rejects a plain-text password. `${vault:…}` opens only entries of the kinds `secret` and `static_bearer`; an `environment_variable` entry is the egress proxy's alone (below). `${env:…}` never reaches Ergando's own secrets (`API_TOKEN`, the admin token `ERGANDO_ADMIN_TOKEN`, `ERGANDO_MASTER_KEY`, `MONGO_URI`, `RUNNER_TOKEN`, `SMTP_PASS` and every other secret of [CONFIGURATION.md](CONFIGURATION.md) but the model keys), in no source, provider, library, MCP server or runner: a runner's token goes with every request to its address.

Only the start token (`API_TOKEN`), or a token with full rights (below), creates or changes sources and providers with a reference, even when the reference stands only in the stored version: whoever sets a reference also decides which host the secret goes to. Skills libraries are created, changed, deleted and synchronised only with the start token or a token with full rights in every case.

## Who may do what

| | Start token | Token with full rights | Standard token |
|---|---|---|---|
| list vaults and entries (never a value) | yes | yes | yes |
| create vaults, set and archive values | yes | yes | no |
| sources, providers and libraries with `${vault:…}` or `${env:…}` | yes | yes | no |
| a network for the sandbox and vaults for an agent or a trigger | yes | yes | no |
| set values under another master key (`rekey`) | yes | no | no |
| create and revoke tokens, give full rights | yes | no | no |

Full rights come from the start token alone: `tokens.create` with `rights: "full"`, the box "Full rights like the start token" in the sheet of a new token, or the same box on the consent page of OAuth ([MCP.md](MCP.md#rights-standard-and-full)). Tokens and OAuth accesses without it have standard rights. A token keeps its rights; to change them, create a new one and revoke the old.

**The risk:** a token with full rights may set secrets and point a source, a provider or a sandbox at any host, so whoever holds it, or talks its client into it, can send a secret wherever they like. A chat can be talked into things by what it reads. Give full rights only to a client you trust like the start token, and revoke the token when it no longer needs them. What it sets names it with its rights: `set_by` and `created_by` say `Token „<name>“ (volle Rechte)`, and the daemon logs when such a token is created, granted or revoked, never with a value. Managing tokens and `rekey` stay with the start token, so that a leaked token cannot make itself a spare or decide which master key the vault trusts.

**The assistant** of the web UI never holds a secret, whatever token it runs with. It prepares a source with a password, a token or a signing secret, or an external MCP server with a key, only as a proposal whose document names an entry of the vault Ergando chose for it (`${vault:quellen/<source>-passwort}`, `${vault:anbindungen/<server>-schluessel}`, as the web UI's forms name them). The person types the value on the card ("Set value", the vault's own sheet, `credentials.set` with their token) and runs the proposal with their token. A value, or a reference of the model's choosing, is refused before anything is proposed. See [the handbook](handbook/en/assistant.md#secrets).

## The vault

A **vault** is a named folder for secrets, for instance one per customer or area (`buchhaltung`, `kunde-mueller`). An **entry** in it has a name, a kind and a value:

| Kind | What for |
|---|---|
| `secret` | a password, for instance for an IMAP mailbox |
| `static_bearer` | a fixed key, for instance that of a model provider |
| `environment_variable` | a value the sandbox sees only as a placeholder and that the egress proxy fills in for allowed hosts |
| `mcp_oauth` | the login at an external MCP server with OAuth, written by Ergando alone and renewed by the core (below) |

An `environment_variable` entry and an `mcp_oauth` entry have fields of their own (below).

**Names and characters**: Vaults and entries are named like all names in Ergando, from lowercase letters, digits and single hyphens (`kunde-mueller`, `imap-passwort`); every vault operation rejects a slash or anything else, so `a` with `b/c` cannot become the same as `a/b` with `c`. A value holds no control characters (line breaks, tabs, null bytes), and a fixed key (`static_bearer`) only visible ASCII characters, without spaces. The same rule holds where a key is used: a bearer key of an external MCP server with other characters (from `${env:…}` or from an entry of the kind `secret`) makes the call answer `need_human` with the reference, never the value, and nothing is sent; an access token an authorization server hands out with such characters is refused. When `credentials.set` sets a value without `type`, an existing entry keeps its kind; a new one becomes `secret`.

**Values can be set, but never viewed.** No operation returns a value, not over MCP either; there is no `credentials.get`. `credentials.list` gives for each entry the reference, the kind, whether a value is set, when and by whom, and where it is used (sources, providers, external MCP servers and skills libraries). No log and no event contains a value; the log only says who set or archived which entry.

**A new value applies at once, without a restart.** After `credentials.set`, Ergando rebuilds the sources and providers whose value has changed; the next connection of a mailbox and the next request to the model use it. A skills library opens its token anew at every sync.

**Archiving deletes the value and keeps the entry** for the audit (name, kind, who set it and archived it, and when). Whatever names it stops and says why (“entry … is archived, its value deleted”, in the caller's language) until the entry gets a value again. An archived vault archives all its entries; created anew, it starts empty.

**No value gets into the sandbox.** Only the core opens values: when it builds a source or provider, when it syncs a skills library, and in its egress proxy for `environment_variable` entries (below). An agent never sees them, not in the prompt, not in a tool result, not as a variable: a sandbox gets an `environment_variable` entry only as its placeholder.

## Keys for scripts in the sandbox (environment_variable)

A script in a sandbox can call an API with a key it never sees. An entry of the kind `environment_variable` names the variable and the hosts the key is meant for; the sandbox gets only a **placeholder** in that variable, and Ergando's egress proxy puts the real value in where a request goes to one of those hosts. This works only for an agent with the network `allowlist` ([RUNTIME.md](RUNTIME.md), The egress proxy); the key goes nowhere else.

| Field | Meaning |
|---|---|
| `secret_name` | the variable, like `NOTION_API_KEY`: capital letters, digits and `_`, not starting with a digit, at most 128 characters; never one that Ergando sets or that steers a program (`PATH`, `HOME`, any `*_PROXY`, `NODE_*`, `PYTHON*`, `LD_*`, `LC_*`, `SSL_CERT_*`, `OPENSSL_*`, `GIT_*`, `SSH_*`, `PIP_*`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `ERGANDO_*`, `RUN_ID`, `WORK_DIR`, `INPUT_DIR`, `OUTPUT_DIR` and others) |
| `allowed_hosts` | 1 to 20 host names like `api.notion.com`, or `*.example.com` for every subdomain (not `example.com` itself); no IP address, no port |
| `injection_location` | where the proxy puts the value in: `header` (in the values of request headers; the default) and `body` (also in a request body); at least one of the two |
| `placeholder` | made by Ergando: `ergando_ph_` and 26 characters from `a`–`z` and `2`–`7`; random, but not a secret |

The value consists of visible ASCII characters only (no spaces) and has at least 8 of them: the proxy swaps it back for its placeholder in every answer, and a shorter one would also replace ordinary text. Set over REST:

```bash
curl -X PUT "$ERGANDO_URL/api/credentials/notion/api" -H "authorization: Bearer $API_TOKEN" -H 'content-type: application/json' \
  -d '{"type":"environment_variable","value":"…","secret_name":"NOTION_API_KEY","allowed_hosts":["api.notion.com"]}'
```

In the remote CLI: `ergando credentials set notion api --type environment_variable --secret-name NOTION_API_KEY --allowed-hosts api.notion.com --value @-` (several hosts comma-separated; `--injection-location '{"header":true,"body":true}'`). Over MCP the tool `credentials_set` takes the same fields. Given again, a field replaces what the entry had; left out, it stays.

The agent binds the vault with `vaults: [notion]` (at most 10, in their order; a trigger cannot change them) and has `policy.network: allowlist` with `allow_hosts: [api.notion.com]`. A script uses the variable as if it held the key: `curl -H "Authorization: Bearer $NOTION_API_KEY" https://api.notion.com/v1/users/me`. `agents.validate` notes when an agent binds such entries without the network `allowlist`, when an entry's hosts lie outside the agent's `allow_hosts`, and when there is no master key.

**The placeholder** is made when an entry first becomes this kind and stays when its value changes, so a script or a file in the sandbox that holds it keeps working. `credentials.list` shows it with `secret_name`, `allowed_hosts` and `injection_location`, never the value, and `used_in` names the agents that bind the vault (`agent:<name>`). Within one vault a variable belongs to one entry. If two vaults of an agent have an entry for the same variable, the first vault in the agent's order wins; the run's log says which one it shadows, and `agents.validate` says so beforehand. Such an entry never resolves as `${vault:…}` (that stays with `secret` and `static_bearer`): it is the proxy's alone.

**Where the value goes in:** only in requests over HTTPS on port 443 to a host that both the entry's `allowed_hosts` and the run's `allow_hosts` cover, only in runs whose agent binds the vault, in the values of request headers (with `header`) and in the body (with `body`: up to 8 MB, `Content-Length` computed anew; the proxy holds at most 64 MB of such bodies at once, one run at most a quarter of that (16 MB, never less than one body of 8 MB), counted by the bytes that came; a body whose length does not fit, or that outgrows the room while it comes, goes on unchanged with `kept: body_busy`, and one that has not come whole within 30 s is refused with 408, nothing of it sent on). Never in the request line: a placeholder in the path or the query goes on unchanged, and the run's log says so. A body with a `Content-Encoding` (compressed) goes on unchanged, with the placeholder, and the event says why. A placeholder where its entry does not allow it goes on as it is, neither replaced nor removed. Over plain `http://` nothing is put in.

**Answers are cleaned:** Where the proxy put a value in, it asks the server for an uncompressed answer (`Accept-Encoding: identity`). Every value of the connection's entries in the headers and the body of the answer becomes the placeholder again while the answer streams (server-sent events too). A compressed answer (gzip, deflate, br, zstd) is unpacked and passed on uncompressed; one in an encoding the proxy cannot read ends with 502 and an event. **The limit of this:** the proxy finds a value only as it is. If a server repeats it in another form — Base64, URL- or JSON-escaped, split up, hashed — it reaches the sandbox that way. An API that echoes keys like that does not suit this kind.

**Clients:**

- curl, Python (`urllib`, `requests`, `httpx`), Node (`fetch`, `https`), git and pip follow the variables Ergando sets for such a command (`HTTPS_PROXY`, `NODE_USE_ENV_PROXY=1`, the egress CA in `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, `PIP_CERT`). Node 22 would say on stderr of every command that its proxy support is still experimental (`UNDICI-EHPA`); Ergando silences that one warning with `NODE_OPTIONS=--disable-warning=UNDICI-EHPA` (an image's own `NODE_OPTIONS` give way to it in these commands).
- A client that ignores `HTTPS_PROXY` reaches nothing (in mode `dev` the internet directly, without a value; [OPERATIONS.md](OPERATIONS.md)).
- A client with a certificate list of its own or with certificate pinning refuses the proxy's certificate; point it at `/skills/.ergando/ca-bundle.pem`.
- Through the proxy only HTTP/1.1 reaches the server. A WebSocket (Upgrade) is refused on a connection where a value could go in; it works only through a plain tunnel, to a host without an entry.
- Clients that sign their requests themselves (AWS SigV4 and the like) or first exchange a key for a token cannot work with a placeholder: those stay tools of the core.
- Through a plain tunnel (a host without an entry) the client's TLS name must be the host it asked for; a client that offers Encrypted Client Hello is refused (Chromium sends it by default: `--disable-features=EncryptedClientHello`).

**The run's token in output:** a command can print the proxy's address with the run's token (`env`), and a verbose client its `Proxy-Authorization` header with the token in Base64 (`curl -v`). Both forms become `[Proxy-Token]` in what the run's log and the model see, also split over two pieces of output (the Base64 form too). A few characters at the edges of the Base64 form stay; they hold a few bits of the token, never the token.

**What stays open:**

- **The egress CA has no name constraints.** Its certificate does not limit the names it may sign for: whoever held its key could sign for any host. The key never leaves the core (sealed with the master key, opened only in the proxy), the proxy signs only for hosts a run may reach, and only sandboxes trust the CA, whose traffic goes through that proxy anyway. A constraint would have to name every host of every agent and change with each of them, while the CA is made once for all of them. The way to it is a CA per run, held in memory and constrained to the hosts of that run's entries; but the runs of an agent share its sandbox (`max_parallel` can be above 1), and the one CA file in it cannot carry two runs' CAs at once without more work.
- **Parallel runs share a sandbox.** The restart before another run's first command does not happen while a command of another run of the same agent runs (`max_parallel` above 1): a process of one of them can then read the other's token in `/proc`. An agent that needs that separation keeps `max_parallel` at 1 or gives each run its sandbox (`sandbox.scope: run`).
- **Inside a plain tunnel** the proxy sees the TLS name, not the `Host` the client sends inside its TLS; a front that routes by that alone takes the bytes where it says. A second ClientHello after a HelloRetryRequest is not read again.

## Logins at external MCP servers (mcp_oauth)

Ergando signs in at external MCP servers with OAuth ([MCP.md](MCP.md#external-mcp-servers)). The login stands in an entry of the kind `mcp_oauth`, by default `${vault:anbindungen/mcp-<server>}` (the vault is made when it is missing).

- **What it holds, sealed:** the client Ergando is at the authorization server (its `client_id`, a secret where the authorization server gave one), the authorization server with its endpoints, the access token, the refresh token and when the access runs out. It is one value, sealed like every other one (`credential:<vault>/<entry>`), never in clear in the database.
- **What shows:** `credentials.list` and `mcp_servers.get` give, under `oauth` or `login`, the server, the state (`ok`, `needs_login`, `refresh_failed`, `wrong_key`), the authorization server (`issuer`), the scope, when the access runs out and when it was last renewed, and how Ergando registered there (`cimd`, `dcr`, `manual`); never a token.
- **Who writes it:** Ergando alone, at the sign-in and at every renewal. `credentials.set` refuses such an entry (400 `oauth_only`), and `${vault:…}` never opens one, so no source or provider can borrow the token. Archiving the entry, or deleting its server, deletes the tokens; the server then needs a new sign-in. A client Ergando registered stays in the entry when a login ends, so signing in again does not register anew.
- **The sign-in:** `mcp_servers.login` (start token or a token with full rights) answers a one-time link to Ergando, `ERGANDO_PUBLIC_URL/oauth/mcp-login/<key>`, never the authorization server's address. The key stands in the database only as a SHA-256 hash (collection `mcp_logins`) and works once, for 15 minutes. Opened, the link makes the state and the PKCE verifier (S256; the state as a hash, the verifier sealed) and sends the browser on without a referrer; the authorization server's answer comes back to `ERGANDO_PUBLIC_URL/oauth/mcp-callback`, where Ergando checks the state and the `iss` (RFC 9207), exchanges the code and seals the tokens. An answer without `iss` fails the sign-in, whatever the authorization server's metadata announce (a mix-up: a server whose metadata send the browser to another authorization server would get that one's code and the verifier); only the start token can allow such answers for one server (`iss_optional: true`), for an authorization server that sends no `iss` and a server one trusts. The link is meant for a human: it goes to the web UI, the API and the CLI, never into a run or a tool result.
- **Renewal:** the core renews an access token before a call when less than a minute is left, or less than half its lifetime for one that lives under two minutes (Ergando also notes when a token came: a token of 60 seconds is renewed about every 30 seconds, not on every request), and once after a 401. Two runs or two processes never renew the same entry at once: in one process the second waits for the first's result, across processes a short lease on the entry (20 seconds) decides, and the write goes only over the revision it read. So the newer refresh token is never lost when the authorization server rotates it, and one that is not rotated stays. A refresh token the authorization server refuses (`invalid_grant`) ends the login: the tokens are deleted, the state is `needs_login`, and a run that calls one of the server's tools escalates with the reason. Any other failure keeps the tokens and says `refresh_failed`.
- **Nowhere else:** no token, code, verifier or client secret stands in a log line, an event, the bus, an error text or an answer; the tests look for them in every collection, every event and every log line.

## Sealing and the master key

Every value is stored sealed with AES-256-GCM in the collection `credentials`, under `ERGANDO_MASTER_KEY` (32 bytes as Base64 or hex, for instance generated with `openssl rand -base64 32`). The key lives only in the core's environment, never in the database and never at the runner. A sealed value is bound to its entry (`credential:<vault>/<entry>` as additional data): copied into another entry, it cannot be opened. It carries the fingerprint of the key that sealed it (twelve characters of a hash, nothing of the key itself).

This way Ergando recognizes a wrong key at once instead of failing somewhere later:

- `vaults.list` gives the state of the master key: `ok`, `unused` (nothing sealed yet), `missing` (values there, key missing) or `wrong` with the fingerprint under which the values were sealed.
- `credentials.list` marks every entry that is sealed under another key (`wrong_key: true`).
- A source or provider with such a reference does not start and says: “ERGANDO_MASTER_KEY does not match the stored secrets (they were sealed with key …)”. It signs in nowhere.
- The daemon says so in its log at startup.

The master key belongs in the backup of the `.env`, separate from the database. **Changing the key:** put the new one into the `.env` and restart, then set every value again with `credentials.set` and `rekey: true` (a value set anew replaces the old one under the new key; only the start token sends `rekey`, a token with full rights gets 403); until then the sources and providers that name one of the old values stay off. Without `rekey: true`, `credentials.set` rejects every value (409 `vault_rekey_needed`) as long as values are stored under another key: a mistyped key must not seal new values under itself that no longer open after the correction. `vaults.list` then lists every foreign key in `master_key.foreign_keys` with the number of its values, and `master_key.configured` says whether `ERGANDO_MASTER_KEY` is set at all; with a wrong key the web UI sets no value and points to this way. The signing secrets of outgoing webhooks cannot be set anew; their subscriptions are created again.

**Tenants:** each tenant's vault is sealed with a key of its own, derived from `ERGANDO_MASTER_KEY` with HKDF-SHA256 and the tenant's id; the master key alone opens no other tenant's value, and a value copied into another tenant's collection opens nowhere. The default tenant's values are sealed with the master key itself. Changing the master key changes every tenant's key: each tenant sets its values again with `rekey: true`. `${env:…}` references read the installation's environment and are the default tenant's alone; another tenant's sources, providers, libraries and MCP servers name their secrets in its vault, and saving one with `${env:…}` is refused (403 `tenant_env_ref`). A runner sees the data and the run tokens of the tenants it serves: their sandboxes' files lie on its host, and its commands carry their runs' tokens to the egress proxy. A runner added as data serves the default tenant only unless its `tenants` name others (`*`: every tenant); name only the tenants whose data its host may see.

**Groups:** a vault belongs to a group of its tenant, and an agent binds only vaults of its own group. A token limited to groups lists, creates, sets and archives only in the vaults of its groups, and a source or MCP server it saves may name only those (a vault of another group answers 404, as an unknown one). The web UI and the assistant put a typed password, key or OAuth login of a thing into the vault of the thing's group: `quellen` and `anbindungen` in the default group, `quellen-<group>` and `anbindungen-<group>` in another, made in that group when missing.

## Operations

| Operation | Who | What |
|---|---|---|
| `vaults.list` | any token | vaults with the number of entries and of values set, plus the state of the master key |
| `vaults.create` | start token or full rights | create a vault (or an archived one anew) |
| `vaults.archive` | start token or full rights | in two steps (`confirm_token`): delete all values, the entries stay |
| `credentials.list` | any token | entries (of one vault or of all), without values, with `used_in`; for `environment_variable` its fields and placeholder |
| `credentials.set` | start token or full rights; `rekey` only the start token | set a value; the entry comes into being with it, an archived one comes back; for `environment_variable` with `secret_name`, `allowed_hosts`, `injection_location` |
| `credentials.archive` | start token or full rights | in two steps: delete the value, the entry stays |

A value has at most 64 KB. Over REST (example with the start token):

```bash
curl -X POST "$ERGANDO_URL/api/vaults" -H "authorization: Bearer $API_TOKEN" -H 'content-type: application/json' -d '{"name":"buchhaltung"}'
```

```bash
curl -X PUT "$ERGANDO_URL/api/credentials/buchhaltung/imap-passwort" -H "authorization: Bearer $API_TOKEN" -H 'content-type: application/json' -d '{"type":"secret","value":"…"}'
```

After that the source names `password: ${vault:buchhaltung/imap-passwort}`, and the `.env` no longer needs the password. The value stands only in the JSON body; Ergando rejects it in the address (`?value=…`) with 400 `body_only`, because addresses end up in proxy logs and histories. A value in the call still ends up in the shell history; it is better to have the script read it from a file or from an input without echo. Over MCP the tools are called `vaults_list`, `credentials_set` and so on ([MCP.md](MCP.md)); `credentials_set` counts as destructive there, because it replaces a value for good.

**From the web UI** a source's password goes into the vault `quellen` as `<source>-passwort` (the signing secret of a Mailverse source as `<source>-secret`, and the token of a Notion source too), a provider's key into `anbindungen` as `<provider>-schluessel`. The form saves the document with the reference first and only then the value: if the server rejects the source, nothing is in the vault. It never takes over an entry that another source or provider names or that stands unused (for instance from a deleted source); the value then gets a free name next to it (`<source>-passwort-2`).

## What else Ergando protects

- **Error texts:** Errors of a provider (also answers of the other side that repeat a key) leave the router without the key and its parts; an unusable key, also one from the environment or `LLM_API_KEY`, leaves the provider off with a reason instead of building a client. An unexpected error while opening a value appears only in the server log; to the outside it says that the value could not be opened.
- **Export and webhooks** black out the run's row as well.
- **Every secret field** holds exactly one whole reference and is resolved exactly once; a value from the environment that looks like a vault reference is not read again.
- **Concurrency:** Setting and archiving run as transactions on the vault's document, and an archived vault gives out no value any more; sources and providers are rebuilt in one round at a time, and a running run fetches its provider anew on every request, so a new value applies from the next request on and an archived one stops the run.
- **Sealed values** open only in the complete format (version 1, 12-byte IV, 16-byte tag); a damaged one reports “cannot be read, set it again”.
- **OAuth for MCP clients** (claude.ai, Claude Code): access tokens (`erg_oat_…`, valid one hour and only at `/mcp`), refresh tokens (`erg_ort_…`, replaced on every use), codes and pending requests stand in the database only as SHA-256 hashes, like client tokens, and never in a log, an event or an error. The start token entered on the consent page is compared in constant time and written nowhere; the app never sees it. A refresh token used a second time ends its whole access ([MCP.md](MCP.md)). An access with full rights (the box on the consent page) may set values like a token with full rights; its access tokens and their renewals carry the rights, never more.
- **Notion**: the integration's token never appears in an error, a log, an event or the answer of a tool; errors from Notion that repeat it lose it. A library's ZIP files come only over https from public addresses, pinned to the addresses checked, without redirects and with a size cap, so a file entry that points elsewhere reaches no internal service. Only a person releases a library's entry: to know Ergando's own bots, a sync opens the token of every Notion source too, only to ask Notion once which user it acts as (`users/me`; kept per token while the process runs, never stored). Another integration's bot it knows only when the library's integration may read users: give it the capability “Read user information without email addresses” in Notion's integration settings, or such a bot's edits count as a person's.

## Further reading

- Concepts (source, provider): [CONCEPTS.md](CONCEPTS.md)
- Operations and the master key: [OPERATIONS.md](OPERATIONS.md)
- Outgoing webhooks and their signing secrets, the egress proxy: [RUNTIME.md](RUNTIME.md)
- The egress proxy's networks and its relay: [ARCHITECTURE.md](ARCHITECTURE.md), its settings: [OPERATIONS.md](OPERATIONS.md)
- API reference: [API.md](API.md)
- Ergando over MCP (Claude Code and other agents): [MCP.md](MCP.md)
- How to use it, in the handbook: [handbook/en/vault.md](handbook/en/vault.md)
