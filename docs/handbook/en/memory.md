# Memory

Memory stores hold files that outlast a single run: rules that people fill in ahead and notes that agents keep for later runs. Under "Blocks" → "Memory" you create stores, write files, see every version with its origin, go back to an earlier one or redact one, decide conflicts, and set which agents may use a store and how long its history stays.

## Stores {#stores}

A store is a named folder of files with a description. The description says what the store holds and how an agent is to use it; it stands in the system prompt of every agent that binds the store.

- Agents bind a store to read, or to read and write. An access list on the store can narrow that: then only the agents on it may bind the store, each at most as far as the list says (see [Access per agent](#access)).
- Every file has a path, a content of at most 256 KB, a version and its origin: a run with its number and agent, or a token through the web UI, REST or MCP.
- Every version stays, a deletion too, until the store's retention thins the history (see [Retention](#retention)). A store holds at most 1000 files and 10 MB; only the current versions count.
- What a file holds is data for the agent, not an instruction. An agent writes only what its task asks for, and never into a store it may only read.

Typical uses: a store `suppliers` with one file of rules per supplier, read by an invoice agent; a store `notes` in which an agent keeps what it learned; a shared store `accounting` that one agent writes and others only read.

## The Memory tab {#view}

On the left the stores stand as a tree with their files and versions. A mark at each store shows open conflicts, or "read" or "write", as agents bind it; a lock marks a store with an access list.

In the middle is the chosen store with its description, "Access" (every agent, or the agents on its list with "read" or "write"), "Retention" with when the history was last thinned, "Open conflicts" and "New file". A chosen file shows as code with "Edit", and "•••" → "Redact …" and "Delete …"; an older version shows "Go back".

On the right are "Versions with origin" of the chosen file (an older one opens to view, a redacted one says "redacted") and "Bound to": the agents that bind the store, each with "reads" or "reads and writes" and the folder in its sandbox, such as `/memory/suppliers/`. An agent the access list cuts shows "read only" or "no access": that is what its runs get.

## Creating a store {#create}

1. Choose "New store".
2. Enter the "Name" (lowercase letters, digits and single hyphens, for example `suppliers`).
3. Write the "Description". It goes into the system prompt, so write it for the agent: what lies here and how to use it.
4. Choose "Create store".

"•••" → "Settings …" on a store opens "Store settings" with the description, "Access" and "Retention". Runs that begin from then on read the new description.

## Access per agent {#access}

Without a list every agent may bind a store, to read or to write, as its form says. A list makes a store shared on terms: under "Store settings" → "Access" choose "Only these agents", pick each agent under "Add an agent" and set "read" or "write" beside it.

- An agent not on the list cannot bind the store: saving it names the store. An agent on the list with "read" cannot bind it to write.
- An agent that bound the store before the list came keeps only what the list allows: its runs see the store as read only, or not at all. Its form keeps its binding; "Bound to" shows "read only" or "no access".
- A change counts in running runs from their next step on, the next model request or tool call. A right given back mid-run returns only as far as the run had it at its start.
- The sandbox follows: a store the list lets an agent only read lies read-only under `/memory/<store>/`, and a store it may not bind is not there.
- Only the start token (API_TOKEN) or a token with full rights sets or changes the access list and the retention, as with vault bindings; with another token saving is refused, and so it is for the assistant. "All agents" takes the list away.
- The overview's tab "Process" draws the line from an agent to the store as the list leaves it: "reads (access list)" where the agent binds the store to write and the list lets it only read, no line where the list leaves it nothing.

Example: a store `accounting` with `invoice-intake` on "write" and `reporting` on "read". The intake agent keeps its notes there, the reporting agent reads them, and no other agent sees them.

## Files {#files}

- **New:** "New file" asks for the "Path in the store" (relative, for example `rules/acme.md`, at most 8 levels) and the "Content". "Save" stores version 1; agents read it from their next run.
- **Change:** "Edit" saves a new version on top of the version you saw. If another version came in meanwhile, Ergando keeps your text and shows "Version N came in meanwhile." with a comparison. Choose "Save on version N" to keep your text, or "Reload" to take the new one. If the file was deleted meanwhile, "Save as a new file" creates it anew.
- **Delete:** "•••" → "Delete …" removes the file from the store and from the sandboxes of agents that bind it. Its versions stay for the audit until the retention lets them go.

You can fill a store ahead with rules here or over MCP.

## Going back and redacting {#versions}

**Going back:** choose an older version under "Versions with origin", then "Go back". Its content becomes a new version on top of the current one, which stays in the history; the new version names where it came from ("back to v1") and who did it. If another version came in meanwhile, Ergando loads the file anew and you choose again. A deleted file comes back the same way from one of its versions.

**Redacting:** when a version holds something that must go for good, such as a password or an account number an agent noted, choose the version, then "•••" → "Redact …".

1. Enter the "Reason". Under "Also remove" you may name short strings, one per line (6 to 500 characters each, at most 20), such as an account number or a code, that go wherever the passages go; they are never stored or logged. Choose "Check". Ergando shows what the redaction touches: whether it is the current version, the runs that read or wrote it, their webhook deliveries and the assistant's conversations it cleans, conflicts with the same content, and other versions with the same content (redact those as well).
2. Choose "Redact".

The version's content is replaced by a marker, `[geschwärzt]` with the reason, who and when. Its hash, size and origin stay, and the history shows the redaction for the audit as long as the version stays. The content also goes from conflicts that held it and from the logs of the runs that read the version with `memory.read` or wrote it: every passage of 16 characters or more that stands there, also a quoted line in a model's answer, in the run's result or in its detail, and also a passage the version shares with versions that stay. Shorter fragments stay unless you name them under "Also remove". The same goes for the webhook deliveries of these runs and the assistant's conversations. A version that very many runs read is cleaned on in the background; the message says how many runs follow.

If it is the current version, the file holds the marker from then on: agents read the marker, and a sandbox that still holds the old content gets the marker at its next checkpoint. A change made there on the old content does not go in; it waits as a conflict. A run that read the version before the redaction must read the marker before it changes the file.

A redacted version can never be read or gone back to. Only the start token or a token with full rights redacts. Out of reach of a redaction: a model's signed reasoning, the content in a run's own words, mails and messages already sent, external systems and MCP servers, Notion pages, the item itself, and what a run under way still holds.

## Retention {#retention}

Each store keeps its history by its retention. Of every file the newest 20 versions stay whole, older ones one a day up to 30 days old and one a week after that; after 90 days only the current version stays, and it always does. "Own retention" under "Store settings" → "Retention" sets other numbers: "Versions whole" (1 to 1000) and "Days" (1 to 3650).

- A deleted file goes whole once its deletion is older than the days; a file made anew under its path starts again at version 1.
- Resolved conflicts go after the days; open ones stay.
- A redaction's marker goes with its version.
- Ergando thins every store once a day. "•••" → "Thin history …" on a store first shows what would go; "Thin" removes it now.

## Binding to an agent {#bind}

In the agent's form under "Blocks" choose the stores under "Memory to read" (rules and notes the agent reads; it never writes there) or "Memory to read and write" (notes the agent keeps across runs; every version names the run); see [Agents](agents.md#form). A store with an access list takes only the agents on it, at most as the list says.

The agent reads and writes with the tools `memory.list`, `memory.read` and `memory.write`. If they are missing, the form offers "Add tools". An agent with a sandbox also finds its stores there under `/memory/<store>/`: stores to read are read-only, stores to write are its own. What a run changes there goes back into memory as new versions.

The agent's overview shows the card "Memory" with each store and "read" or "write". A removed binding or write right counts at once, also in running runs; so does an access list that cuts it.

## Conflicts {#conflicts}

A conflict arises when a run changed a file in its sandbox while someone else saved a newer version. The run's version does not go in; it waits as a conflict. The same happens when the run could no longer write the store, when Ergando does not know which version a file was based on, when a file stands where memory has a folder, or when the version the run changed was redacted meanwhile.

The store's mark then shows "1 conflict". Open it under "Open conflicts": a comparison shows "− version N as it is · + what the run wrote".

- "Take over" saves the run's version on top of the current one, as a new version from you. After a redaction, check first that the run's text does not hold what was redacted.
- "Discard" drops it.

A conflict whose content was redacted holds the marker and can only be discarded.

## Over MCP and the CLI {#operations}

| What | Operation | Remote CLI |
|---|---|---|
| Stores | `memory.stores`, `memory.define` | `ergando memory define <store> --description "…"` |
| Access, retention | `memory.define` | `ergando memory define <store> --access '{"invoice-intake":"write","reporting":"read"}' --retention '{"keep":10,"days":60}'` |
| Files | `memory.list`, `memory.read` | `ergando memory read <store> --path rules/acme.md` |
| Write | `memory.write` | `ergando memory write <store> --path … --content @file.md` |
| Versions | `memory.history` | `ergando memory history <store> --path …` |
| Go back | `memory.revert` | `ergando memory revert <store> --path … --version 1 --expected-version 3` |
| Redact | `memory.redact` | `ergando memory redact <store> --path … --version 2 --reason "…"` |
| Thin | `memory.compact` | `ergando memory compact <store> --dry-run` |
| Delete | `memory.delete` | `ergando memory delete <store> --path … --version 3` |
| Conflicts | `memory.conflicts`, `memory.resolve` | `ergando memory resolve <store> <id> --take` |

The MCP tools have the same names with `_`, for example `memory_write`. To change an existing file, `memory.write` needs the version you read; if another came in between, it answers with a conflict and the current version. `memory.revert` likewise needs the current version you saw (`expected_version`). `memory.define` with `access: null` takes a store's list away, with `retention: null` its own retention. `memory.redact` asks twice like a deletion: the first call shows what it touches and gives a `confirm_token`, the second with the same reason redacts; the CLI asks in between. `memory.compact` works with any token: it removes only what the retention lets go anyway.
