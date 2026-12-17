**🇬🇧 English** · [🇩🇪 Deutsch](REMOTE-CLI.de.md)

# Ergando remote CLI

The remote CLI (`ergando`) is the way to operate Ergando from outside: it signs in to the running server and, through its [API](API.md), runs **every operation of the command catalog**, plus a handful of hand-written commands for everyday use, a menu (in the style of Claude Code, with @clack/prompts and picocolors) and following live. It speaks German and English. It replaces the commands of the local CLI (`node dist/cli.js`) that the API covers; only import, demo data and starting the roles stay local ([below](#local-cli)).

## Download (from the server itself)

The server ships the CLI — no repo checkout, no `npm install` on the client. All it needs is Node.js 22+:

```bash
curl -fsSL https://ergando.example.com/cli/install.sh | sh
ergando login --url https://ergando.example.com
```

The installer downloads one single bundled file (esbuild, all dependencies inline) to `~/.local/bin/ergando`, makes it executable and points to the PATH if the directory is not on it. The target directory can be overridden: `ERGANDO_BIN_DIR=/usr/local/bin curl -fsSL …/cli/install.sh | sh`.

Without the installer, when the command is needed only once:

```bash
curl -fsSL https://ergando.example.com/cli/ergando.mjs -o ergando && chmod +x ergando
./ergando login --url https://ergando.example.com
```

`GET /cli` (in the browser or with curl) shows exactly these short instructions with the actual server address — the routes work out their base URL from the request (including `X-Forwarded-Proto`/`-Host` behind a reverse proxy). Page and installer speak the language of the request: `?lang=de` or the browser's `Accept-Language`, otherwise English, because curl sends no language; the German page names the German installer, `curl -fsSL "…/cli/install.sh?lang=de" | sh` (the quotes keep zsh from reading `?` as a pattern).

**Why without a token?** Like `/ui/*`, `/cli/*` is open: the bundle is pure client code without secrets. The token is entered only at `ergando login` and ends up only locally, in `~/.ergando/config.json` (0600).

**From npm:** the same bundle is published with every release as the package `@jungherz-de/ergando` (with npm provenance), for machines that install their tools with npm: `npm install -g @jungherz-de/ergando`, then `ergando login --url https://ergando.example.com`. It carries the version of its release; the server's own `/cli/install.sh` gives the CLI of the server's version. The package also holds `SKILL.md`, the skill for agents that operate Ergando. `npm run cli:pack` assembles the package from the build into `dist/npm/cli` (`src/scripts/pack-cli.ts`).

From inside the repo (development): `npm run build` builds the harness **and** the CLI bundle (`dist/ergando-cli.mjs`); `npm run remote -- <command>` calls the CLI directly (or `alias ergando="node $PWD/dist/ergando-cli.mjs"`), and `npm run cli:build` rebuilds only the bundle.

## Signing in

First start without a saved login → interactive login right in the terminal:

```bash
ergando
# Ergando — remote CLI
# ◆ Server URL: https://ergando.example.com
# ◇ API token: ●●●●●●●● (hidden input)
# ✔ Connected · model claude-opus-5-5 · saved in ~/.ergando/config.json
```

`ergando login --url https://…` only asks for the token, hidden. Without a terminal (in scripts) the token comes from a file or from stdin: `ergando login --url https://… --token @token.txt` or `… --token @-`; a token literally on the command line works too, but the CLI then warns, because it ends up in the shell history. `ergando logout` deletes the saved login.

Which server and which token apply to a call: the URL from `--url`, else from `ERGANDO_URL`, else from the login; the token from `--token`, else from `ERGANDO_TOKEN` (if `ERGANDO_URL` is missing or names the same server), else from the login, but only if the login is for the same server. This way a token never goes to another server than the one it was given for. `--url` and `--token` go **before** the command (`ergando --url https://… --token @token.txt runs list`); after an operation, options of the same name belong to the operation itself (`ergando webhooks create --url https://hooks.example.com/…`).

A token the CLI asks for on a terminal for a server named only with `--url` holds for this call only; the saved login stays (a server from `ERGANDO_URL` without an existing login becomes the first login, but never replaces one for another server). A token must be visible ASCII without spaces; spaces and line ends around it are dropped. The CLI refuses any other with exit code 2 before any request, without showing it, and says where it came from (`--token`, `ERGANDO_TOKEN`, the login file). `--token @-` counts as the one value from stdin, `--token @~/token.txt` works.

**Tenants:** the token says the tenant; the CLI needs nothing else. A tenant's start token or client token works in that tenant alone, with the server's address. The admin token (`ERGANDO_ADMIN_TOKEN`) logs in too ("model none (admin token: tenants.* only)") and runs `ergando tenants list`, `tenants create --id acme --name "ACME GmbH"` (it answers the tenant's start and webhook tokens once), `tenants pause`, `resume`, `renew`, `usage` and `delete`; every other operation answers that it works in no tenant. `ergando system whoami` names the token and its tenant.

**Groups:** `ergando groups list`, `groups create --id vertrieb --name Vertrieb`, `groups rename`, `groups move --id vertrieb --kind agent --name angebote` and `groups delete` (asks first) manage the groups of the tenant; `ergando tokens create --name team --groups vertrieb,einkauf` makes a token limited to them, and `ergando agents copy --name angebote --new_name angebote-2 --group einkauf` copies an agent switched off. With a token limited to groups every command answers about its groups alone; `ergando system whoami` names them.

## Every operation: `ergando <area> <verb>`

Every operation of the command catalog ([API.md](API.md)) is a command, in two equivalent spellings: `ergando runs.list` and `ergando runs list`. The CLI reads the operations from the server's `/api/openapi.json` and keeps them per server and server version under `~/.ergando/catalog/`; on every call it asks the open `/health` whether the version still matches. An operation the server gains therefore works without a new CLI. If the cached catalog does not know a command or an option, the CLI fetches it once more before it says “unknown”.

```bash
ergando runs list --status failed --limit 5
ergando runs.list --status failed,cancelled --since 2026-12-01 --sort cost
ergando runs get 0193b2c4-…
ergando runs retry 0193b2c4-…
ergando agents pause accounting --reason "On holiday until Monday"
ergando agents create --agent @demo/en/agents/accounting.yaml
ergando agents update accounting --agent @accounting.yaml --expected_version 3
ergando agents dryrun accounting --limit 5
ergando sources create --source @eingang.yaml
ergando sources test eingang
ergando skills upload --files @./protokoll/
ergando skills upload --zip @protokoll.zip
ergando credentials set postfach eingang --value @-
ergando escalations resolve 12 --note "Invoice booked by hand"
ergando webhooks create --url https://hooks.example.com/ergando --events run.failed,run.escalated
ergando providers test --name anthropic --model claude-opus-5-5
ergando system metrics --tz Europe/Berlin
```

This is how the inputs arrive:

- **Path parameters** as words, in the order of the path: `ergando credentials set <vault> <entry>`, `ergando memory resolve <store> <id>`. They also work as an option (`--vault postfach`). If an operation has no path parameter left open but takes a field `name`, a single word counts as that name: `ergando providers test anthropic-direkt`, `ergando vaults create quellen`.
- **Everything else** as `--name value` or `--name=value`; `-` and `_` in the name are the same (`--call-id` = `--call_id`). With GET and DELETE it goes into the query, otherwise into the JSON body, as `/api/openapi.json` says.
- **Types** after the operation's schema: numbers as digits (the CLI checks them before the call), flags as `--all` or `--all false`, lists as JSON (`'["run.failed","run.escalated"]'`), as words with commas (`run.failed,run.escalated`) or with the same option several times, objects as JSON.
- **`@file`** reads a file (paths relative to the current folder, `~` works): an object or a list as JSON or YAML, so also the agent and source files from `demo/`; a text as text; a file that is not UTF-8 text (a ZIP, an image) as Base64 only where the operation takes Base64 (`skills upload --zip @protokoll.zip`) or with `encoding: base64` where it names the encoding of its content (`memory write notizen --path logo.png --content @logo.png`); as a secret and anywhere else the CLI refuses it before the call (exit code 2). **`@folder/`** turns a folder into `{ "<path>": { "base64": "…" } }` for each of its files (hidden ones stay out), exactly the shape that `skills.upload` and `agents.run` take as `files`. **`@-`** reads stdin (only one value per call, `--token @-` included), **`@@`** starts a value with `@`.

The hand-written commands (below) are single words: `ergando runs 20` shows the last 20 runs. Two words that name an operation go to it: `ergando runs list` is `runs.list`, `ergando agents get buchhaltung` is `agents.get`. An area alone (`ergando tokens`) shows its operations. `skills` is also a word for the triggers; `ergando skills list` and the other verbs mean the skill bundles.

## Output: readable or `--json`

Without an option the CLI shows an answer for humans: simple values as `key  value`, lists of flat objects as aligned columns (the columns that name a row, such as `no`, `id`, `name` and `status`, first, as many as fit the width of the terminal), nested data indented, long texts shortened; a line at the end says what is missing (“--json shows everything”). A text at the very top of the answer (a file from the memory, a file of a skill bundle) comes in full. The hand-written commands keep their own display.

Characters a terminal would act on (control characters such as ESC, and with them escape sequences such as `ESC ] 52`, which writes the clipboard; C1 control characters; the bidi controls U+202A to U+202E and U+2066 to U+2069) show as escapes (`\x1b`, `\u202e`) in every output for people, also in the menu, the help and error messages; line end and tab stay. `--json` prints the answer byte for byte, and `watch --json` every event alike.

**`--json`** prints the raw answer for every command, the hand-written ones too: `ergando runs 20 --json`, `ergando agents --json`, `ergando run --json` (the result of the pass with `jobId`), `ergando help --json` (all commands and operations with their parameters). `ergando watch --json` writes every event as one line of JSON (NDJSON). If the server answers with an error, that too goes to stdout as JSON (with `status`), and the exit code is 1.

## Deleting with confirmation

Deleting operations need two calls: a preview with `confirm_token`, then the same call with it. The CLI turns that into one step with a question:

```bash
ergando sources delete alt-postfach
# Preview of sources.delete — nothing has changed yet:
#   source  alt-postfach
#   kind    imap
#   effect  deletes the source; agents that name it can no longer be saved
# ◆ Run sources.delete now? No / Yes
```

On a terminal it shows the preview and asks; `--yes` (or `-y`) confirms without asking. Without a terminal and without `--yes` it shows the preview (with `--json` raw, including `confirm_token`), deletes nothing and ends with **exit code 3**; a script can hand in the token itself with `--confirm_token <token>` within five minutes. Saying no to the question also ends with 3.

## Secrets

Values that are secret (the value of `credentials.set` and fields with names such as password, secret, token or api_key) should not be on the command line: there they end up in the shell history and in the process list. If the value is missing, the CLI asks for it hidden on a terminal; in scripts it comes from stdin with `--value @-` or from a file with `--value @file`, and a line ending at the end (as from `echo`) is dropped. A value literally on the command line works too; the CLI then warns on stderr. The value goes to the server in the JSON body, never in the address.

```bash
ergando credentials set postfach eingang                       # asks hidden
printf '%s' "$EINGANG_PASSWORT" | ergando credentials set postfach eingang --value @-
```

## Languages

Everything the CLI says itself (help, menu, displays, questions, errors) exists in German and English: `--lang de` or `--lang en`, else after `LC_ALL`, `LC_MESSAGES` and `LANG` (the first one set counts; `de…` is German), else English. Every request carries the language as `Accept-Language`, so the server's errors come in it as well. The descriptions of the operations come from the server's catalog and stay English, as in `/api/openapi.json` and over MCP. The catalogs are in `src/remote/i18n/` (`en.ts` is the base, `de.ts` must have every key); `src/i18n/catalogs.test.ts` checks them like those of the server and the web UI.

## Help and exit codes

`ergando help` lists the hand-written commands and the server's operations by area, each with the first sentence of its description; without a login only the commands, without a reachable server the operations from the cache (with a note). `ergando help runs` shows one area, `ergando help runs.list` (or `ergando runs list --help`) one operation with method, path, full description, usage and its parameters (name, type, required, where: path, query or body, default). The CLI answers an unknown command or an unknown option with the closest matches (“Did you mean: runs list?”).

`ergando --version` (or `-v`) prints the CLI's own version, the one its bundle was built with, also without a login and without a server; with `--json` as `{"version": …}`. It goes before a command: after one, `--version` stays an input of the operation, as in `ergando agents restore <name> --version 2`.

Exit codes: **0** done, **1** error (of the server, of the connection or of a run, also an answer that reports a failure: `ok: false` as from a failed `sources test`, `providers test` or `webhooks test`, `valid: false` from `agents validate` and `skills validate`, also with `--json`), **2** wrong call (unknown command, missing or mistyped input), **3** not confirmed (nothing deleted). If nobody reads any more (`ergando runs | head -3`), the CLI writes nothing more, `watch` ends, and the exit code stays the command's own.

## Menu (without a command)

```bash
ergando
# ◆ What do you want to do?
# │  ● Dashboard          — stats and the sources' state
# │  ○ Agents             — roles: model, tools, budget
# │  ○ Triggers           — show them, read their task
# │  ○ Sources            — mailboxes, webhooks, schedules
# │  ○ Escalations        — human in the loop
# │  ○ Events             — browse the audit log
# │  ○ Follow live        — read along (Ctrl+C ends it)
# │  ○ Start a pass       — queue one pass and follow it
# │  ○ Reload             — load sources and agents afresh
# │  ○ Quit
```

Arrow keys navigate, Enter picks, Esc goes back, Ctrl+C quits. The menu needs a terminal; without one, `ergando` shows the help and ends with exit code 2.

## Hand-written commands

```bash
ergando stats                    # counts: items, events, open escalations, runs
ergando agents                   # agents with model, tools, daily budget and triggers (source, state, fast path)
ergando sources                  # sources with state, parameters and load errors
ergando triggers                 # all triggers as agent/trigger (word: skills)
ergando trigger <agent/trigger>  # one trigger with its task, read only (word: skill)
ergando escalations              # open escalations
ergando resolve <id>             # mark an escalation as resolved
ergando events [n]               # audit log, the last n actions
ergando runs [n]                 # latest runs with status, mode and number of steps
ergando run [agent]              # queue a pass AND follow it to its end
ergando watch [run]              # follow live (Ctrl+C ends it); with a run ID, that run to its end
ergando watch <run> --thread t1  # only one thread of the run, to the run's end
ergando reload                   # reload sources and agents
```

## Following live

`ergando watch` attaches to the server's event stream ([RUNTIME.md](RUNTIME.md)) and shows in color what happens — passes, runs, every tool step, escalations and the daemon's log lines:

```
21:47:13 ▶ Pass (api, job 47b40065)
21:47:13 buchhaltung/rechnungen starts — Frühjahrssonderaktion: 20% auf alles!
21:47:13 🚨 Escalation #5 Frühjahrssonderaktion — Inhalt ist keine erkennbare Rechnung
21:47:13   ↳ notify.escalate Absender ist Rechnungs-Lieferant, aber …
21:47:13 buchhaltung/rechnungen escalated (1 step)
21:47:13 ■ Pass done 1 new run queued
```

Times are those of the terminal's time zone, and `watch` names the zone when it begins. A detail or a subject ends with "…" where the terminal's line ends; piped into another program or a file, a line keeps it whole.

`ergando watch <run>` follows a run to its end and, after a disconnect, picks up with `Last-Event-ID` where it stood; if the run ends failed, the exit code is 1. With `--thread t1` (or `--thread=t1`) it shows only the lines of that thread of the run ([RUNTIME.md](RUNTIME.md)), the same as `ergando runs events <run> --thread t1` lists them afterwards, and still ends with the run; `--thread` needs a run ID (otherwise exit code 2), and a thread that is not of the form `t1`, `t2`, … the server refuses with 400 (exit code 1). `ergando run` uses the same stream: the pass runs asynchronously in the scheduler, and the route only acknowledges the queueing. The command therefore **listens first and queues only then** — whoever does it the other way round misses their own result on a fast pass and waits in vain. Unlike `watch`, `run` hides the daemon's log lines (they repeat the run events); warnings and errors stay visible. The log lines and texts of the runs come from the server, as it writes them.

## Local CLI

The local CLI (`node dist/cli.js`) works directly on the database of its installation (`MONGO_URI` from the environment or the `.env`) and needs no running server. It can only do what the API does not cover:

```bash
node dist/cli.js import <file.yaml>                  # create or change an agent, source or provider (a file with kind: is a source or provider); alias: apply
node dist/cli.js seed [--demo] [--lang en|de]        # refill the demo mailbox, with --demo also the demo agents and source; --lang: the demo's language (otherwise ERGANDO_DEMO_LANG)
node dist/cli.js core|runner|all                     # start a role, like node dist/main.js <role>
node dist/cli.js help                                # these commands
```

`npm run dev` builds the web UI and the core and starts the daemon in the foreground (`node dist/cli.js core`); `ergando run` then triggers a single pass and follows it.

## For developers

The entry point is `src/remote-cli.ts`; the work is done by `dispatch()` in `src/remote/dispatch.ts`: it gets the arguments, the environment, the three streams, the folders and the prompts as parameters, so the tests run the whole CLI in their own process against a test server (`src/remote/cli.test.ts`), plus the built bundle as a child process. The catalog and its cache are in `src/remote/catalog.ts`, reading the command line in `src/remote/args.ts`, the general display in `src/remote/render.ts`, the help in `src/remote/help.ts`, the hand-written commands in `src/remote/commands.ts` and `src/remote/views.ts`. A parity test checks that every operation of the catalog is a command as `area.verb` and as `area verb`, and that every one of its inputs is an option.

## Further reading

- Concepts (agent, trigger, source): [CONCEPTS.md](CONCEPTS.md)
- API reference: [API.md](API.md)
- Runtime (scheduler, runs, stream): [RUNTIME.md](RUNTIME.md)
- Operations: [OPERATIONS.md](OPERATIONS.md)
- Overview: [ARCHITECTURE.md](ARCHITECTURE.md)
- Ergando over MCP (Claude Code and other agents): [MCP.md](MCP.md)
- How to use it, in the handbook: [handbook/en/remote-cli.md](handbook/en/remote-cli.md)
