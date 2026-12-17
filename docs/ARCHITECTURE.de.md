[🇬🇧 English](ARCHITECTURE.md) · **🇩🇪 Deutsch**

# Architektur — Ergando

## Gesamtbild

```
  MENSCHEN UND AGENTEN                EINGÄNGE · Quellen als Daten
  Web-UI mit dem Assistenten          IMAP-Postfach (IDLE) · Demo-Postfach
  Remote-CLI · eigene Apps            SMTP-Empfänger · Mailverse (signiert)
  Claude und andere über MCP          Webhook · Cron · Notion · von Hand
                  │                               │
                  ▼                               │
         Reverse-Proxy · TLS                      │
                  │                               │
┌─────────────────┼─ ERGANDO-CORE (ein Container) ┼──────────────────┐
│                 ▼                               │                  │
│   ┌──────────────────────────┐                  │                  │
│   │ REST-API · MCP-Server    │                  │                  │
│   │ Web-UI · Remote-CLI      │                  │                  │
│   └─────────────┬────────────┘                  │                  │
│                 │                               │                  │
│ ┌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┼╌╌╌ EINE LAUFZEIT JE MANDANT ╌╌┼╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┐ │
│ ╎               ▼                               ▼                ╎ │
│ ╎ ┌──────────────────────────┐   ┌─────────────────────────────┐ ╎ │
│ ╎ │ REGISTRY                 │   │ SCHEDULER · TRIGGER-PLUGINS │ ╎ │
│ ╎ │ Agenten mit Versionen,   │   │ Durchläufe im Takt und bei  │ ╎ │
│ ╎ │ Quellen, Anbieter,       │   │ IDLE, Mail und Wecken       │ ╎ │
│ ╎ │ MCP-Server, Skills       │   └─────────────────────────────┘ ╎ │
│ ╎ └──────────────────────────┘                  ▼                ╎ │
│ ╎                                ┌─────────────────────────────┐ ╎ │
│ ╎ ┌──────────────────────────┐   │ INBOX · jedes Item einmal   │ ╎ │
│ ╎ │ TRESOR · versiegelt je   │   └─────────────────────────────┘ ╎ │
│ ╎ │ Mandant · nur schreibbar │                  ▼                ╎ │
│ ╎ └──────────────────────────┘   ┌─────────────────────────────┐ ╎ │
│ ╎                                │ ROUTER · Lauf je passendem  │ ╎ │
│ ╎ ┌──────────────────────────┐   │ Trigger, in der Gruppe      │ ╎ │
│ ╎ │ GEDÄCHTNIS mit Versionen │   └─────────────────────────────┘ ╎ │
│ ╎ │ SKILL-BUNDLES, auch aus  │                  ▼                ╎ │
│ ╎ │ einer Notion-Bibliothek  │   ┌─────────────────────────────┐ ╎ │
│ ╎ └──────────────────────────┘   │ WORKER-POOL · Leases und    │ ╎ │
│ ╎                                │ Grenzen über alle Cores     │ ╎ │
│ ╎                                └─────────────────────────────┘ ╎ │
│ ╎                                               ▼                ╎ │
│ ╎ ┌──────────────────────────┐   ┌─────────────────────────────┐ ╎ │
│ ╎ │ MENSCH IM LOOP           ├◀─▶┤ RUNNER · Fast Path oder     ├─┼─┼─▶ MODELL-ANBIETER
│ ╎ │ Freigaben, Fragen,       │   │ Agenten-Schleife; Threads,  │ ╎ │   Anthropic, Router
│ ╎ │ Eskalationen             │   │ Stapel, Warten              │ ╎ │   Batches-API
│ ╎ └──────────────────────────┘   └─────────────────────────────┘ ╎ │
│ ╎                                               ▼                ╎ │
│ ╎ ┌──────────────────────────┐   ┌─────────────────────────────┐ ╎ │
│ ╎ │ LIVE · AUDIT · KOSTEN    │   │ TOOL-REGISTRY · Policy      ├─┼─┼─▶ AUSGÄNGE
│ ╎ │ SSE aus jedem Core       │   │ mail storage notify memory  │ ╎ │   Mail über SMTP
│ ╎ └──────────────────────────┘   │ notion sandbox schedule     │ ╎ │   Notion-Seiten
│ ╎                                │ wait human agent.delegate   │ ╎ │   MCP-Server
│ ╎                                │ mcp.<server>.<tool>         │ ╎ │   Ablage
│ ╎                                └──────────────┬──────────────┘ ╎ │   signierte Webhooks
│ └╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┬╌╌╌╌╌ Gruppen im Mandanten ╌╌╌╌┼╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┘ │
│                 ▼                               │                  │
│   ┌──────────────────────────┐                  ▼                  │
│   │ MONGODB · Replica Set    │   ┌─────────────────────────────┐   │
│   │ eingebaut oder als       │ ┌─┤ RUNNER-POOL · Platzierung   │   │
│   │ eigener Dienst           │ │ │ je Agent, Runner als Daten  │   │
│   │ eine Datenbank für alle  │ │ └─────────────────────────────┘   │
│   │ Core-Prozesse, getrennt  │ │                                   │
│   │ nach Mandant             │ │ ┌─────────────────────────────┐   │
│   └──────────────────────────┘ │ │ EGRESS-PROXY (allowlist)    ├───┼─▶ INTERNET
│                                │ │ nur die Hosts des Laufs;    │   │   nur erlaubte Hosts
│                                │ │ Tresorwerte für Platzhalter │   │
│                                │ └─────────────────────────────┘   │
│                                │                ▲                  │
└────────────────────────────────┼────────────────┼──────────────────┘
                                 │ HTTP(S), Token │ Relais
                                 ▼                │
                    ┌─────────────────────────────┴──────────────┐
                    │ SANDBOX-RUNNER · Sysbox                    │
                    │ neben dem Core oder auf anderen Hosts      │
                    │ Runner-API (Token) · inneres dockerd       │
                    │ Sandbox je Agent mit eigenem Volume        │
                    └────────────────────────────────────────────┘
```

