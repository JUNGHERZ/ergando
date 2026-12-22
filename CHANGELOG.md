# Changelog

All notable changes to Ergando are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.5] – 2026-12-22

### Security

- **One mail could hold Ergando up:** a `Received` line of a few hundred kilobytes kept the sender check of Ergando's own SMTP receiver busy, for seconds at 400 KB and for more than half a minute at 1 MB, and nothing else in the process ran meanwhile, not even the deadline of that check. Whoever knew an address the receiver serves could send such a mail. mailauth 8.2.2 reads the line in a fraction of a second, and a mail with more than 1 MB of header, which was refused before too, is now refused before its sender is checked. Only installations with a receiver of their own are affected (`ERGANDO_INBOUND_SMTP_PORT`); mail over IMAP and Mailverse never took this way.
- **A broken answer could end the core:** with a Node older than 22.24.0, a server that closed the connection at the wrong moment of a large answer, such as a model provider's, could end the whole process. The images now insist on 22.24.0 or newer. Those published here have carried it since 1.0.0; one built from source with an older build cache may not.

### Changed

- **Updated packages:** mailauth, fast-xml-parser, semver and undici, among others, in versions without known vulnerabilities. Apart from the one in mailauth above, none of those could be reached in Ergando.

### Fixed

- **What you open stays open:** after an action on a run or on a file in the memory (approving, answering, cancelling, waking, going back to a version, deleting) the web UI returned to that run or file as soon as the answer came, even if you had opened another one or closed it meanwhile. On a slow line that threw you back.
- **Mixed line breaks in a mail:** where the empty line after the header ended differently than the lines above it, lines of the mail's text counted as header, and a quoted “From:” among them left the mail without a sender for triggers to match.

## [1.0.4] – 2026-12-22

### Changed

