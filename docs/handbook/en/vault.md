# Vault

The vault keeps the passwords and keys that sources, model providers and scripts in a sandbox need. You can set a value, but nobody can read it back, not in the web UI, not over the API and not over MCP.

## References {#references}

A source or a model provider never holds a secret itself, only a reference to it:

| Reference | Where the value comes from |
|---|---|
| `${vault:<vault>/<entry>}` | from the vault, sealed in the database (recommended) |
| `${env:NAME}` | from the server's environment |

References work only in secret fields such as a mailbox's password or a provider's `api_key`. A password in plain text is refused. Values never reach a model, a run's log or a sandbox; only Ergando's core opens them when it connects a source or a provider, and its egress proxy for keys of scripts (see [Keys for scripts](vault.md#environment)).

Only the start token or a token with full rights may set values and save sources and providers with references; see [Connections](connections.md#start-token).

## Vaults {#vaults}

Open "Blocks" → "Vault". On the left are the vaults, each with its count, for example "3 entries · 2 set". A vault is a named folder of secrets, for instance one per team or customer.

To create one, choose "New vault", enter a "Name" (lowercase letters, digits and single hyphens, for example `accounting`) and, if you like, a "Description (optional)", then choose "Create vault".

## Entries {#entries}

The chosen vault lists its entries with "Name", "Kind", "Set", "Last changed by" and "Used in". On a phone they show as cards.

To add an entry:

1. Choose "Entry" in the vault's head.
2. Enter the "Name of the entry", for example `imap-password`.
3. Choose the "Kind": `secret` for a password (such as an IMAP mailbox), `static_bearer` for a fixed key (such as a model provider) or `environment_variable` for a key a script in a sandbox uses (see [Keys for scripts](vault.md#environment)).
4. Type the "New value". "Show what you type" reveals only your own typing.
5. Choose "Set".

"Set value" in a row replaces a value. The old value is gone for good; sources and providers use the new one from their next connection, without a restart. A value holds no control characters such as line breaks; a `static_bearer` key holds visible ASCII characters only, without spaces.

## Keys for scripts {#environment}

An entry of the kind `environment_variable` holds a key for scripts in a sandbox, such as the key of an API. The sandbox sees only a placeholder; Ergando's egress proxy puts the value in where a request goes to one of the entry's hosts. How a script uses it is in [Sandbox](sandbox.md#placeholders).

With this kind the sheet asks for more:

- "Variable": the name a script reads, such as `NOTION_API_KEY`: capital letters, digits and `_`. Names that Ergando sets itself or that steer programs (such as `PATH`, `HTTPS_PROXY` or `NODE_OPTIONS`) are refused. Within a vault a variable belongs to one entry.
- "Hosts": 1 to 20 hosts where the value goes in, such as `api.notion.com`; `*.example.com` for every subdomain.
- "Where the value goes in": "Headers" (the default), "Bodies" or "Both". Never in the path or the query of an address; into a body only without compression and up to 8 MB.
- "New value": at least 8 visible ASCII characters, without spaces. The proxy swaps the value back for its placeholder in every answer, and a shorter one would also replace ordinary text.

The table shows such an entry with its variable, its hosts and where its value goes in, never the value. "Set value" keeps the kind and offers variable, hosts and place again; the placeholder stays, so a script or file that holds it keeps working. The sheet shows the placeholder (`ergando_ph_…`): it is no secret.

An agent uses these entries when it binds the vault under "Vaults for the sandbox" in its form and has the network "Allowlist"; see [Agents](agents.md#form). "Used in" then names it, for example as Agent “reporting”.

## From the forms {#forms}

You rarely need the vault directly. The password field of an IMAP source and the key fields of a model provider and of an external MCP server put the value into the vault when you save:

- a source's password into the vault "quellen" as `<source>-passwort`,
- a provider's key into the vault "anbindungen" as `<provider>-schluessel`,
- the key of an external MCP server into the vault "anbindungen" as `<server>-schluessel`.

The source or provider keeps only the reference. The field then shows "in the vault · set …" and "Set again". Ergando saves the document first and the value second, so a refused source leaves nothing in the vault. An entry that something else uses is never taken over; the value then gets a free name beside it, such as `<source>-passwort-2`.

The login of an external MCP server with OAuth stands in "anbindungen" as `mcp-<server>`, of the kind `mcp_oauth`: Ergando alone writes it when you sign in, so its row has no "Set value": it says so in words, and how the login stands, "Signed in" with how long the access is valid, "Needs a sign-in", or "Renewal failed" with the reason ([Connections](connections.md#external-mcp-servers)).

## Archiving {#archive}

The archive button in a row archives an entry: its value is deleted, the entry stays for the audit, and what names it stops until it gets another value. "•••" → "Archive …" in the vault's head archives the whole vault: every value in it is deleted, the entries stay, and sources and providers that name one of them stop. An archived vault comes back in its own group only: making it again without choosing a group, or signing in an external MCP server of that group that names it, brings it back where it was.

## The master key {#master-key}

Values are sealed with the master key `ERGANDO_MASTER_KEY` from the server's environment. Above the table, Ergando warns when something is off:

- "The master key is missing.": the vault holds values, but the key is not set.
- "The master key does not fit.": the values were sealed with another key; sources and providers that use them stay off.
- Without any key, no value can be set; the fields say so.

Entries sealed under another key show "other key". A deliberate change of the key is made with `credentials.set` and `rekey: true` for each value; `docs/SECRETS.md` describes it.

## Over MCP and the CLI {#operations}

| What | Operation | Remote CLI |
|---|---|---|
| Vaults | `vaults.list`, `vaults.create` | `ergando vaults list`, `ergando vaults create <name>` |
| Entries | `credentials.list` | `ergando credentials list` |
| Set a value | `credentials.set` | `ergando credentials set <vault> <entry>` (asks hidden); a key for scripts with `--type environment_variable --secret-name NOTION_API_KEY --allowed-hosts api.notion.com` |
| Archive | `credentials.archive`, `vaults.archive` | `ergando credentials archive <vault> <entry>` |

The MCP tools have the same names with `_`, for example `credentials_set`. No operation returns a value. Over MCP `credentials_set` counts as destructive, because it replaces a value for good.
