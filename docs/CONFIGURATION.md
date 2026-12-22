**🇬🇧 English** · [🇩🇪 Deutsch](CONFIGURATION.de.md)

# Ergando configuration

Ergando is configured through environment variables. In a container they come from the Compose file ([`deploy/compose.yaml`](../deploy/compose.yaml) with the published images, [`deploy/compose.split.yaml`](../deploy/compose.split.yaml) and [`deploy/compose.single.yaml`](../deploy/compose.single.yaml) built from the source), which takes each one from the `.env` next to it; started by hand, `node dist/main.js` also reads a `.env` in its working directory, without replacing variables that are already set. An empty value counts as not set unless a row says otherwise. Agents, triggers, sources and providers are not configured here: they are data in the registry, managed through the API, the web UI and the remote CLI ([CONCEPTS.md](CONCEPTS.md)).

Secrets need not stand in the environment either: a source or a provider refers to a value in the vault as `${vault:<vault>/<entry>}`, or to any variable of the core's environment as `${env:<NAME>}` ([SECRETS.md](SECRETS.md)). That is how `ANTHROPIC_API_KEY` works, which the Compose files pass to the core for a provider on the Anthropic API.

The Compose files pass the core every setting below except those the image sets itself (paths, port, database), those for development and tests, and those of the SMTP receiver, which a Compose file of your own adds with the port it publishes ([OPERATIONS.md](OPERATIONS.md#mail-inbound-smtp-and-mailverse)). A test (`src/core/config.test.ts`) fails when a new setting of the core is missing there.

## Core

### Access and basics

| Variable | Default | Meaning |
|---|---|---|
| `API_TOKEN` | none | The start token: full rights over `/api`, `/mcp` and the web UI. Without it `/api` answers 503. One shorter than 32 characters still works, but the start and `/health` name it; make one with `openssl rand -base64 32`. |
| `ERGANDO_ADMIN_TOKEN` | none | The admin token: it manages the tenants (`tenants.*` over `/api`, `/mcp` and the remote CLI) and reads their usage, and it reaches no tenant's agents, runs or data. Without it the installation has only the default tenant. Long and random like `API_TOKEN`; one shorter than 32 characters is named at the start. |
| `MODE` | `fake` | `imap` for operation. `fake` starts with the demo agents and a demo mailbox (see `FAKE_SEED_ON_START`). |
| `ERGANDO_PUBLIC_URL` | none | The address under which people and services reach Ergando, with https and without a path. Needed for the links in approval mails, for signing in MCP clients with OAuth, for signing in at external MCP servers and for complete upload addresses. |
| `ERGANDO_TRUST_PROXY` | none | Whose `X-Forwarded-For` Ergando believes for its limits per client address: the number of proxies in front (`1` behind one reverse proxy) or their addresses and networks, comma-separated (also `loopback`, `linklocal`, `uniquelocal`). Unset or `0`: nobody's. `true` is refused. |
| `ERGANDO_MASTER_KEY` | none | 32 bytes as Base64 or hex (`openssl rand -base64 32`). Seals the vault, the signing secrets of outgoing webhooks, the logins at external MCP servers and the key of the egress proxy's CA. Without it there are no vault values, no outgoing webhooks and no OAuth logins at MCP servers. Keep it: values sealed under one key cannot be opened with another. |
| `HTTP_PORT` | `8787` | The port of the API, the web UI, `/mcp`, `/cli` and `/health`. |

### Database and files

| Variable | Default | Meaning |
|---|---|---|
| `MONGO_URI` | `mongodb://127.0.0.1:27017/ergando?replicaSet=rs0` | The MongoDB, a replica set. The image's built-in mongod listens there; a URI to another host starts none in the container ([OPERATIONS.md](OPERATIONS.md#container)). |
| `MONGO_DB` | the database of `MONGO_URI` | Another database name on the same server. |
| `DATA_DIR` | `/data` (in the image `/data/files`) | Files: storage, the demo mailbox, uploads that wait for their run. |
| `DEMO_DIR` | `./demo` (in the image `/app/demo`) | The demo agents and sources that `fake` mode seeds, a folder per language (`en/`, `de/`). A folder without them, with `sources/` and `agents/` directly in it, is seeded as it is. |
| `UI_DIR` | `./ui` (in the image `/app/ui`) | The web UI's files. |
| `HANDBOOK_DIR` | `docs/handbook` beside the code | The handbook that `handbook.*` and the MCP resources serve. |

### Runs and sources

| Variable | Default | Meaning |
|---|---|---|
| `POLL_INTERVAL_MS` | `30000` | How often the daemon fetches from its sources, in milliseconds. A mailbox with IMAP IDLE hears of new mail at once. |
| `ERGANDO_MAX_PARALLEL` | `4` | Runs at once over all core processes and all tenants together (at least 1); a tenant's `max_parallel` and each agent's `policy.max_parallel` limit their own. |
| `INBOX_RETENTION_DAYS` | `30` | Days an item stays in the inbox after its runs have ended; `0` keeps it for ever. |
| `MAX_EMAILS_PER_RUN` | `25` | Mails one pass fetches from a mailbox. |
| `FAKE_SEED_ON_START` | `true` | In `fake` mode, create the demo agents and the demo mailbox at the start. |
| `ERGANDO_DEMO_LANG` | `en` | The language of the demo, `en` or `de`: its agents, its source and its mails, also for `node dist/cli.js seed` (there `--lang` wins). Unset, a database that already holds the demo of one language keeps it. In `fake` mode another value stops the start. |

### Models

| Variable | Default | Meaning |
|---|---|---|
| `LLM_API_KEY` | none | The key of the default provider, which agents use when they name no provider of their own. |
| `REQUESTY_API_KEY` | none | Another name for `LLM_API_KEY`; `LLM_API_KEY` wins. |
| `LLM_BASE_URL` | `https://router.requesty.ai` | The default provider's address, an API like Anthropic's Messages API. `https://api.anthropic.com` for Anthropic directly, which also allows runs without hurry (batches). |
| `LLM_MODEL` | `claude-opus-5-5` | The default model; agents and triggers can name another. |
| `LLM_EFFORT` | `medium` | The default thinking effort: `low`, `medium`, `high`, `xhigh` or `max`. |
| `LLM_MAX_TOKENS` | `64000` | The most a model turn may write. |
| `ERGANDO_ASSISTANT` | the default provider with `LLM_MODEL` | The model of the web UI's assistant and of "Filter with a sentence", as `<provider>/<model>` of the registry; a name without `/` is a model of the default provider. |

### Mail out

| Variable | Default | Meaning |
|---|---|---|
| `SMTP_HOST` | none | The mail server for forwards, escalations and approval mails. Without it no mail goes out. |
| `SMTP_PORT` | `587` | Its port. |
| `SMTP_USER` | none | The user name for signing in. |
| `SMTP_PASS` | none | The password. |
| `SMTP_TLS` | `true` | With `true`, TLS from the start on port 465 and STARTTLS required on any other; `false` sends without requiring it. |
| `SMTP_FROM` | `SMTP_USER` | The sender of Ergando's own mails. |
| `ESCALATION_NOTIFY_TO` | none | Who gets escalations by mail, and approval mails for agents that name no approvers. |

### Webhooks and MCP

| Variable | Default | Meaning |
|---|---|---|
| `TRIGGER_WEBHOOK_ENABLED` | `false` | Takes posts at `/trigger/webhook/<source>` for sources of kind `webhook`. |
| `WEBHOOK_TOKEN` | none | The bearer token those posts must carry; without it none is taken. |
| `ERGANDO_MCP_CIMD` | `true` | Ergando signs in at external MCP servers with its client metadata document (`/oauth/mcp-client.json`); `false` registers it by dynamic client registration instead. |

### Mail in (SMTP receiver)

Off until it gets a port; how to run it is in [OPERATIONS.md](OPERATIONS.md#mail-inbound-smtp-and-mailverse).

| Variable | Default | Meaning |
|---|---|---|
| `ERGANDO_INBOUND_SMTP_PORT` | `0` (off) | The receiver's port, in the container for example 2525, published as 25. |
| `ERGANDO_INBOUND_SMTP_HOST` | `0.0.0.0` | Its address. |
| `ERGANDO_INBOUND_DOMAIN` | none | The domain of `smtp` sources that name none of their own. |
| `ERGANDO_INBOUND_HOSTNAME` | the domain | The name the receiver greets with, the MX name of its certificate. |
| `ERGANDO_INBOUND_TLS_KEY` | none | The key file (PEM) for STARTTLS. |
| `ERGANDO_INBOUND_TLS_CERT` | none | The certificate file (PEM) for STARTTLS. |
| `ERGANDO_INBOUND_MAX_SIZE` | `25m` | The largest mail taken (at least 64 KB), also over Mailverse. |

### Sandboxes

| Variable | Default | Meaning |
|---|---|---|
| `ERGANDO_MODE` | `dev` (the `all` image: `single`) | Where the agents' sandboxes run: `dev` on the Docker of this machine, `split` at the runner beside the core, `single` in the inner Docker of the all-in-one container ([OPERATIONS.md](OPERATIONS.md#sandboxes)). |
| `DOCKER_HOST` | the local socket | In `dev`: the Docker for the sandboxes; otherwise `/var/run/docker.sock`, then the sockets of OrbStack and Docker Desktop. |
| `RUNNER_URL` | none | In `split`: the runner, for example `http://runner:8788`. |
| `RUNNER_TOKEN` | none | In `split`: the token the core and the runner share, at least 32 characters (`openssl rand -base64 32`). |
| `SANDBOX_MAX_CPUS` | `2` | The most CPUs one sandbox gets, whatever an agent asks for. |
| `SANDBOX_MAX_MEMORY` | `4g` | The most memory one sandbox gets. |
| `ERGANDO_EGRESS_PORT` | `8790` | The port of the egress proxy for sandboxes with the network allowlist. |
| `ERGANDO_EGRESS_HOST` | `0.0.0.0` in `split`, otherwise `127.0.0.1` | Its address. With Docker Engine on Linux in `dev`, the address of the bridge `docker0` (usually `172.17.0.1`). |
| `ERGANDO_RUNNER_STRATEGY` | `least_loaded` | How a new sandbox chooses among the runners its agent allows: `least_loaded`, `first_fit` or `round_robin`; an agent may set its own (`sandbox.strategy`). An unknown value stops the start ([OPERATIONS.md](OPERATIONS.md#runners-on-other-hosts)). |

## Runner and sandbox engine

The runner (`node dist/main.js runner`, the `runner` image) holds the sandboxes in `split` mode; the same engine runs inside the all-in-one container and, in `dev`, inside the core. The runner knows only its own token; its log says so when it sees one of the core's secrets. Runners on other hosts are data, not settings: `runners.*` in the default tenant, each one serving the tenants it names, every tenant with `*`, and without names the default tenant only ([OPERATIONS.md](OPERATIONS.md#runners-on-other-hosts)).

| Variable | Default | Meaning |
|---|---|---|
| `RUNNER_TOKEN` | none | The token the core presents, at least 32 characters; the runner does not start without it. |
| `RUNNER_PORT` | `8788` | The port of the runner's API. |
| `RUNNER_TRUST_PROXY` | none | Whose `X-Forwarded-For` the runner believes for its limit of wrong tokens (20 per minute and address), with the syntax of `ERGANDO_TRUST_PROXY`: `1` behind one reverse proxy, as on another host ([OPERATIONS.md](OPERATIONS.md#runners-on-other-hosts)). |
| `DOCKER_HOST` | `unix:///var/run/docker.sock` | The runner's inner Docker. |
| `SANDBOX_EGRESS_UPSTREAM` | none | Where the relay passes the bytes of sandboxes with the network allowlist: the core's egress proxy as `host:port` (`core:8790`), or for a runner on another host the egress tunnel on the core's domain, `wss://<domain>/egress/tunnel`. Without it the runner offers no allowlist. |
| `SANDBOX_BLOCK_CIDRS` | none | Further ranges public sandboxes must not reach, comma-separated, such as the host's own public addresses (read by the entrypoint). IPv4 only: the bridge of the public network has no IPv6, and an IPv6 range fails the rules, so sandboxes there get no public network. |
| `SANDBOX_DISK_FLOOR` | `10%` | Free space on the disk of the sandboxes' Docker below which no command starts and a running one ends; also a size such as `50g`. |
| `SANDBOX_DATA_ROOT` | `/var/lib/docker` | The folder whose disk that floor watches. |
| `SANDBOX_EGRESS_PER_SANDBOX` | `64` | Connections at once from one sandbox through the relay (of its 512). |
| `SANDBOX_PUBLIC_NETWORK` | none | `off`: no public network for sandboxes. The entrypoint sets it when its rules for that network fail. |
| `SANDBOX_EGRESS_NETWORK` | none | `off`: no allowlist network. The entrypoint sets it when its rules for that network fail. |

## Container

The entrypoint of the images (`docker/entrypoint.sh`) reads these before Ergando starts.

| Variable | Default | Meaning |
|---|---|---|
| `ERGANDO_ROLE` | set by the image | `core`, `runner` or `all`: what the container starts. |
| `STOP_GRACE_SECONDS` | `10` | Seconds Docker waits after SIGTERM, 6 to 300; set Compose's `stop_grace_period` to the same. |
| `MONGO_URI` | the built-in mongod | A URI to another host starts no mongod in the container. |
| `MONGO_DATA_DIR` | `/data/db` | The built-in mongod's data, a volume. |
| `MONGO_PORT` | `27017` | Its port, on 127.0.0.1 only. |
| `MONGO_LOG` | `warn` | `all` shows every line of mongod in the container's log, otherwise only warnings and errors. |
| `ERGANDO_VERSION` | `latest` | Only in `deploy/compose.yaml`: the release whose images run. |

## Remote CLI

| Variable | Default | Meaning |
|---|---|---|
| `ERGANDO_URL` | the login's | The server when `--url` is not given. |
| `ERGANDO_TOKEN` | the login's | The token when `--token` is not given; it goes only to the server of `ERGANDO_URL` or of the login. |
| `ERGANDO_DEBUG` | none | Any value: errors with their stack. |
| `ERGANDO_BIN_DIR` | `~/.local/bin` | Where the server's `/cli/install.sh` puts the CLI. |
| `LC_ALL`, `LC_MESSAGES`, `LANG` | none | The language when `--lang` is not given: German for `de…`, otherwise English. |
| `COLUMNS` | the terminal's width | The width of tables. |

## Development and tests only

Never set these in operation.

| Variable | Default | Meaning |
|---|---|---|
| `ERGANDO_WEBHOOK_ALLOW_LOCAL` | `false` | Outgoing webhooks also over http and to localhost. |
| `ERGANDO_MCP_ALLOW_LOCAL` | `false` | External MCP servers also over http and on localhost. |
| `ERGANDO_NOTION_API_URL` | `https://api.notion.com` | Another address for Notion, for a test's fake; the integration's token goes there. |
| `ERGANDO_TEST_DOCKER` | none | `0` skips the tests that need Docker, and `npm test` then keeps its MongoDB out of Docker too. |
| `ERGANDO_TEST_DB` | by itself | Where the MongoDB of `npm test` and `npm run test:ui` keeps its data: `memory`, in a container of the official MongoDB image with `/data/db` in memory, or `disk`. By itself it takes memory, except on Linux (where the disk does not hold the suite up) and without Docker. |
| `ERGANDO_TEST_PART` | none | `2/4`: a test file that can be split takes every fourth of its tests, beginning with the second. `npm run test:ui` sets it for the parts it runs side by side. |
| `MONGO_TEST_URI` | none | A running replica set for the tests, taken as it is. Without it `npm test` starts one for the whole run and sets it; a test file started on its own starts its own. |
