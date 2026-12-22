<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ergando-logo-dunkel.svg">
    <img src="docs/assets/ergando-logo-hell.svg" alt="Ergando" height="72">
  </picture>
</h1>

[🇬🇧 English](README.md) · **🇩🇪 Deutsch**

[![Version](https://img.shields.io/badge/version-1.0.3-f5a623)](CHANGELOG.md) [![License](https://img.shields.io/badge/license-FSL--1.1--ALv2-0e2530)](LICENSE.md) ![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white) ![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white) ![MongoDB](https://img.shields.io/badge/MongoDB-8.0-47A248?logo=mongodb&logoColor=white) ![Docker](https://img.shields.io/badge/Docker-single--container-2496ED?logo=docker&logoColor=white) ![Status](https://img.shields.io/badge/status-active-success) [![Changelog](https://img.shields.io/badge/changelog-keep%20a%20changelog-blue)](CHANGELOG.md)

Der Name verbindet griechisch *ergon* (Werk) mit der spanischen Verlaufsform *-ando*: Ergando ist gerade am Werk, so wie seine Agenten.

**KI-Agenten für die Arbeit, die in einem Unternehmen ankommt, auf seinen eigenen Servern.** Mails, Webhooks, Zeitpläne und Notion-Datenbanken bringen Arbeit herein; Ergandos Agenten entscheiden, was passiert — ablegen, weiterleiten, nachfragen oder eskalieren —, jeder in den Grenzen der Werkzeuge, Empfänger, Ordner, Hosts und des Budgets, die er bekommen hat, in einer eigenen Sandbox, mit einem Menschen, der freigibt, was nicht ungefragt geschehen darf, und jedem Schritt im Protokoll. Eine bewusste Alternative zu visuellen Workflow-Baukästen wie n8n für Arbeit, bei der etwas hereinkommt und wenige Aktionen folgen.

[Website](https://ergando.dev) · [Handbuch](docs/handbook/de/getting-started.md) · [Dokumentation](#-dokumentation) · [Changelog](CHANGELOG.md)

## ✨ Funktionen

- 🧩 **Agenten sind Daten, kein Code** — versionierte Dokumente in MongoDB, angelegt in der Oberfläche, über MCP und REST oder mit der Remote-CLI, und im Trockenlauf erprobt, bevor sie handeln; eine neue Automatisierung ist ein neues Dokument, ohne Deployment, und jede Änderung eine Version, zu der es zurückgeht. Auch Quellen, Modell-Anbindungen und Runner sind Daten
- 🎯 **Agent = Rolle, Trigger = Aufgabe** — ein Agent bringt Auftrag, Modell, Werkzeuge, Policy und Budget mit; jeder Trigger nennt eine Quelle, was er annimmt, und seinen Auftrag oder Fast Path und darf das, was sein Agent erlaubt, nur verengen
- ⚡ **Fast Path oder Modell** — klare Fälle nehmen einen Fast Path ohne Modell (Anhänge ablegen, weiterleiten, verschieben, als gelesen markieren): kostenlos, sofort und wiederholbar; was Verständnis braucht, geht an ein Modell: Claude über das offizielle Anthropic-SDK, direkt oder über einen Router, oder jeden OpenAI-kompatiblen Endpunkt, mit Prompt-Caching, einer Denkstufe je Agent, einer Ausweich-Anbindung und Läufen ohne Eile als Stapel zum halben Preis, wo die Anbindung sie anbietet
- 📥 **Viele Eingänge** — IMAP-Postfächer mit IDLE; Mails an Ergando selbst, über den eigenen SMTP-Empfänger oder den Mail-Dienst Mailverse, mit Prüfung jedes Absenders (SPF, DKIM, DMARC); Webhooks, Zeitpläne in einer Zeitzone deiner Wahl, Notion-Datenbanken und Läufe von Hand mit Dateien
- 📦 **Eine Sandbox je Agent** — ein Terminal und Dateien für Python, Node und git in einem Container unter Sysbox, auf einem Runner, der keines der Geheimnisse des Cores kennt; kein Netz, das öffentliche Internet oder eine Allowlist von Hosts über Ergandos Egress-Proxy, der Schlüssel in Anfragen einsetzt, die die Sandbox nur als Platzhalter kennt
- 🙋 **Mensch im Loop** — Freigaben vor gewählten Werkzeugen (in der Oberfläche oder per Mail), Fragen an Menschen, Eskalationen; ein Lauf schläft, ohne Tokens zu verbrauchen, bis ein Wecker, ein Wächter oder ein Signal ihn weckt, und ein Agent kann sich selbst Termine setzen
- 🤝 **Agenten arbeiten zusammen** — ein Agent gibt Teilaufgaben eines Laufs an Threads, die parallel arbeiten, wahlweise in der Rolle eines anderen Agenten, und nie mehr Rechte bekommen als der Lauf; Gedächtnis-Speicher halten, was Agenten über Läufe hinweg teilen, mit einer Version jeder Änderung
- 🔐 **Tresor** — Zugangsdaten mit AES-256-GCM unter einem Hauptschlüssel versiegelt und nur schreibbar: Sie lassen sich setzen, nie zurücklesen; OAuth-Anmeldungen bei externen MCP-Servern, die der Core erneuert
- 🔌 **MCP in beide Richtungen** — Ergando ist MCP-Server für Claude Code, claude.ai und andere MCP-Clients wie ChatGPT oder Open WebUI, mit OAuth 2.1 und seinem Handbuch als MCP-Ressource, und MCP-Client, dessen Agenten die Werkzeuge externer MCP-Server nutzen
- 📡 **Live und im Protokoll** — jeder Lauf mit seinen Schritten, Freigaben, Tokens und Kosten, live in der Oberfläche und im Terminal; ein Prozessgraph, ein Kalender geplanter Läufe, ein Audit-Log, der Export eines Laufs als JSON und ausgehende Webhooks, signiert mit HMAC
- 🖥️ **Oberfläche, Assistent und CLI** — eine Oberfläche im Glas-Look auf Deutsch und Englisch, hell und dunkel, als App installierbar, mit einem Assistenten, der mit dir Agenten baut und prüft; eine Remote-CLI für jede Operation; eine [`SKILL.md`](SKILL.md), die Claude Code beibringt, Ergando zu bedienen
- 🏢 **Mandanten und Gruppen** — eine Installation bedient mehrere Unternehmen, jedes mit eigenen Daten, eigenem Tresor-Schlüssel, eigenen Tokens, Adressen und Grenzen, verwaltet mit einem Admin-Token; innerhalb eines Unternehmens halten Gruppen wie Vertrieb, Buchhaltung oder das Projekt eines Kunden Agenten, Quellen, MCP-Server, Tresore und Gedächtnis auseinander, und ein auf Gruppen beschränktes Token sieht nur deren
- 🛡️ **Sicherheit eingebaut** — Allowlists für Werkzeuge und Pfade, festgelegte Empfänger, Mail-Inhalte getrennt von Anweisungen, jedes Item nur einmal bearbeitet, Agenten und Trigger mit `restricted`, deren Arbeit nie ein Modell erreicht (mehr unten)
- 🗄️ **Runner auf weiteren Hosts** — ein Agent nennt seine Runner oder fragt nach Attributen wie einem Ort; eine neue Sandbox geht zum am wenigsten ausgelasteten (oder zum ersten, der passt, oder reihum), die Sandbox eines Agenten bleibt, wo ihre Dateien sind, und die Allowlist erreicht den Egress-Proxy des Cores durch einen authentifizierten Tunnel
- 🐳 **Selbst betrieben** — Docker-Images für amd64 und arm64, vom einzelnen Container bis zu Core und Runner getrennt, und mehrere Core-Prozesse an einer Datenbank, wenn die Arbeit wächst

## 📸 Einblicke

| Übersicht | Prozess |
|:--:|:--:|
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/de-overview-dark.webp"><img src="docs/assets/screenshots/de-overview-light.webp" alt="Übersicht mit dem, was auf dich wartet, den Läufen des Tages, ihrem Status dieser Woche und dem Kalender des Monats" width="420"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/de-process-dark.webp"><img src="docs/assets/screenshots/de-process-light.webp" alt="Der Prozess als Graph: das Demo-Postfach, seine Trigger, die Agenten und die Werkzeuge, die sie nutzten, mit dem Lauf, der auf eine Freigabe wartet" width="420"></picture> |
| **Ein Lauf** | **Wartet auf dich** |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/de-run-dark.webp"><img src="docs/assets/screenshots/de-run-light.webp" alt="Die Läufe mit einem daneben geöffnet: seine Schritte, die Freigabe, auf die er wartete, und die Mail, die er dann weiterleitete" width="420"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/de-waiting-dark.webp"><img src="docs/assets/screenshots/de-waiting-light.webp" alt="Ein Lauf, der auf die Freigabe von mail.forward wartet, mit seinen Argumenten, Ablehnen und Freigeben" width="420"></picture> |
| **Ein Agent** | **Auf dem Handy** |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/de-agent-dark.webp"><img src="docs/assets/screenshots/de-agent-light.webp" alt="Der Buchhaltungs-Agent mit Auftrag, Werkzeugen, Modell, Policy mit der Freigabe, Sandbox, Tagesbudget und letzten Läufen" width="420"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/de-phone-dark.webp"><img src="docs/assets/screenshots/de-phone-light.webp" alt="Die Übersicht auf dem Handy mit der Leiste unten" width="200"></picture> |

Die Bilder zeigen die Demo, mit der eine frische Installation startet, hier auf Deutsch (`ERGANDO_DEMO_LANG=de`).

## So funktioniert's

Arbeit kommt aus **Quellen**: IMAP-Postfächer, Mails an Ergando, Webhooks, Zeitpläne, Notion-Datenbanken und Läufe von Hand. Jedes Item landet genau einmal in der **Inbox**, und der **Router** gibt es jedem eingeschalteten Agenten mit einem passenden **Trigger**; jeder davon bekommt einen eigenen **Lauf**.

Ein Lauf nimmt den **Fast Path** des Triggers, wenn er einen hat: eine feste Aktion ohne Modell. Sonst bearbeitet das **Modell** des Agenten das Item mit dem Auftrag des Triggers, in den Grenzen der Werkzeuge, der Policy und des Budgets des Agenten. **Werkzeuge** legen Anhänge ab, leiten Mails weiter und verschieben sie, schreiben nach Notion, führen ein Gedächtnis und rufen externe MCP-Server auf; Skripte laufen in der eigenen **Sandbox** des Agenten. Vor einem Werkzeug, das eine Freigabe braucht, **entscheidet ein Mensch**, in der Oberfläche oder per Mail; ein Agent kann auch eine Frage stellen oder einen Fall abgeben, und sein Lauf schläft derweil, ohne Tokens zu verbrauchen.

Jeder Lauf ist **live und im Protokoll**: Jede Antwort des Modells, jeder Werkzeugaufruf und jede Entscheidung ist ein Ereignis, das in die Datenbank geschrieben wird, wenn es geschieht. So wird jedes Item je Agent einmal bearbeitet, auch über Neustarts hinweg, und eine Weiterleitung geht höchstens einmal hinaus. Du verfolgst den Lauf, während er arbeitet, in der Oberfläche oder im Terminal, mit seinen Tokens und Kosten.

Bedient wird alles aus **einem Katalog von Operationen**: Jede ist eine REST-Route, ein MCP-Werkzeug und ein Befehl der Remote-CLI, und die Oberfläche arbeitet über dieselbe REST-API. So baut, erprobt und verfolgt Claude Code, claude.ai oder ein anderer Assistent Agenten genauso wie ein Mensch in der Oberfläche.

## 🏢 Für Unternehmen (B2B)

Ergando ist für Unternehmen gemacht, die KI-Agenten **auf ihrer eigenen Infrastruktur** betreiben wollen, für die Arbeit, die jeden Tag per Mail, Webhook oder Zeitplan ankommt, statt Postfächer, Dokumente und Schlüssel einer fremden Plattform zu überlassen.

- 🔒 **Datensouveränität und DSGVO** — Ergando läuft auf deinen eigenen Servern; Mails, Dokumente, Läufe, Gedächtnis und Tresor bleiben bei dir. Modelle werden direkt oder über einen Router erreicht und können aus der EU kommen, etwa Claude auf Amazon Bedrock in Frankfurt über einen Router wie Requesty.
- 🧩 **Fügt sich ein** — MCP für Claude, Claude Code und andere Assistenten, eine REST-API mit jeder Operation, Webhooks herein und signierte Webhooks hinaus, externe MCP-Server als Werkzeuge für die Agenten.
- 📦 **Schnell eingeführt** — ein Container zum Ausprobieren, Core und Sandbox-Runner getrennt im Betrieb, weitere Runner und Core-Prozesse, wenn die Arbeit wächst; fertige Images für amd64 und arm64, die Einstellungen in einer `.env`.
- 🎛️ **Anpassbar ohne Code** — Agenten mit ihren Triggern sowie Skill-Bündel sind Daten, kein Code: angelegt in der Oberfläche, von einem Assistenten über MCP oder mit der CLI, jede Änderung eine Version, und ein Agent im Trockenlauf erprobt, bevor er handelt; neue Werkzeuge kommen von den MCP-Servern, die du anbindest.
- 🧠 **Modell-flexibel** — Claude über das offizielle Anthropic-SDK oder jeder OpenAI-kompatible Endpunkt (OpenRouter, LiteLLM, Ollama, vLLM), Modell und Denkstufe je Agent, eine Ausweich-Anbindung, die Kosten jedes Laufs aus deiner eigenen Preistabelle.
- 🗂️ **Für mehrere Unternehmen oder Abteilungen** — Mandanten halten Unternehmen auseinander, jedes mit eigenen Daten, eigenem Tresor-Schlüssel, eigenen Tokens und Grenzen; Gruppen teilen ein Unternehmen in Abteilungen, Teams oder Kundenprojekte.

### 🎯 Typische Anwendungsfälle

- **Rechnungseingang** — Rechnungen aus einem Postfach werden abgelegt und an die Buchhaltung weitergeleitet, und ein Mensch gibt frei, bevor etwas das Haus verlässt.
- **Ein geteiltes Postfach, sortiert** — Mails an info@ oder support@ werden eingeordnet, abgelegt, an das richtige Team weitergeleitet oder an einen Menschen abgegeben, jeder Fall im Protokoll.
- **Protokolle und Berichte aus Transkripten** — Skill-Bündel mit Python-Skripten machen in der Sandbox des Agenten aus einem Transkript ein Protokoll oder einen Bericht und legen das Ergebnis ab.
- **Aufgaben aus einer Notion-Datenbank** — eine Seite, die einen Status erreicht, startet einen Lauf; der Agent bearbeitet sie und schreibt sein Ergebnis auf die Seite zurück.
- **Berichte nach Zeitplan** — ein Zeitplan startet einen Agenten jeden Morgen oder jeden Montag; er holt sich über seine Werkzeuge und MCP-Server, was er braucht, und schreibt den Bericht.
- **Beobachten und aufwachen** — ein Lauf schläft, bis sich eine Webseite ändert oder eine passende Mail kommt, und macht dann weiter, ohne Tokens zu verbrauchen, solange er wartet.
- **Eine Installation für mehrere Unternehmen** — Mandanten halten Unternehmen auseinander, etwa die einer Unternehmensgruppe, jedes mit eigenen Daten, Schlüsseln und Grenzen.

### ⚖️ Self-hosted statt SaaS

| | Ergando (self-hosted) | Cloud-SaaS |
|---|---|---|
| **Daten** | ✅ Mails, Dokumente, Läufe und Schlüssel auf deinen eigenen Servern | ❌ bei einem Dritten |
| **DSGVO** | ✅ volle Kontrolle, Modelle in der EU, wenn du willst | ⚠️ Auftragsverarbeitung, Übermittlung in Drittländer |
| **Kostenmodell** | ✅ keine Lizenzgebühr für den eigenen Einsatz; eigene Modell-Schlüssel, bezahlt je Token; Läufe ohne Eile als Stapel zum halben Preis | ⚠️ je Nutzer, je Aufgabe oder je Credit |
| **Anpassbarkeit** | ✅ offen: Agenten, Skill-Bündel, MCP-Server, die ganze API | ⚠️ begrenzt auf das, was die Plattform bietet |
| **Vendor-Lock-in** | ✅ gering: deine Daten in deiner eigenen MongoDB, der Quellcode öffentlich (Fair Source, jede Version nach zwei Jahren Apache 2.0) | ❌ hoch |

**Beratung und Umsetzung:** Die **Jungherz GmbH** unterstützt bei Konzeption, Customizing, Betrieb und Schulung — von den ersten Agenten und ihren Quellen über Skill-Bündel, MCP-Server und Modelle bis zur Installation auf deinen eigenen Servern. 👉 Kontakt: **[Jungherz GmbH](https://www.jungherz.com/)** oder ein Issue in diesem Repository. Für Teams, die es nicht selbst betreiben wollen, ist **Ergando Cloud** geplant: derselbe Core, betrieben in der EU.

## Architektur

<p align="center"><img src="docs/assets/ergando-architektur.svg" alt="Architektur von Ergando: ein Core-Container mit REST-API, MCP-Server, Web-UI mit dem Assistenten und Remote-CLI; darin eine Laufzeit je Mandant mit Trigger-Plugins, Inbox und Worker-Pool, Runner, Tool-Registry, Registry, Tresor, Mensch im Loop, Audit, Skills und Gedächtnis; MongoDB, Runner-Pool und Egress-Proxy; ein getrennter Sandbox-Runner-Container unter Sysbox mit einer Sandbox je Agent; links Eingänge sowie Warten und Wecken schlafender Läufe, rechts Ausgänge und Modell-Anbieter; darunter mehrere Core-Prozesse an einer Datenbank und ein Runner auf einem anderen Host" width="100%"></p>

Core und Sandbox-Runner sind zwei Container aus diesem Repository: Der Core enthält API, Oberfläche, MCP-Server, Engine und MongoDB; der Runner hält die Sandboxen der Agenten unter Sysbox und kennt keines der Geheimnisse des Cores. Für kleine Installationen passt beides in einen Container; weitere Runner können auf anderen Hosts stehen, und mehrere Core-Prozesse teilen sich bei Bedarf eine Datenbank. Im Einzelnen: [docs/ARCHITECTURE.de.md](docs/ARCHITECTURE.de.md).

## 🚀 Schnellstart

### Ausprobieren

Ein Container mit dem Core und seiner MongoDB, der mit der Demo startet: drei Agenten und ein Postfach mit Beispiel-Mails, auf Englisch; mit `-e ERGANDO_DEMO_LANG=de` auf Deutsch. Ohne Modellschlüssel antwortet eine Demo-Heuristik, alles funktioniert also offline.

```bash
export API_TOKEN="$(openssl rand -base64 32)"; echo "$API_TOKEN"
docker run -d --name ergando -e API_TOKEN -p 127.0.0.1:8787:8787 \
  -v ergando-db:/data/db -v ergando-files:/data/files ghcr.io/jungherz/ergando
```

<http://localhost:8787/ui/> öffnen und mit dem Token anmelden. Mit einem Modellschlüssel (`-e LLM_API_KEY=…` für die Standard-Anbindung, einen Router mit Anthropics Messages-API, oder `-e LLM_BASE_URL=https://api.anthropic.com` mit einem Anthropic-Schlüssel) denken die Agenten mit Claude; `-e MODE=imap` startet ohne die Demo. Dieser Container hat keine Sandboxen: Die kommen mit dem Runner unten.

### Betreiben

Im Betrieb laufen Core und Sandbox-Runner getrennt, aus [`deploy/compose.yaml`](deploy/compose.yaml) auf einem Host mit Docker und der Laufzeit [Sysbox](https://github.com/nestybox/sysbox); jedes Release trägt die Datei, sie passt also zu seinen Images:

```bash
curl -fsSLO https://github.com/JUNGHERZ/ergando/releases/latest/download/compose.yaml
cat > .env <<EOF
API_TOKEN=$(openssl rand -base64 32)
RUNNER_TOKEN=$(openssl rand -base64 32)
ERGANDO_MASTER_KEY=$(openssl rand -base64 32)
MODE=imap
EOF
docker compose up -d
```

Der Core lauscht auf `127.0.0.1:8787`; davor gehört ein Reverse-Proxy mit TLS, und `ERGANDO_PUBLIC_URL` nennt die Adresse. Alle Einstellungen stehen in [docs/CONFIGURATION.de.md](docs/CONFIGURATION.de.md), Betrieb, Backups und Updates in [docs/OPERATIONS.de.md](docs/OPERATIONS.de.md). Images: `ghcr.io/jungherz/ergando` (Core), `ghcr.io/jungherz/ergando-runner` und `ghcr.io/jungherz/ergando-all` (beides in einem Container), für amd64 und arm64.

### Aus dem Terminal arbeiten

```bash
npm install -g @jungherz-de/ergando      # oder: curl -fsSL http://localhost:8787/cli/install.sh | sh
ergando login --url http://localhost:8787   # fragt verdeckt nach dem Token
ergando run                                 # ein Durchlauf über alle Agenten, bis zum Ende verfolgt
ergando agents create --agent @mein-agent.yaml
ergando agents dryrun mein-agent            # bearbeitet die neuesten Items wie echt; nichts ändert sich
ergando help                                # jede Operation des Katalogs
```

Die Remote-CLI liest die Operationen vom Server, eine neue Operation braucht also keine neue CLI: [docs/REMOTE-CLI.de.md](docs/REMOTE-CLI.de.md).

### Claude Code anbinden

Mit gesetzter `ERGANDO_PUBLIC_URL` meldet Ergando MCP-Clients per OAuth an: `claude mcp add --transport http ergando https://<host>/mcp`, dann `/mcp` → Authenticate; in claude.ai `https://<host>/mcp` als eigenen Connector hinzufügen. Mit der [`SKILL.md`](SKILL.md) baut, prüft und verfolgt Claude Code Agenten für dich. Einzelheiten in [docs/MCP.de.md](docs/MCP.de.md) und im Handbuch-Kapitel [Claude Code](docs/handbook/de/claude-code.md).

### Aus dem Quellcode

```bash
npm install
npm run build                                      # Core und Remote-CLI nach dist/
npm run dev:mongo                                  # ein lokales MongoDB-Replica-Set in Docker
API_TOKEN=dev-token DATA_DIR=./data npm run dev   # baut Oberfläche und Core, startet den Daemon mit der Demo
npm run check                                      # Lint und die Testsuite gegen eine Test-MongoDB
```

Unter macOS läuft die Test-MongoDB in einem Container mit ihren Daten im Arbeitsspeicher, solange Docker läuft, und die Suite braucht Minuten statt einer halben Stunde; `ERGANDO_TEST_DB=disk` lässt sie auf der Platte.

## 🛡️ Sicherheit

1. **Werkzeug-Allowlist je Agent und Trigger** — ein Agent nutzt nur seine eigenen Werkzeuge, ein Trigger nur eine Teilmenge davon.
2. **Festgelegte Empfänger** — `mail.forward` sendet nur an die Adressen der Policy, nie an eine, die das Modell oder eine Mail nennt; die Demo bringt dafür eine Injection-Testmail mit.
3. **Pfad-Allowlist** — die Ablage-Werkzeuge schreiben nur unter erlaubten Ordnern; Traversal und Symlinks nach draußen werden abgefangen.
4. **Inhalte sind Daten** — Mails und Items kommen als Datenblock mit einer zufälligen Markierung je Lauf in den Prompt, den eine Mail nicht vorzeitig schließen kann.
5. **Einmal je Item** — jedes Item wird je Agent einmal bearbeitet, auch über Neustarts hinweg; nichts wird von selbst wiederholt.
6. **Ein Trigger kann nicht mehr als sein Agent** — ein Trigger, der mehr verlangt, wird beim Speichern abgelehnt, und der Fast Path folgt denselben Rechten.
7. **Gesperrte Arbeit bleibt Modellen fern** — ein Agent oder Trigger mit `restricted` erreicht nie ein Modell; nur sein Fast Path läuft.
8. **Schlüssel, die eine Sandbox nie sieht** — mit der Netz-Allowlist erreicht eine Sandbox nur ihre Hosts, über den Egress-Proxy, und Geheimnisse nur als Platzhalter; jeder Zugriff ist ein Event des Laufs.
9. **Im Protokoll** — jede Aktion mit Zeit, Werkzeug, Status und Grund, jeder Lauf mit Modell, Tokens und Kosten.

Wie man eine Schwachstelle meldet: [SECURITY.md](SECURITY.md).

## 📚 Dokumentation

Die Dokumentation gibt es auf Deutsch und Englisch. Das [Handbuch](docs/handbook/de/getting-started.md) erklärt die Bedienung (die Oberfläche und das MCP-Werkzeug `handbook_search` liefern es auch aus); [`docs/`](docs/) beschreibt, wie Ergando arbeitet, jede Datei als `<NAME>.md` auf Englisch und `<NAME>.de.md` auf Deutsch.

- [Begriffe](docs/CONCEPTS.de.md) — Agent, Trigger, Quelle, Anbindung, Skill-Bundle, Lauf
- [Architektur](docs/ARCHITECTURE.de.md) — Bausteine, Datenfluss, die Trigger-Plugins und der Modell-Router
- [Laufzeit](docs/RUNTIME.de.md) — Scheduler, Läufe, Schlafen und Wecken, der Live-Stream
- [Betrieb](docs/OPERATIONS.de.md) und [Konfiguration](docs/CONFIGURATION.de.md) — Container, Betriebsart split, jede Einstellung
- [Geheimnisse](docs/SECRETS.de.md) — der Tresor und sein Hauptschlüssel
- [API](docs/API.de.md), [MCP](docs/MCP.de.md) und [Remote-CLI](docs/REMOTE-CLI.de.md) — jede Operation, dreifach
- [Oberfläche](docs/UI.de.md) — Orte, Sheets und wie sie gebaut ist
- [CHANGELOG.md](CHANGELOG.md) · [SECURITY.md](SECURITY.md) · [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) · [ergando.dev](https://ergando.dev)

## Lizenz

Ergando ist [Fair Source](https://fair.io): Es steht unter der Functional Source License, Version 1.1, mit der Apache License 2.0 als künftiger Lizenz ([FSL-1.1-ALv2](LICENSE.md)). Ergando darf für jeden Zweck genutzt, kopiert, verändert und weitergegeben werden, außer für eine konkurrierende Nutzung, also wenn es anderen in einem kommerziellen Produkt oder Dienst angeboten wird, das Ergando ersetzt oder dieselbe oder eine im Wesentlichen ähnliche Funktion bietet. Ausdrücklich erlaubt sind der Einsatz im eigenen Unternehmen, nicht kommerzielle Lehre und Forschung sowie Dienstleistungen für alle, die Ergando einsetzen. Zwei Jahre nach ihrer Veröffentlichung steht jede Version zusätzlich unter der Apache License 2.0. Verbindlich ist der englische Text in [LICENSE.md](LICENSE.md).
