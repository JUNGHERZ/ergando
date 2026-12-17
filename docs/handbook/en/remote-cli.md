# Remote CLI

The remote CLI runs every operation of Ergando from a terminal, plus a few everyday commands, a menu and live following of runs. It signs in to a running server and needs nothing on your machine but Node.js 22.

## Installing {#install}

The server hands out the CLI itself:

```bash
curl -fsSL https://ergando.example.com/cli/install.sh | sh
ergando login --url https://ergando.example.com
```

The installer puts one file at `~/.local/bin/ergando` and tells you if that folder is not on your PATH. `ERGANDO_BIN_DIR=/usr/local/bin` chooses another folder. Without the installer, download `https://ergando.example.com/cli/ergando.mjs` and make it executable. Opening `/cli` of your server shows these lines with its real address, in the language of your browser; curl gets English, and `?lang=de` at the end of the installer's address (in quotes) makes it speak German.

## Signing in {#sign-in}

`ergando login --url https://ergando.example.com` asks for the token without showing it and keeps it in `~/.ergando/config.json`. Started without a saved sign-in, plain `ergando` asks for the address and the token. `ergando logout` removes the sign-in.

- In scripts the token comes from a file or from stdin: `--token @token.txt` or `--token @-`.
- `ERGANDO_URL` and `ERGANDO_TOKEN` work too. A token is only ever sent to the server it was given for.
- `--url` and `--token` stand before the command: `ergando --url https://… runs list`.

Use the start token for everything, or a client token of its own for the CLI; see [Connections](connections.md#start-token).

## Every operation {#operations}

Each operation of Ergando is a command, in two equal spellings: `ergando runs list` and `ergando runs.list`. The CLI reads the operations from the server, so a new operation works without a new CLI. A few examples:

```bash
ergando runs list --status failed --limit 5
ergando runs get 0193b2c4-…
ergando runs approve 0193b2c4-… --note "ok"
ergando agents pause invoices --reason "on holiday until Monday"
ergando agents create --agent @invoices.yaml
ergando agents dryrun invoices --limit 5
ergando sources test inbox
ergando skills upload --files @./minutes/
ergando escalations resolve 12 --note "booked by hand"
ergando system metrics --tz Europe/Berlin
```

The other chapters list the commands for their topic in their last section, for example [Runs](runs.md#operations).

## Input {#input}

- **Path parameters** are words in the order of the path: `ergando credentials set <vault> <entry>`, `ergando memory resolve <store> <id>`.
- **Everything else** is `--name value` or `--name=value`; `-` and `_` are the same (`--call-id` = `--call_id`).
- **Lists** as words with commas (`run.failed,run.escalated`), as JSON, or with the same option several times. Switches as `--all` or `--all false`.
- **`@file`** reads a file: JSON or YAML becomes an object, text stays text, anything else becomes Base64 where the operation takes it (a ZIP for `skills upload`) and is refused elsewhere. **`@folder/`** turns every file of a folder into the form that `skills.upload` and `agents.run` take as `files`. **`@-`** reads stdin.

## Output and exit codes {#output}

Without options the CLI shows answers for people: values as aligned lines, lists as columns, long texts cut. A note such as "(shortened; --json shows everything)" says when something was left out. `--json` prints the raw answer of any command.

Exit codes: 0 done, 1 error (of the server, the connection or a run, also an answer that reports a failure, such as a failed test), 2 wrong call, 3 not confirmed.

## Deleting {#deleting}

Deleting takes two steps in Ergando: a preview, then the confirmation. The CLI makes one step of it: it shows the preview and asks. `--yes` (or `-y`) confirms without asking. Without a terminal and without `--yes` it shows the preview, deletes nothing and ends with exit code 3; a script can then pass `--confirm_token <token>` within five minutes.

```bash
ergando sources delete old-inbox
ergando sources delete old-inbox --yes
```

## Secrets {#secrets}

Secrets do not belong on the command line, where they land in the shell history. If the value of `credentials set` (or of a field like password, secret, token or api_key) is missing, the CLI asks for it without showing it. In scripts it comes from stdin or a file:

```bash
ergando credentials set mailboxes inbox-password
printf '%s' "$INBOX_PASSWORD" | ergando credentials set mailboxes inbox-password --value @-
```

## Everyday commands {#commands}

Single words stay short commands:

| Command | What it does |
|---|---|
| `ergando stats` | figures: items, events, open escalations, runs |
| `ergando agents` | agents with model, tools, daily budget and triggers |
| `ergando sources` | sources with state and load errors |
| `ergando escalations` | open escalations; `ergando resolve <id>` resolves one |
| `ergando events [n]` | the audit log |
| `ergando runs [n]` | the last runs |
| `ergando run [agent]` | queues a pass and follows it to its end |
| `ergando watch [run]` | follows everything live, or one run to its end; `--thread t1` only one of its threads |
| `ergando reload` | loads sources and agents anew |

Without any command, `ergando` opens a menu in the terminal: arrow keys move, Enter chooses, Esc goes back.

## Help and language {#help}

`ergando help` lists the commands and all operations by area. `ergando help runs` shows one area, `ergando help runs.list` (or `ergando runs list --help`) one operation with its parameters. A typo gets suggestions such as "Did you mean: runs list?". `ergando --version` (or `-v`) shows the version of your CLI, also before you sign in and without a server.

The CLI speaks German and English: `--lang de` or `--lang en`, otherwise the language of your shell (`LC_ALL`, `LC_MESSAGES`, `LANG`), else English. The descriptions of the operations come from the server in English. More details are in `docs/REMOTE-CLI.md`.
