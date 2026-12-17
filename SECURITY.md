# Security policy

Ergando runs AI agents on a company's own mail, files and systems, with secrets in its vault and sandboxes that execute code. We take reports about its security seriously and are grateful for them.

## Reporting a vulnerability

Please do not report a vulnerability in a public issue, discussion or pull request. Report it privately instead, in one of two ways:

- **GitHub:** [Report a vulnerability](https://github.com/JUNGHERZ/ergando/security/advisories/new) under this repository's Security tab (private vulnerability reporting).
- **Email:** **security@ergando.dev**

Please include what you found, the version (`/health` names it) or the commit, how to reproduce it and what an attacker could reach with it. If you have a fix in mind, describe it in the report rather than in a public pull request.

We aim to acknowledge a report within three working days and keep you informed while we work on it. Once a fix is released, we publish a security advisory and name you as its finder if you wish. Please give us a reasonable time to release the fix before you talk about the vulnerability in public.

## Supported versions

Ergando is developed in one line: security fixes go into the newest release, as a new version of the images (`ghcr.io/jungherz/ergando`, `ergando-runner`, `ergando-all`) and of the remote CLI (`@jungherz-de/ergando`). Please check whether the newest release is still affected before you report.

## Scope

In scope is the code of this repository and what is built from it: the core (REST API, MCP server, OAuth, web UI, webhooks, the egress proxy, the SMTP receiver), the sandbox runner and the isolation of the agents' sandboxes, the vault, the remote CLI, the container images and the npm package. That includes every way for an agent, or for what it reads (a mail, a web page, a document, a tool's answer), to get past the tools, network, rights and approvals its operator gave it.

Out of scope:

- vulnerabilities in software of others that Ergando uses ([THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)); please report them to its authors, and to us when Ergando is affected in a way it should guard against;
- what an agent does within the bounds its operator set, and the behaviour of a model provider or an external MCP server;
- findings that need the start token, `ERGANDO_MASTER_KEY` or control of the server already;
- denial of service by sheer volume against a self-hosted installation, without a specific flaw behind it.

## Running Ergando safely

[docs/OPERATIONS.md](docs/OPERATIONS.md) describes the operation, [docs/SECRETS.md](docs/SECRETS.md) the vault and its master key, [docs/CONFIGURATION.md](docs/CONFIGURATION.md) every setting. In short: run Ergando behind TLS, with a start token of at least 32 characters and a master key that stays out of the repository; prefer split mode, which keeps the agents' sandboxes in a runner that knows none of the core's secrets; give agents only the tools, networks and rights they need, and approvals for what they must not do alone.
