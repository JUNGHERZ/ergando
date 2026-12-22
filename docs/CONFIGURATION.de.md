[🇬🇧 English](CONFIGURATION.md) · **🇩🇪 Deutsch**

# Ergando Konfiguration

Ergando wird über Umgebungsvariablen eingestellt. Im Container kommen sie aus der Compose-Datei ([`deploy/compose.yaml`](../deploy/compose.yaml) mit den veröffentlichten Images, [`deploy/compose.split.yaml`](../deploy/compose.split.yaml) und [`deploy/compose.single.yaml`](../deploy/compose.single.yaml) aus dem Quellcode gebaut), die jede aus der `.env` daneben übernimmt; von Hand gestartet liest `node dist/main.js` zusätzlich eine `.env` im Arbeitsverzeichnis, ohne schon gesetzte Variablen zu ersetzen. Ein leerer Wert gilt als nicht gesetzt, wenn eine Zeile nichts anderes sagt. Agenten, Trigger, Quellen und Anbindungen werden nicht hier eingestellt: Sie sind Daten in der Registry, gepflegt über die API, die Oberfläche und die Remote-CLI ([CONCEPTS.de.md](CONCEPTS.de.md)).

Auch Geheimnisse müssen nicht in der Umgebung stehen: Eine Quelle oder Anbindung verweist auf einen Wert im Tresor als `${vault:<tresor>/<eintrag>}` oder auf eine beliebige Variable der Umgebung des Kerns als `${env:<NAME>}` ([SECRETS.de.md](SECRETS.de.md)). So funktioniert `ANTHROPIC_API_KEY`, das die Compose-Dateien für eine Anbindung an die Anthropic-API an den Kern weiterreichen.