Die Schnittstellen, die Runner, der Egress-Proxy, der SMTP-Empfänger und die Datenbank gehören der Installation; jeder Mandant hat eine eigene Laufzeit über seinen Teil der Datenbank, mit Registry, Tresor (mit eigenem Schlüssel versiegelt), Scheduler, Worker-Pool und Live-Stream ([RUNTIME.de.md](RUNTIME.de.md#mandanten-in-einem-prozess)). Gruppen teilen einen Mandanten weiter: Der Router startet nur Agenten aus der Gruppe der Quelle, und ein Token lässt sich auf Gruppen beschränken ([CONCEPTS.de.md](CONCEPTS.de.md#gruppen)).

Reicht ein Core oder ein Host nicht mehr, arbeiten mehrere Core-Prozesse an einer MongoDB, und Sandboxen laufen auf Runnern auf anderen Hosts ([OPERATIONS.de.md](OPERATIONS.de.md#mehrere-core-prozesse), [OPERATIONS.de.md](OPERATIONS.de.md#runner-auf-anderen-hosts)):

```
                         Reverse-Proxy · TLS · verteilt die Anfragen
                                              │
                    ┌─────────────────────────┼─────────────────────────┐
                    ▼                         ▼                         ▼
            ┌───────────────┐         ┌───────────────┐         ┌───────────────┐
            │ Core 1        │         │ Core 2        │         │ Core N        │
            └───────┬───────┘         └───────┬───────┘         └───────┬───────┘
                    └─────────────────────────┼─────────────────────────┘
                                              ▼
              ┌───────────────────────────────────────────────────────────────┐
              │ MONGODB · Replica Set, ein eigener Dienst                     │
              │ cores: wer lebt · leases: wer eine Quelle holt                │
              │ run_slots: Grenzen über alle Cores · live: ein Live-Stream    │
              └───────────────────────────────────────────────────────────────┘
    Die Cores teilen das Volume der Dateien, den Master-Key, API_TOKEN und RUNNER_TOKEN.

  ┌────────────────────┐  HTTPS + Token, über seinen Proxy    ┌──────────────────────────┐
  │ CORE               ├─────────────────────────────────────▶┤ RUNNER AUF ANDEREM HOST  │
  │ Runner-Pool        │                                      │ Sysbox · inneres dockerd │
  │ Egress-Proxy       ├◀╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┤ Sandboxen · Relais       │
  └────────────────────┘  wss://<Core-Domain>/egress/tunnel   └──────────────────────────┘
```

Die Cores brauchen keine Sticky Sessions: Wer lebt, wer welche Quelle holt, die Grenzen und der Live-Stream stehen in der Datenbank, und jeder Core beantwortet jede Anfrage. Einen Runner auf einem anderen Host ruft der Core über HTTPS mit dem Token dieses Runners; für das Netz allowlist erreicht das Relais des Runners den Egress-Proxy des Cores über einen WebSocket auf der Domain des Cores. Die allowlist und mit ihr dieser Tunnel gehen vorerst nur mit einem einzigen Core-Prozess; Sandboxen mit dem Netz `none` oder `public` gehen auch mit mehreren.

## Begriffe

Agent, Trigger, Quelle, Tool und Lauf sind fünf verschiedene Dinge — wer das Modell zum ersten Mal ansieht, fängt am besten bei [CONCEPTS.de.md](CONCEPTS.de.md) an. Kurz: **Der Agent ist die Rolle** (Anweisung, Modell, Werkzeuge, Policy, Budget), **der Trigger die Aufgabe** (Quelle, Kriterien, Auftrag, optional ein Fast Path), **die Quelle der Eingang** (Postfach, Webhook) und **der Lauf das, was tatsächlich passiert ist**. Agenten und Quellen liegen als Daten in MongoDB (siehe [Registry](#registry-srcregistry)).

## Grundidee

Ergando ist der zentrale Ausführungskern einer internen KI-Workforce: **Der Kern ist Code, die Aufgaben sind Daten.** Er bleibt klein und stabil; neue Automatisierung = ein neuer Agent oder ein weiterer Trigger an einem bestehenden, gespeichert in der Registry. Menschen werden nur bei Unsicherheit involviert (`notify.escalate`).

## Die Trigger-Plugin-Schicht

Jede Datenquelle ist ein **Trigger-Plugin** (`src/triggers/`) mit dem Interface `TriggerSource { name, kind, description, collect(), dispose() }`. `collect()` liefert normalisierte `IncomingItem`s:

```ts
interface IncomingItem {
  source: string;          // Name der Quelle in der Registry
  kind: string;            // "email" | "webhook" | "cron" | "notion" | "manual"
  id: string;              // stabil, quellen-qualifiziert → Idempotenz
  folder: string;          // logische Ablage (Mail: Ordner; Webhook: hooks/<name>)
  payload: PayloadEnvelope; // from/to/subject/date/bodyText/seen/attachments
  meta: Record<string, string>; // Extensions (Notion: pageId; Webhook: headers …)
}
```

Plugins gibt es für Postfächer (`imap`, `fake`), Webhooks, Zeitpläne (`cron`, `src/triggers/cron.ts`, mit `croner`; die Position steht je Quelle in der Collection `cursors`) und manuelle Läufe (`manual`, `src/triggers/manual.ts`, Warteschlange `manual_items`), und für Mails, die von selbst kommen (`smtp` über Ergandos eigenen SMTP-Empfang, `mailverse` über die Mail-to-API von Mailverse; `src/triggers/inbound.ts`: Sie sammeln nichts, ihre Mails liegen in der Inbox, bevor der Transport antwortet). Ein Durchlauf holt nur aus den Quellen, die seine geplanten Trigger nennen, und Posts an einen Hook, den kein Agent nutzt, warten in der Warteschlange. Weil das Abholen eine Quelle verbraucht (Webhook-Posts und manuelle Items werden genommen, ein fälliger Termin feuert einmal, bearbeitete Mails gelten als gelesen), nimmt ein Durchlauf für einen einzelnen Agenten jeden anderen Agenten mit, der auf denselben Quellen hört; Quellen, die nur andere Agenten nutzen, bleiben unberührt. Ein manuelles Item aus `agents.run` trägt den Agenten, für den es bestimmt ist, und geht nur an ihn. Auch pausierte Agenten und solche über dem Budget bekommen ihre Läufe: Der Router legt aus der Inbox je eingeschaltetem Agent mit passendem Trigger einen Lauf an ([RUNTIME.de.md](RUNTIME.de.md)).

Damit sind Matching, Idempotenz, Fast Path, Agent-Schiene, Policy und Audit **quellenagnostisch**. Eine neue Quelle (z. B. Notion nativ) ist nur ein weiteres Plugin — der Kern bleibt unverändert. Die Registry (`buildTriggerRegistry`) baut die Quellen und liefert ihren Zustand für die API (`sources.list`), die Web-UI und die Remote-CLI (`ergando sources`).

### Quellen als Daten (Registry)

**Quellen werden nicht in der .env verdrahtet, sondern als Dokumente in der Registry gespeichert** (Collection `sources`), beliebig viele. Angelegt werden sie über REST und MCP (`sources.create`), mit der Remote-CLI (`ergando sources create --source @datei.yaml`) und lokal auf der Datenbank mit `node dist/cli.js import <datei.yaml>`:

```yaml
name: eingang               # Pflicht, a-z0-9-, eindeutig
kind: imap                  # imap | fake | webhook | cron | manual | smtp | mailverse
enabled: true               # Default true
params:
  host: imap.example.de
  port: 993                 # Default 993
  tls: true                 # Default true
  tls_verify: true          # Default true: Zertifikat des Servers prüfen; false nur für einen Server mit eigenem Zertifikat
  starttls: true            # Default true: bei tls: false vor der Anmeldung STARTTLS, sonst keine Anmeldung; false = ausdrücklich Klartext
  user: eingang@example.de
  password: ${env:EINGANG_PASSWORD}   # Secret-REFERENZ aus ENV — nie Klartext
  folders: [INBOX]          # Default [INBOX]
  max_emails: 25            # Default: globales MAX_EMAILS_PER_RUN
  idle: true                # Default true: mit IMAP IDLE auf Neues warten, wo der Server es anbietet; false = nur Abholtakt
```

Die Registry prüft jede Quelle beim Speichern streng (Pflichtfelder, unbekannte Felder, Typen; ein Passwort im Klartext wird abgewiesen). Beim Aufbau löst `specFromSource` (`src/triggers/specs.ts`) die `${env:VAR}`-Verweise aus `process.env` auf. Fehlt eine Variable, bleibt die Quelle mit dieser Meldung deaktiviert, statt still zu versagen; `sources` in der CLI und `/stats` zeigen das.

**Hot-Reload:** Die Trigger-Registry (`src/triggers/index.ts`) liest die Quellen bei jedem Durchlauf frisch aus der Registry und vergleicht per Fingerprint (Spec ohne Secrets). Neue und geänderte Quellen werden aufgebaut (die alte Instanz wird sauber beendet, eine IMAP-Verbindung getrennt), unveränderte weitergenutzt (kein TLS-Reconnect pro Poll). Eine geänderte Quelle greift also **ohne Neustart**.

**Kein Rückfall auf die .env:** Ohne Quellen in der Registry sammelt Ergando nichts ein. Im Fake-Modus legt der Start die Demo-Quelle an, `demo-inbox` (mit `ERGANDO_DEMO_LANG=de` die der deutschen Demo, `demo-postfach`), ein im Dateisystem simuliertes Postfach unter `DATA_DIR/mailbox/<quelle>`.

**Mail-Routing:** Bei mehreren Postfächern routen `mail.forward`/`move`/ `markSeen` auf die Adapter-Instanz der Item-Quelle (`ctx.mail`), aufgelöst über die Registry (`resolveMail(sourceName)`) — bei jeder Aktion frisch, also auch nach einem Hot-Reload mitten im Lauf. Quellen ohne Postfach (Webhook) bekommen einen Platzhalter, dessen Aktionen mit klarer Meldung scheitern; einen Rückfall auf ein anderes Postfach gibt es nicht. Mails, die von selbst kamen (`smtp`, `mailverse`), bekommen einen eigenen Adapter (`src/tools/mail-stored.ts`): Er leitet die gespeicherte Rohmail über das SMTP von `SMTP_HOST` weiter, markiert nichts als gelesen (und sagt das) und verschiebt nicht. **Item-IDs** baut eine Funktion (`src/core/ids.ts`): `<art>:<quelle>:<sha256(schlüssel)>`, etwa `email:imap-eingang:…` — dieselbe Mail in zwei Postfächern ist zwei Items. Lauf-IDs sind UUIDv7 und sortieren sich nach der Zeit. SMTP bleibt global in ENV; der IMAP-Adapter bekommt die SMTP-Config mit, damit `mail.forward` aus einem IMAP-Postfach heraus funktioniert (Original als RFC822-Anhang). Gesendet wird über `src/tools/smtp-send.ts`: nodemailer setzt die Nachricht zusammen, eine eigene `SMTPConnection` je Mail übergibt sie erst nach der Antwort 354 und weiß so, ob ein Fehler „nicht gesendet“ oder „unklar“ heißt (siehe [RUNTIME.de.md](RUNTIME.de.md), Effekte); Eskalationsmails gehen denselben Weg.

Der **Webhook** schreibt jedes angenommene Item vor der Antwort 202 in die Inbox (mit `Idempotency-Key` eine Wiederholung als dasselbe Item), Token aus `WEBHOOK_TOKEN`. `POST /trigger/webhook/<name>` nimmt nur Namen an, zu denen eine aktive Quelle mit `kind: webhook` existiert, sonst antwortet es mit 404. Jedes Item trägt den Namen dieser Quelle, damit Trigger es über `source:` zuordnen; der Token kommt aus ENV.

**Trigger nennen ihre Quelle** über `source: <name>`; `match.folder` wählt optional einen Ordner (Postfach-Ordner bzw. `hooks/<name>`). `payload.meta` geht als markierter Zusatz-Datenblock in den Prompt.

## Das Trigger-Konzept (Matching)

Ein Trigger hängt am Agenten (`triggers[]`) und ist **deklarativ**:

| Feld | Bedeutung | Default |
|---|---|---|
| `id` | Name des Triggers, eindeutig je Agent | Pflicht |
| `source` | Name der Quelle in der Registry | Pflicht |
| `match.folder` | Postfach-Ordner / logische Quelle | alle Ordner der Quelle |
| `match.from_contains` | mind. eines trifft auf Absender zu | optional |
| `match.subject_contains` | mind. eines trifft auf Betreff zu | optional |
| `match.from_regex` | mind. ein Regex trifft auf Absender zu | optional |
| `match.subject_regex` | mind. ein Regex trifft auf Betreff zu | optional |
| `match.has_attachment` | Anhang vorhanden (true) / fehlt (false) | egal |
| `match.unseen_only` | nur ungelesene Mails | `true` |
| `match.sender_auth` | `pass`: nur Mails, deren Absender DMARC bestanden hat; `any`: jede Mail (nur `smtp` und `mailverse` prüfen einen Absender) | `pass` bei `smtp` und `mailverse`, sonst jede Mail |
| `task` | Auftrag dieses Triggers an den Agenten | leer |
| `fast_path` | deterministische Aktion ohne Modell | keiner |
| `tools`, `policy`, `model` | nur verengen bzw. für diesen Trigger überschreiben | vom Agenten |
| `restricted` | Sperre mit Grund: kein Modell, nur der Fast Path | vom Agenten |
| `enabled` | `false` = Trigger pausiert | `true` |

**Pre-Filter:** Der Agent (LLM) startet nur, wenn das Match greift — auch die Regex-Felder sind kostenfreie Vorfilter. Kein Match, kein Token.

Kein Match → das Item wird für diesen Agenten ignoriert (kein State-Eintrag). Je Agent und Item läuft nur der erste passende Trigger, in der Reihenfolge von `triggers[]`. Danach greift das **Idempotenz-Gate** `(Item-ID, Agent)` in MongoDB — Restarts und Poll-Wiederholungen sind damit harmlos, und zwei Agenten bearbeiten dasselbe Item je einmal.

**Wichtig:** Der Matching-Trigger ist der *Eingang*. Ob danach der Fast Path oder der Agent läuft, entscheidet das Vorhandensein von `fast_path:` am Trigger — beides je Trigger frei wählbar.

## Anatomie eines Agenten

```yaml
name: buchhaltung            # Pflicht, a-z0-9-
description: ...             # Pflicht
instruction: |               # Persona und Grundauftrag
  Du arbeitest für die Buchhaltung …
model:                       # optional: name, effort, max_tokens
  name: claude-opus-5-5
tools: [...]                 # Allowlist; fehlt sie → keine Werkzeuge
policy:
  forward_recipients: [...]  # einzige erlaubte Forward-Ziele
  allowed_paths: [...]       # erlaubte Ordner der Ablage; leer → nichts schreiben
  max_turns: 8               # Durchgänge je Lauf, danach Eskalation
budget: { max_runs_per_day: 200, max_tokens_per_day: 2000000 }
enabled: true                # false = Agent pausiert
triggers:
  - id: lieferscheine
    source: demo-postfach
    match: { subject_contains: [Lieferschein], has_attachment: true }
    task: |                  # Auftrag dieses Triggers
      …
    fast_path:               # optional: deterministische Ausführung
      action: save_attachments
      params: { folder: lieferscheine }
```

Die Registry prüft beim Speichern (unbekannte Felder auf jeder Ebene, Typen, Namensformat, Verweise auf Quellen, Verengungsregel) und meldet jeden Fehler mit Pfad und Grund, statt still zu versagen. Der System-Prompt eines Laufs entsteht in fester Reihenfolge: Rahmen, dann `# ROLLE` mit der Anweisung des Agenten, dann `# AUFTRAG` mit dem Auftrag des Triggers, dann je Skill-Bündel des Agenten `# SKILL` mit dem Text seiner `SKILL.md`. Er enthält nichts, was von Lauf zu Lauf wechselt, damit der Prompt-Cache greift.

## LLM-Anbindung (LLM-Router)

Die Agent-Schiene spricht ihre Modelle über zwei schlanke Adapter auf offiziellen SDKs an, beide hinter derselben schmalen Schnittstelle (`src/model/types.ts`): Die Schleife im Runner kennt nur „ein Durchgang rein, eine Antwort raus“. `src/model/anthropic.ts` nutzt `@anthropic-ai/sdk` für die Anthropic-Messages-API (Anthropic direkt, Requesty und jeder kompatible Router), `src/model/openai.ts` das offizielle `openai`-SDK für Chat Completions (OpenAI, OpenRouter, LiteLLM, Ollama, vLLM). Welcher Adapter mit welchem Schlüssel einen Agenten bedient, entscheidet der Router (`src/model/router.ts`).

- **Anbindungen als Daten:** Anbindungen liegen in der Registry (Collection `providers`, siehe [CONCEPTS.de.md](CONCEPTS.de.md#quellen-und-anbindungen)) und werden wie Quellen angelegt (`providers.create`, mit der Remote-CLI `ergando providers create --provider @datei.yaml`, lokal `node dist/cli.js import <datei.yaml>`); `ergando providers list` zeigt sie samt Zustand, `ergando providers test --name <anbindung> [--model <modell>]` macht einen kleinen Aufruf mit Antwortzeit, Tokens und Cache, `ergando models list --provider <anbindung>` listet die Modelle. Der Router baut je Anbindung einen Adapter und erneuert ihn bei jedem Durchlauf nur, wenn sich Anbindung oder Schlüssel geändert haben. Ohne `provider` am Agenten gilt die Standard-Anbindung aus `LLM_API_KEY` (Alias `REQUESTY_API_KEY`) und `LLM_BASE_URL` (Default `https://router.requesty.ai`, EU: `https://router.eu.requesty.ai`, direkt: `https://api.anthropic.com`). Ob Requesty oder Anthropic direkt, erkennt der Anthropic-Adapter am Hostnamen: Bei Requesty bekommen Modellnamen ohne Präfix `anthropic/` davor. Der Schlüssel geht in beiden Fällen als `Authorization: Bearer`.
- **Ohne Anbindung:** Kann die Anbindung eines Agenten nicht antworten (unbekannt, Schlüssel-Variable fehlt), eskaliert der Lauf. Gibt es gar keine Anbindung, springt nur im Demo-Modus (`MODE=fake`) die Demo-Heuristik ein; auf einem echten Postfach eskaliert der Lauf, statt nach Regeln zu handeln.
- **Modell und Denkstufe:** `LLM_MODEL` ist der Default (`claude-opus-5-5`), überschreibbar je Agent oder Trigger per `model:` (Anbindung, Name, `effort`, `thinking`, `display`, `max_tokens`). Modelle mit adaptivem Thinking bekommen `thinking: {type: "adaptive", display}` (Default `summarized`) und `output_config.effort` aus dem Agenten oder `LLM_EFFORT` (Default `medium`). `thinking: off` geht so hinaus, wie das Modell es kennt: `{type: "disabled"}`, bei Sonnet 5.5 `{type: "between_tools"}`, bei Modellen, die nur auf Wunsch denken, gar nicht. Was ein Modell kann, steht in `src/model/capabilities.ts`; meldet die Models-API einer Anbindung mehr (Anthropic direkt, nicht Requesty), gilt ihre Antwort. Beim OpenAI-Adapter wird die Denkstufe zu `reasoning_effort`, aber nur für Modelle, deren Stufen die Anbindung erklärt. Die Zusammenfassung des Denkens erscheint im Lauf als Event `agent.thinking`. Kann das Modell eines Laufs Thinking nicht abschalten (etwa nach einer Änderung von `LLM_MODEL`), scheitert der Durchgang vor der Anfrage mit einer Meldung, statt still zu denken.
- **Kosten:** Jeder Durchgang trägt die Anbindung und das Modell, die geantwortet haben, und seine Kosten aus deren Preistabelle (Eingabe, Ausgabe, Cache schreiben, Cache lesen); der Lauf speichert Anbindung, Modell und die Summe (`provider`, `model`, `cost_usd`), nach einem Fallback alle, die geantwortet haben, in Reihenfolge. Fehlt ein nötiger Preis oder meldet eine Anbindung keinen Verbrauch (`usage`), bleiben die Kosten unbekannt (`null`); ein solcher Durchgang zählt nicht zu den Budget-Tokens. Gemessen über Requesty (08.12.2026) mit dem Demo-Agenten `buchhaltung`: drei Läufe für zusammen 0,066 USD, der Präfix von 2591 Tokens einmal geschrieben und in allen weiteren Durchgängen gelesen.
- **Ausweich-Anbindung:** `fallback` nennt eine Anbindung derselben Art. Sie übernimmt einen Durchgang bei Verbindungsfehlern, 408, 429 und 5xx, nachdem das SDK selbst wiederholt hat, bei einem Fehler-Event mitten im Stream (`overloaded_error`, `api_error`, `rate_limit_error`, `timeout_error`) und bei einem Stream, der auch nach zwei neuen Anläufen abbricht; Fehler in der Anfrage (400, 401, 403, 404, 413, auch als Fehler-Event) und Ablehnungen bleiben sichtbar.
- **Streaming:** Jeder Durchgang läuft per `messages.stream()` und `finalMessage()`; `LLM_MAX_TOKENS` begrenzt die Ausgabe (Default 64000). Wiederholungen bei 429 und 5xx vor Beginn des Streams übernimmt das SDK; bricht ein laufender Stream ab (Verbindung weg oder Ende ohne `message_stop`), wird der Durchgang höchstens zweimal neu gestellt, ein Fehler-Event im Stream nicht.
- **Prompt-Caching:** Tools sind nach Namen sortiert, der System-Prompt enthält nichts Wechselndes. Zwei Cache-Breakpoints: Einer am Ende des System-Prompts macht Tools und System über alle Läufe eines Agenten wiederverwendbar, einer am letzten Block des Verlaufs lässt jeden Durchgang eines Laufs die Durchgänge davor aus dem Cache lesen (an einem Block, der ihn tragen kann: kein Thinking-Block, kein leerer Text; die Nachrichten des Laufs bleiben unverändert, nur die Anfrage trägt die Marke). Der zweite steht ausdrücklich statt des automatischen Cachings (ein `cache_control` auf oberster Ebene): Requesty verwirft das Feld auf oberster Ebene, und Bedrock lehnt es ab. Claude cacht nur, wo eine Anfrage es markiert, auch hinter einem OpenAI-kompatiblen Router; darum setzt der Adapter `openai` dieselben zwei Breakpoints für Modelle mit „claude“ im Namen (`anthropic/claude-sonnet-5-5`, `bedrock/claude-haiku-5-5@eu-central-1`), als `cache_control` an Textteilen: am System-Prompt und an der letzten Nachricht (das Item, ein Werkzeugergebnis, eine Nachricht an den Lauf). OpenRouter, Requesty und LiteLLM reichen sie an Claude weiter; andere Modelle cachen von selbst und bekommen keine. `cache_control` unter `models` einer Anbindung schaltet das für ein Modell ein oder aus (ein Alias bei LiteLLM, der zu Claude führt, ein Gateway, das das Feld ablehnt). Je Durchgang protokolliert das Event `agent.turn` Eingabe, Ausgabe, gelesene und geschriebene Cache-Tokens; die geschriebenen liest der Adapter `openai`, wo ein Router sie meldet: OpenRouter als `prompt_tokens_details.cache_write_tokens`, Requesty als `prompt_tokens_details.caching_tokens`, LiteLLM als `cache_creation_input_tokens`. Gemessen über Requesty (10.12.2026, Haiku 5.5, ein Lauf mit drei Durchgängen und rund 2800 Tokens Präfix): Mit dem automatischen Caching lasen spätere Durchgänge nur den System-Prompt aus dem Cache und schickten jedes Mal 1542 Tokens ungecacht; mit dem ausdrücklichen Breakpoint las der zweite Durchgang 3674 Tokens und schrieb 668, der dritte las 4342 und schickte 2 ungecacht; über den OpenAI-kompatiblen Endpunkt (auch `bedrock/…@eu-central-1`) ebenso: 3674 geschrieben, dann 3674 gelesen und 625 geschrieben, dann 4299 gelesen.
- **Refusal-Fallback:** Bei Anthropic direkt und Modellen, die es unterstützen (Opus 5/5.5, Sonnet 5.5, Fable 5.1/5.2), schickt die Anbindung `fallbacks: "default"` (Beta `server-side-fallback-2026-07-01`): Lehnt das Modell ab, beantwortet ein Ausweichmodell dieselbe Anfrage; der Durchgang trägt dann das Modell, das geantwortet hat (eine datierte ID wie `…-20261201` ohne das Datum), und rechnet mit dessen Preis. Kommt der Wechsel mitten in der Ausgabe, gehören die Blöcke vor dem letzten `fallback`-Block zur abgelehnten Teilantwort: Ihre Werkzeugaufrufe laufen nicht, und ihre `thinking`- und `tool_use`-Blöcke gehen nicht zurück in den Verlauf; Text und der `fallback`-Block bleiben an ihrer Stelle, wie die API es verlangt. Offen: Abgelehnte Versuche aus `usage.iterations` zählen noch nicht zu den Kosten. Über Requesty ist das nicht eingeschaltet.
- **Budget-Tokens:** Eingabe ohne Cache plus Cache-Schreiben zählen voll; gelesene Cache-Tokens kosten nur einen Bruchteil und zählen nicht mit.
- **Ohne Key im Demo-Modus:** regelbasierte Demo-Heuristik (`demoAgentRun`) — der ganze Ablauf ist offline testbar; die Demo-Agenten sind dafür ausgelegt.

Der Verlauf wird nur angehängt, nie umgeschrieben: Jede Antwort des Modells geht so in die nächste Anfrage zurück, wie sie kam — mit den Wire-Namen der Tools (`mail__forward`) und mit Thinking-Blöcken samt Signatur. Aktuelle Modelle prüfen das; nur für den Dispatch wird der Wire-Name auf den Registry-Namen (`mail.forward`) zurückgeführt. Tool-Results laufen gesammelt als eine `user`-Message mit `type: "tool_result"` zurück, Fehler mit `is_error: true`.

Wie ein Durchgang endet, entscheidet der `stop_reason`: `tool_use` führt die Tools aus, `end_turn` beendet den Lauf mit „ok“. `refusal` (mit Kategorie) und `max_tokens` eskalieren — aus einer abgeschnittenen Antwort wird kein Tool ausgeführt. Eine Eskalation beendet den Lauf sofort; weitere Tool-Aufrufe desselben Durchgangs werden als übersprungen protokolliert. Nach `policy.max_turns` Durchgängen (Default 8) ohne Ende eskaliert der Lauf („Turn-Limit“), statt still als erledigt zu gelten. Setzt die Policy `max_tokens`, eskaliert der Lauf auch, sobald seine Tokens diese Grenze erreichen. `LLM_MAX_TOKENS` begrenzt die Ausgabe je Aufruf (Default 64000, gestreamt).

## Lauf und Zustände

Ein **Run** = (Item, Agent)-Paar, das Matching und Idempotenz passiert hat. Er trägt die Bezeichnung `agent/trigger`, den Trigger und die Version des Agenten, mit der er lief (`agent_version`):

- `ok` — Aktion(en) ausgeführt, Audit-Events geschrieben
- `escalated` — ein Werkzeug hat `need_human` gemeldet (etwa `notify.escalate`), das Modell hat abgelehnt, ein Limit griff oder der Agent ist gesperrt (`restricted`) und hat keinen Fast Path; Eintrag in der HITL-Queue, Eskalations-Mail versendet (wenn `ESCALATION_NOTIFY_TO` gesetzt), Item bleibt unbearbeitet, wartet auf Menschen
- `error` — Tool-/API-Fehler; Item zählt als verarbeitet (bewusst kein Retry-Loop), Grund steht im Audit-Log; `runs.retry` legt einen neuen Versuch an
- `skipped` — kein Match oder bereits verarbeitet (kein Run)

**Das Protokoll eines Laufs** schreibt allein der Runner. Werkzeuge geben nur ein `ToolResult` zurück und kennen weder Protokoll noch Eskalations-Warteschlange (`ToolContext` hat dafür nichts). So steht jeder Werkzeug-Aufruf genau einmal im Protokoll: mit Status, Ergebnis als `detail` und den Argumenten, wie das Modell oder der Fast Path sie übergab (`args`, ab 8000 Zeichen gekürzt). Ein abgelehnter Aufruf (Policy, unbekanntes Werkzeug) erscheint ebenso einmal, als Fehler. Meldet ein Werkzeug `need_human`, legt der Runner die Eskalation an (Grund aus `summary` bzw. `error`) und beendet den Lauf. Ändernde Werkzeuge tragen eine Klasse (`delivery`: `idempotent` oder `at_most_once`, dazu bei `mail.forward` eine Sperre je Item und Empfänger); der Runner führt sie als Effekte aus, damit ein Lauf nach einem Absturz fortgesetzt werden kann, ohne etwas doppelt zu senden ([RUNTIME.de.md](RUNTIME.de.md)). Fast Path und Agent-Schiene schreiben in dasselbe Protokoll: Fällt ein Fast Path auf die Agent-Schiene zurück, steht sein Fehler mit im Lauf. Zurückfallen darf er nur, solange er noch nichts getan hat; scheitert ein Schritt nach einer Aktion (etwa das Markieren nach der Weiterleitung), eskaliert der Lauf, denn das Modell wüsste nichts von der Weiterleitung und könnte sie wiederholen. Der Fast Path ruft dieselben Werkzeuge über die Tool-Registry auf wie die Agent-Schiene; Policy, Allowlist und Trockenlauf gelten für ihn also genauso. Als gelesen markiert er ein Item nur, wenn dessen Quelle ein Postfach hat und der Agent `mail.mark_seen` darf.

## Speicher (`StateStore`)

Alles, was einen Prozess überdauern muss, geht durch eine Schnittstelle: `StateStore` in `src/core/store.ts` (Idempotenz, Läufe, Protokoll, Eskalationen, Webhook-Warteschlange, Statistik). Sie ist asynchron, denn der Speicher ist MongoDB, und dort ist jeder Zugriff ein Netzwerkaufruf. Die Zeilen tragen die Feldnamen der Datenbank (snake_case) und gehen so, wie sie sind, über die API.

Die Implementierung ist `MongoStateStore` (`src/core/store-mongo.ts`, offizieller Treiber, kein ODM). Sie hat die Collections `processed` (eindeutig über `item_id` und `skill`; das Feld trägt den Namen des Agenten), `runs`, `events`, `escalations`, `webhook_items` und `counters`; die Feldnamen sind dieselben wie in der API. Fortlaufende Nummern für Eskalationen vergibt `counters` atomar. Ein Lauf wird nur über seine Events geschrieben: `createRun`, `claimRun` (neue Epoche) und `appendEvent`, das ein Event und den neuen Stand des Laufs in einer Transaktion schreibt, nur mit der aktuellen Epoche (sonst `LeaseLost`) und nur entlang des Statusmodells (sonst `IllegalTransition`); die Events sind je Lauf lückenlos nummeriert (`seq`, eindeutig mit `run_id`), Daten über 256 KB liegen in GridFS (`event_data`). Typen, Statusmodell, Ansicht und der Nachbau einer Modell-Anfrage stehen in `src/core/run-log.ts`, die Einzelheiten in [RUNTIME.de.md](RUNTIME.de.md). Die Daten eines Events liegen als JSON-Text im Event, nicht als Unterdokument: Sie stammen auch vom Modell, und dessen Schlüssel (etwa `$where`) sollen nie zu Feldnamen der Datenbank werden. Läufe und Events älterer Versionen stellt `init()` beim Öffnen auf die aktuelle Form um. Jedes eingesammelte Item liegt zuerst in der `inbox` (`src/core/inbox.ts`, GridFS `inbox_data` für Größeres), der Router (`src/engine/router.ts`) macht daraus wartende Läufe, und ein Pool von Workern arbeitet sie ab (`src/engine/dispatcher.ts`): mehrere zugleich in den Grenzen über alle Core-Prozesse und je Agent, Läufe zum selben Item nacheinander, jeder Lauf mit einer Lease (`lease_until`), die sein Worker per Herzschlag verlängert, und mit seinem Platz im Tagesbudget, den die Übernahme in `budget_days` reserviert; Postfächer halten ihre Marke (UIDVALIDITY, letzte UID) in `cursors`, und was die letzte Abholung jeder Quelle brachte, steht in `source_fetches` (`src/triggers/fetches.ts`). MongoDB läuft immer als Replica-Set (lokal `npm run dev:mongo`, im Container eingebaut), weil Transaktionen und Change Streams eines brauchen. Der Start öffnet den Speicher (`init()`: Verbindung und Indizes) und bricht mit einer klaren Meldung ab, wenn er nach 10 s nicht erreichbar ist.

Was jede Implementierung leisten muss, legt der Vertragstest `src/testing/store-contract.ts` fest: Reihenfolgen (Läufe und Eskalationen neueste zuerst, Protokoll je Lauf in Schreibreihenfolge), Vorgaben und Kürzungen (Detail höchstens 500 Zeichen), Argumente als Objekt, Öffnen ohne Aufräumen und den Webhook-Abruf genau einmal, auch bei zwei gleichzeitigen Abrufen. Er läuft in `store-mongo.test.ts`; käme ein weiterer Speicher dazu, liefe er auch gegen ihn. Tests holen sich mit `makeTestStore()` (`src/testing/store.ts`) einen frischen, leeren Speicher in einer eigenen Datenbank des Test-Replica-Sets und wissen nicht, welcher Speicher dahintersteht.

Ein vergessenes `await` an einem Speicherzugriff wäre ein stiller Fehler. Dagegen gibt es zwei Netze: ESLint (`npm run lint`) meldet Promises ohne `await`, in Bedingungen und in Callbacks; der Server prüft vor dem Serialisieren jede Antwort auf ein Promise (`src/server/payload-guard.ts`) und antwortet dann mit 500 und dem Pfad zum Feld, statt still `{}` auszuliefern.

### Registry (`src/registry/`)

Agenten und Quellen sind Daten in MongoDB, beschrieben in [CONCEPTS.de.md](CONCEPTS.de.md). `MongoRegistry` (`src/registry/store-mongo.ts`) nutzt dieselbe Verbindung wie der `MongoStateStore` und hat die Collections `agents` (aktueller Stand je Agent), `agent_versions` (jeder je gespeicherte Stand, eindeutig über `name` und `version`) und `sources`. Jedes Speichern prüft das ganze Dokument, seine Verweise und die Verengungsregel und schreibt dann in einer Transaktion die neue Version und den aktuellen Stand; ein Speichern ohne inhaltliche Änderung legt keine Version an. Mit `expectedVersion` scheitert ein Speichern, wenn inzwischen jemand anderes gespeichert hat; zwei gleichzeitige Speicherungen derselben Version lässt der eindeutige Index nur einmal durch. Archivierte Agenten liegen im Papierkorb, ihre Versionen bleiben. Jede neue Version behält, wer sie speicherte (`by` mit Zugang und Token; der Aufrufer gibt es mit `SaveOptions.origin` mit, die Operationen des Katalogs ihren Zugang und ihr Token, der Demo-Seed `seed`), und ein archivierter Agent, wer ihn in den Papierkorb legte (`archived_by`); die Versionen der Skill-Bündel ebenso. `agents.restore` holt einen Agenten ausgeschaltet daraus zurück oder speichert eine ältere Version als neue; Ein/Aus, Pausengrund und Sperre nimmt es dabei vom aktuellen Stand, nicht aus der alten Version, denn sie sind Zustand und kein Inhalt; dasselbe gilt für jeden Trigger, den der Agent noch hat, und ein Trigger, den er nicht mehr hat, kommt ausgeschaltet zurück. Erneutes Speichern mit `agents.update` holt einen Agenten ebenfalls zurück und schreibt genau das gesendete Dokument. Eine Quelle lässt sich nicht löschen, solange ein Trigger sie nutzt. Die Demo-Daten unter `demo/` legt `node dist/cli.js seed --demo` an, im Fake-Modus auch der Daemon beim Start. Der Kern liest nur aus der Registry: Je Durchlauf plant `planJobs` (`src/engine/jobs.ts`) die aktiven Agenten mit ihren wirksamen Rechten (`effectiveTrigger` in `src/registry/narrow.ts`) und lässt pausierte und solche über dem Tagesbudget aus; die Trigger-Registry baut geänderte Quellen neu auf.

### Befehlskatalog (`src/api/`)

`src/api/operations.ts` beschreibt jede Operation genau einmal: Name (`bereich.verb`), englische Beschreibung, zod-Schema der Eingabe, HTTP-Methode und Pfad, Wirkung (lesen, ändern, löschen) und Handler. `src/server/rest.ts` macht daraus Routen unter `/api` (Eingabe aus Pfad, Query und JSON-Body, vor dem Handler geprüft), `src/server/mcp.ts` Werkzeuge eines MCP-Servers unter `/mcp` (Streamable HTTP, zustandslos, offizielles `@modelcontextprotocol/sdk`) und `src/api/openapi.ts` die Beschreibung unter `/api/openapi.json`. Fehler haben die Form `{ error, code }`, der Hinweis folgt `Accept-Language` (`src/i18n/`, Englisch als Basis, Deutsch vollständig). Löschen braucht zwei Aufrufe; das `confirm_token` ist ein HMAC über Operation, Ziel und Ablaufzeit mit einem Schlüssel, der nur im Prozess lebt (`src/api/confirm.ts`). API-Tokens je Client liegen in `api_tokens` (`src/core/tokens.ts`) nur als SHA-256-Hash mit Präfix, letzter Nutzung und Widerruf. Der Trockenlauf (`src/engine/dryrun.ts`) arbeitet die neuesten Items der Quellen des Agenten aus der Inbox durch (er holt selbst nichts ab) und nimmt denselben Runner mit `dryRun`: Die verändernden Werkzeuge prüfen wie immer und melden nur, was sie täten, die Tool-Registry gibt ihnen zusätzlich ein Postfach ohne Wirkung, und ein Proxy vor dem Speicher hält alle Schreibzugriffe zurück. Was der Katalog noch nicht abdeckt (Live-Stream, Audit-Log, die Routen `/api/run` und `/api/reload`, die lesende Trigger-Ansicht), steht in `src/server/routes-api.ts`.

### Sandboxen (`src/sandbox/`)

Jeder Agent hat eine Sandbox: einen Docker-Container, in dem er Skripte laufen lässt. Der Kern kennt nur die Schnittstelle `SandboxProvider` (`src/sandbox/types.ts`): anlegen oder starten (`ensure`), Befehle (`exec` mit getrennten Strömen, Frist, Abbruch und Ausgabe, während sie kommt), Dateien auflisten, lesen, schreiben und einsammeln, Skill-Bündel ablegen, Zustand, Stoppen, Löschen. Welcher Provider gilt, entscheidet `ERGANDO_MODE` (`src/sandbox/index.ts`): `dev` nimmt den Docker dieser Maschine (`DOCKER_HOST`, sonst die Sockets von Docker, OrbStack oder Docker Desktop), `single` den inneren `dockerd` des einen Containers, `split` den getrennten Runner (siehe unten). Ohne Docker gibt es keinen Provider; die Operationen sagen dann, warum.

Der Provider `local` ist die `DockerEngine` (`src/sandbox/engine.ts`, auf dockerode). Ein Container je Sandbox-ID (`agent-<name>` für eine Sandbox je Agent ohne Netz, `agent-<name>--net` für die mit öffentlichem Netz, `agent-<name>--egress` für die mit dem Netz allowlist, `run-<lauf>` für eine je Lauf; ein Agent hat je Netz eine eigene Sandbox mit eigenem Home, und eine Sandbox, die ohne Netz lief, bekommt nie eines, damit nichts, was ein Lauf ohne Netz dort hinterließ, mit Netz läuft), gekennzeichnet mit Labels (`ergando.instance`, `ergando.sandbox`, `ergando.agent` und den Einstellungen), läuft als Benutzer `agent` mit `sleep infinity` unter docker-init: ohne Capabilities, ohne neue Rechte, mit schreibgeschütztem Wurzeldateisystem, `/tmp` als tmpfs, Grenzen für CPU, Speicher (ohne Swap) und Prozesse, ohne Netz oder in einem eigenen Bridge-Netz ohne Verkehr zwischen Sandboxen. `/home/agent` und `/skills` sind eigene Volumes: Die Dateien bleiben, wenn der Container stoppt oder mit neuen Einstellungen neu entsteht, und gehen erst mit `remove`. Jeder Befehl läuft über `ergando-run` (`docker/sandbox/`) als eigene Prozessgruppe, deren Nummer in einer Datei unter `/tmp` steht; eine Frist oder ein Abbruch beendet so die ganze Gruppe, und sobald danach nichts mehr in der Sandbox läuft, startet ihr Container neu: Das beendet auch, was sich mit `setsid` aus der Gruppe löste, und gibt eine volle Prozesstabelle frei, in der nicht einmal der Kill noch starten kann. Ergandos eigene Befehle in der Sandbox (der Kill, das Lesen der cgroup, `find`, `tar`, das Ablegen der Bündel als root) rufen ihre Programme mit absolutem Pfad unter einem PATH aus den Systemordnern auf; der PATH des Images beginnt mit `~/.local/bin` des Agenten, und dort Abgelegtes läuft nur in seinen eigenen Befehlen. Grenzen haben Untergrenzen (mindestens 0,05 CPUs, 32 MB, 16 Prozesse; 0 hieße für Docker unbegrenzt). Unter `SANDBOX_DISK_FLOOR` freiem Platz auf dem Datenträger der Sandboxen (Vorgabe 10 %, gemessen an `SANDBOX_DATA_ROOT`, im Runner und im Modus `single` `/var/lib/docker`) startet kein Befehl, und ein laufender endet mit dem Grund `disk`. Dass der Kernel einen Befehl an der Speichergrenze beendete, zeigt der Zähler `oom_kill` der cgroup. Dateien liest und schreibt die Engine im Container als `agent` (tar über stdin und stdout), nur die Skill-Bündel unter `/skills` schreibt sie als root, schreibgeschützt für den Agenten; ein Dateizugriff zählt wie ein Befehl als Benutzung, der Leerlauf-Stopp wartet auf ihn. Beim Einsammeln wird übersprungen und genannt, was sich nicht lesen lässt, verschwindet, wächst oder nicht in die Grenzen passt, statt alles zu verlieren; Namen, die kein UTF-8 sind, kommen als Latin-1. Das Image baut die Engine selbst aus `docker/sandbox/`, getaggt mit einem Hash des Ordners (`ergando-sandbox:<hash>`); eine Änderung dort ergibt ein neues Image, und eine Sandbox mit anderem Image oder anderen Einstellungen entsteht neu, sobald kein Befehl mehr in ihr läuft. Eine Sandbox ohne Befehl stoppt nach ihrem Leerlauf (`idle_stop`, Vorgabe 10 Minuten); der nächste Befehl startet sie wieder.

Der Provider `runner` (`src/sandbox/remote.ts`) spricht dieselbe Schnittstelle über HTTP mit dem Runner (`src/runner/server.ts`): einem eigenen Prozess (`node dist/main.js runner`) neben dem Core, der die `DockerEngine` an seinem inneren `dockerd` unter Sysbox anbietet. Befehle laufen als NDJSON-Strom (Ausgabe, dann das Ergebnis), ein Abbruch geht als eigene Anfrage an den Befehl, Dateien und Bündel gehen als tar hin und her; Fehler kommen als dieselben Fehler zurück (`SandboxNotFound`, `SandboxRefusal`, `SandboxUnavailable`). Der Runner prüft nur sein Token (`RUNNER_TOKEN`, in konstanter Zeit) und kennt weder die Datenbank noch Ergandos Geheimnisse; die Grenzen einer Sandbox rechnet der Core aus. Ein Runner kann auch auf einem anderen Host hinter dessen Reverse-Proxy stehen, darum hält seine API dem Internet stand: Ohne Token sagt `/health` nur `{"status":"ok"}` (für den Health-Check von Docker), mit Token auch die Version und den Zustand der Engine; `GET /v1/load` meldet seine Sandboxen, die laufenden Befehle und Prozessoren, Last, Speicher und Platte der Maschine; eine Adresse mit 20 falschen Tokens binnen einer Minute bekommt 429, bevor etwas verglichen wird, auch für das richtige (`RUNNER_TRUST_PROXY` sagt, wessen `X-Forwarded-For` zählt, mit der Syntax von `ERGANDO_TRUST_PROXY`); ein JSON-Body hat höchstens 8 MiB (Dateien als tar bis 160 MB), höchstens 128 Befehle laufen gleichzeitig, und die Ausgabe eines Befehls geht während er läuft bis 2 MiB über den Strom (der Core behält davon 1 MiB im Protokoll des Laufs; das Ergebnis trägt weiter das Ende jedes Stroms). `node dist/main.js all` ist der Core mit dem inneren `dockerd` desselben Containers (`ERGANDO_MODE=single`).

**Runner als Daten** (`src/sandbox/runners.ts`, `src/sandbox/pool.ts`, die Operationen in `src/api/runners-ops.ts`): Die Sandboxen können auf mehreren Runnern laufen. Der Runner von `RUNNER_URL` (oder der Docker dieses Rechners) ist der implizite Runner `default`, eine Installation ohne weitere Runner lässt also alle ihre Sandboxen dort laufen; weitere Runner sind Dokumente der Collection `runners`, wie Modell-Anbieter: ein Name, die https-Adresse, das Token als Referenz (`${vault:…}` oder `${env:…}`, nie ein Wert), `enabled`, die Attribute `node`, `location` und `labels`, `max_sandboxes` und `priority`; schreiben darf sie nur das Start-Token oder ein Token mit vollen Rechten, der Assistent nie. Der `RunnerPool` ist der eine `SandboxProvider`, den der Core nutzt: Er liest die Collection beim Start, nach jeder Änderung eines Runners oder des Tresors und alle 20 s, öffnet jedes Token und erreicht jeden Runner über einen eigenen `RemoteProvider`, und er sieht sich Gesundheit und Last jedes Runners (`GET /v1/load`) höchstens alle 20 s an. Wo eine Sandbox liegt, steht in der Collection `sandbox_placements` (die Sandbox-ID als `_id`, Runner, Agent, Scope und seit wann), gespeichert, bevor die Sandbox entsteht, und jeder Aufruf für sie geht dorthin. Eine neue Sandbox geht zu einem Runner, den die Platzierung des Agenten zulässt: `sandbox.runners` (nach Namen; ein Name ist ein fester Runner) und `sandbox.requires` (`node`, `location`, `labels`, und `arch`, wie der Runner sie meldet); ein Trigger kann sie nur enger machen (`triggers[].sandbox`, wie jedes Feld der Policy). Unter den Runnern, die eingeschaltet, erreichbar und unter ihrem `max_sandboxes` sind (das Größere aus den Sandboxen, die der Runner meldet, und denen, die auf ihm platziert sind) und das Netz der Sandbox bieten (allowlist nur, wo der Runner den Egress-Proxy erreicht, `egress.state` nicht `off`; das öffentliche Netz, wo er nicht `public: false` sagt), wählt die Strategie: `least_loaded` (Vorgabe; `ERGANDO_RUNNER_STRATEGY`, je Agent `sandbox.strategy`) den geringsten Druck, das ist das Höchste aus Last je Prozessor, belegtem Speicher und belegter Platte und den Sandboxen gegen das Höchstmaß; `first_fit` den ersten in der Reihenfolge des Agenten, dessen Druck unter 0,9 liegt, den nächsten, wenn er voll ist; `round_robin` jeden der Reihe nach (gezählt je Prozess). Bereite Runner kommen bei jeder Strategie zuerst. Die Sandbox eines Agenten (Scope `agent`) bleibt, wo sie entstand, ihr Home ist dort: Solange ihr Runner nicht erreichbar ist, sagen die Werkzeuge das; nach fünf Minuten, oder sofort, wenn ihr Runner gelöscht wurde oder der Agent ihn nicht mehr zulässt, ist die Sandbox gestrandet: Das Werkzeug antwortet mit `need_human`, der Lauf eskaliert, `sandboxes.list` nennt sie unter `stranded`, und ein Mensch entscheidet mit `sandboxes.reset` (zwei Schritte), das sie dort entfernt, wo ihr Runner antwortet, und die Platzierung in jedem Fall vergisst, sodass der nächste Lauf sie neu anlegt, wo die Strategie es sagt, ohne die Dateien ihres Homes. Die Sandbox eines Laufs (Scope `run`), deren Runner ausfällt, beginnt auf einem anderen neu, wie nach einem Absturz. Ein ausgeschalteter Runner nimmt keine neuen Sandboxen und bedient die, die er hat, weiter. Eine Sandbox, die entstand, bevor es Platzierungen gab, hat keine: Der Pool findet sie auf dem impliziten Runner und platziert sie dort. Der Runner schickt die Kopfzeilen der Antwort auf einen Befehl sofort, damit weiß der Core, dass der Runner den Befehl genommen hat: Eine Verbindung, die danach abbricht, ist `SandboxLost`, und ein Befehl mit Netz ist dann unklar (`uncertain`, nie wiederholt) und eskaliert, einer ohne Netz ist ein Fehler, den das Modell liest. Ein Befehl geht über eine eigene Verbindung und gilt als womöglich genommen, sobald seine Anfrage ganz hinausging; ein Abbruch, bevor die Kopfzeilen kamen, ist also ebenfalls `SandboxLost`, und nur einer, der nie ankam, sagt, dass der Runner nicht erreichbar ist. Ein Runner, der verstummt, beendet einen Befehl auf der Seite des Cores nach dessen eigener Frist und fünf Minuten (ein Abbruch geht an den Runner), einen abgebrochenen nach 30 s ohne Antwort des Runners, beides `SandboxLost`. Ein Runner auf einem anderen Host ist dem Core nicht gleichgestellt: Der Core liest höchstens 16 MiB einer Antwort (Gesundheit und Last 256 KiB; eine Datei und die Dateien eines Laufs so groß wie verlangt, der Blick auf ein Gedächtnis 64 MiB) und den Strom eines Befehls Zeile für Zeile, höchstens 4 MiB je Zeile und 32 MiB insgesamt. Der Egress-Tunnel nimmt den Schlüssel jedes Runners des Pools an (jeder aus seinem eigenen Token abgeleitet), und nur diese.

Was ein Lauf mit seiner Sandbox tut, steht in [RUNTIME.de.md](RUNTIME.de.md) (Die Sandbox im Lauf): Die Werkzeuge `sandbox.*` (`src/tools/sandbox.ts`) öffnen sie über `RunSandbox` (`src/sandbox/run.ts`), die Ausgabe eines Befehls schreibt der Runner als Events ins Log, und vor dem Ende eines Laufs werden die Dateien aus seinem Ordner `output` zu Artefakten: in GridFS (Bucket `artifacts`, `src/core/artifacts.ts`), über `runs.artifacts`, einen Download unter `/api/runs/<lauf>/artifacts/file` und als MCP-Ressourcen (`ergando://runs/<lauf>/artifacts/<pfad>`, `src/core/artifact-links.ts`). Ein Wächter kann in der Sandbox prüfen (`src/sandbox/watch.ts`).

### Egress-Proxy und Relais (`src/egress/`)

Eine Sandbox hat eines von drei Netzen, jedes ein eigenes Docker-Netz der Instanz, ohne Verkehr zwischen Sandboxen (`enable_icc=false`):

| Netz | Docker-Netz (Brücke) | Erreicht |
|---|---|---|
| `none` | keins | nichts |
| `public` | `<instanz>-sandbox-public` (`<instanz>-pub0`) | das Internet, keine interne Adresse (iptables des Entrypoints in `runner` und `all`) |
| `allowlist` | `<instanz>-sandbox-egress` (`<instanz>-egr0`) | nur den Egress-Proxy des Cores, der die `allow_hosts` des Laufs durchlässt |

Der **Egress-Proxy** (`proxy.ts`) ist ein Forward-Proxy im Core-Prozess mit eigenem Listener (`ERGANDO_EGRESS_PORT`, Vorgabe 8790). Er erkennt Läufe an ihrem Token (`run.ts`: ein Lease je Lauf, solange er mit seiner Sandbox arbeitet, die Variablen seiner Befehle), fragt den Lauf bei jeder Verbindung und jeder Anfrage darin nach seinen Hosts und Einträgen (der Lauf antwortet aus seinen Rechten, höchstens eine Sekunde alt, nachgeführt nach Agent und Trigger, wie sie jetzt sind, auch während eines Befehls), löst Namen selbst auf und verbindet sich nur mit öffentlichen Adressen, öffnet TLS nur, wo ein Wert eines Eintrags der Art `environment_variable` hineinkommen könnte (Blattzertifikate aus der Egress-CA, `ca.ts`), und tunnelt sonst, tauscht Werte gegen Platzhalter und zurück (`swap.ts`) und gibt jeden Zugriff an das Journal des Laufs (`journal.ts`), das der Runner als Ereignisse `sandbox.egress` schreibt ([RUNTIME.de.md](RUNTIME.de.md), Der Egress-Proxy). Werte kommen aus dem Tresor (`VaultStore.openEnvValues`), nur für die Einträge des Laufs, der fragt, nur in dem Moment, in dem sie hineinkommen. `service.ts` hält Proxy und CA zusammen und sagt in `/health`, was gilt (`sandbox.egress`: `enforced`, `cooperative` oder `off` mit dem Grund, und `mitm`).

**Wie der Verkehr hinkommt.** In `runner` (split) und `all` (single) ist das Netz `<instanz>-sandbox-egress` `Internal`: Docker gibt ihm keinen Weg nach draußen und beantwortet darin keinen Namen von draußen. An seinem Gateway startet die Engine das **Relais** (`relay.ts`, Port 3128): ein TCP-Relais ohne jedes Geheimnis, das Bytes an den Proxy weitergibt (höchstens 64 Verbindungen je Sandbox, `SANDBOX_EGRESS_PER_SANDBOX`, von 512 insgesamt), im Runner an `SANDBOX_EGRESS_UPSTREAM` (`core:8790` in `compose.split.yaml`), in `all` an den Listener des Cores im selben Container (`127.0.0.1:8790`). Der Entrypoint zäunt die Brücke über ihren Namen ein: Von ihr wird nur der Port des Relais am Gateway angenommen (`INPUT`), nichts weitergeleitet (`DOCKER-USER`), dasselbe für IPv6; die API des Runners (8788) und der Core (8787) bleiben unerreichbar. Lassen sich die Regeln nicht setzen, bietet der Runner kein `allowlist` an (`SANDBOX_EGRESS_NETWORK=off`) und sagt, warum. In diesen Modi erreicht ein Programm, das `HTTPS_PROXY` übergeht, also nichts, nicht einmal einen Nameserver: Die Allowlist ist **durchgesetzt** (`enforced`). Geprüft mit dem Ziel `runner` unter Docker 29 (`docker.io` von Ubuntu 24.04): Ein internes Netz lässt sein Gateway für das Relais erreichbar, und Namen von draußen lösen sich nicht auf.

**Über Hosts hinweg** erreicht das Relais eines Runners auf einem anderen Host den Proxy durch den **Egress-Tunnel** (`tunnel.ts`, `ws.ts`): Der Reverse-Proxy vor dem Core (Traefik) trägt kein `CONNECT`, wohl aber WebSocket, also wird mit `SANDBOX_EGRESS_UPSTREAM=wss://<Domain des Cores>/egress/tunnel` jede Verbindung einer Sandbox ein WebSocket auf der HTTPS-Domain des Cores. TLS endet wie bei jeder Anfrage am Reverse-Proxy; der Core nimmt den Tunnel auf seinem HTTP-Port neben `/api` an (das Ereignis `upgrade` des Servers, jeder andere Pfad bekommt 404), prüft den Schlüssel und reicht die Bytes an seinen eigenen Proxy-Listener auf Loopback weiter, nirgendwo sonst hin. Der Schlüssel ist aus dem Token des Runners abgeleitet (`HMAC-SHA256(RUNNER_TOKEN, "ergando egress tunnel v1")`), sodass ein Schlüssel, der hinausgerät, keine Runner-API öffnet; der Core kennt das Token jedes Runners und vergleicht alle Schlüssel in konstanter Zeit, falsche zählen in der Tabelle der falschen Tokens von `/api` (20 je Minute und Adresse, wessen Adresse, sagt `ERGANDO_TRUST_PROXY`). Höchstens 512 Tunnel je Runner und 2048 insgesamt, einer ohne Verkehr endet nach 120 s; ein Handshake hält seinen Platz, sobald sein Schlüssel angenommen ist, sodass gleichzeitige Handshakes einander mitzählen, und ein Tunnel endet, wenn sein Runner gelöscht wird oder ein neues Token bekommt (der Core hält die offenen Tunnel alle 5 s gegen die Schlüssel der Runner). Ein Gegenüber, das pingt und nicht liest, bekommt das Pong seines letzten Pings, sobald es wieder liest, nicht eines je Ping im Speicher gehalten. Binäre Nachrichten tragen die Bytes, eine Textnachricht `end` beendet eine Richtung (das Half-Close von TCP), der Close-Frame beide; ein Frame trägt höchstens 1 MiB. Hinter dem Tunnel ändert sich nichts: Der Proxy verlangt von jeder Verbindung das Token eines Laufs, hält seine Grenzen und setzt Werte nur dort ein, wo er TLS selbst öffnet, und was zurückkommt, trägt Platzhalter, also erreicht kein Wert je den Runner. Der Runner prüft den Tunnel bei seinem Start und alle 30 s (`X-Ergando-Probe`: Der Core öffnet ihn, erreicht seinen Proxy und schließt ihn wieder); solange eine Probe nicht durchkommt, sagt seine Gesundheit `egress.state: off` mit dem Grund (Schlüssel nicht angenommen, nicht erreichbar, kein Proxy im Core), und er nimmt keine Sandbox mit dem Netz allowlist.

Im Modus **`dev`** ist das Netz eine gewöhnliche Brücke, und die Sandbox erreicht den Proxy auf der Maschine unter `host.docker.internal`. Nichts hält ein Programm auf, das am Proxy vorbeigeht: Die Allowlist ist dort nur **kooperativ** (`cooperative`), und der Daemon sagt es einmal in seinem Log und in `/health`.

Die **Egress-CA** (ECDSA P-256, `@peculiar/x509` mit WebCrypto) entsteht einmal und liegt in MongoDB (`egress_ca`), ihr Schlüssel versiegelt mit `ERGANDO_MASTER_KEY`; die Sandbox bekommt nur das Zertifikat, als Teil der Spezifikation (`egress_ca`), das die Engine unter `/skills/.ergando` ablegt, neben einem Bündel mit den CAs des Systems.

### Tresor (`src/core/vault.ts`)

Zugangsdaten liegen im Tresor ([SECRETS.de.md](SECRETS.de.md)): `VaultStore` hat die Collections `vaults` (benannte Ordner) und `credentials` (ein Eintrag je `<tresor>/<name>` mit Art, wer ihn wann setzte, und dem Wert, versiegelt mit AES-256-GCM unter `ERGANDO_MASTER_KEY` über `SecretBox` aus `src/core/secret-box.ts`, gebunden an den Eintrag). Geöffnet wird ein Wert nur in `resolveSecretRefs` (`src/triggers/specs.ts`), wenn die Trigger-Registry eine Quelle oder der Modell-Router eine Anbindung baut, und bei Einträgen der Art `environment_variable` im Egress-Proxy (`openEnvValues`); der Fingerabdruck in jedem Bauplan ist ein HMAC über den Wert, so baut ein neuer Wert die Quelle neu, ohne dass er irgendwo steht. Die Operationen `vaults.*` und `credentials.*` nehmen Werte an und geben nie einen heraus; nach jedem Setzen und Archivieren bauen sie Quellen und Anbindungen neu.

### Gedächtnis (`src/core/memory.ts`)

`MemoryStore` hält die Stores im Gedächtnis ([CONCEPTS.de.md](CONCEPTS.de.md)): die Collections `memory_stores` (Name, Beschreibung), `memory_files` (der aktuelle Stand je `<store>/<pfad>` mit Version, SHA-256, Größe, Inhalt und Herkunft; eine gelöschte Datei behält ihre Zählung) und `memory_versions` (jede Version mit Inhalt und Herkunft). Ein Schreiben ist eine Transaktion über Datei und Version, mit der Prüfung, ob die genannte Version noch die aktuelle ist, und den Grenzen des Stores. Die Bindung `memory` am Agenten geht durch die Verengung wie die übrigen Rechte (`EffectivePolicy.memory`, `Rights.memory`, im Schnappschuss `policy.memory`) bis in den `ToolContext`, wo die Werkzeuge `memory.*` (`src/tools/memory.ts`) sie prüfen; die Beschreibungen der gebundenen Stores holt der Runner beim Bauen des System-Prompts eines neuen Laufs. `src/sandbox/memory-mirror.ts` spiegelt die Stores in die Sandbox: Jede Sandbox hat dafür das Volume `/memory`. Der Provider hat dafür drei Methoden: `surveyMemory` (ein Blick des Agenten auf `/memory`, vollständig aufgelistet und mit Prüfsummen, auf Wunsch dazu die Prüfung der Lese-Stores durch root), `stageMemory(id, store, op)` mit den Schritten `lay-read` (Docker entpackt den Store unter einem zufälligen Namen in root's `/memory`, root prüft und tauscht ihn ein), `lay-write` (ein leerer Ordner des Agenten), `update` (der Agent ändert in seinem Store nur einzelne Pfade, jeden nur, solange er hält, was der Blick sah), `manifest` und `remove`, und `collectFiles` mit einer Liste, die nur geänderte Dateien holt; über den Runner als `POST /v1/sandboxes/:id/memory` und `POST /v1/sandboxes/:id/memory/:name` (Core und Runner gehören zusammen ausgerollt). `MemoryStore.index()` liefert dafür Pfad, Version und Prüfsumme ohne Inhalt, `contents(paths)` nur, was abgelegt werden muss; Dateien und Bytes eines Stores zählt das Dokument des Stores in derselben Transaktion mit, und jede Datei wird auch über ihren Store gesucht. Der Abgleich schreibt über `MemoryStore` zurück und hält Konflikte in `memory_conflicts`, mit einem Grund (`cause`).

### Mehrere Core-Prozesse (`src/core/cluster.ts`)

Mehrere Core-Prozesse dürfen an einer Datenbank arbeiten. `Cluster` führt das Verzeichnis der lebenden Prozesse (Collection `cores`, ein Herzschlag alle 10 s, nach 45 s ohne einen weg) und Leases mit Besitzer, Herzschlag und Übernahme nach Ablauf (Collection `leases`, 60 s); eine Quelle holt im Takt und beobachtet mit IDLE nur der Prozess, der ihre Lease hält. Alles andere stimmt der Speicher ab, mit eindeutigen Schlüsseln, atomaren Claims und Transaktionen: Grenzen des Pools über alle Prozesse im Claim (`run_slots`), Ausgang und Webhook-Zustellungen atomar genommen, Wächter und Stapel beansprucht, indem ihre Fälligkeit vorrückt, Wirkungen beendeter Läufe einmal erledigt, die Tokens des Löschens in zwei Schritten mit einem gemeinsamen Schlüssel (`confirm_tokens`) und der globale Live-Stream über die begrenzte Collection `live` (`src/server/live-feed.ts`, Nummern aus `counters` unter `live`). Einzelheiten in [RUNTIME.de.md](RUNTIME.de.md#mehrere-core-prozesse), Betrieb in [OPERATIONS.de.md](OPERATIONS.de.md#mehrere-core-prozesse).

## Erweiterungspunkte

- **Neue Trigger-Quellen:** ein Plugin in `src/triggers/` (Interface oben). Der Loop kennt nur `collectAll()` — Webhook, Zeitpläne und Notion sind Zusatz-Plugins, kein Kernumbau.
- **Neue Aktionstypen:** eine kleine Funktion in `src/tools/…` registrieren (Schema + Handler). Der Handler gibt nur ein `ToolResult` zurück (`summary` wird zum Protokolltext, `need_human` zur Eskalation); protokollieren muss er nichts. Ab dann per `tools:` jedem Agenten zuteilbar.
- **MCP:** Die Agent-Ebene ist die Stelle, an der externe MCP-Server hängen (ein Agent bekommt ihre Werkzeuge als `mcp.<server>.<werkzeug>`, seine Trigger verengen sie nur; siehe [CONCEPTS.de.md](CONCEPTS.de.md#externe-mcp-server)). Die Registry hält Tools im selben Schema, das Anthropic Tool Use und MCP verwenden. Ergandos eigener MCP-Server stellt den Befehlskatalog unter `/mcp` bereit ([MCP.de.md](MCP.de.md)); Notion hat ein eigenes Tool-Modul, `notion.*`, auf der REST-API von Notion — Notion-Quelle oder Webhook-Trigger → Agent → `notion.*`-Werkzeug schreibt in Seiten/Datenbanken zurück.
- **Live-Betrieb:** Durchläufe gehen über einen Scheduler (ein Durchlauf zur Zeit) und Läufe über einen Worker-Pool (mehrere zugleich), Läufe sind eine eigene Entität mit Lebenszyklus, und ein Ereignisbus speist die SSE-Streams für Web-UI und CLI; zwei Change Streams (auf `events` und `runs`) tragen in den Bus, was irgendein Prozess geschrieben hat — siehe [RUNTIME.de.md](RUNTIME.de.md).
- **Neue Operationen:** einmal im Befehlskatalog (`src/api/operations.ts`) beschreiben — Name, zod-Schema, Wirkung, Handler. Daraus entstehen REST-Route, MCP-Werkzeug und OpenAPI; `npm run docs:api` schreibt die Tabelle in [API.de.md](API.de.md) neu.
- **Web-UI / Remote-CLI / API / MCP:** Die [API](API.de.md) ist die Datenbasis; die [Web-UI](UI.de.md) (GlassKit-Elements + Hybrids) und die [Remote-CLI](REMOTE-CLI.de.md) bauen darauf, Claude Code und andere Agenten docken über [MCP](MCP.de.md) an.

## Weiterführende Dokumente

- **Konzepte:** [CONCEPTS.de.md](CONCEPTS.de.md) — Agent, Trigger, Skill-Bündel, Quelle, Anbindung, Lauf und die Verengungsregel
- **API:** [API.de.md](API.de.md) — Fastify-Routen, Auth, inject-Tests
- **Laufzeit:** [RUNTIME.de.md](RUNTIME.de.md) — Scheduler, Lauf-Lebenszyklus, Ereignisbus, Change Streams, SSE
- **Remote-CLI:** [REMOTE-CLI.de.md](REMOTE-CLI.de.md) — Login, jede Operation des Katalogs, `--json`, Bestätigungen, Deutsch und Englisch, Menü, Live; die lokale CLI
- **Web-UI:** [UI.de.md](UI.de.md) — Views, GlassKit/Hybrids-Mapping, Build
- **Geheimnisse:** [SECRETS.de.md](SECRETS.de.md) — Verweise, Tresor, Hauptschlüssel, Schlüssel für Skripte in der Sandbox
- **Betrieb:** [OPERATIONS.de.md](OPERATIONS.de.md) — Daemon, Hot-Reload, Live-Test, Troubleshooting
- **MCP:** [MCP.de.md](MCP.de.md) — Ergando als MCP-Server für Claude Code und andere Agenten, das Handbuch als Ressourcen
- **Handbuch:** [handbook/de/getting-started.md](handbook/de/getting-started.md) — die Bedienung Kapitel für Kapitel, auf Deutsch und Englisch; auch über MCP (`handbook.search`)

## Betrieb

Siehe [OPERATIONS.de.md](OPERATIONS.de.md).
