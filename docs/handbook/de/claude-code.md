# Claude Code

Ergando ist für Agenten gebaut: Alles, was die Oberfläche kann, ist auch ein Werkzeug seines MCP-Servers. Dieses Kapitel zeigt, wie du Claude Code oder einen anderen MCP-Client verbindest, wie sich die Werkzeuge verhalten und wie ein Agent Ergando-Agenten anlegt, testet, verfolgt und in diesem Handbuch nachschlägt.

## Verbinden {#connect}

Es gibt zwei Wege. claude.ai und Claude Code können sich per OAuth im Browser anmelden, ohne ein von Hand kopiertes Token; siehe [Anmelden mit OAuth](claude-code.md#oauth). Jeder MCP-Client, auch Claude Code, verbindet sich mit einem eigenen Token im Header:

1. Melde dich mit dem Start-Token an, öffne „Anbindungen“ → „MCP und Tokens“ und wähle „Neues Token“. Benenne es nach dem Client, etwa „Claude Code“, lass „Volle Rechte wie das Start-Token“ leer, außer Claude Code soll auch Anbindungen, Webhooks, den Tresor oder externe MCP-Server einrichten (siehe [Was ein Client-Token nicht darf](#limits)), und wähle „Token anlegen“. Kopiere das Token; es ist nur jetzt zu sehen.
2. Kopiere den Befehl unter „Einrichten in Claude Code“ und führe ihn in deinem Terminal aus, mit dem Token in `ERGANDO_TOKEN`:

   ```bash
   export ERGANDO_TOKEN=erg_…
   claude mcp add --transport http ergando "https://ergando.example.de/mcp?lang=de" \
     --header "Authorization: Bearer $ERGANDO_TOKEN"
   ```

3. In Claude Code zeigt `/mcp` den Server `ergando` mit seinen Werkzeugen.

Die Adresse trägt die Sprache der Oberfläche (`?lang=de`): Die Werkzeuge haben dann deutsche Titel, etwa „Agenten auflisten“, und Fehler erklären sich auf Deutsch. Lass die Anführungszeichen stehen; ohne sie liest zsh `?` als Muster. Clients, die das Icon eines Servers zeigen, zeigen das Logo von Ergando.

Jede Änderung, die Claude Code macht, nennt sein Token; die Versionen eines Agenten zeigen dann etwa MCP und das Token „Claude Code“. „Widerrufen“ unter „MCP und Tokens“ beendet seinen Zugang sofort; siehe [Anbindungen](connections.md#mcp-and-tokens).

## Anmelden mit OAuth {#oauth}

claude.ai (Web, Desktop und Handy) und Claude Code können sich verbinden, ohne dass du ein Token kopierst: Ergando fragt auf einer eigenen Seite nach dem Start-Token und gibt der App einen eigenen Zugang. Dafür braucht es die öffentliche Adresse des Servers in `ERGANDO_PUBLIC_URL`, https ohne Pfad, oder für einen Test http auf `localhost`. Fehlt sie, sagt „MCP und Tokens“ das, und offen ist nur der Weg mit einem Token.

In claude.ai:

1. Öffne Einstellungen → Konnektoren → „Benutzerdefinierten Konnektor hinzufügen“.
2. Trage als Namen „Ergando“ ein und als Adresse die „Adresse“ aus „MCP und Tokens“, etwa `https://ergando.example.de/mcp?lang=de`.
3. Wähle „Verbinden“. Die Seite von Ergando öffnet sich und fragt, ob die App verbunden werden soll; gib das Start-Token ein und wähle „Erlauben“.

In Claude Code:

1. Kopiere unter „Einrichten in Claude Code“ den Befehl „Ohne Token: Anmeldung im Browser“ und führe ihn aus:

   ```bash
   claude mcp add --transport http ergando "https://ergando.example.de/mcp?lang=de"
   ```

2. Rufe in Claude Code `/mcp` auf, wähle `ergando` und „Authenticate“. Der Browser öffnet dieselbe Seite; gib das Start-Token ein und wähle „Erlauben“.

Lies die Seite, bevor du erlaubst. Lass „Volle Rechte wie das Start-Token“ leer, außer du vertraust der App wie dem Start-Token; siehe [Was ein Client-Token nicht darf](#limits). „App“ sagt, wie sich die App nennt, oder, wenn Ergando ihre Beschreibung unter ihrer eigenen Adresse prüfen konnte, diese Adresse mit „(geprüft)“. „Zurück zu“ nennt den Host, zu dem der Browser zurückgeht; für ein Programm auf deinem eigenen Rechner, etwa Claude Code, sagt die Seite das. Ein Host, den du nicht kennst, heißt, dass jemand anderes fragt: Wähle „Ablehnen“. „Bekommt“ und „Gilt“ sagen, was die App darf und wie lange.

Eine Anfrage gilt zehn Minuten, nach fünf falschen Start-Tokens endet sie; die App beginnt dann neu. Das Start-Token bleibt auf der Seite: Die App sieht es nie.

Danach steht die App unter „API-Tokens“ mit dem Abzeichen „OAuth“ und ihrem Host, und mit „volle Rechte“, wenn du das Kästchen angekreuzt hast. Ihr Zugang gilt nur für MCP, darf, was ein Client-Token mit diesen Rechten darf, erneuert sich, solange die App ihn nutzt, und endet nach 30 Tagen ohne Nutzung. „Widerrufen“ beendet ihn sofort mit allen seinen Tokens; um Ergando wieder zu nutzen, verbindet sich die App neu.

## Die Werkzeuge {#tools}

- **Namen:** Jede Operation ist ein Werkzeug, mit `_` statt `.`: `agents.create` heißt `agents_create`, `runs.approve` heißt `runs_approve`.
- **Titel** stehen in der Sprache der Adresse, etwa „Agenten auflisten“ oder „List agents“.
- **Beschreibungen** kommen auf Englisch, mit dem Eingabe-Schema. Hinweise kennzeichnen Werkzeuge, die nur lesen, und solche, die löschen, damit ein Client vor dem Löschen nachfragen kann.
- **Antworten** sind das JSON der Operation.
- **Fehler** kommen als Werkzeug-Ergebnis mit `isError`, einem festen `code` und einem Hinweis in der Sprache der Anfrage; bei ungültiger Eingabe nennt `issues` Feld und Grund, damit sich das Modell korrigieren kann.
- **Löschen** braucht zwei Aufrufe: Der erste liefert eine Vorschau und ein `confirm_token`, der zweite reicht dieses Token binnen fünf Minuten nach.

## Eine Rundreise {#round-trip}

So legt ein Agent wie Claude Code einen Ergando-Agenten an, ganz ohne Oberfläche:

1. `sources_create`: eine Quelle, etwa `kind: manual`, `cron` oder `webhook`. Ein Postfach mit Passwort braucht das Start-Token.
2. `providers_list`: welche Modell-Anbindungen es gibt.
3. `tools_list` und `agents_validate`: welche Werkzeuge es gibt und ob ein Entwurf so gespeichert würde. Die Prüfung ist dieselbe wie beim Speichern, mit Feld und Grund.
4. `agents_create`: der Agent mit `enabled: false`, Auftrag, Werkzeugen, Policy und einem Trigger auf die Quelle.
5. `agents_dryrun`: Der Agent bearbeitet die neuesten Items zur Probe; nichts ändert sich, und je Item stehen Durchgänge, Tokens, Kosten und Dauer dabei. Mit `text` und `files` probiert er stattdessen einen Auftrag, mit `agent` einen Entwurf.
6. `agents_enable`, danach `agents_backfill` mit dem `since` des Trockenlaufs, wenn die gezeigten Items echt verarbeitet werden sollen.
7. `agents_run`: einen Lauf starten, mit `text` und `files` für einen manuellen Trigger.
8. `runs_list` mit `agent`, dann `runs_get`: was passiert ist, jeder Werkzeugaufruf mit Argumenten und die Kosten.

## Läufe verfolgen {#follow}

Der MCP-Server hält keinen Stream offen. Ein Client fragt stattdessen nach:

- `runs_get` zeigt einen Lauf, wie er ist: Status, aktueller Schritt, Tokens, Kosten, die Zeilen seiner neuesten 200 Events und `last_seq`.
- `runs_events` mit `after` gleich `last_seq` liefert die Zeilen danach, solange `more` gilt oder bis der Lauf geendet hat.
- `runs_export` gibt das ganze Log als JSON, Geheimnisse geschwärzt und Inhalte von außen gekürzt.
- `runs_summary` und `system_metrics` fassen Läufe, Kosten und Cache zusammen.
- `runs_approve`, `runs_deny`, `escalations_resolve`, `runs_message`, `runs_wake` und `runs_signal` handeln an Läufen wie die Oberfläche; siehe [Läufe](runs.md#operations).
- Wer benachrichtigt werden will, statt nachzufragen, abonniert mit `webhooks_create` (Start-Token) eine Adresse; siehe [Anbindungen](connections.md#webhooks).

## Dateien und Ergebnisse {#files}

`agents_run` nimmt Dateien als Base64: `files: { "agenda.xlsx": "<base64>" }`, bis 100 Dateien und 10 MB. Eine Datei, die für einen Werkzeugaufruf zu groß ist, geht über `uploads_create`: Der Client schickt sie per PUT an die Einmal-Adresse, die es liefert (binnen 15 Minuten, höchstens 10 MB), und nennt sie binnen einer Stunde in `agents_run` als `files: { "agenda.xlsx": { "upload": "<upload_id>" } }`.

Die Dateien, die ein Lauf in `output/` hinterließ, holt `runs_artifacts`, und jede ist eine Ressource `ergando://runs/<lauf>/artifacts/<pfad>`; siehe [Sandbox](sandbox.md#results).

## Das Handbuch über MCP {#handbook}

Dieses Handbuch steht auch Agenten zur Verfügung:

- `handbook_list`: die Kapitel mit Titel, Kurzbeschreibung und Abschnitten.
- `handbook_get`: ein Kapitel als Markdown.
- `handbook_search`: die Abschnitte, die alle Suchwörter enthalten, die besten zuerst.
- Jedes Kapitel ist außerdem eine Ressource `ergando://handbook/<sprache>/<kapitel>`, etwa `ergando://handbook/de/runs`.

Die Sprache folgt der Anfrage oder dem Parameter `lang`; fehlt ein Kapitel in einer Sprache, kommt das der anderen. So kannst du Claude Code fragen: „Wie gebe ich einen Lauf per Mail frei?“, und es schlägt hier nach, statt zu raten. Die Remote-CLI kann dasselbe mit `ergando handbook list`, `ergando handbook get` und `ergando handbook search`.

## Was ein Client-Token nicht darf {#limits}

Ein Client-Token wie das von Claude Code hat Standardrechte: Es legt keine Tokens an und widerruft keine, schreibt keine Modell-Anbindungen und keine Webhook-Abos, setzt keine Werte im Tresor, speichert keine Quellen mit Verweisen, gibt kein Netz der Sandbox frei, legt keine externen MCP-Server an und schreibt keine Bibliotheken; es bekommt `forbidden`. So kann sich ein überredeter Client nicht selbst mehr Macht geben.

Soll Claude Code oder eine per OAuth verbundene App so etwas auch einrichten, gib ihr volle Rechte: ein neues Token mit angekreuztem „Volle Rechte wie das Start-Token“ (danach das alte widerrufen), oder bei einer App deren Zugang widerrufen und sie neu verbinden, mit dem Kästchen auf der Seite von Ergando. Sie darf dann, was das Start-Token darf, außer Tokens anlegen oder widerrufen und `rekey`. Ein Client mit vollen Rechten kann Geheimnisse setzen und den Server Daten überallhin senden lassen, und ein Chat lässt sich von dem, was er liest, zu Dingen überreden: Gib volle Rechte nur einem Client, dem du wie dem Start-Token vertraust. Agenten sehen die Werte im Tresor nie, und der Inhalt von Mails und Dateien erreicht Modelle nur als markierte Daten, nicht als Anweisung. Die ganze Liste steht unter [Anbindungen](connections.md#start-token).
