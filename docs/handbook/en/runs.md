# Runs

A run is one agent's work on one item, from the first turn to the end, with every model answer, tool call, cost and decision in its log. This chapter covers the list of runs, one run, its threads, starting runs by hand, the live view, what waits for you and sleeping runs.

## The list {#list}

The tab "Runs" under "Runs" lists every run, newest first. The head counts, for example, "5 today · 1 running"; with a filter, "5 of 235 · filter: Escalated".

- **Chips** with exact counts: "All", "Today", "Running", "Waits for approval", "Waits for an answer", "Escalated", "Error". "Waits for approval" counts the runs that wait for you to approve a step, "Waits for an answer" those whose agent asked you a question; the status distribution splits them the same way.
- **Columns:** "No. · agent", "Status", "Source", "Subject", "Start", "Duration", "Turns · tools", "Tokens" and "Cost" in US dollars; "Version", "Threads" (how many threads a run began, see [Threads](runs.md#threads)) and "Cache share" are hidden at first. Number, start, duration and cost sort. A run that is running says "running" under "Duration"; one that waits for an approval, an answer or a batch shows how long it ran before it began to wait.
- **Summary row** under the column names: runs per week, the status distribution, mean duration, tokens and cost of all runs of the filter. A part of the distribution filters the list; the chip "Status: …" removes the filter.
- **"Columns"** sets the "Row height" and which columns show, in which order; the choice is kept per device.
- **Choosing runs:** the boxes in front of the rows choose runs; the band above offers "Cancel", "Export" (one JSON file) and "Choose none".
- **Pages** of 25, 50 or 100 runs; new runs appear at the top of the first page.

The statuses are explained in [Concepts](concepts.md#runs).

## One run {#run}

Choose a row to open the run: on wide screens beside the table, otherwise as a sheet. "Open fully" widens it, "Close the run" closes it. A dot shows whether the view follows the run live.

The run shows "Subject", "Trigger", "Model" (with thinking level and provider) and "Start · duration". Its turns stand as steps, each named by its first tool ("Forward", "File", "Escalate", "Command" for a sandbox command; "Network" for a turn that only went out through the egress proxy), then how the run ended and why, its "Tokens", "Cost" and "Cache hit rate". Files it left in its sandbox stand under "Results", each to download; see [Sandbox](sandbox.md#results).

"Activity" lists every entry per turn, with the tabs "All", "Model", "Tools", "Policy" and "Approvals". A call the policy stopped is marked "refused", one a human did not approve "denied". Choose an entry to see the event in detail, with arguments and "Result to the model"; secrets and outside content appear blacked out or cut.

A sandbox with the network allowlist (see [Sandbox](sandbox.md#allowlist)) adds a row for each access through the egress proxy, with a globe: the request as its title, such as "PATCH api.notion.com", then the path and which variables went in ("NOTION_API_KEY put in"), and beside it the answer's status. A placeholder that stayed as it was says why, for example "placeholder in path or query not replaced". A host that is not allowed is "refused", stands under the turn in red and counts under "Policy". Opened, an access shows "Host", "Request", "Status", "Put in", "Bytes" and "Duration", never a value. Past 500 accesses one row, "More network accesses", counts the rest.

At the foot, depending on the state:

- **"Export as JSON"** for an ended run: its whole log as a file; with a thread picked, "Export t1 as JSON" takes only that thread's events.
- **"Try again"** for a failed, cancelled, escalated or interrupted run: a new try with the same item, while it is still in the inbox (30 days by default). The first try stays as it is.
- **"Cancel run"** (beside the message field just "Cancel") for a queued, running or sleeping run. A waiting run ends at once; a running one stops after its current step, and an action already begun, such as a forward, still ends.
- **"Deny"** and **"Approve"** for a run that waits for an approval; see [Waiting for you](runs.md#waiting).
- **"Resolve the escalation"** for an escalated run, with a note on what you did.
- **"Message to the run …"** for a run on the model rail: it reads your message before its next model request. Ctrl/⌘+Enter sends.

## Threads {#threads}

An agent with the tool `agent.delegate` can hand subtasks of a run to threads: each thread works on one subtask in a conversation of its own, several at once, and the run's model merges their answers. In "Activity" a thread's entries stand in the turn that delegated, the step "Delegate"; its beginning and its end are entries of their own, with the thread's number (t1, t2, …), its tools and its answer. Choose an entry to see which thread it belongs to: its head says, for example, "Event 12 of 40 · turn 1 · thread t2". The run's turns, tokens and cost include those of its threads.

A run that delegated shows its threads as a tree above "Activity": the run at the root ("Run · agent" with its turns), below it each thread with its number and title, such as "t1 · Read the agenda", its status ("Running", "Done", "Error", "Escalated", "Cancelled"), whose role it borrows (an agent from "Delegate to", or "inline"), its turns, tokens and cost. Pick a thread to see only its entries: "Activity · t1" lists them in the thread's own turns, new entries of the thread come in live, those of other threads stay away, and its events name the thread's turn. For an ended run, "Export t1 as JSON" then saves only that thread's events, in a file `ergando-run-<number>-t1.json`. Pick the run at the root to see everything again. On a phone and a tablet, where the run opens as a sheet, each thread's status and figures stand under its title.

A thread never does more than the run may: it uses only the run's tools, recipients and folders, narrowed by the agent whose role it borrows and by the tools the delegation names, and a right taken from the agent meanwhile holds for its next step. It cannot delegate further, wait or ask, and a tool under "Approval needed for" stays with the run. "Cancel run" ends its threads too; an escalation in a thread escalates the run.

## Starting a run by hand {#start}

"Start a run" sits in the head of "Overview" and "Runs" and on each agent.

1. Choose the "Agent". Only agents that may run now are offered; those with a trigger on a manual source come first.
2. For such an agent, write the "Task (optional)" and add files ("Drop a file here" or "Choose a file"), up to 100 files and 10 MB together.
3. Choose "Start run".

An agent with sandbox tools finds the files in its run under `input/`, and what it writes to `output/` comes back as results. An agent without a manual trigger runs a pass of its own sources instead.

## Live {#live}

The tab "Live" shows what happens now: "Pass running" or "ready", the queue and the time of the next poll. "Run now" queues a pass over all sources. Below are the running runs, "Recent runs" (choose one to see its tool steps) and the "Live log" of the server.

The dot in the head says "Live connected". If the connection breaks, the list keeps its last state and offers "Connect now"; after reconnecting, everything missed comes exactly once.

## Waiting for you {#waiting}

The tab "Waiting for you" collects what needs a human, the longest waiting first. Its badge and the badge on "Runs" count all three kinds.

- **"Approvals":** runs that wait before a tool call, because the agent lists the tool under "Approval needed for". You see the subject, "Turn", "So far", the arguments, "Input for the agent (optional)" and "Note on the decision (optional)". "Approve" lets the call run; the agent reads your input after the step's result. "Deny" skips it: the model learns that a human said no, reads your input as the reason (without an input, your note) and goes on; a fast path ends without the step. A fast path has no model: there the input only goes into the run's log, and the field says so. The note always goes into the log.
- **"Questions":** runs whose agent asked you something with `human.ask` and waits for your answer. You see the question as the agent wrote it, its "Deadline", the subject, "Turn" and "So far". With choices, each is a button: a click sends it, together with what you wrote under "Remark (optional)". Without choices, write "Your answer" and choose "Answer". The first answer counts. If nobody answers by the deadline, the run goes on without one: the agent decides itself as far as its task allows, or escalates.
- **"Escalations":** cases an agent handed to a human, with reason, subject and "Open since". Write a "Note on the resolution" and choose "Resolve". The run stays escalated; your note goes into its log.

"Open the run fully" shows the run beside the list of runs; a question can be answered there too, and a run that waits for an answer can be cancelled there. A run that waits for an approval or an answer gives up its place and does not count as running; a message to it waits until it goes on.

If the server can send mail, the people under "Approval by mail to" (empty: the address for escalations) also get a mail with links to approve or deny, each usable once and valid for 72 hours. A link opens a page that shows what it would decide; only its button decides, and "Input for the agent" goes along with either. A question comes by mail too, with one link valid for 72 hours: its page shows the question with its choices as buttons, or a text field and "Answer"; opening it answers nothing. A reply mail never decides and never answers.

## Sleeping runs {#sleeping}

An agent with the wait tools `wait.timer`, `wait.until` or `wait.event` can put its run to sleep; the run is "asleep" and costs no tokens meanwhile. The run says until when, for a watcher how often it checked, for a signal which key it waits for.

- "Wake now" wakes it at once.
- "Extend" moves the wake-up "By an hour", "By a day" or "By three days", at most the agent's "Longest wait" from now (default 7 days).
- A message to the run also wakes it, and it reads the message right away.

Signals come from `runs.signal` or from a webhook source with "Signal from the field"; see [Sources](sources.md#settings).

## Waiting for a batch {#batch}

A run of a trigger with "No hurry" sends each model turn into a batch (see [Agents](agents.md#triggers)). Until the answer comes, its status says "waiting for a batch"; it holds no place and costs nothing meanwhile, but an estimate of its tokens counts against the agent's daily budget. The run says which turn waits, when it was submitted and in which batch, or that it goes out with the next batch, and until when it waits at the latest.

- Most answers come within an hour, all within 24 hours; then the run goes on by itself, and its next turn goes into a batch again.
- "Now instead of in a batch" runs the waiting turn at once, at the full price; a later answer of the batch no longer counts.
- If no answer comes (an error, an expired batch), the turn runs once at once, and the run says so. After 25 hours without an answer the same happens.
- A message to the run does not wake it: it goes with the next model turn.
- The estimate is more than the turn will use; once its answer is booked, only what it used counts. An agent close to its token budget therefore stops a little earlier while its turns wait.
- "Cancel run" ends the run; its request no longer goes out, and a batch nobody waits for any more is cancelled.

In the summary row of the list these runs count with the sleeping ones ("Asleep or waiting for a batch"). Each turn from a batch shows "(in a batch)" in the run's rows and what it saved; "Cost" holds the half price.

## Over MCP and the CLI {#operations}

| What | Operation | Remote CLI |
|---|---|---|
| List, one run | `runs.list`, `runs.get`, `runs.events` | `ergando runs list --status failed`, `ergando watch <run>` |
| Approve, deny | `runs.approve`, `runs.deny` | `ergando runs approve <run> --input "…" --note "…"` |
| Answer a question | `runs.answer` | `ergando runs answer <run> --choice Archive` |
| Escalations | `escalations.list`, `escalations.resolve` | `ergando escalations resolve <id> --note "…"` |
| Message, wake, extend | `runs.message`, `runs.wake`, `runs.extend` | `ergando runs extend <run> --by 1d` |
| Signal | `runs.signal` | `ergando runs signal --agent <agent> --key <key>` |
| Cancel, try again | `runs.cancel`, `runs.retry` | `ergando runs retry <run>` |
| Export, results | `runs.export`, `runs.artifacts` | `ergando runs artifacts <run>` |
| One thread | `runs.get` (`threads`), `runs.events` and `runs.export` with `thread`, the run's stream with `thread` | `ergando runs events <run> --thread t1`, `ergando watch <run> --thread t1` |
| Waits for approval or an answer | `runs.list` and `runs.summary` with `step` (`approval`, `question`) | `ergando runs list --status waiting_approval --step question` |
| Start | `agents.run` | `ergando run <agent>` |

The MCP tools have the same names with `_`, for example `runs_approve`.
