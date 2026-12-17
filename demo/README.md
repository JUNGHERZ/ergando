# Demo data

Seed data for the registry, in English (`en/`) and German (`de/`): per language one demo mailbox and three agents, the same in both but for their language, and the same five demo mails in that language (`src/scripts/seed-demo-mailbox.ts`). `node dist/cli.js seed --demo` saves one language's data through the registry like any other client would, and in fake mode the daemon does the same on start (`FAKE_SEED_ON_START`). Which language: `--lang en|de` for the CLI, otherwise `ERGANDO_DEMO_LANG`; unset, a database that already holds the demo of one language keeps it, otherwise English. Seeding the same content again creates no new version. A single file goes in with `node dist/cli.js import demo/en/agents/accounting.yaml` (locally on the database; `apply` is the old name) or over the API with the remote CLI, `ergando agents create --agent @demo/en/agents/accounting.yaml`; a file with `kind:` is a source, any other an agent.

| English (`en/`) | German (`de/`) | What it is |
|---|---|---|
| `sources/demo-inbox.yaml` | `sources/demo-postfach.yaml` | the fake mailbox the demo mails land in |
| `agents/accounting.yaml` | `agents/buchhaltung.yaml` | a role with one trigger for invoices (agent rail) |
| `agents/supplier-attachments.yaml` | `agents/lieferanten-anlagen.yaml` | a single job with a fast path for delivery notes |
| `agents/newsletter-classification.yaml` | `agents/newsletter-klassifizierung.yaml` | a read-only classification job |

The demo has no skill bundle. A change to one language belongs in the other as well: `src/scripts/seed-demo-registry.test.ts` compares the two, and `src/engine/runtime.test.ts` runs each language's demo through the core.
