# Overview

The overview is Ergando's start page: today's figures, what waits for you, the daily budgets and the runs of the week and the month. Every figure opens the runs behind it, with the matching filter. Its second tab, "Process", shows how your sources, triggers, agents and what they use hang together, and where runs are at work right now; see [Process](#process).

## The head {#head}

The head shows the title "Overview" and today's date. Hover over the date to see the mode and the default model, for example "fake mode · default model claude-opus-5-5". "Start a run" opens the sheet for a run by hand; see [Runs](runs.md#start). "Assistant" beside the "?" opens the [assistant](assistant.md), which answers questions about Ergando and operates it for you.

"Today", the week and the month follow the calendar and time zone of your browser, like the chip "Today" in the list of runs. Only the daily budget goes by UTC.

## The four figures {#figures}

At the top are four figures:

| Figure | What it counts |
|---|---|
| "Runs today" | Runs started today, with small columns: "Runs per hour, last 8 hours". |
| "Running now" | Runs at work right now, from the live connection. A run that waits for an approval or sleeps does not count. |
| "Cost today" | What today's runs cost, in US dollars. Runs without a known cost are left out. |
| "From the cache, 7 days" | The share of input tokens the model provider read from its cache, with a meter. A high share means cheaper and faster runs. |

Choose a figure to open the place it counts. "Runs today", for example, opens the list of runs with the chip "Today".

## Waiting for you {#waiting}

The glowing card "Waiting for you" lists the runs that wait for an approval and the open escalations, for example "2 wait". Each row opens the tab "Waiting for you" under "Runs", where you decide. "Show all" opens the whole tab. If nothing waits, the card says "Nothing is waiting for you."

Below it, "Waiting for …" lists the sleeping runs, the earliest first, each with what it waits for:

- "sleeps until …": a timer,
- "checks until … at the latest": a watcher that checks a condition,
- "waits for a signal until … at the latest": a signal from outside.

A row opens the run beside the list of runs. There you wake it now or extend its sleep; see [Runs](runs.md#sleeping).

On a phone "Waiting for you" stands at the top of the page.

## Daily budget {#budget}

"Daily budget per agent" shows a meter for each agent that has a daily budget: runs or tokens used today against the limit. While turns of runs without hurry wait in a batch, the line also says how many tokens they reserved, and the meter counts them. The note "resets at 00:00 UTC" reminds you that the budget day goes by UTC. Without any budget the card says "No agent has a daily budget."

When an agent reaches its budget, its new runs wait in the queue until the next UTC day. All other agents go on. You set the budget in the agent's form under "Budget"; see [Agents](agents.md#form).

## The week {#week}

"Status this week" shows the runs of the current week as a distribution by status, with the share of runs that ended plainly. Choose a part to open the list of runs with that status; a chip "Status: …" shows the filter and removes it again.

"Cache hit rate per agent" shows the cache share of the last seven days for each agent. "not reported" stands at an agent whose runs give no cache figures.

## The month {#month}

"Runs per day" is a calendar of the month. Each day shows one number per kind of end:

- green: runs that ended plainly,
- yellow: escalated runs,
- red: failed runs,
- blue: runs the schedules will still start (planned).

"Previous month", "Next month" and "Today" move through the calendar. Choose a number to open exactly these runs of that day in the list of runs. The chip "Day: …" removes the day again; a status chip of the list ends both filters.

On a phone the month is left out.

## Process {#process}

The tab "Process" in the head of the overview shows your setup as a graph, in four columns from left to right:

- "Sources": where work comes from, such as a mailbox, a schedule or a webhook, with the items of the period.
- "Triggers": which agent a source starts, and how: by the fast path, such as "Fast path: forward", or by the model.
- "Agents": with their model, their runs and today's daily budget.
- "Tools & building blocks": what the agents use, grouped into tool families (mail, storage, sandbox, Notion, memory and more), external MCP servers, memory stores, skill bundles, Notion targets and vaults.

Lines connect the nodes. The thicker a line, the more runs went along it in the period; the number at its end, before the node it leads to, counts them. At a memory store the line says "reads" or "writes", as the store's access list leaves the agent: "reads (access list)" where the agent binds it to write and the list lets it only read, and no line where the list leaves it nothing. A dashed line leads to something that is off or missing.

Each node has a status dot. When something is not simply fine, the node also says it in words, such as "off", "paused", "not pinned" for an MCP server whose tools nobody pinned yet, or "missing" for a source a trigger names that does not exist.

**What runs now.** A line along which a run works right now moves, and a dot pulses at its nodes, which also say "1 running". Above the graph, "Now" lists the runs at work, waiting for an approval and asleep, each with its current step, such as "tool mcp.wiki.search" or "waits for approval of mail.forward". Choose one to open the run. The graph follows the live connection: a run that starts or ends shows at once, and the figures are read again at most every 10 seconds. If your system asks for reduced motion, the lines stand still and only the dots and words show what is running.

**Filter.** "All agents" opens a menu to narrow the graph to one agent, with its triggers, their sources and what it uses. "24 hours" and "7 days" choose the period of the figures. The overview keeps both while you look at other places.

**Details and places.** Point at a node or reach it with the Tab key to see its details: a trigger as a sentence, such as "When a mail comes into “inbox”, only if the subject contains “invoice” → fast path: forward", the runs by how they ended, and what it connects to. The other lines fade meanwhile. Choose a node to open its place:

| Node | Opens |
|---|---|
| A source | the source under [Blocks](sources.md) |
| A trigger | the list of runs of this trigger, with the chip "Trigger: agent / trigger"; the chip removes the filter |
| An agent | the agent under [Agents](agents.md); "Runs" on its node opens its runs with the chip "Agent: …" |
| An external MCP server | the server under [Connections](connections.md#external-mcp-servers) |
| A memory store, a skill bundle, a vault | its place under Blocks |

A tool family opens nothing; its details name the tools the agents may use.

On a phone and in narrow windows the columns stand one below the other, from sources down to tools, without lines. Each node then says in words what it connects to, such as "from inbox to invoices" or "used by invoices, reports".

## Over MCP and the CLI {#operations}

The overview reads all its figures with one call of `system.metrics` (MCP tool `system_metrics`), by the calendar of a time zone: `ergando system metrics --tz Europe/Berlin`. `runs.summary` sums up the runs of any filter, as the summary row of the list of runs does: `ergando runs summary --agent <name> --since 2026-12-01T00:00:00Z`.

The tab "Process" reads `system.graph` (MCP tool `system_graph`): the nodes, the lines with the counts of a period of 1 to 168 hours (default 24) and the runs at work now, for all agents or one: `ergando system graph --hours 168 --agent <name>`.
