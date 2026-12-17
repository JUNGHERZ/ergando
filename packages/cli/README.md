# Ergando CLI

The remote CLI of [Ergando](https://ergando.dev), the self-hosted platform that runs AI agents on your own mail, webhooks, Notion databases, files and schedules. It signs in to an Ergando server and runs every operation of the server's command catalog from the terminal, plus a menu, a few commands for everyday use and following runs live. It speaks English and German.

## Install

Node.js 22.2 or later:

```bash
npm install -g @jungherz-de/ergando
```

Every Ergando server also serves the CLI of its own version, without npm: `curl -fsSL https://ergando.example.com/cli/install.sh | sh`.

## Sign in

```bash
ergando login --url https://ergando.example.com
```

The CLI asks for a token without showing it: the server's start token or a client token made in the web UI ("Connections" → "MCP and tokens" → "New token"). It keeps the address and the token in `~/.ergando/config.json`, readable only by you. In scripts the token comes from a file or from stdin (`--token @token.txt`, `--token @-`), or from `ERGANDO_URL` and `ERGANDO_TOKEN`.

## Use

```bash
ergando                                  # the menu
ergando help                             # every command of the server
ergando agents                           # the agents with their triggers and budgets
ergando runs list --status failed --limit 5
ergando runs get <run>
ergando run                              # queue a pass and follow it
ergando watch                            # follow what happens, live
ergando agents create --agent @agent.yaml
```

Every operation exists as `ergando <area> <verb>`, with `--json` for the raw answer. The CLI reads the operations from the server it talks to, so a newer server's operations work without a newer CLI. Exit codes: `0` ok, `1` error, `2` wrong call, `3` delete not confirmed.

## For agents

The package carries `SKILL.md`, a skill for Claude Code and other agents that operate Ergando through its MCP server or this CLI.

## More

- [Remote CLI reference](https://github.com/JUNGHERZ/ergando/blob/main/docs/REMOTE-CLI.md)
- [Handbook](https://github.com/JUNGHERZ/ergando/blob/main/docs/handbook/en/getting-started.md)
- [Ergando on GitHub](https://github.com/JUNGHERZ/ergando) and [ergando.dev](https://ergando.dev)

## License

Ergando is [Fair Source](https://fair.io): it is licensed under the Functional Source License, Version 1.1, with the Apache License 2.0 as its future license ([FSL-1.1-ALv2](https://github.com/JUNGHERZ/ergando/blob/main/LICENSE.md), in this package as `LICENSE.md`). The CLI bundles packages of others under their own licenses, named with their license texts in `THIRD-PARTY-NOTICES.md`.
