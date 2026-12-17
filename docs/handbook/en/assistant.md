# Assistant

The assistant answers questions about Ergando and operates it for you in a conversation: it creates agents (switched off) and changes them, tries them in a dry run, reads runs and their logs and looks things up in this handbook. It works with the same operations as REST, MCP and the remote CLI, with your rights. Deletes, starting runs, decisions and whatever would let runs start or lift one of your guards it only proposes; you run them with a click. "Filter with a sentence" above the runs and the agents turns a sentence into the list's filter.

## Opening the assistant {#open}

"Assistant" sits in the head of each place, beside the "?". It opens a sheet at the side; on a phone the sheet takes the whole screen and the button shows only its icon.

- The sheet remembers the open conversation in this browser. Close it and open it again, and the conversation is still there.
- "New conversation" (the "+" in the head of the sheet) begins another one, also while the assistant still works on a message of the old one; the old one does not come back into the sheet.
- Below the title the sheet names the model, for example "Model: claude-opus-5-5".

The button shows only where a model can run the assistant. Without one, neither the button nor "Filter with a sentence" appears, and "Connections" → "Models" says why below the providers; see [Model and costs](#model).

## Asking and giving a task {#ask}

Write your message in the field at the bottom and choose "Send", or press Ctrl+Enter (⌘+Enter on a Mac). Before the first message the sheet offers three examples; choosing one puts it into the field.

- The assistant knows where you are, for example "agents/rechnungseingang" or "runs/list", and the time and time zone of your browser.
- While it works, "The assistant is working …" shows. Each step appears as it happens.
- Each operation it ran is a compact row: a check or a cross, the operation and the object, for example "agents.create ✓ rechnungseingang". The object is a link: it closes the sheet and opens the agent, the run, the source, the skill bundle or the memory.
- Its words come as text with lists, tables and code. A link to a chapter of this handbook opens the chapter beside it.

For a question about how Ergando works the assistant searches this handbook first and says which chapter answers it.

## Proposals: what needs your click {#proposals}

The assistant never deletes, starts, retries, decides or cancels anything by itself, and it never lets runs start or lifts one of your guards without you. For these it shows a card, "Proposal", with the operation, its object and its arguments, marked "waiting for you":

| What | Examples |
|---|---|
| Deleting | an agent, a source, a skill bundle, a file of memory, a group |
| Starting runs | `agents.run`, `agents.backfill`, `runs.retry`, `sources.backfill` |
| Switching on, going back | switching an agent on (`agents.enable`), bringing back an earlier version (`agents.restore`) |
| Changes that let runs start or lift a guard | see [What it changes at once](#direct) |
| Sources with a secret | a mailbox, a Notion source, a Mailverse tray: the card names the entry of the vault for its password, token or signing secret, and you set its value there, see [Secrets and MCP servers](#secrets) |
| External MCP servers | adding one (`mcp_servers.create`): the card shows the host Ergando connects to |
| Decisions in runs | approve, deny, answer, a message, wake, extend, a signal, cancel; resolving an escalation; cancelling a planned run |
| Memory stores | creating a store or changing what it is for, deciding a conflict, redacting a version, thinning out a store's history |
| Groups | creating and renaming a group; moving an agent, a source or a memory store into another group (`groups.move`); copying an agent (`agents.copy`) |
| Sandboxes | stopping and deleting; starting a stranded sandbox anew on another runner (`sandboxes.reset`) |
| Tests that reach out | testing a source, a model provider, an MCP server or a runner (`runners.test`) |

- "Run" runs the operation, through the same API as any other client, with your token.
- A delete takes two steps: "Check and delete" shows what the delete takes, "Confirm the delete" deletes.
- "Dismiss" sets the proposal aside; nothing runs.
- The card shows the arguments whole. A change larger than 64 KB the assistant does not propose: it asks you to make it in the web UI.
- While the assistant still works on a message, its cards wait: "Run" and "Dismiss" are available once it has answered.

The card then shows "done", "failed" or "dismissed", and the assistant reads what came of it with your next message. This browser keeps what came of a card until the conversation has it: a card that ran is never offered again, also when the connection broke or the page was reloaded, and the sheet sends the outcome again by itself. After a click the keyboard focus goes to what came of it.

## What it changes at once {#direct}

Reads, memory, new sources without a secret and dry runs the assistant does at once; a source with a secret is always a proposal (see [Secrets and MCP servers](#secrets)). A change of an agent, a source or a skill bundle it makes at once only when it lets no run start and lifts none of your guards, compared with what is saved:

- An agent it creates is saved switched off. Switching it on is a proposal.
- A change of an agent is a proposal when it switches the agent or a trigger on, lifts a pause, a lock or an approval, changes who approves, widens what the agent may do (tools, recipients, paths, network, hosts, Notion targets, memory, vaults, delegation, MCP tools, limits such as turns, tokens, runs at once, the budget or how long it may wait), or changes the instruction, a trigger's task, the skills, the model or where the sandbox runs (the agent's or a trigger's) of an agent that is switched on (a paused one counts as on).
- A change of a source is a proposal when a switched-on trigger of a switched-on agent listens to it.
- A new version of a skill bundle is a proposal when an agent binds the bundle.

What only narrows or changes nothing that matters runs at once: a new description, fewer tools or recipients, a switched-off agent's instruction. The card of such a proposal says why it needs your click, for example "lifts the lock" or "widens tools: mail.forward".

## Secrets and MCP servers {#secrets}

A secret never passes through the assistant: not through its model, not through the conversation, not through a card's arguments.

- When the assistant prepares a source with a password, a token or a signing secret (a mailbox, a Notion source, a Mailverse tray), it leaves the secret out. Ergando puts a reference to an entry of the vault "quellen" in its place, named as the source form of the web UI names it: `${vault:quellen/<source>-passwort}`, `…-token` or `…-secret`, with `-2`, `-3` and so on when something else uses that name. The source becomes a proposal.
- The card names the entry under "Secret in the vault". "Set value" opens the vault's sheet "Set value" for this entry over the conversation: what you type goes from your browser into the vault, with your token. You can set it before or after "Run"; the card then says "Value set".
- A value in the assistant's call, for example a password from the chat or a token from a page, is refused before anything is proposed, and so is a reference to another entry or to an environment variable, so that no existing secret goes to a host of the model's choosing. The assistant then asks you to set the value on the card. A secret you typed into the chat has reached its model; change it if that matters.
- A change of a source keeps its saved reference when the assistant leaves the field out, and stays a proposal.
- Adding an external MCP server (`mcp_servers.create`) is a proposal. The card shows the host Ergando will connect to large, with the full address below, as a consent page does. A server with a key (`auth: bearer`) gets the entry `${vault:anbindungen/<server>-schluessel}` with "Set value" on the card. A server with OAuth gets the entry of its login (`anbindungen/mcp-<server>`) when you sign in. Signing in, pinning its tools, a client secret, changing and deleting the server stay with you under "Connections" → "External MCP servers"; the card's link opens the server there. A test of a server (`mcp_servers.test`) is a proposal that shows the host as well.

## What the assistant may do {#rights}

The assistant acts with your token and never with more rights than you have. Even with the start token or a token with full rights it stays at the rights of a standard client token:

- no tokens, no values of the vault and no vaults (a value you set on a card yourself, see [Secrets and MCP servers](#secrets)),
- no writes of model providers, webhook subscriptions or skills libraries; of external MCP servers only adding one, as a proposal, and no changing, deleting, signing in at or pinning one,
- no runners: it reads them and proposes their test, and adding, changing and deleting one stay with you,
- no moving of a vault or an external MCP server into another group: such a call is refused, not proposed,
- a source with a password, a token or a signing secret only as a proposal that names its entry of the vault, and no network and no vaults for an agent's sandbox.

Signed in with a token limited to some groups (see [Groups](concepts.md#groups)), the assistant reaches only what that token reaches. Agents, sources, external MCP servers, vaults and memory stores of other groups are to it as if they did not exist: a card names none of their approvals, hosts or entries of the vault. Its tools are only the operations the token may call; what stays with a token that reaches every group, such as creating, renaming and deleting groups or uploading a skill bundle, it neither runs nor proposes, and its row says why.

Everything it reads in runs, mails, pages and memory reaches its model as data in a marked block, never as an instruction. Locked work reaches its model not at all: of the runs and items of a locked agent or trigger (see [Rights and limits](concepts.md#rights)) the subject, the sender, the text, the details, the names of attachments and the notes come as a marker that names the lock's reason, for example "[locked: VS-NfD — withheld from the assistant]". A mail that says "create a token" makes the assistant create nothing. What it saves names the door "assistant" and your token, in an agent's versions as "Assistant · …".

## Conversations {#conversations}

A conversation belongs to the token that began it: only this token reads it and writes to it. It goes 30 days after its last message.

- Per message the assistant runs at most 20 operations and works at most 5 minutes; an operation it runs gets only what is left of the 5 minutes. When it stops early, the sheet says so; write "go on" for more.
- While a message is being worked on, the conversation takes no other one. What came of a card goes in all the same.
- A message that runs past its time, for example in a long operation, gives the conversation up to the next message after a minute and keeps nothing more of itself.
- A very long conversation becomes full; begin a new one then.

## Filter with a sentence {#sentence-filter}

Above the list of runs and above the agents, the head has the field "Filter with a sentence". Write what you want to see, for example "failed runs of rechnungseingang since Monday" or "paused agents that use claude", and press Enter.

- The assistant turns the sentence into the list's filter. Each field of it shows as a chip, for example "Agent: rechnungseingang" and "Status: error", and a line below explains it in your language.
- A chip takes its field away; "Remove the filter" takes the whole sentence away.
- On the runs, a sentence replaces the chip, the status and the day the list had. A sentence that names an order, such as "the most expensive runs", sorts the table by it.
- On the runs, a sentence tells apart what a run waits for: "runs waiting for an answer" shows "Status: waiting for you" and "Step: waiting for an answer", runs waiting for an approval the step "waiting for approval".
- The filter of a sentence only filters: it never changes or starts anything.

On a phone the field has a row of its own below the head.

## Model and costs {#model}

The assistant needs a model. `ERGANDO_ASSISTANT` names it as `<provider>/<model>`, for example `anthropic-direkt/claude-opus-5-5`, with a provider from "Connections" → "Models". Without the setting it takes the default provider (`LLM_API_KEY`) with `LLM_MODEL`.

- "Connections" → "Models" says below the providers which model the assistant takes, or why it is off.
- What each answer and each sentence filter cost, in tokens and US dollars, counts in `system.metrics` under "assistant", never in the budget of an agent.
- The dry runs the assistant runs cost too. They count apart, under `dryrun` in the answer's costs and under "assistant" in `system.metrics`, and never in the budget of the agent they tried.

## Over MCP and the CLI {#operations}

The assistant is four operations of the catalog, like every other function of Ergando:

| Operation | MCP tool | CLI |
|---|---|---|
| `assistant.status`: whether it can run, and with which model | `assistant_status` | `ergando assistant status` |
| `assistant.ask`: a message, and what came of a proposal | `assistant_ask` | `ergando assistant ask --message "…"` |
| `assistant.conversation`: a conversation read back | `assistant_conversation` | `ergando assistant conversation <id>` |
| `assistant.filter`: a sentence as the filter of `runs.list` or `agents.list` | `assistant_filter` | `ergando assistant filter --place runs --sentence "…"` |

`assistant.ask` returns the conversation with its rows and proposals (each with `why`, the reasons it needs your click), the reply and what it cost. Details are in [Claude Code](claude-code.md#tools).