Die Compose-Dateien reichen dem Kern jede Einstellung unten weiter, außer denen, die das Image selbst setzt (Pfade, Port, Datenbank), denen für Entwicklung und Tests und denen des SMTP-Empfängers, die eine eigene Compose-Datei mit dem Port ergänzt, den sie veröffentlicht ([OPERATIONS.de.md](OPERATIONS.de.md#mail-eingang-smtp-und-mailverse)). Ein Test (`src/core/config.test.ts`) schlägt fehl, wenn dort eine neue Einstellung des Kerns fehlt.

## Kern

### Zugang und Grundlagen

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `API_TOKEN` | keine | Der Start-Token: volle Rechte über `/api`, `/mcp` und die Oberfläche. Ohne ihn antwortet `/api` mit 503. Einer mit weniger als 32 Zeichen funktioniert, wird aber beim Start und in `/health` genannt; einen erzeugt `openssl rand -base64 32`. |
| `ERGANDO_ADMIN_TOKEN` | keine | Das Admin-Token: Es verwaltet die Mandanten (`tenants.*` über `/api`, `/mcp` und die Remote-CLI) und liest ihren Verbrauch, und es erreicht keine Agenten, Läufe oder Daten eines Mandanten. Ohne es hat die Installation nur den Standard-Mandanten. Lang und zufällig wie `API_TOKEN`; eines mit weniger als 32 Zeichen wird beim Start genannt. |
| `MODE` | `fake` | `imap` für den Betrieb. `fake` startet mit den Demo-Agenten und einem Demo-Postfach (siehe `FAKE_SEED_ON_START`). |
| `ERGANDO_PUBLIC_URL` | keine | Die Adresse, unter der Menschen und Dienste Ergando erreichen, mit https und ohne Pfad. Nötig für die Links in Freigabe-Mails, für die Anmeldung von MCP-Clients mit OAuth, für die Anmeldung bei externen MCP-Servern und für vollständige Upload-Adressen. |
| `ERGANDO_TRUST_PROXY` | keine | Wessen `X-Forwarded-For` Ergando für seine Grenzen je Client-Adresse glaubt: die Zahl der Proxys davor (`1` hinter einem Reverse-Proxy) oder ihre Adressen und Netze, kommagetrennt (auch `loopback`, `linklocal`, `uniquelocal`). Nicht gesetzt oder `0`: niemandes. `true` wird abgelehnt. |
| `ERGANDO_MASTER_KEY` | keiner | 32 Bytes als Base64 oder Hex (`openssl rand -base64 32`). Versiegelt den Tresor, die Signaturgeheimnisse ausgehender Webhooks, die Zugänge bei externen MCP-Servern und den Schlüssel der CA des Egress-Proxys. Ohne ihn gibt es keine Tresorwerte, keine ausgehenden Webhooks und keine OAuth-Zugänge bei MCP-Servern. Er muss bleiben: Unter einem Schlüssel versiegelte Werte lassen sich mit keinem anderen öffnen. |
| `HTTP_PORT` | `8787` | Der Port der API, der Oberfläche, von `/mcp`, `/cli` und `/health`. |

### Datenbank und Dateien

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `MONGO_URI` | `mongodb://127.0.0.1:27017/ergando?replicaSet=rs0` | Die MongoDB, ein Replica-Set. Dort lauscht der eingebaute mongod des Images; eine URI auf einen anderen Host startet im Container keinen ([OPERATIONS.de.md](OPERATIONS.de.md#container)). |
| `MONGO_DB` | die Datenbank aus `MONGO_URI` | Ein anderer Datenbankname auf demselben Server. |
| `DATA_DIR` | `/data` (im Image `/data/files`) | Dateien: die Ablage, das Demo-Postfach, Uploads, die auf ihren Lauf warten. |
| `DEMO_DIR` | `./demo` (im Image `/app/demo`) | Die Demo-Agenten und -Quellen, die der Modus `fake` anlegt, ein Ordner je Sprache (`en/`, `de/`). Ein Ordner ohne sie, mit `sources/` und `agents/` direkt darin, wird so angelegt, wie er ist. |
| `UI_DIR` | `./ui` (im Image `/app/ui`) | Die Dateien der Oberfläche. |
| `HANDBOOK_DIR` | `docs/handbook` neben dem Code | Das Handbuch, das `handbook.*` und die MCP-Ressourcen ausliefern. |

### Läufe und Quellen

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `POLL_INTERVAL_MS` | `30000` | Wie oft der Daemon bei seinen Quellen abholt, in Millisekunden. Ein Postfach mit IMAP IDLE erfährt neue Mail sofort. |
| `ERGANDO_MAX_PARALLEL` | `4` | Läufe gleichzeitig über alle Core-Prozesse und alle Mandanten zusammen (mindestens 1); `max_parallel` eines Mandanten und `policy.max_parallel` jedes Agenten begrenzen ihre eigenen. |
| `INBOX_RETENTION_DAYS` | `30` | Tage, die ein Eingang nach dem Ende seiner Läufe bleibt; `0` behält ihn für immer. |
| `MAX_EMAILS_PER_RUN` | `25` | Mails, die ein Durchlauf aus einem Postfach holt. |
| `FAKE_SEED_ON_START` | `true` | Im Modus `fake` beim Start die Demo-Agenten und das Demo-Postfach anlegen. |
| `ERGANDO_DEMO_LANG` | `en` | Die Sprache der Demo, `en` oder `de`: ihre Agenten, ihre Quelle und ihre Mails, auch für `node dist/cli.js seed` (dort gewinnt `--lang`). Ungesetzt behält eine Datenbank, die schon die Demo einer Sprache hat, diese. Im Modus `fake` beendet ein anderer Wert den Start. |

### Modelle

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `LLM_API_KEY` | keiner | Der Schlüssel der Standard-Anbindung, die Agenten nutzen, die keine eigene nennen. |
| `REQUESTY_API_KEY` | keiner | Ein anderer Name für `LLM_API_KEY`; `LLM_API_KEY` gewinnt. |
| `LLM_BASE_URL` | `https://router.requesty.ai` | Die Adresse der Standard-Anbindung, eine API wie Anthropics Messages-API. `https://api.anthropic.com` für Anthropic direkt, das auch Läufe ohne Eile (Stapel) erlaubt. |
| `LLM_MODEL` | `claude-opus-5-5` | Das Standardmodell; Agenten und Trigger können ein anderes nennen. |
| `LLM_EFFORT` | `medium` | Der Standard-Denkaufwand: `low`, `medium`, `high`, `xhigh` oder `max`. |
| `LLM_MAX_TOKENS` | `64000` | Das meiste, was ein Modellzug schreiben darf. |
| `ERGANDO_ASSISTANT` | die Standard-Anbindung mit `LLM_MODEL` | Das Modell des Assistenten der Oberfläche und von „Mit einem Satz filtern“, als `<anbindung>/<modell>` der Registry; ein Name ohne `/` ist ein Modell der Standard-Anbindung. |

### Mail-Ausgang

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `SMTP_HOST` | keiner | Der Mailserver für Weiterleitungen, Eskalationen und Freigabe-Mails. Ohne ihn geht keine Mail hinaus. |
| `SMTP_PORT` | `587` | Sein Port. |
| `SMTP_USER` | keiner | Der Benutzername für die Anmeldung. |
| `SMTP_PASS` | keines | Das Passwort. |
| `SMTP_TLS` | `true` | Mit `true` TLS von Anfang an auf Port 465 und STARTTLS als Pflicht auf jedem anderen; `false` sendet, ohne es zu verlangen. |
| `SMTP_FROM` | `SMTP_USER` | Der Absender von Ergandos eigenen Mails. |
| `ESCALATION_NOTIFY_TO` | keiner | Wer Eskalationen per Mail bekommt, und Freigabe-Mails für Agenten, die keine Freigebenden nennen. |

### Webhooks und MCP

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `TRIGGER_WEBHOOK_ENABLED` | `false` | Nimmt Posts an `/trigger/webhook/<quelle>` für Quellen der Art `webhook` an. |
| `WEBHOOK_TOKEN` | keiner | Der Bearer-Token, den diese Posts tragen müssen; ohne ihn wird keiner angenommen. |
| `ERGANDO_MCP_CIMD` | `true` | Ergando meldet sich bei externen MCP-Servern mit seinem Client-Metadaten-Dokument an (`/oauth/mcp-client.json`); `false` registriert es stattdessen per Dynamic Client Registration. |

### Mail-Eingang (SMTP-Empfänger)

Aus, bis er einen Port bekommt; wie man ihn betreibt, steht in [OPERATIONS.de.md](OPERATIONS.de.md#mail-eingang-smtp-und-mailverse).

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `ERGANDO_INBOUND_SMTP_PORT` | `0` (aus) | Der Port des Empfängers, im Container etwa 2525, veröffentlicht als 25. |
| `ERGANDO_INBOUND_SMTP_HOST` | `0.0.0.0` | Seine Adresse. |
| `ERGANDO_INBOUND_DOMAIN` | keine | Die Domain von `smtp`-Quellen, die keine eigene nennen. |
| `ERGANDO_INBOUND_HOSTNAME` | die Domain | Der Name, mit dem der Empfänger grüßt, der MX-Name seines Zertifikats. |
| `ERGANDO_INBOUND_TLS_KEY` | keine | Die Schlüsseldatei (PEM) für STARTTLS. |
| `ERGANDO_INBOUND_TLS_CERT` | keine | Die Zertifikatsdatei (PEM) für STARTTLS. |
| `ERGANDO_INBOUND_MAX_SIZE` | `25m` | Die größte angenommene Mail (mindestens 64 KB), auch über Mailverse. |

### Sandboxen

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `ERGANDO_MODE` | `dev` (das Image `all`: `single`) | Wo die Sandboxen der Agenten laufen: `dev` im Docker dieses Rechners, `split` beim Runner neben dem Kern, `single` im inneren Docker des All-in-one-Containers ([OPERATIONS.de.md](OPERATIONS.de.md#sandboxen)). |
| `DOCKER_HOST` | der lokale Socket | In `dev`: das Docker für die Sandboxen; sonst `/var/run/docker.sock`, dann die Sockets von OrbStack und Docker Desktop. |
| `RUNNER_URL` | keine | In `split`: der Runner, etwa `http://runner:8788`. |
| `RUNNER_TOKEN` | keiner | In `split`: der Token, den Kern und Runner teilen, mindestens 32 Zeichen (`openssl rand -base64 32`). |
| `SANDBOX_MAX_CPUS` | `2` | Die meisten CPUs, die eine Sandbox bekommt, was ein Agent auch verlangt. |
| `SANDBOX_MAX_MEMORY` | `4g` | Der meiste Speicher, den eine Sandbox bekommt. |
| `ERGANDO_EGRESS_PORT` | `8790` | Der Port des Egress-Proxys für Sandboxen mit dem Netz allowlist. |
| `ERGANDO_EGRESS_HOST` | `0.0.0.0` in `split`, sonst `127.0.0.1` | Seine Adresse. Mit Docker Engine unter Linux in `dev` die Adresse der Bridge `docker0` (meist `172.17.0.1`). |
| `ERGANDO_RUNNER_STRATEGY` | `least_loaded` | Wie eine neue Sandbox unter den Runnern wählt, die ihr Agent zulässt: `least_loaded`, `first_fit` oder `round_robin`; ein Agent kann eine eigene setzen (`sandbox.strategy`). Ein unbekannter Wert hält den Start an ([OPERATIONS.de.md](OPERATIONS.de.md#runner-auf-anderen-hosts)). |

## Runner und Sandbox-Engine

Der Runner (`node dist/main.js runner`, das Image `runner`) hält im Modus `split` die Sandboxen; dieselbe Engine läuft im All-in-one-Container und in `dev` im Kern. Der Runner kennt nur seinen eigenen Token; sein Log sagt es, wenn er eines der Geheimnisse des Kerns sieht. Runner auf anderen Hosts sind Daten, keine Einstellungen: `runners.*` im Standard-Mandanten, jeder bedient die Mandanten, die er nennt, mit `*` jeden, und ohne Namen nur den Standard-Mandanten ([OPERATIONS.de.md](OPERATIONS.de.md#runner-auf-anderen-hosts)).

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `RUNNER_TOKEN` | keiner | Der Token, den der Kern vorzeigt, mindestens 32 Zeichen; ohne ihn startet der Runner nicht. |
| `RUNNER_PORT` | `8788` | Der Port der API des Runners. |
| `RUNNER_TRUST_PROXY` | keiner | Wessen `X-Forwarded-For` der Runner für seine Grenze falscher Tokens glaubt (20 je Minute und Adresse), mit der Syntax von `ERGANDO_TRUST_PROXY`: `1` hinter einem Reverse-Proxy, wie auf einem anderen Host ([OPERATIONS.de.md](OPERATIONS.de.md#runner-auf-anderen-hosts)). |
| `DOCKER_HOST` | `unix:///var/run/docker.sock` | Das innere Docker des Runners. |
| `SANDBOX_EGRESS_UPSTREAM` | keiner | Wohin das Relais die Bytes von Sandboxen mit dem Netz allowlist reicht: der Egress-Proxy des Kerns als `host:port` (`core:8790`) oder, für einen Runner auf einem anderen Host, der Egress-Tunnel auf der Domain des Kerns, `wss://<domain>/egress/tunnel`. Ohne ihn bietet der Runner kein allowlist. |
| `SANDBOX_BLOCK_CIDRS` | keine | Weitere Bereiche, die öffentliche Sandboxen nicht erreichen dürfen, kommagetrennt, etwa die eigenen öffentlichen Adressen des Hosts (liest der Entrypoint). Nur IPv4: Die Brücke des öffentlichen Netzes hat kein IPv6, und ein IPv6-Bereich lässt die Regeln scheitern, Sandboxen dort bekommen dann kein öffentliches Netz. |
| `SANDBOX_DISK_FLOOR` | `10%` | Freier Platz auf der Platte des Sandbox-Dockers, unter dem kein Befehl startet und ein laufender endet; auch eine Größe wie `50g`. |
| `SANDBOX_DATA_ROOT` | `/var/lib/docker` | Der Ordner, dessen Platte diese Grenze beobachtet. |
| `SANDBOX_EGRESS_PER_SANDBOX` | `64` | Verbindungen gleichzeitig von einer Sandbox durch das Relais (von dessen 512). |
| `SANDBOX_PUBLIC_NETWORK` | keines | `off`: kein öffentliches Netz für Sandboxen. Der Entrypoint setzt es, wenn seine Regeln für dieses Netz scheitern. |
| `SANDBOX_EGRESS_NETWORK` | keines | `off`: kein Netz allowlist. Der Entrypoint setzt es, wenn seine Regeln für dieses Netz scheitern. |

## Container

Der Entrypoint der Images (`docker/entrypoint.sh`) liest diese, bevor Ergando startet.

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `ERGANDO_ROLE` | vom Image gesetzt | `core`, `runner` oder `all`: was der Container startet. |
| `STOP_GRACE_SECONDS` | `10` | Sekunden, die Docker nach SIGTERM wartet, 6 bis 300; `stop_grace_period` in Compose gleich setzen. |
| `MONGO_URI` | der eingebaute mongod | Eine URI auf einen anderen Host startet im Container keinen mongod. |
| `MONGO_DATA_DIR` | `/data/db` | Die Daten des eingebauten mongod, ein Volume. |
| `MONGO_PORT` | `27017` | Sein Port, nur auf 127.0.0.1. |
| `MONGO_LOG` | `warn` | `all` zeigt jede Zeile von mongod im Log des Containers, sonst nur Warnungen und Fehler. |
| `ERGANDO_VERSION` | `latest` | Nur in `deploy/compose.yaml`: das Release, dessen Images laufen. |

## Remote-CLI

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `ERGANDO_URL` | die des Logins | Der Server, wenn `--url` fehlt. |
| `ERGANDO_TOKEN` | der des Logins | Der Token, wenn `--token` fehlt; er geht nur an den Server aus `ERGANDO_URL` oder dem Login. |
| `ERGANDO_DEBUG` | keiner | Ein beliebiger Wert: Fehler mit ihrem Stack. |
| `ERGANDO_BIN_DIR` | `~/.local/bin` | Wohin das `/cli/install.sh` des Servers die CLI legt. |
| `LC_ALL`, `LC_MESSAGES`, `LANG` | keine | Die Sprache, wenn `--lang` fehlt: Deutsch bei `de…`, sonst Englisch. |
| `COLUMNS` | die Breite des Terminals | Die Breite von Tabellen. |

## Nur für Entwicklung und Tests

Im Betrieb nie setzen.

| Variable | Vorgabe | Bedeutung |
|---|---|---|
| `ERGANDO_WEBHOOK_ALLOW_LOCAL` | `false` | Ausgehende Webhooks auch über http und an localhost. |
| `ERGANDO_MCP_ALLOW_LOCAL` | `false` | Externe MCP-Server auch über http und auf localhost. |
| `ERGANDO_NOTION_API_URL` | `https://api.notion.com` | Eine andere Adresse für Notion, für die Attrappe eines Tests; der Token der Integration geht dorthin. |
| `ERGANDO_TEST_DOCKER` | keiner | `0` überspringt die Tests, die Docker brauchen, und `npm test` lässt dann auch seine MongoDB nicht in Docker laufen. |
| `ERGANDO_TEST_DB` | von selbst | Wo die MongoDB von `npm test` und `npm run test:ui` ihre Daten hält: `memory`, in einem Container des offiziellen MongoDB-Images mit `/data/db` im Arbeitsspeicher, oder `disk`. Von selbst nimmt sie den Arbeitsspeicher, außer unter Linux (dort hält die Platte die Suite nicht auf) und ohne Docker. |
| `ERGANDO_TEST_PART` | keiner | `2/4`: Eine Testdatei, die sich teilen lässt, nimmt jeden vierten ihrer Tests, beginnend mit dem zweiten. `npm run test:ui` setzt es für die Teile, die es nebeneinander startet. |
| `MONGO_TEST_URI` | keine | Ein laufendes Replica-Set für die Tests, genommen, wie es ist. Ohne sie startet `npm test` eines für den ganzen Lauf und setzt sie; eine Testdatei, die allein startet, startet ihr eigenes. |
