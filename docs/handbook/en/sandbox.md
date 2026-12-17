# Sandbox

Each agent can work in a sandbox of its own: a container with a terminal and files, for Python scripts, spreadsheets and other work on files. This chapter explains when a sandbox exists, how to size it, what network it reaches, how a script there uses a key it never sees, where input and results lie and how to look into it.

## Basics {#basics}

An agent gets a sandbox once it has one of the sandbox tools:

| Tool | What it does |
|---|---|
| `sandbox.exec` | runs a bash command, by default for up to two minutes, at most 30 |
| `sandbox.files` | lists, reads and writes files |
| `sandbox.upload` | puts a file from storage into the sandbox |
| `sandbox.download` | takes a file out into storage, only into the agent's allowed folders |

The first such tool in a run opens the sandbox; it starts or is made with the agent's settings. Ergando's own image holds Ubuntu with Python 3 (with openpyxl and lxml), Node 22, git and curl. The first build takes a few minutes; meanwhile the sandbox card says "The sandbox image is being built; the first command waits for it."

What a command prints comes into the run live. The model gets the exit code and the end of the output, marked as data, not as instructions.

## Settings {#settings}

The agent's form has the section "Sandbox"; see [Agents](agents.md#form):

- "CPUs": empty 1; at least 0.1, at most what the server allows.
- "Memory": for example `512m`, `1g` or `2g`; at least `64m`, empty `1g`. Past it the command ends.
- "Idle stop": without a command this long, the sandbox stops; its files stay. Empty `10m`; `0` never stops.
- "One per": "Agent" (one sandbox for all runs, its home stays) or "Run" (a fresh one for each run, gone at its end).
- "Image": empty means Ergando's own. Another image must exist on the sandboxes' Docker and build on Ergando's.

Under "Tools and policy" the "Network" decides what the sandbox reaches: "None" reaches nothing outside; "Allowlist" reaches only the "Allowed hosts", through Ergando's egress proxy (see [The network allowlist](sandbox.md#allowlist)); "Public" reaches the internet, but never Ergando's own network. Only the start token or a token with full rights may set "Allowlist" or "Public". Each network has a sandbox of its own, with a home of its own: `agent-<name>` without network, `agent-<name>--egress` with the allowlist, `agent-<name>--net` with the public network. A trigger may narrow the network (None, then Allowlist, then Public), never widen it.

