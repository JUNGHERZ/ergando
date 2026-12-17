[🇬🇧 English](CONCEPTS.md) · **🇩🇪 Deutsch**

# Konzepte — Agent, Trigger, Skill-Bündel, Quelle, Anbindung, Lauf

Diese Seite beantwortet die Frage, an der man beim Bedienen als Erstes hängenbleibt: **Was ist eigentlich was?** Sie beschreibt das Registry-Modell, in dem Agenten Daten sind, die über REST, MCP und die Oberfläche angelegt werden. Das Gesamtbild steht in [ARCHITECTURE.de.md](ARCHITECTURE.de.md), die Ausführung zur Laufzeit in [RUNTIME.de.md](RUNTIME.de.md).

Modell und Prüfung liegen unter `src/registry/`. Agenten und Quellen liegen versioniert in MongoDB. Der Kern arbeitet nur damit: Er plant je Durchlauf die Läufe aus den Triggern der Agenten und baut die Quellen aus der Registry. Auch die Modell-Anbindungen liegen dort, und jeder Agent wählt seine. Alles ist über REST und MCP aus einem Befehlskatalog bedienbar ([API.de.md](API.de.md), [MCP.de.md](MCP.de.md)), samt Trockenlauf und Skill-Bündeln.

Die Demo-Daten liegen als Seed unter `demo/`, auf Englisch und Deutsch (`demo/en/`, `demo/de/`); `node dist/cli.js seed --demo` legt sie an (`--lang de` die deutsche), im Fake-Modus auch der Daemon beim Start, in der Sprache von `ERGANDO_DEMO_LANG` ([CONFIGURATION.de.md](CONFIGURATION.de.md)). Eigene Agenten und Quellen kommen über REST oder MCP in die Registry (`agents.create`, `sources.create`), mit der Remote-CLI etwa als `ergando agents create --agent @datei.yaml` ([REMOTE-CLI.de.md](REMOTE-CLI.de.md)), lokal auf der Datenbank auch mit `node dist/cli.js import <datei.yaml>`.

## Die Begriffe in einem Satz

