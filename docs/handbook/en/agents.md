# Agents

An agent is a role with an instruction, a model, tools, a policy and a budget; its triggers say when it works and on what. This chapter covers the list, one agent, the form, triggers, dry run, versions, trash and the agent's runs.

## The list {#list}

"Agents" shows every agent as a table or as tiles ("List", "Tiles"). Chips with counts filter by state: "All", "Active", "Paused", "Off", "Locked". The columns show the agent (choose its name to open it), "Status", "Model · effort", "Triggers", "Budget today", "Runs · 12 weeks" and "Version".

The "•••" menu of a row offers what fits the state: "Start a run", "Dry run", "Edit", "Copy…", "Pause…", "Resume", "Switch on", "Switch off" and "Move to trash…". "New agent" in the head opens the form, "Trash" the trash.

With more than one group, each name shows its group, and a second row of chips ("All groups" and one per group with its count) shows the agents of one group only. "Copy…" creates the current version under a new "Name of the copy", switched off and without runs, in another "Group" if you like; there the copy may use only what lies in that group (see [Groups](concepts.md#groups)).

| State | What it means | Way back |
|---|---|---|
| "Active" | On; takes new items. | – |
| "Paused" | On, but paused with a "Reason". New runs wait; nothing gets lost. | "Resume" |
| "Off" | Takes no new items. | "Switch on" |
| "Locked" | Restricted with a reason: no model sees its work, only fast paths run, everything else escalates. | Only in the agent's document, over the API. |

## One agent {#agent}

The head of an agent shows its state and version, "Dry run", "Edit", "Start a run" (while it is on and not paused) and "•••" with the other actions; below them its description, in two lines with "Show more" when it is longer. Above the tabs a notice says why it does not run: "Locked: …", "Paused: …" with "Resume", or "Switched off." with "Switch on".

The tabs are "Overview", "Triggers", "Versions" and "Runs". "Overview" has cards for "Instruction", "Tools", "Skill bundles", "Memory", "Model and effort", "Policy" (with the "Network" and, for the allowlist, its "Hosts"; with `agent.delegate` also "Delegates to", "Threads at once" and "Delegations per run"), "Sandbox" (with the "Variables" a script there gets; see [Sandbox](sandbox.md#card)) and "Daily budget". Beside it, "Today" shows the budget of the UTC day, the cache share of seven days and the "Latest runs".

## The form {#form}

"New agent" and "Edit" open the form: sections on the left, fields in the middle, "Check" on the right.

- "Basics": "Name" (it cannot be changed later), "Description" and "Instruction (instruction)" with persona and base task; with more than one group also "Group". Another group moves the agent on saving, without a new version; first it is checked that everything it uses lies in the new group. When only the group has changed, the button reads "Move to group".
- "Model and thinking level": "Provider", "Model", "Thinking level (effort)", "Thinking", "Shown in the run" and "Largest answer (max_tokens)".
- "Tools and policy": "Tools" (the upper bound for triggers and skill bundles; the pinned tools of each external MCP server in a field of their own below it, see [Connections](connections.md#external-mcp-servers)), "Recipients for forwarding" and "Storage folders" (without them nothing is forwarded or written), "Approval needed for" and "Approval by mail to" (see [Runs](runs.md#waiting)), "Turns at most" (empty: 8), "Runs at once" (empty: 1), "Network", "Tokens per run" and "Notion targets" (below). With the network "Allowlist" the field "Allowed hosts" appears below; see [Sandbox](sandbox.md#allowlist). With a wait tool, "Watchers may check" and "Longest wait" appear too; with `human.ask`, "Longest wait" (how long a question waits for its answer at most); with `agent.delegate`, "Delegate to", "Threads at once" and "Delegations per run" (see [Delegation](agents.md#delegation)).
- "Blocks": "Skill bundles", "Vaults for the sandbox", "Memory to read", "Memory to read and write". A vault for the sandbox brings its keys for scripts; below the field stands which variables the sandbox gets, for example "In the sandbox: NOTION_API_KEY". See [Vault](vault.md#environment).
- "Sandbox": see [Sandbox](sandbox.md#settings); with more than one runner also "Where it runs", see [Runners](sandbox.md#runners).
- "Budget": "Runs a day" and "Tokens a day"; above it the agent waits until midnight UTC.

"Check" tests every change as saving would: "valid", or the issues with field and reason. Hints in yellow name what saving allows but will not work as meant, for example a vault whose key is meant for a host the agent does not allow; they do not stop saving.

Only the start token or a token with full rights may save the networks "Allowlist" and "Public" and vaults for the sandbox; the form says so where it offers them. "Create" saves version 1 of a new agent, switched off; "Save as vN" saves a change; "Discard" leaves the form.

With the tool `human.ask` an agent asks a human when it cannot decide by itself: a question, up to eight answers to choose from and a deadline (at most "Longest wait", default 7 days). The run waits under "Waiting for you", and the people under "Approval by mail to" get the question by mail; see [Runs](runs.md#waiting). The tool is never among the default tools and never needs an approval, so "Approval needed for" does not offer it. A dry run does not ask; it says what it would ask.

Tip: a mail agent needs two to four turns, so 8 are enough. An agent that works with skill bundles in its sandbox needs 10 to 20; raise "Turns at most" for it.

"Notion targets" shows once the agent has a `notion.*` tool and says where the Notion tools may act: `item` only on the page of the item at hand, the name of a Notion source on every page of its database, with that source's token. Reading, setting properties, appending, commenting and creating all check it; querying and creating need a source. Without a choice, only `item` applies. Under "Skill bundles" the form warns when a chosen bundle is withdrawn from its library: the agent's runs wait until it is released again. A trigger may only take targets away. In a dry run the writing Notion tools only say what they would do. How to connect Notion: see [Sources](sources.md#notion).

## Triggers {#triggers}

The tab "Triggers" shows each trigger as a sentence, for example "When a mail arrives in inbox, only if the sender contains @supplier.example.com". Per agent the first trigger that fits takes an item, so the order matters: drag a card, or use "Move up" and "Move down" in its menu. Each card also has a switch, "Edit" and "Remove". Every change saves a new version.

"Trigger" adds one, with these fields:

- "Source", "ID", "Only if: the sender contains" (a text with a domain after the @, such as `@supplier.example`, must end the address: it takes `invoice@supplier.example`, but not `x@supplier.example.other.example`; any other text may stand anywhere in the sender), "Only if: the subject contains", "Attachment"; for a source of kind "Own SMTP inbound" or "Mailverse inbound" also "Only if: the sender": "passed DMARC (recommended)" or "whatever the check found" (see [Sources](sources.md#inbound)).
- "Then": "Agent with a task" with "Task (task)", "Model" and "Thinking level (effort)", or "Fast path" with an "Action" that needs no model: "Forward", "Save the attachments", "Mark as read" or "Move". On the two inbound kinds only "Forward" and "Save the attachments", because their mails lie in no mailbox.
- "No hurry (batch: half the price, answer mostly within an hour, at most 24 hours)" for "Agent with a task": every model turn of the trigger's runs goes into a batch at half the price; tools run at once. The switch works only where the model runs on Anthropic directly (api.anthropic.com) or on a provider with `batch: true`; elsewhere it stays off and says why, and saving refuses it, as it does with a fast path. If no answer comes, the turn runs once at once, at the full price. The card then says "no hurry"; how such a run waits is in [Runs](runs.md#batch).
- "Delivery" for mailboxes and webhooks: "New run", or "Into the open run" for replies of the same conversation; a webhook also needs the "Key of the conversation", such as `order.id`.
- "While a run is still open": "Queue" or "Skip".
- "Narrow the tools".
- With `agent.delegate` among the agent's tools: "Delegate to" (only agents the agent names), "Threads at once" and "Delegations per run" (empty: like the agent; at most its values).
- "Network" ("Like the agent" or a narrower one) and, with the allowlist, "Allowed hosts": empty means the agent's; otherwise fewer, such as one host under an agent's `*.example.com`. Under an agent with the public network, any hosts named here narrow it: the trigger's runs use the allowlist with just these hosts, and the card says “network allowlist”. With the network “None” the hosts do not apply.

"Apply" saves. A trigger may only narrow the agent's tools and policy, never widen them; saving refuses more.

A trigger on a schedule shows its month below the cards: the runs it started and, in blue, those still planned. Its legend names the colors: green ran, yellow escalated, red failed, blue planned, and where the month shows such runs orange for open ones and grey for cancelled or skipped ones. If it starts nothing, it says why, for example "the source is off".

## Self-scheduled runs {#schedules}

With the tools `schedule.create`, `schedule.list` and `schedule.cancel` an agent sets itself a schedule during a run, such as "every weekday at 09:00, see whether the suppliers answered" or "once on Friday at 14:00, follow up", with a task for its occurrences. The schedule outlives the run and a restart. An occurrence goes into the run that made the schedule while that run is open (a sleeping run wakes for it); otherwise it starts a new run of the same trigger, with the rights the agent and the trigger have then. These runs count towards the daily budget. While the agent or the trigger is switched off or restricted, its occurrences are skipped; the runs of a paused agent wait in the queue.

While the agent has open schedules, the tab "Triggers" shows them under the cards as "Self-scheduled": when, in words or as the cron expression; the task, in two lines with "Show more"; "made in run #N", which opens that run; the trigger, the next occurrence, the runs so far and when it ends. "End" asks first, then ends the schedule; runs it started go on. The trigger's month shows the occurrences still to come with a clock, beside the planned ones.

Once a schedule tool is among the "Tools", the form shows three limits under "Tools and policy": "Open schedules" (empty: 5), "Shortest interval" between two occurrences (empty: 15m) and "Longest life" (empty: 30d: a schedule ends that long after it was made at the latest). A trigger may only lower them. A schedule on the full or half hour starts up to four minutes later, so that not every agent starts at once.

Tip: Give the tools only to an agent that follows something up over days, and keep "Open schedules" small. In a dry run the tools only say what they would do.

## Delegation {#delegation}

With the tool `agent.delegate` among its "Tools" an agent can hand subtasks of a run to threads that work at the same time, and merges their answers; see [Runs](runs.md#threads). A thread takes its role from the delegation, or borrows the role, model and skill bundles of another agent named in the agent's `policy.delegate_to`; such an agent may be switched off and exist for that alone. Two limits apply: `policy.max_threads`, the threads at once (1 to 8, default 3), and `policy.max_delegations`, the threads of a run in all (1 to 50, default 10).

In the form, the tool list offers `agent.delegate` with a short hint ("Hands subtasks to threads of the same run, with at most the run's rights"). Once it is chosen, three fields appear under "Tools and policy": "Delegate to" (`delegate_to`) offers the saved agents and this agent itself, "Threads at once" (`max_threads`, 1 to 8) and "Delegations per run" (`max_delegations`, 1 to 50); empty means inline threads only and the defaults. The form checks them as saving does, for example "at most 8" or an agent that does not exist, and saving makes a new version. The card "Policy" in "Overview" names them. A trigger may only narrow them (see [Triggers](agents.md#triggers)), and an agent in `delegate_to` must exist.

A thread never gets more than the run: the run's tools, recipients and folders, narrowed by the agent whose role it borrows and by the tools the delegation names. It cannot delegate further, wait, schedule or ask, and a tool under "Approval needed for" stays with the run.

## Dry run {#dry-run}

"Dry run" lets the agent work through the newest items of its sources as it would for real. The model is asked, which costs tokens, but tools only report what they would do. Nothing is written: no run, no escalation, mailbox and storage untouched.

For an agent with a trigger on a manual source the sheet asks "With what?": "Newest items" or "Task and files", then "Start dry run". Per item you see the turns, "What the agent would do" with each tool marked "logged only" or "ran", and tokens, cost and duration. "Again" repeats it.

An item reaches an agent only once, when it arrives, so an agent switched on later does not get older items by itself. For an agent that is off or paused the sheet offers "Switch on" (or "Resume"); with "Then process the N items shown for real" on, the agent also gets the items shown. In the form, "Save and switch on" does the same for a draft. The form tests the draft in the group chosen under "Basics", as its check does.

## Versions {#versions}

Every save is a new version that never changes. The tab "Versions" lists them, each with what changed ("effort from medium to high"), when, who saved it through which door (for example "MCP · token “Claude Code”") and how many runs it had. "Compare" shows the lines that differ. "Save v6 as a new version" brings old content back as the newest version; on/off, pause and lock stay as they are now.

## Trash {#trash}

"Move to trash…" shows a preview: versions and runs stay readable for the audit, the triggers stop at once. "Trash" lists deleted agents with "Archived", "By", "Versions" and "Runs". "Restore" brings the last version back as a new version, switched off.

## The agent's runs {#runs}

The tab "Runs" lists the agent's newest 50 runs with number, subject, start, duration, cost and status; its badge counts today's runs. Choose a run to open it beside the list of runs; see [Runs](runs.md#run).

## Over MCP and the CLI {#operations}

| What | Operation | Remote CLI |
|---|---|---|
| List, show | `agents.list`, `agents.get` | `ergando agents get <name>` |
| Create, change, check | `agents.create`, `agents.update`, `agents.validate` | `ergando agents create --agent @agent.yaml` |
| Dry run, then for real | `agents.dryrun`, `agents.backfill` | `ergando agents dryrun <name>` |
| On, off, pause | `agents.enable`, `agents.disable`, `agents.pause` | `ergando agents pause <name> --reason "…"` |
| Versions, trash | `agents.versions`, `agents.restore`, `agents.delete` | `ergando agents restore <name> --version 6` |
| Self-made schedules: list, show, end | `schedules.list`, `schedules.get`, `schedules.cancel` | `ergando schedules list --agent <name>`, `ergando schedules cancel <id>` |

The MCP tools have the same names with `_`, for example `agents_dryrun`.