With more than one runner the section has "Where it runs" as well: which runners the sandbox may use, what a runner must have and how one is chosen; see [Runners](sandbox.md#runners).

The settings take effect once the agent has a sandbox tool; until then the form says so.

## Folders in the sandbox {#folders}

Each run works in a folder of its own under the home, `/home/agent/work/<run>`; relative paths of the sandbox tools start there:

- `input/` holds the item's files: the attachments of a mail, or the files of a run started by hand.
- `output/` is for results; what lies there when the run ends comes back to you.
- The variables `RUN_ID`, `WORK_DIR`, `INPUT_DIR` and `OUTPUT_DIR` name these folders.
- Skill bundles lie read-only under `/skills/<name>`; see [Skills](skills.md#bundles).
- Memory stores lie under `/memory/<store>/`; see [Memory](memory.md#bind).

With "One per" set to "Agent", what the agent keeps in its home outside the run folders stays for the next run; the folder of each run goes at the end of the run. Values from the vault never reach a sandbox; a key for a script reaches it only as a placeholder (see [Keys for scripts](sandbox.md#placeholders)).

## The network allowlist {#allowlist}

With the network "Allowlist" a sandbox reaches the internet only through Ergando's egress proxy, and the proxy lets through only the hosts in the agent's "Allowed hosts":

- A host is a name such as `api.notion.com`. `*.example.com` allows every subdomain of example.com, but not example.com itself. No IP address, no port, no path; up to 50 hosts. The form says at once when an entry is no host, for example `https://api.notion.com/v1`.
- HTTPS goes to port 443, plain `http://` to port 80. Everything else is refused: another port, an IP address, a name that leads into an internal network, another protocol such as SSH or a database connection.
- The programs in the sandbox find the proxy by themselves: each command gets `HTTPS_PROXY` and the other usual variables, and the certificate of Ergando's proxy. curl, Python (`requests`, `httpx`, `urllib`), Node (`fetch`), git and pip follow them.
- A trigger may name fewer hosts than its agent, never others; see [Agents](agents.md#triggers). Under an agent with the public network, hosts a trigger names narrow it: that trigger's runs use the allowlist with just these hosts.

Every access is an entry of the run: the request, its status and which variables went in. A host that is not allowed shows as "refused" and counts under "Policy"; see [Runs](runs.md#run).

How strictly the allowlist holds depends on the installation. In the container (`ERGANDO_MODE` `single` or `split`) the sandbox reaches nothing but the proxy. In development (`dev`) it is cooperative: a program that ignores the proxy's variables still reaches the internet; the form says so below "Allowed hosts". An installation without the allowlist says why, for example "This installation has no allowlist network: the egress proxy was not started".

## Keys for scripts {#placeholders}

A script in the sandbox can call an API with a key it never sees. The key lies in the vault as an entry of the kind `environment_variable`, with the name of a variable such as `NOTION_API_KEY` and the hosts it is meant for; see [Vault](vault.md#environment). The agent binds that vault under "Vaults for the sandbox" in the section "Blocks" of its form and needs the network "Allowlist".

In the sandbox the variable holds a placeholder, `ergando_ph_` and 26 letters and digits. A script uses it as if it were the key:

```bash
curl -H "Authorization: Bearer $NOTION_API_KEY" https://api.notion.com/v1/users/me
```

The egress proxy puts the real value in where the request goes to one of the entry's hosts, and only if the agent allows that host too: in the headers, in the body or in both, as the entry says. In the answer it turns the value back into the placeholder, so the script never sees it, not even when a server repeats it.

What this cannot do:

- Never in the path or the query of an address: a placeholder there goes out unchanged.
- In a body only without compression and up to 8 MB.
- Over plain `http://` nothing is put in.
- A client that signs its requests itself (such as AWS) or first trades the key for a token cannot work with a placeholder.
- The proxy finds the value only as it is: a server that sends it back in another form (Base64, escaped, split up) passes it on that way.

The card "Sandbox" names the variables an agent's sandbox gets, never a value or a placeholder.

## The sandbox card {#card}

The agent's tab "Overview" has the card "Sandbox":

- "Size" (CPUs and memory), "Image", "Idle" ("stops after 10 minutes" or "never stops"), "One per".
- "Variables": the names of the variables from "Vaults for the sandbox", "names only"; with another network than the allowlist "only with the allowlist network: the sandbox gets none now".
- The state: "running", "stopped" or "not made yet", and "Last used".
- "Running now": what runs in it at this moment. With "One per" set to "Run": the "Sandboxes of runs".
- A second sandbox of the agent with another network stands below, for example "Also with the public network" or "Also with the allowlist network", with its own delete action.
- "Runner" (with more than one runner, or when the agent names runners): the runner the sandbox lives on with its state, or while there is none where the agent lets it run.
- "stranded": its runner is gone; the card says why, and "Start anew" resets it (see [Runners](sandbox.md#runners)). A runner that does not answer now is named above the buttons, and its sandboxes are missing from the card until it answers again.

The buttons:

- "Files" opens "Files of the sandbox": the home as a tree whose folders load when you open them, and a file as code, up to 512 KB. A stopped sandbox starts for it.
- "Stop" stops the sandbox; its files stay. If something runs in it, Ergando asks first.
- "Delete" removes the container with its files; the agent's next run starts with an empty home.

If no sandbox can run here, the card says why, for example "No sandbox can run here: Docker cannot be reached".

## Runners {#runners}

A sandbox runs on a runner: the implicit runner `default` (the Docker of this machine, or `RUNNER_URL`) or one added under [Connections](connections.md#runners). With more than one runner Ergando chooses where a new sandbox runs. In the form's section "Sandbox", "Where it runs" narrows it:

- "Runners": empty, any runner; one, always that one; several, one of them.
- "Location", "Node", "Architecture" and "Labels": what a runner must have.
- "Strategy": how a new sandbox chooses among the runners that qualify, "least loaded", "first that fits" or "in turn"; empty, as set for Ergando (`ERGANDO_RUNNER_STRATEGY`).

A trigger may narrow the runners and the requirements further (`sandbox.runners` and `sandbox.requires` of the trigger in the agent's document), never widen them. The check names a placement no runner can serve now, for example when no runner at that location offers the network allowlist.

Only a runner that is switched on, reachable, below its limit and offers the network takes a new sandbox; with the allowlist only one that reaches Ergando's egress proxy. If none qualifies, the run asks a human with the reason.

The agent's sandbox ("One per" "Agent") stays on the runner it was made on, because its home lives there; a run's sandbox goes where the strategy says. If a runner fails, a run's sandbox begins anew, empty, on another one; an agent's sandbox waits for its runner, and until then the tools tell the model that no sandbox is available. It is **stranded** when its runner was deleted, when the agent no longer allows that runner, when the runner no longer serves your tenant, or when the runner has not answered for five minutes and more. Then its runs escalate with the reason, and the card says so. "Start anew" asks first, then removes the sandbox where its runner still answers and forgets where it lived; the agent's next run makes it anew where the strategy says, with an empty home. On a runner that does not answer, its files stay on that runner's host.

The agent's one sandbox serves all its triggers: a trigger that narrows the runners is met only while the sandbox lives where the trigger allows, and the check notes it. With "One per" "Run" each run gets a sandbox of its own where its trigger allows.

A command whose runner's connection breaks while it runs is never repeated: with a network it may have done something outside, so the run asks a human.

## Results {#results}

Before a run ends (also when it is cancelled, fails or escalates), Ergando collects the files in `output/`, at most 100 files and 100 MB, and keeps them. The run shows them under "Results" with path and size; each downloads with one click. Over MCP, `runs.artifacts` lists them, and each is also a resource `ergando://runs/<run>/artifacts/<path>`.

A typical run by hand: "Start a run" with a template and a transcript as files, the task "fill in the minutes", and the agent writes the finished document to `output/`; see [Runs](runs.md#start).

## Limits {#limits}

- With the allowlist only HTTPS and plain HTTP go out, to the allowed hosts.
- Secrets from the vault do not go into a sandbox. A key for a script reaches it only as a placeholder, and the proxy puts the value in only for that key's hosts.
- Cancelling a run ends a running command at once.
- In a dry run, sandbox tools only say what they would do.
- Without Docker on the server and without another runner no sandbox runs; the tools tell the model so.

## Over MCP and the CLI {#operations}

| What | Operation | Remote CLI |
|---|---|---|
| List, show | `sandboxes.list`, `sandboxes.get` | `ergando sandboxes list` |
| Look into it | `sandboxes.files` | `ergando sandboxes files agent-<name> --path /home/agent` |
| Stop | `sandboxes.stop` | `ergando sandboxes stop agent-<name>` |
| Delete | `sandboxes.delete` | `ergando sandboxes delete agent-<name>` |
| Start anew elsewhere | `sandboxes.reset` | `ergando sandboxes reset agent-<name>` |
| Results of a run | `runs.artifacts` | `ergando runs artifacts <run>` |

The MCP tools have the same names with `_`, for example `sandboxes_files`.