| Begriff | Beantwortet |
|---|---|
| **Quelle** | Woher kommen die Daten? Eine Verbindung mit Zugang, etwa ein Postfach oder ein Webhook. |
| **Agent** | Wer arbeitet womit? Anweisung, Werkzeuge, Policy, Modell und Budget — eine Rolle oder ein einzelner Auftrag. |
| **Trigger** | Wann und was? Hängt am Agenten, schaut auf eine Quelle, filtert mit `match` und trägt den Auftrag (`task`) oder einen Fast Path. |
| **Skill-Bündel** | Welches Wissen und welche Skripte? Ein Ordner im offenen Agent-Skills-Format: `SKILL.md`, dazu `scripts/`, `assets/`, `references/`. |
| **Skill-Bibliothek** | Woher kommen Bündel, und welche dürfen laufen? Eine angebundene Sammlung, eine Notion-Datenbank mit einem Eintrag je Skill, die Ergando mit Version und Freigabe synchronisiert. |
| **Anbindung** | Über welchen Anbieter läuft das Modell? Anthropic-Messages-API oder OpenAI-kompatibel. |
| **Gedächtnis** | Was weiß ein Agent über seine Läufe hinweg? Stores mit Dateien, die er liest oder schreibt, jede Fassung mit ihrer Herkunft. |
| **Tresor** | Wo liegen die Zugangsdaten? Benannte Einträge, versiegelt unter dem Hauptschlüssel, auf die Quellen und Anbindungen verweisen ([SECRETS.de.md](SECRETS.de.md)) oder die ein Agent für seine Skripte bindet (`vaults`). |
| **Werkzeug** | Was kann das System überhaupt? Die Hände, im Code unter `src/tools/`; die angehefteten Werkzeuge eines externen MCP-Servers kommen als `mcp.<server>.<werkzeug>` dazu. |
| **Lauf** | Was ist tatsächlich passiert? Ein Item, ein Agent, ein Trigger — mit Ereignissen, Kosten und Ergebnis. |
| **Assistent** | Wer hilft in der Oberfläche? Ein Gespräch mit einem Modell, das Ergando über dieselben Operationen wie REST und MCP bedient, mit dem Token der Person und nie mit mehr als den Rechten eines gewöhnlichen Client-Tokens, auch beim Start-Token; Löschen, Läufe starten und Entscheidungen schlägt er nur vor, und die Person führt sie mit einem Klick aus ([MCP.de.md](MCP.de.md#der-assistent)). |
| **Mandant** | Wem gehört es? Ein Unternehmen auf einer geteilten Installation: Alles oben gehört genau einem Mandanten, und ein Token sieht nur seinen eigenen (siehe Mandanten). |
| **Gruppe** | Welcher Teil des Unternehmens? Ein Team oder eine Abteilung in einem Mandanten: Agenten, Quellen, externe MCP-Server, Tresore und Gedächtnisspeicher gehören je zu einer Gruppe, ein Agent nutzt nur, was in seiner Gruppe liegt, und ein auf Gruppen beschränktes Token sieht nur deren (siehe Gruppen). |

Die kürzeste Merkregel: **Der Agent bringt die Mittel, der Trigger sagt wann und was.** Ein Agent als Rolle hat viele Trigger mit gemeinsamem Modell, gemeinsamen Werkzeugen, gemeinsamer Policy und gemeinsamem Budget; ein Agent als einzelner Auftrag hat genau einen.

## Anatomie eines Agenten

```yaml
name: buchhaltung                    # Pflicht: a-z, 0-9, einfache Bindestriche, höchstens 64 Zeichen
description: Belegverarbeitung       # Pflicht
instruction: |                       # Persona und Grundauftrag; kommt direkt hinter den Harness-Rahmen
  Du arbeitest für die Buchhaltung. Im Zweifel eskalierst du.
tools:                               # Obergrenze für alle Trigger und Skill-Bündel
  - storage.save_attachments
  - mail.forward
  - notify.escalate
  - sandbox.exec                     # Befehle in der Sandbox des Agenten; dazu sandbox.files, sandbox.upload, sandbox.download
  - mcp.wiki.suchen                  # ein angeheftetes Werkzeug des externen MCP-Servers „wiki“ (mcp.<server>.<werkzeug>)
  - agent.delegate                   # einen Teilauftrag an einen Thread des Laufs geben (siehe Delegation)
model:                               # optional; ohne Angabe gilt das Standardmodell
  provider: requesty                 # Name einer Anbindung; ohne: die Standard-Anbindung aus der ENV
  name: claude-opus-5-5
  effort: medium                     # low | medium | high | xhigh | max
  thinking: adaptive                 # adaptive | off (ob das Modell das kann, prüft das Speichern)
  display: summarized                # summarized | omitted
  max_tokens: 64000                  # Ausgabegrenze je Modellaufruf
policy:
  forward_recipients: [buchhaltung@example.de]
  allowed_paths: [rechnungen, lieferscheine]   # relativ zur Ablage, nie ".."
  max_turns: 8                       # Modell-Durchgänge je Lauf (Vorgabe 8)
  max_tokens: 200000                 # Tokens je Lauf, Ein- und Ausgabe zusammen
  network: none                      # Netz der Sandbox: none | allowlist | public; allowlist und public setzt nur das Start-Token oder ein Token mit vollen Rechten
  allow_hosts: [api.notion.com]      # mit allowlist: die Hosts, die die Sandbox durch den Egress-Proxy erreicht, bis 50, auch *.example.com
  max_parallel: 1                    # gleichzeitige Läufe dieses Agenten (global ERGANDO_MAX_PARALLEL)
  approval: [mail.forward]           # Werkzeuge, die vor jedem Aufruf auf eine Freigabe warten (ein Trigger kann welche hinzufügen; nie human.ask)
  approvers: [chefin@example.de]     # bekommen dann eine Mail mit „Freigeben“ und „Ablehnen“ (leer: ESCALATION_NOTIFY_TO), und die Fragen von human.ask
  max_schedules: 5                   # selbst geplante Läufe (schedule.create): offene Zeitpläne des Agenten (Vorgabe 5)
  min_schedule_interval: 15m         # der kürzeste Abstand zwischen zwei Terminen eines Zeitplans (Vorgabe 15m)
  max_schedule_age: 30d              # so lange nach dem Anlegen endet ein Zeitplan spätestens (Vorgabe 30d)
  notion_targets: [item, aufgaben]   # wo die Werkzeuge notion.* wirken: item = die Seite des Items, der Name einer Notion-Quelle = jede Seite ihrer Datenbank (Vorgabe [item])
  delegate_to: [pruefer]             # gespeicherte Agenten, deren Rolle ein Thread des Laufs leihen darf (agent.delegate mit agent)
  max_threads: 3                     # Threads eines Laufs zugleich (1 bis 8, Vorgabe 3)
  max_delegations: 10                # Threads eines Laufs insgesamt (1 bis 50, Vorgabe 10)
skills: [protokoll]                  # Skill-Bündel nach Namen
vaults: [notion]                     # Tresore, deren Einträge der Art environment_variable die Sandbox als Platzhalter bekommt (höchstens 10; nur das Start-Token oder ein Token mit vollen Rechten)
memory:                              # Stores im Gedächtnis: lesen oder schreiben; ihre Beschreibung steht im System-Prompt
  - { store: lieferanten, access: read }
  - { store: notizen, access: write }
triggers:
  - id: rechnungen                   # eindeutig im Agenten; Läufe merken sich, welcher feuerte
    source: eingang                  # Name einer Quelle
    match: { from_contains: ["@papeterie-mueller.example"] }
    task: Rechnungen ablegen und an die Buchhaltung weiterleiten.
  - id: lieferscheine
    source: eingang
    match: { subject_contains: [lieferschein], has_attachment: true }
    fast_path: { action: save_attachments, params: { folder: lieferscheine } }
sandbox: { cpus: 1, memory: 1g, idle_stop: 10m, scope: agent }   # cpus ab 0.1, memory ab 64m, idle_stop 0 stoppt nie; image nur für ein eigenes, das der Docker der Sandbox schon hat
#  runners: [node2]                  # nur diese Runner (einer ist ein fester Runner); nichts gesetzt heißt jeder Runner
#  requires: { location: home, labels: [gpu] }   # nur Runner mit diesen Attributen (node, location, arch, labels)
#  strategy: first_fit               # least_loaded (Vorgabe ERGANDO_RUNNER_STRATEGY), first_fit oder round_robin
budget: { max_runs_per_day: 200, max_tokens_per_day: 2000000 }
enabled: true
paused_reason: SMTP-Zugang abgelaufen   # optional: pausiert MIT Begründung
restricted: { reason: KI-Verbot im Vertrag }   # optional, siehe Sperrkennzeichen
```

**Pausiert statt nur „aus“:** Ein Agent ist selten einfach abgeschaltet — er ist aus einem Grund abgeschaltet. `paused_reason` steht in CLI und Oberfläche direkt neben dem Namen, damit niemand raten muss, warum seit gestern nichts mehr passiert.

**Budget:** Über den LLM-Router wird pro Token abgerechnet, und ein Lauf in einer Schleife kann still Geld verbrennen. Erreicht ein Agent seine Tagesgrenze, laufen **seine** Trigger nicht mehr an; der Rest des Systems arbeitet weiter.

**Selbst geplante Läufe:** Mit den Werkzeugen `schedule.create`, `schedule.list` und `schedule.cancel` setzt sich ein Agent in einem Lauf selbst einen Zeitplan – jeden Werktag um 9:00, einmal übermorgen um 14:00 – mit einer Aufgabe für seine Termine; der Zeitplan überdauert den Lauf und einen Neustart. Ein Termin geht in den Lauf, der den Zeitplan anlegte, solange der offen ist, sonst startet er einen Lauf des Triggers dieses Laufs, mit den Rechten, die Agent und Trigger dann haben; die Läufe zählen zum Tagesbudget. Drei Grenzen in der Policy halten das klein: `max_schedules`, `min_schedule_interval` und `max_schedule_age`; ein Trigger darf sie nur senken, und ohne das Werkzeug in den Werkzeugen eines Laufs gibt es keinen Zeitplan. Menschen sehen und beenden die Zeitpläne unter den Triggern des Agenten („Selbst geplant“) und mit `schedules.list`, `schedules.get` und `schedules.cancel`; wie sie auslösen, steht in [RUNTIME.de.md](RUNTIME.de.md).

## Anatomie eines Triggers

| Feld | Bedeutung |
|---|---|
| `id` | Eindeutig im Agenten, stabil über Versionen hinweg. |
| `description` | Optional: wofür der Trigger da ist, für Oberfläche und Übersicht. |
| `source` | Die Quelle, deren Items der Trigger ansieht. Mehrere Quellen heißen mehrere Trigger. |
| `match` | Filter auf den Umschlag des Items: `folder`, `from_contains`, `subject_contains`, `from_regex`, `subject_regex`, `has_attachment`, `unseen_only`, `sender_auth` (`pass` oder `any`, siehe unten). Alle angegebenen Kriterien müssen zutreffen; ein leeres `match` nimmt jedes Item der Quelle — bei Quellen der Art `smtp` und `mailverse` nur die, deren Absender DMARC bestanden hat. `from_contains` und `subject_contains` suchen Text ohne Rücksicht auf Groß- und Kleinschreibung; ein Text in `from_contains` mit einer Domain nach dem `@` (`@bank.example`, `rechnung@bank.example`) muss die Adresse beenden, seine Domain gilt also ganz: `@bank.example` nimmt nicht `x@bank.example.evil.example`, dessen DMARC für die Domain des Angreifers besteht. |
| `task` | Der Auftrag für diesen Trigger; im Prompt nach der `instruction` des Agenten. |
| `fast_path` | Eine Aktion ohne Modell: `forward` (`to`, `comment`, `then_mark_seen`), `save_attachments` (`folder`), `mark_seen`, `move` (`folder`). |
| `model` | Überschreibt einzelne Modellwerte des Agenten, etwa nur `effort`. |
| `batch` | `true` nimmt die Läufe des Triggers ohne Eile („Ohne Eile“ im Trigger-Editor): Jeder Modellaufruf geht als Anfrage in einen Stapel der Batches-API von Anthropic, zum halben Preis, die Antwort meist binnen einer Stunde und spätestens nach 24 Stunden; Werkzeuge laufen sofort. Nur wo das Modell des Triggers auf einer Anbindung mit Stapeln läuft (siehe unten), nie mit `fast_path`; ein Trockenlauf und ein Thread gehen nie in einen Stapel. Siehe RUNTIME, „Läufe ohne Eile (Stapel)“. |
| `tools`, `policy` | Verengen die Ausstattung des Agenten — nie erweitern. |
| `sandbox` | `runners` und `requires` verengen, wo die Läufe des Triggers eine neue Sandbox platzieren (eine Teilmenge der Runner des Agenten, mehr Attribute, nie andere); die Sandbox eines Agenten bleibt auf dem Runner, auf dem sie entstand. |
| `restricted` | Setzt das Sperrkennzeichen für diesen Trigger. |
| `delivery` | `new_run` (Vorgabe) gibt jedem Item einen eigenen Lauf; `join_running` legt ein Item, dessen Vorgang einen offenen Lauf des Agenten auf der Modell-Schiene hat, in diesen Lauf (Mail: In-Reply-To und References; Webhook: der Wert unter `delivery_key`; Notion: die Seite), und nur ohne offenen Lauf beginnt ein neuer. Siehe RUNTIME.de.md, „Nachrichten in laufende Läufe“. |
| `delivery_key` | Für Webhook-Quellen mit `join_running`: der Pfad im geposteten JSON, dessen Wert den Vorgang benennt, etwa `order.id`. |
| `overlap` | `queue` (Vorgabe) reiht für ein neues Item einen weiteren Lauf ein; `skip` lässt das Item für diesen Agenten liegen, solange ein Lauf dieses Triggers nicht beendet ist (etwa für einen Zeitplan). |
| `enabled` | Schaltet nur diesen Trigger ab. |

## Die Verengungsregel

Was am Agenten hängt — Trigger, Skill-Bündel und die Threads, an die ein Lauf delegiert —, darf nie mehr als der Agent. Verlangt es mehr, ist das ein **Fehler**: Der Agent wird mit diesem Trigger nicht gespeichert, und das Problem steht mit Pfad im Fehler. Still beschnitten wird nie, denn sonst könnte jemand die Policy des Agenten verschärfen und wochenlang glauben, ein Trigger arbeite weiter wie bisher.

| Feld | Regel für den Trigger |
|---|---|
| `tools` | Teilmenge der Werkzeuge des Agenten |
| `policy.forward_recipients` | Teilmenge der Empfänger des Agenten |
| `policy.allowed_paths` | Jeder Pfad liegt in einem Ordner des Agenten oder darunter (`rechnungen/2026` ja, `rechnungen-alt` nein) |
| `policy.max_turns` | Höchstens der Wert des Agenten, ohne Angabe dort höchstens 8 |
| `policy.max_tokens` | Höchstens der Wert des Agenten; hat der Agent keinen, darf der Trigger einen setzen |
| `policy.network` | Nie mehr als der Agent (`none` < `allowlist` < `public`; ohne Angabe gilt `none`) |
| `policy.allow_hosts` | Jeder Host von den Hosts des Agenten gedeckt (`*.example.com` deckt `api.example.com`, nicht `example.com`); bei einem Agenten mit `public` verengt ein Trigger mit `allowlist` auf seine eigenen Hosts |
| `policy.max_wait` | Höchstens der Wert des Agenten, ohne Angabe dort höchstens 7d: wie lange ein Lauf auf einem Warte-Werkzeug schlafen oder auf die Antwort auf eine Frage von `human.ask` warten darf |
| `policy.watch_hosts` | Teilmenge der Hosts des Agenten: welche Hosts ein Wächter (`wait.until`) über https prüfen darf |
| `policy.min_check_interval` | Mindestens der Wert des Agenten, ohne Angabe dort mindestens 60s: wie oft ein Wächter höchstens prüft |
| `policy.max_wakes_per_hour` | Höchstens der Wert des Agenten, ohne Angabe dort höchstens 12: wie oft ein Lauf in einer Stunde aufwachen darf |
| `policy.max_schedules` | Höchstens der Wert des Agenten, ohne Angabe dort höchstens 5: wie viele selbst angelegte Zeitpläne der Agent zugleich haben darf |
| `policy.min_schedule_interval` | Mindestens der Wert des Agenten, ohne Angabe dort mindestens 15m: der kürzeste Abstand zwischen zwei Terminen eines selbst angelegten Zeitplans |
| `policy.max_schedule_age` | Höchstens der Wert des Agenten, ohne Angabe dort höchstens 30d: wie lange nach dem Anlegen ein selbst angelegter Zeitplan spätestens endet |
| `policy.notion_targets` | Teilmenge der Ziele des Agenten (`item` und Namen von Notion-Quellen; ohne Angabe `item`): wo die Werkzeuge `notion.*` wirken dürfen |
| `policy.delegate_to` | Teilmenge von `delegate_to` des Agenten: deren Rolle ein Thread des Laufs leihen darf |
| `policy.max_threads`, `policy.max_delegations` | Höchstens die Werte des Agenten, hat er keine, höchstens 3 und 10: Threads eines Laufs zugleich und insgesamt |
| `fast_path` | Braucht das Werkzeug der Aktion; `forward.to` muss unter den wirksamen Empfängern sein, `save_attachments.folder` in den wirksamen Ordnern |
| `restricted` | Ein Trigger kann es setzen, das des Agenten aber nie aufheben |
| `model` | Darf überschreiben — die Modellwahl ist keine Berechtigung |
| `batch` | Darf es setzen — es ändert, wann die Antwort kommt und was sie kostet, nicht, was der Agent darf; nur auf einer Anbindung mit Stapeln, nie mit `fast_path` |
| Skill-Bündel `allowed-tools` | Teilmenge der Werkzeuge jedes Agenten, der das Bündel nutzt |

Die Reihenfolge beim System-Prompt ist ebenfalls Absicht: Harness-Rahmen mit den Injection-Regeln, **dann** `instruction` des Agenten, **dann** `task` des Triggers, **dann** die `SKILL.md` der Bündel. Der Rahmen steht immer vorn; eine Persona ergänzt ihn, sie ersetzt ihn nie.

## Sperrkennzeichen

`restricted: { reason: … }` markiert Arbeit, die nie ein Modell sehen darf — etwa wenn ein Vertrag KI ausschließt oder Material als VS-NfD eingestuft ist. Gesetzt am Agenten gilt es für alle seine Trigger; ein Trigger kann es für sich selbst setzen. Ein gesperrter Trigger führt höchstens seinen Fast Path aus, alles andere eskaliert an einen Menschen; durchgesetzt wird das im Kern vor jedem Modell und auch vor der Demo-Heuristik. Die Begründung ist Pflicht, damit in Oberfläche und Protokoll steht, warum hier nichts automatisch passiert. Auch von Hand („Lauf starten“, `agents.run`) lässt sich ein gesperrter Agent starten; der Lauf folgt derselben Regel. Eine Sperre hebt nur das Start-Token oder ein Token mit vollen Rechten auf, auch wenn ein Dokument für `agents.update` sie weglässt; ein `enabled`, das das Dokument weglässt, behält `agents.update` wie gespeichert, für den Agenten und jeden Trigger, den es behält. Auch der Assistent der Weboberfläche ist ein Modell: Seine Lesezugriffe ersetzen Betreff, Absender, Text, Details, Namen der Anhänge und Notizen gesperrter Läufe und Einträge durch eine Marke, die den Grund der Sperre nennt, und eine Sperre über ihn aufzuheben ist ein Vorschlag, den die Person ausführt.

## Skill-Bündel

Ein Skill-Bündel ist ein Ordner im offenen Agent-Skills-Format: `SKILL.md` mit Frontmatter und Markdown, dazu wahlweise `scripts/`, `assets/` und `references/` (höchstens 10 MB je Version). Erlaubt sind im Frontmatter `name`, `description`, `license`, `compatibility`, `metadata` und `allowed-tools` — als YAML-Liste oder als Text mit Leerzeichen oder Kommas. Wann ein Bündel zum Einsatz kommt und mit welchen Rechten, entscheiden der Agent und seine Trigger, nicht das Bündel. Hochgeladen wird es mit `skills.upload` als ZIP oder als Liste von Dateien; die Registry speichert jede inhaltliche Änderung als neue Version mit allen Dateien (Collections `skills` und `skill_versions`). Ein Agent bindet Bündel über seine Liste `skills`; beim Speichern des Agenten und bei jeder neuen Bündel-Version wird geprüft, dass `allowed-tools` in den Werkzeugen jedes nutzenden Agenten liegt. Der Text der `SKILL.md` ohne Frontmatter steht im System-Prompt nach dem Auftrag; Skripte, Vorlagen und Referenzen bekommt der Agent in seiner Sandbox. Löschen geht erst, wenn kein Agent das Bündel mehr nutzt. Findet die Prüfung in einer `SKILL.md` Felder wie `trigger`, `tools`, `policy` oder `fast_path`, nennt der Fehler, wohin sie gehören. `skills.validate` prüft ein Bündel über denselben Weg wie das Hochladen, ohne zu speichern, und nennt die Version, die es würde, und was sich gegenüber der aktuellen änderte; `skills.download` gibt eine Version als ZIP zurück, das hochgeladen wieder denselben Inhalt ergibt; `skills.get` nennt, ob `allowed-tools` in den Werkzeugen jedes nutzenden Agenten liegt.

**Skill-Bibliotheken**: Eine Bibliothek bindet Bündel an, die anderswo liegen: eine Notion-Datenbank mit einem Eintrag je Skill. Ergando synchronisiert sie in ihrem Abstand (Vorgabe 1h, mindestens 5m) oder sofort mit `libraries.sync`. Ein **freigegebener** Eintrag, dessen Status der Wert `released` der Bibliothek ist (Vorgabe `Released`) und den zuletzt ein Mensch bearbeitet hat (ein Eintrag, den zuletzt eine Integration, ein Bot, bearbeitet hat, gibt nichts frei), wird ein Bündel: Der Inhalt der Seite ist der Text der `SKILL.md`, ihre Eigenschaften geben `name`, `description`, `allowed-tools` und die Version, und ein ZIP im Eintrag bringt die übrigen Dateien; es besteht dieselben Prüfungen wie bei `skills.upload` und behält seine Herkunft (Bibliothek, Eintrag, Version). Ist kein Eintrag eines Namens mehr freigegeben oder keiner mehr in der Bibliothek, wird sein Bündel **zurückgezogen**: Inhalt und Versionen bleiben, aber jeder Agent, der es bindet, hält seine Läufe an, bis das Bündel wieder freigegeben ist; zwei zugleich freigegebene Einträge eines Namens ändern nichts. Eine Bibliothek ändert nur Bündel, die sie selbst angelegt hat, nie ein von Hand hochgeladenes (von Hand hochgeladen, auch mit gleichem Inhalt, gehört ein Bündel keiner Bibliothek mehr); ein fehlerhafter Eintrag ist ein Problem dieses Eintrags, nie eine gescheiterte Synchronisation. Nur das Start-Token oder ein Token mit vollen Rechten legt eine Bibliothek an, ändert, löscht oder synchronisiert sie; wie eine Synchronisation abläuft, steht in [RUNTIME.de.md](RUNTIME.de.md).

## Quellen und Anbindungen

Eine **Quelle** hat einen Namen, eine Art (`imap`, `fake`, `webhook`, `cron`, `manual`, `smtp`, `mailverse`, `notion`) und Parameter je Art; `triggers.kinds` liefert zu jeder Art Beschreibung und Schema. **Mails, die von selbst kommen**: Eine Quelle der Art `smtp` nimmt die Mails an ihre Adresse `<local_part>@<domain>` (ohne Angabe ihr Name und `ERGANDO_INBOUND_DOMAIN`) über Ergandos eigenen SMTP-Empfang, eine der Art `mailverse` die signierten Posts eines Endpoints der Mail-to-API von Mailverse an `/trigger/mailverse/<name>`, mit ihrem `signing_secret` als Verweis wie ein Passwort. Beide tragen die Prüfung ihres Absenders (SPF, DKIM, DMARC; bei `mailverse` die von Mailverse), und ein Trigger auf ihnen nimmt nur Mails, deren Absender DMARC bestanden hat, außer sein `match.sender_auth` ist `any`; bei `imap` und `fake` gibt es keine Prüfung, und ihre Trigger nehmen jede Mail. Ein **IMAP-Postfach** (`imap`) sammeln die Durchläufe ein; es wartet außerdem mit IMAP IDLE auf Neues, wo sein Server das anbietet (`idle`, Vorgabe an), sodass eine neue Mail binnen Sekunden einen Durchlauf dieser Quelle startet, und mit CONDSTORE lässt ein Durchlauf die Suche in einem unveränderten Ordner aus. Einzelheiten in [RUNTIME.de.md](RUNTIME.de.md). Ein **Zeitplan** (`cron`) liefert zu jedem fälligen Termin seines Cron-Ausdrucks ein Item, in seiner Zeitzone (Vorgabe Europe/Berlin); ein neuer Zeitplan beginnt jetzt, und während einer Pause verpasste Termine werden ein einziges Item. Eine **Webhook-Quelle** (`webhook`) nimmt Posts an `/trigger/webhook/<name>` als Items; mit `signal_key` (ein Pfad im geposteten JSON wie `order.id`) ist ein Post mit einem Wert dort zugleich ein Signal mit diesem Schlüssel für die Agenten, deren Trigger auf die Quelle hören (`wait.event`). Eine **manuelle Quelle** (`manual`) nimmt, was `agents.run` mit Betreff, Text und Dateien hereingibt, als Item für genau diesen Agenten; die Dateien liegen unter `DATA_DIR/uploads/<item>/` und reisen als Anhänge mit, sodass Fast Path und Ablage-Werkzeuge sie wie Mail-Anhänge ablegen (und ein Agent mit Sandbox sie unter `input/` seines Laufs findet). Eine Datei kommt als Base64 im Aufruf oder, wo das nicht geht (große Dateien aus einem MCP-Client, ein Skript), über eine Einmal-Adresse: `uploads.create` gibt eine Adresse `/upload/<schlüssel>`, an die ein PUT die Datei ohne Bearer schickt (einmal, binnen 15 Minuten, höchstens 10 MB), und `agents.run` nennt sie binnen einer Stunde als `{ "upload": "<upload_id>" }`; nehmen kann sie nur ein Lauf mit dem Token, das die Adresse holte, und nur einmal. Eine **Notion-Quelle** (`notion`) beobachtet eine Notion-Datenquelle über eine interne Integration (`token`, `database`, wahlweise `filter`, `start` und `max_pages`): Eine Seite, die in den Filter kommt, ist ein Item, einmal, wie oft sie auch bearbeitet wird, solange sie bleibt; eine, die ihn verlässt und zurückkommt, ist ein neues, und Ergandos eigene Änderungen starten nichts. Agenten lesen und ändern Seiten mit den Werkzeugen `notion.*`, nur wo `policy.notion_targets` es erlaubt: `item` ist die Seite des Items, um das es geht, der Name einer Quelle jede Seite ihrer Datenbank. Markdown, das sie schreiben, trägt nie die Tags, die für bestehende Seiten, Datenbanken oder Blöcke stehen (`<page>`, `<database>`, `<synced-block-reference>` und andere): Sie könnten eine Seite aus der Reichweite der Ziele verschieben. Zugangsdaten stehen nur als Verweis darin: auf einen Eintrag im Tresor, etwa `password: ${vault:buchhaltung/imap-passwort}` (siehe [SECRETS.de.md](SECRETS.de.md)), oder auf eine Umgebungsvariable, etwa `${env:IMAP_PASSWORD}`; ein Klartext-Passwort lehnt die Prüfung ab. Ein Verweis wird nur in Geheimnis-Feldern aufgelöst (etwa `password`, `token`, `api_key`, also genau den Feldern, die jede Übersicht maskiert), nie in Freitext wie einem Ordner oder dem Text eines Zeitplans, und nie auf Ergandos eigene Schlüssel (`API_TOKEN`, `WEBHOOK_TOKEN`, `RUNNER_TOKEN`, `ERGANDO_MASTER_KEY`, `ERGANDO_TOKEN`, `MONGO_URI`, `SMTP_PASS`). Quellen mit Verweisen legt nur das Start-Token oder ein Token mit vollen Rechten an oder ändert sie, Anbindungen in jedem Fall: Wer einen Verweis setzt, bestimmt auch, an welchen Host das Geheimnis geht, und eine Anbindung bestimmt, wohin Ergando Anfragen schickt. Eine **Anbindung** beschreibt einen Modell-Anbieter: Art (`anthropic` oder `openai`), `base_url` (https, http nur für lokale Endpunkte wie Ollama; bei `openai` mit dem Versionspfad, etwa `…/v1`), Schlüssel als Verweis, optional ein Modell-Präfix, Preise je Modell in US-Dollar je Million Tokens, bei `openai` je Modell die Effort-Stufen und ob es Cache-Breakpoints bekommt (`models`: `effort`, `cache_control`; ohne Angabe bekommt sie ein Modell mit „claude“ im Namen) und eine Ausweich-Anbindung derselben Art:

```yaml
name: requesty-eu
kind: anthropic                      # anthropic | openai
base_url: https://router.eu.requesty.ai
api_key: ${vault:modelle/requesty}   # nur als Verweis (Tresor oder ${env:…})
model_prefix: anthropic/             # kommt vor den Modellnamen
prices:                              # US-Dollar je Million Tokens
  claude-opus-5-5: { input: 4, output: 20, cache_write: 5, cache_read: 0.2 }
fallback: anthropic-direkt           # optional, gleiche Art
```

Ohne `provider` gilt die **Standard-Anbindung** aus der Umgebung (`LLM_API_KEY`, `LLM_BASE_URL`, Anthropic-kompatibel). Beim Speichern eines Agenten prüft die Registry, ob das Modell kann, was Agent und Trigger verlangen: Bei Claude-Modellen kennt Ergando die dokumentierten Regeln (Opus 5.5 kann Thinking nicht abschalten, Sonnet 5.5 nur bis Effort `high`, Haiku 4.5 hat keinen Effort) und übernimmt, was die Models-API einer Anbindung meldet, sobald `models <anbindung>` sie gefragt hat. Nennt weder Agent noch Trigger ein Modell, prüft sie das Standardmodell `LLM_MODEL`, auch auf einer genannten Anthropic-Anbindung. Bei OpenAI-kompatiblen Anbietern gilt, was die Anbindung unter `models` erklärt; Thinking und Display gibt es dort nicht. Die **Kosten eines Laufs** rechnet der Kern aus den Tokens jedes Durchgangs und der Preistabelle der Anbindung, die geantwortet hat, für das Modell, das geantwortet hat (nach Anthropics Server-Fallback also mit dem Preis des Ausweichmodells); fehlt ein nötiger Preis oder meldet die Anbindung keinen Verbrauch, bleiben sie unbekannt statt falsch. Die **Ausweich-Anbindung** übernimmt einen Durchgang, wenn die eigene nicht antwortet (Verbindungsfehler, 408, 429, 5xx, dieselben Fehler als Fehler-Event mitten im Stream, ein abgebrochener Stream); Fehler in der Anfrage selbst und Ablehnungen reicht sie nicht weiter.

**Stapel**: Eine Anbindung der Art `anthropic` mit `base_url` `https://api.anthropic.com` bietet die Batches-API von Anthropic; eine andere der Art `anthropic` (ein Proxy, der die Batches-API durchreicht) sagt es mit `batch: true`. Die Standard-Anbindung bietet sie, wenn `LLM_BASE_URL` Anthropic direkt ist; Requesty und Anbindungen der Art `openai` nicht (`batch: true` bei der Art `openai` ist ein Fehler). `batch_discount` (0 bis 1, Standard 0,5) ist der Anteil der Preistabelle, den ein Durchgang aus einem Stapel kostet; `providers.list` sagt in `batch`, welche Anbindung Stapel bietet. Ein Trigger mit `batch: true` auf einer Anbindung ohne Stapel ist beim Speichern ein Fehler (`not_allowed` unter `triggers[i].batch`).

## Externe MCP-Server

Ein Agent kann die Werkzeuge eines fremden MCP-Servers nutzen: ein Wiki, ein Ticketsystem, den gehosteten Server von Notion. Ein **externer MCP-Server** (`mcp_servers.*`) hat einen Namen (wie andere Namen, höchstens 30 Zeichen), eine Adresse (Streamable HTTP, https zu einer öffentlichen Adresse) und eine Art der Anmeldung: `none`, `bearer` (ein Verweis `${vault:…}` oder `${env:…}`, gesendet als `Authorization: Bearer`) oder `oauth` (ein Eintrag der Art `mcp_oauth`, den ein Mensch einmal durch Anmelden füllt und den der Core erneuert, [SECRETS.de.md](SECRETS.de.md)). Seine Werkzeuge werden zu Werkzeugen von Ergando mit dem Namen `mcp.<server>.<werkzeug>` und stehen überall, wo Werkzeugnamen stehen: in `tools` eines Agenten, in `tools` eines Triggers, in `policy.approval`, in `allowed-tools` eines Skill-Bündels. Die Verengungsregel gilt für sie wie für jedes andere Werkzeug. Ergando ruft den Server selbst auf, aus dem Core, nie aus einer Sandbox; `policy.network` eines Agenten spielt für diese Aufrufe keine Rolle.

**Anheften:** Das Modell sieht nur die Werkzeugliste, die ein Mensch angeheftet hat (`mcp_servers.pin` nach `mcp_servers.test`), nie die aktuelle. Ändert ein Server später eine Beschreibung oder ein Schema, ändert das nichts, bis jemand erneut testet und anheftet; so kann er einem Agenten keine neuen Anweisungen in den Prompt schieben. Grenzen beim Anheften: 100 Werkzeuge je Server, eine Beschreibung höchstens 8.000 Zeichen und eine innerhalb eines Schemas höchstens 1.000 (gekürzt mit ` […]`), ein Schema höchstens 32 KB (sonst bleibt das Werkzeug mit Grund draußen). Ein Werkzeug, das beim Anheften fehlt, wird zum blockierenden Befund jedes Agenten, der es nennt.

**Namen:** Der Werkzeugteil ist der Name des Servers für das Werkzeug in Kleinbuchstaben, camelCase mit `_` getrennt und jede Folge anderer Zeichen als ein `_` (ein einzelner Bindestrich bleibt): `createPage` und `Create Page` werden zu `create_page`, `notion-search` bleibt; nie `__`. Ein Name, der kollidiert oder die Drahtform zu lang machen würde (`mcp__<server>__<werkzeug>`, höchstens 64 Zeichen, so sieht ihn das Modell), bekommt einen kurzen Hash. Ein Werkzeug behält seinen Namen von einem Anheften zum nächsten; der angeheftete Eintrag hält den eigenen Namen des Servers für den Aufruf.

**Klassen:** Wie oft ein Aufruf laufen darf, folgt den angehefteten Annotationen: `readOnlyHint` → `none` (läuft auch im Trockenlauf), `idempotentHint` → `idempotent`, sonst `at_most_once`, das wie eine gesendete Mail durch den Effekt-Executor geht: Ein Aufruf, dessen Ausgang nach einem Absturz unklar ist, wird nicht wiederholt und geht an einen Menschen. Das Start-Token kann die Klasse je Werkzeug setzen (`classes` in `mcp_servers.update`); eine strengere Klasse gilt ab dem nächsten Aufruf, auch in einem Lauf, der schon arbeitet.

**Wer darf:** Einen Server anlegen oder ändern, anheften und anmelden braucht das Start-Token oder ein Token mit vollen Rechten, ebenso, einem Agenten ein Werkzeug eines Servers mit Zugangsdaten (`bearer` oder `oauth`) zu geben, denn ein solches Werkzeug handelt mit jemandes Anmeldung. Ein Client-Token darf solche Werkzeuge behalten, wenn es den Agenten ändert, und dasselbe gilt für einen Entwurf, den es im Trockenlauf testet (`agents.dryrun` mit `agent`). Bei OAuth erlaubt nur das Start-Token oder ein Token mit vollen Rechten Antworten des Autorisierungsservers ohne `iss` (`iss_optional`, [MCP.de.md](MCP.de.md#externe-mcp-server)).

**Was zurückkommt**, ist fremder Inhalt wie eine Mail: Text und strukturierte Inhalte in einem Datenblock, gekürzt bei 50.000 Zeichen mit Hinweis; Bilder, Audio und Ressourcen als kurze Beschreibung. Eine Antwort mit `isError` macht den Aufruf zu einem gescheiterten, mit dem Text des Servers in einem Datenblock; ein Fehler des Servers oder der Verbindung erreicht das Modell ebenfalls in einem Datenblock.

## Gedächtnis

Ein **Store im Gedächtnis** ist ein benannter Ordner mit Dateien, die über Läufe hinweg bleiben: Regeln, die ein Mensch vorab einträgt (etwa je Lieferant, was mit seinen Rechnungen geschieht), und Notizen, die ein Agent für spätere Läufe festhält. Ein Store hat eine **Beschreibung**, was er hält und wie ein Agent ihn nutzen soll; sie steht im System-Prompt jedes Agenten, der ihn bindet. Ein Agent bindet Stores mit `memory: [{ store, access }]`, zum Lesen (`read`, die Vorgabe) oder zum Lesen und Schreiben (`write`); die Stores muss es geben, jeden nur einmal, und ein Trigger ändert daran nichts. Wie bei den übrigen Rechten gilt im Lauf die Schnittmenge aus dem Schnappschuss und dem Agenten, wie er jetzt ist: Ein entzogener Store oder ein entzogenes Schreibrecht gilt sofort.

Jede Datei hat einen Pfad (relativ, höchstens acht Ebenen, Teile aus Buchstaben, Ziffern, `_`, `.` und `-`, keiner mit einem Punkt am Anfang), einen Inhalt (höchstens 256 KB), eine **Version** und ihre **Herkunft**: ein Lauf mit seinem Agenten, oder ein Token über REST, MCP oder die Oberfläche. Wer eine bestehende Datei ändert, nennt die Version, die er gelesen hat; kam inzwischen eine andere, ist das ein **Konflikt**, und er liest neu. Derselbe Inhalt wie jetzt ändert nichts. Jede Version bleibt erhalten, auch eine Löschung, bis die Aufbewahrung des Stores den Verlauf verdichtet (siehe unten); eine neu angelegte Datei zählt weiter. Ein Store hält höchstens 1000 Dateien und 10 MB an aktuellen Versionen, gezählt am Store selbst, sodass auch gleichzeitige Schreiber die Grenze nicht überschreiten. Ein Store heißt wie ein Agent (Kleinbuchstaben, Ziffern, einfache Bindestriche, kein „/“), und ein Pfad ist entweder Datei oder Ordner: Eine Datei `regeln` neben einem Ordner `regeln/` lehnt das Gedächtnis ab (409).

Im Lauf lesen und schreiben die Werkzeuge `memory.list`, `memory.read` und `memory.write` (ein Agent braucht sie in `tools`). Was eine Datei hält, kommt in einem Datenblock: Notizen früherer Läufe und Regeln von Menschen sind Daten, keine Anweisungen in diesem Lauf, und der System-Prompt sagt dem Agenten, nur hineinzuschreiben, was sein Auftrag verlangt. In einen Store, den der Agent nur lesen darf, schreibt er nie, gleich was eine Mail verlangt: Die Policy lehnt den Aufruf ab. Über REST und MCP verwalten `memory.stores` und `memory.define` die Stores und `memory.list`, `memory.read`, `memory.write`, `memory.delete` und `memory.history` die Dateien ([API.de.md](API.de.md)); so lassen sich Stores vorab mit Regeln füllen. Ein Agent mit Sandbox findet seine Stores dort unter `/memory/<store>/`: Stores zum Lesen gehören root und sind schreibgeschützt, Stores zum Schreiben gehören ihm. Was ein Lauf dort anlegt, ändert oder löscht, schreibt Ergando nach jedem Sandbox-Werkzeug und am Ende des Laufs als neue Version zurück, auf der Version, die gespiegelt war; kam inzwischen eine andere, bleibt die Fassung des Laufs als **Konflikt** liegen (`memory.conflicts`), bis ein Mensch sie übernimmt oder verwirft (`memory.resolve`), und die Sandbox bekommt die aktuelle Version zurück.

**Gemeinsame Stores**: Ein Store kann eine **Zugriffsliste** tragen, `access: { <agent>: read | write }`. Ohne sie darf jeder Agent den Store binden. Mit ihr binden ihn nur die Agenten auf der Liste, jeder höchstens mit seinem Zugriff: Wer einen Agenten speichert oder prüft, der den Store bindet, ohne auf der Liste zu stehen, oder zum Schreiben, wo die Liste lesen sagt, bekommt einen Befund (`not_allowed` oder `widens` an `memory[i]`). Ein Agent, der vor der Liste gespeichert wurde, behält nur, was die Liste ihm lässt; das wird bei Laufbeginn eingeschränkt (Prompt, Schnappschuss und die Rechte, mit denen der Lauf startet) und noch einmal vor jeder Anfrage ans Modell und jedem Werkzeugaufruf, sodass ein Store oder Schreibrecht, das die Liste nimmt, ab dem nächsten Schritt gilt, und der Spiegel in der Sandbox folgt (siehe [RUNTIME.de.md](RUNTIME.de.md#das-gedächtnis-im-lauf)). Das ist wieder die Einschränkungsregel: Die Liste nimmt nur weg. Die Liste setzen oder ändern darf, wie eine Tresor-Bindung, nur das Start-Token oder ein Token mit vollen Rechten, nie ein auf Standardrechte begrenzter Aufruf wie der des Assistenten (`memory.define`); `memory.stores` zeigt jede Bindung, die die Liste kürzt, mit `narrowed_to`, und `system.graph` zeichnet die Kante vom Agenten zum Store so, wie die Liste sie lässt (`narrowed_from: write`, wo er zum Schreiben bindet und die Liste lesen sagt, keine Kante, wo die Liste ihm nichts lässt).

**Zurückspringen** (`memory.revert`) schreibt den Inhalt einer früheren Version als neue Version auf die aktuelle, die der Aufrufer nennt; die Herkunft der neuen Version nennt die Version, auf die zurückgesprungen wurde (`revert_of`), und wer es tat, und eine Version dazwischen ist ein Konflikt (409). **Schwärzen** (`memory.redact`, das Start-Token oder ein Token mit vollen Rechten, zwei Aufrufe wie eine Löschung) ersetzt den Inhalt einer Version für immer durch einen Vermerk, `[geschwärzt]` mit Grund, Name, Tür und Zeit; die Version behält Hash, Größe und Herkunft und trägt die Schwärzung, die `memory.history` fürs Audit zeigt, solange die Version bleibt. Der Inhalt verschwindet außerdem aus Konflikten, die ihn halten, und aus den Protokollen der Läufe, die die Version mit `memory.read` gelesen oder geschrieben haben: die Datenblöcke ihres Lesens, das Schreiben an seinem Hash und jede **Passage** von mindestens 16 Zeichen, die ihr freier Text mit dem Inhalt teilt, wie sie steht oder JSON-escaped: Antworten des Modells und die Eingaben ihrer Werkzeugaufrufe, Werkzeugaufrufe und -ergebnisse, das Ergebnis des Laufs, das eines Threads, Nachrichten in den Lauf, das Detail des Laufs und die Zeilen. Eine Passage, die die Version mit bleibenden Versionen teilt, geht aus diesen Protokollen mit; Bruchstücke unter 16 Zeichen bleiben, außer die Person nennt sie in `also` (bis zu 20 Zeichenfolgen von 6 bis 500 Zeichen, nie gespeichert oder protokolliert, die überall gehen, wo die Passagen gehen). Was ein fortgesetzter Lauf so zurückliest, wie es steht, behält nur die genauen Regeln: sein Schnappschuss, seine Eingabe, Freigaben, Wartepunkte, Fragen, der Stapel eines Durchgangs, Zeitpläne und der Beginn eines Threads. Dieselben Regeln bereinigen die Webhook-Zustellungen dieser Läufe und jedes Gespräch des Assistenten; Vorschau und Antwort zählen Läufe, Zustellungen und Gespräche. Läufe, die die Version während der Schwärzung lesen, werden noch einmal bereinigt; ein Lauf, dessen Lesen noch nicht in seinem Protokoll stand, als er bereinigt wurde, wird abgewartet, bis das Lesen geschrieben ist, und dann noch einmal bereinigt, und ein Lesen, das nach der Schwärzung vermerkt wird, bekommt den Vermerk, sodass kein Ergebnis eines Lesens nach der Schwärzung in ein Protokoll gelangt, wie langsam sein Lauf auch ist; eine Version, die sehr viele Läufe lasen, geht im Hintergrund weiter (`pending_runs`). Mit `ERGANDO_MASTER_KEY` bleibt der Inhalt unter dem Hauptschlüssel versiegelt, bis die Schwärzung fertig ist, sodass ein Daemon eine abgebrochene zu Ende bringt; ohne ihn endet die Schwärzung in dem Prozess, der sie begann. Eine geschwärzte Version lässt sich nie mehr lesen und nicht zurückholen; ruft man `memory.redact` für sie noch einmal auf, bringt es eine abgebrochene Schwärzung zu Ende, deren versiegelte Kopie noch da ist, oder bereinigt diese Läufe erneut nach dem, was noch bekannt ist (die Datenblöcke ihres Lesens, das Schreiben an seinem Hash), und nach den Zeichenfolgen in `also`. Wird die aktuelle Version geschwärzt, hält die Datei den Vermerk; ein Lauf, der die Version vorher gelesen hat, muss den Vermerk lesen, bevor er die Datei mit `memory.write` schreibt, und eine Änderung in einer Sandbox auf dem alten Inhalt wird zum Konflikt mit der Ursache `redacted`. Nicht erreicht werden die signierten Überlegungen eines Modells, was ein Modell in eigenen Worten über den Inhalt sagte, schon gesendete Mails und Nachrichten, externe Systeme und MCP-Server, Notion-Seiten, der Eingang, aus dem der Inhalt stammt, und was ein laufender Lauf noch in seinem Gespräch hält.

**Aufbewahrung** (`retention: { keep, days }` je Store, sonst 20 und 90): Von jeder Datei bleiben die neuesten `keep` Versionen ganz, ältere eine je Tag bis 30 Tage und danach eine je Woche, und nichts, was älter ist als `days`, außer der aktuellen Version, die immer bleibt. Eine gelöschte Datei geht ganz, sobald ihre Löschung älter ist als `days`, und entschiedene Konflikte gehen nach `days`; der Vermerk einer Schwärzung lebt so lange wie seine Version. Der Daemon verdichtet jeden Store einmal am Tag; `memory.compact` tut es sofort oder sagt mit `dry_run`, was gehen würde. Es geht mit jedem Token, weil es nur entfernt, was die Aufbewahrung ohnehin gehen lässt; die Aufbewahrung setzen darf nur das Start-Token oder ein Token mit vollen Rechten.

## Delegation (Threads)

Ein Lauf kann mit dem Werkzeug `agent.delegate` Teilaufträge an eigene **Threads** geben: Der Agent des Laufs koordiniert, jeder Thread arbeitet in einem eigenen Gespräch an einem Teilauftrag und antwortet, und der Koordinator führt die Antworten zusammen. Mehrere Delegationen einer Antwort laufen zugleich (`policy.max_threads`, Vorgabe 3), ein Lauf beginnt höchstens `policy.max_delegations` davon (Vorgabe 10), und die Durchgänge eines Threads sind begrenzt wie die des Laufs. Das geht eine Ebene tief: Ein Thread kann nicht weiter delegieren, nicht warten, keine Zeitpläne setzen und keinen Menschen fragen.

Ein Thread nimmt seine Rolle aus dem Aufruf (`instruction`) oder leiht sie von einem gespeicherten Agenten aus `policy.delegate_to` (`agent`): Dieser Agent leiht seine Anweisung, sein Modell und seine Skill-Bündel, nie seine Rechte. Die Verengungsregel gilt auch für Threads: Die Rechte eines Threads sind bei jedem seiner Schritte das, was der Lauf jetzt darf, verengt durch das, was der geliehene Agent von sich aus erlaubt, und durch die Werkzeuge, die der Aufruf nennt. Ein Thread nutzt darum nie ein Werkzeug, einen Empfänger, einen Ordner, einen Host, einen Speicher oder ein Netz, die der Koordinator nicht nutzen könnte, ein Recht, das während des Laufs wegfällt, erreicht einen laufenden Thread bei seinem nächsten Schritt, und ein Werkzeug, das eine Freigabe braucht, kommt nie in einen Thread. Darum darf der Auftrag auch fremden Inhalt tragen: Ein Koordinator, dem etwas eingeredet wurde, gewinnt durch Delegieren nichts. Threads teilen Log, Sandbox, Gedächtnis, Effekt-Ausführer und Budget des Laufs; ihre Zahlen zählen für den Lauf. Wie Threads laufen, enden und fortgesetzt werden: [RUNTIME.de.md](RUNTIME.de.md), „Delegation im Lauf“.

## Strenge Prüfung

Jedes Objekt ist streng: Ein unbekanntes Feld ist ein Fehler, auf oberster Ebene genauso wie in `policy`, `match` oder `fast_path`. Ein Tippfehler wie `forward_recipents` wird so nie still zu „keine Einschränkung“. Jeder Fehler hat einen Pfad, einen festen Code und eine Meldung, zum Beispiel `triggers[1].fast_path.params.to` · `not_allowed` · *"fremd@evil.example" is not among the allowed recipients*. Die Codes sind `unknown_field`, `missing`, `invalid`, `duplicate`, `widens`, `not_allowed` und `unknown_reference`; die Meldungen übersetzt die API nach `Accept-Language` (Schlüssel `issue.*` in `src/i18n/`), Protokoll und lokale CLI behalten die englische Fassung. `agents.validate` prüft ein Dokument genauso, ohne es zu speichern.

## Mandanten

Eine Installation kann mehrere Unternehmen bedienen. Jedes ist ein **Mandant**: Seine Agenten, Trigger, Quellen, Anbindungen, Skill-Bündel und Bibliotheken, Tresore, Gedächtnisspeicher, Läufe mit ihren Ereignissen und Artefakten, Zeitpläne, Eskalationen, Tokens, Webhooks, externen MCP-Server, Uploads und die Gespräche des Assistenten gehören ihm, und kein Token eines anderen Mandanten liest, ändert oder löscht davon etwas; Namen müssen nur innerhalb eines Mandanten eindeutig sein. Ein Token gehört genau einem Mandanten: Das Start-Token und die Client-Tokens, die es anlegt, und die OAuth-Zugänge, die mit ihm erteilt werden, sehen nur diesen Mandanten, über REST, MCP, die Remote-CLI und in der Web-UI. Das eigene Admin-Token (`ERGANDO_ADMIN_TOKEN`) legt Mandanten an, pausiert, setzt fort und löscht sie, setzt ihre Grenzen und liest ihren Verbrauch, arbeitet aber in keinem: Es sieht keinen Agenten und keinen Lauf. Jede Installation hat den Mandanten `default`, mit `API_TOKEN` als Start-Token, öffentlichen Adressen ohne `/t/<mandant>/` und eingehender Mail an `<quelle>@<domain>`; wie man Mandanten betreibt, steht in [OPERATIONS.de.md](OPERATIONS.de.md#mandanten).

Was ein Mandant mit den anderen teilt, ist die Installation: die Prozesse, die Datenbank, die Runner, auf denen seine Sandboxen laufen (ein Runner bedient die Mandanten, die er nennt; einer ohne Namen nur den Standard-Mandanten), der Egress-Proxy, der SMTP-Empfänger und, wenn der Admin es erlaubt, der Modell-Schlüssel. Was er nicht teilt: Sein Tresor ist mit einem eigenen Schlüssel versiegelt, seine Sandboxen tragen seine Kennung in ihrer, seine öffentlichen Adressen beginnen mit `/t/<mandant>/`, seine eingehende Mail kommt an `<quelle>@<mandant>.<domain>`, und die Umgebungsvariablen der Installation (`${env:…}`) gehören allein dem Standard-Mandanten. Die Runner werden im Standard-Mandanten verwaltet; ein anderer Mandant sieht die, die er nutzen darf, ohne ihre Adressen und Tokens.

## Gruppen

Ein Mandant lässt sich in **Gruppen** teilen, eine Ebene unter ihm: Vertrieb, Buchhaltung, das Projekt eines Kunden. Agenten, Quellen, externe MCP-Server, Tresore und Gedächtnisspeicher gehören je zu genau einer Gruppe; was ohne Angabe einer Gruppe entsteht, gehört zur Gruppe `default`, die jeder Mandant hat und die sich nicht löschen lässt. Etwas in eine andere Gruppe zu verschieben (`groups.move`) macht keine neue Version: Die Gruppe ist kein Teil des Dokuments.

- **Innerhalb der Gruppe:** Ein Agent nutzt nur die Quellen, Gedächtnisspeicher, Tresore und MCP-Server seiner eigenen Gruppe und delegiert nur an Agenten seiner Gruppe. Speichern (`agents.create`, `agents.update`, `agents.validate`, `groups.move`) weist alles andere mit einem Befund ab, der es nennt (`other_group_source`, `other_group_memory`, `other_group_vault`, `other_group_mcp`, `other_group_delegate`); ein Lauf schränkt bei seinem Start noch einmal ein, falls eine Quelle oder ein Speicher seither die Gruppe gewechselt hat, und das Log sagt, was er weggelassen hat; ein Item einer Quelle geht nur an Agenten der Gruppe der Quelle; eine Delegation an einen Agenten einer anderen Gruppe wird abgewiesen. Eine Quelle oder ein externer MCP-Server öffnet nur Tresore der eigenen Gruppe, und ein Tresor im Papierkorb kommt nur in seiner eigenen Gruppe zurück.
- **Tokens für Gruppen:** Ein Client-Token lässt sich auf einige Gruppen beschränken (`tokens.create` mit `groups`). Es sieht und ändert nur, was in ihnen liegt: Listen lassen den Rest weg, ein Name in einer anderen Gruppe antwortet mit 404, Läufe, Eskalationen, Termine, Sandboxes, Artefakte, der Live-Stream und die Zahlen der Übersicht sind die seiner Agenten, und was es anlegt, kommt in seine erste Gruppe oder in die, die es unter seinen nennt. Was dem ganzen Mandanten gehört, bleibt ihm verschlossen (403 `group_scope`): Tokens, Webhooks, Modell-Anbindungen, Skills und Bibliotheken zu schreiben, und die Gruppen selbst; Modell-Anbindungen, Modelle, Skills und Bibliotheken liest es. Ein Token ohne Gruppen, das Start-Token und OAuth-Zugänge erreichen jede Gruppe. Von dem, was dem Mandanten gehört, erfährt ein beschränktes Token nichts über andere Gruppen: Ein Skill-Paket nennt die Agenten seiner Gruppen und zählt die anderen nur, und eine Schwärzung im Gedächtnis bereinigt die Gespräche des Assistenten der Tokens seiner Gruppen.
- **Namen** bleiben im Mandanten eindeutig: Ein Agent der einen Gruppe und ein Tresor einer anderen können nicht gleich heißen, und ein beschränktes Token, das einen anderswo vergebenen Namen wählt, bekommt 409. Dass es den Namen gibt, ist alles, was es erfährt.
- **Einen Agenten kopieren** (`agents.copy`) gibt ihm einen neuen Namen, auf Wunsch in einer anderen Gruppe, ausgeschaltet und nach den Regeln seiner neuen Gruppe geprüft.

## Was der Agent nicht ist

- **Kein Dauerprozess.** Ein Agent läuft nur, wenn einer seiner Trigger feuert; wie viele Läufe gleichzeitig gehen, regeln `max_parallel` je Agent (Vorgabe 1) und `ERGANDO_MAX_PARALLEL` im Prozess (Vorgabe 4).
- **Nicht der Assistent.** Der Assistent der Oberfläche ist kein Agent: Er hat keinen Trigger, kein eigenes Budget und keine Läufe; er handelt für die Person, die fragt, mit ihrem Token, und was er kostet, zählt in `system.metrics` unter `assistant`.
- **Keine Hierarchie.** Ein Lauf kann Teilaufträge an eigene Threads geben (`agent.delegate`), eine Ebene tief: Ein Thread kann nicht weiter delegieren, und für ihn gilt die Verengungsregel (siehe Delegation).
- **Kein eigenes Gedächtnis.** Zustand steht in Ablage, Postfach und MongoDB; Agenten binden Memory Stores mit Lese- oder Schreibrecht ein.

## Wie alles zusammenspielt

```
  Quelle (Postfach, Webhook …)
     │  IncomingItem
     ▼
  Trigger-Registry ─────▶ Trigger der Agenten: source passt? match trifft zu?
                                    │  ja
                                    ▼
                       wirksam = Agent ∩ Trigger (nur verengen)
                                    │
                    ⚡ Fast Path  oder  🤖 Agent-Lauf (instruction + task + Bündel)
                                    │
                       Tool-Registry (Policy-Durchsetzung)
                                    │
                         runs + events + escalations
```

## Weiterführend

- Gesamtbild und Trigger-Kriterien: [ARCHITECTURE.de.md](ARCHITECTURE.de.md)
- Was zur Laufzeit passiert: [RUNTIME.de.md](RUNTIME.de.md)
- Bedienung im Browser: [UI.de.md](UI.de.md)
- Bedienung im Terminal: [REMOTE-CLI.de.md](REMOTE-CLI.de.md)
- API-Referenz: [API.de.md](API.de.md)
- Geheimnisse und Tresor: [SECRETS.de.md](SECRETS.de.md)
- Betrieb: [OPERATIONS.de.md](OPERATIONS.de.md)
- Ergando über MCP (Claude Code und andere Agenten): [MCP.de.md](MCP.de.md)
- Bedienung im Handbuch: [handbook/de/concepts.md](handbook/de/concepts.md)