- **The glass shows again:** with GlassKit 1.46 the page shines through what floats over it (menus, popovers, tooltips, toasts, the navigation bar, a run's sheet), blurred and in its own colours, where 1.45 had put a nearly opaque ground under it. The glass dims the page instead, in the light theme it lightens it, so the text on it reads over anything. On an iPhone the bar at the bottom stands a little lower, where the system's own bars do.

### Fixed

- **The dots in the month:** in the light theme the entries of a month, on the overview and at an agent's schedules, had lost the coloured dot in front of them.
- **The keyboard after copying an agent:** the dialog “Copy…” starts in the field for the name, and when it closes the focus goes back to the agent's menu instead of getting lost.

## [1.0.3] – 2026-12-22

### Changed

- **Easier to read in the dark theme:** with GlassKit 1.45 the active place in the navigation and the chosen row of a list or a tree lie on smoked glass instead of being the brightest spot of the page. The other places are stronger in both themes, and the floating bar, menus and popovers stay readable over whatever lies under them.
- **Opaque surfaces follow the system:** where macOS or Windows is set to less transparency, the web UI turns opaque by itself, in browsers that pass the wish on (Chrome and Edge; Safari and Firefox do not). “Opaque surfaces” in the account menu still decides for the device, now in both directions.
- **A faster test suite on macOS:** `npm test` keeps its MongoDB in memory, in a container, while Docker is up, and takes minutes instead of half an hour; `ERGANDO_TEST_DB` decides otherwise. `npm run test:ui` goes through the web UI in four parts side by side.

### Fixed

- **English words on the German page:** the copy button of a code block, what a field for addresses, hosts or folders offers while typing, and several names a screen reader reads out were English whatever the language of the web UI.
- **Room above a hint:** on an agent's sandbox card the hint (“no sandbox tool yet”) touched the row above it.

## [1.0.2] – 2026-12-22

### Changed

- **A faster first visit:** the images deliver the web UI compressed, with Brotli or, where a browser does not offer it, with gzip. `app.js` travels as 344 KB instead of 2 MB, the whole interface as about 440 KB instead of 2.4 MB, without a compressing proxy in front. Answers of the API and of `/mcp`, the live streams and the pages behind one-time links stay uncompressed, because the packed size of an answer that holds a secret next to input from outside can give the secret away.

## [1.0.1] – 2026-12-18

### Fixed

- **The assistant after an update:** a conversation begun before an update failed with every new message (`400 … Invalid signature in thinking block`), because the model's thinking in its history was bound to the system prompt and tools of the earlier version. A conversation now remembers which prompt and tools its thinking came from; a message under others (a new version, other rights) first takes the thinking out of the history for good, and a request the API still refuses while the history holds thinking is asked once more without it. What was said stays. A redaction that changes a conversation takes its thinking out too.
- **One error line:** when the assistant's model failed, the web UI showed its reason twice, once in the conversation and once under the message field; now once.

## [1.0.0] – 2026-12-17

The first public release. Ergando is a self-hosted platform for AI agents: they work on mail, webhooks, schedules, Notion pages and runs started by hand, each in a sandbox of its own, and everything is operated over MCP, REST, a remote CLI and a web UI.

### Added

- **Agents as data:** versioned documents in MongoDB, made in the web UI, over REST and MCP or with the remote CLI; sources, model providers and runners are data as well. An agent brings its instruction, model, tools, policy and budget; each trigger names a source, what it matches and its task, and may only narrow what its agent allows. Every change is a version to go back to, and a dry run shows what an agent would do before it is switched on.
- **Two rails:** deterministic fast paths without a model, and the agent rail with Claude through the official Anthropic SDK, directly or through a router, and OpenAI-compatible providers; prompt caching, effort levels, and runs without hurry as batches at half the price where the provider offers them.
- **Inputs:** IMAP mailboxes with IDLE, Ergando's own SMTP receiver and Mailverse's mail-to-API with sender authentication (SPF, DKIM, DMARC), webhooks, schedules, Notion databases and runs started by hand with files.
- **A sandbox per agent:** a terminal and files in a container under Sysbox, in a runner that knows none of the core's secrets, on the same host or on others. The network is off, public or an allowlist through the egress proxy, which puts keys from the vault into requests that the sandbox only knows as placeholders.
- **Runs that hold:** every step is an event in one transaction with the run's lease, effects happen once (a send that may have gone out is escalated, never repeated), and a run picks up after a crash where it stopped. Runs can be cancelled, sent messages, and put to sleep until a timer, a watcher or a signal wakes them; an agent can schedule itself.
- **Humans in the loop:** approvals before chosen tools, in the web UI or by mail, with input for the agent; questions to people; escalations with an inbox of their own.
- **Agents working together:** threads within a run that never get more rights than their coordinator, and shared memory stores with versions, rollback, redaction and retention.
- **Vault:** credentials sealed under a master key and write-only; OAuth sign-ins at external MCP servers, renewed by the core.
- **MCP both ways:** Ergando is an MCP server for Claude Code, claude.ai, ChatGPT, Notion, Open WebUI and other agents, with OAuth 2.1, and an MCP client whose agents use the tools of external servers once a person has pinned them.
- **Live and on record:** every run with its steps, approvals, tokens and cost, live in the web UI and in the terminal; a process graph, a calendar of planned runs, exports, figures and signed outgoing webhooks.
- **Web UI, assistant and CLI:** a web UI in English and German, light and dark, installable as an app, with an assistant that builds and checks agents with you; a remote CLI for every operation; a handbook in both languages, also over MCP; a `SKILL.md` that teaches assistants to operate Ergando.
- **Tenants and groups:** one installation serves several companies, each with its own data, vault key, tokens, addresses and limits; within a company, groups keep agents, sources, MCP servers, vaults and memory apart, and a token limited to groups sees only theirs.
- **Operations:** Docker images for amd64 and arm64, from a single container to core and runner apart; several core processes on one database share the work; runners on further hosts are data, chosen per agent by load or attributes.

### Security

- Tool and path allowlists per agent and trigger, pinned recipients, mail contents kept apart from instructions as data blocks, every item worked once, locked work that never reaches a model, keys a sandbox never sees, and every action on record. See the README and `SECURITY.md`.
