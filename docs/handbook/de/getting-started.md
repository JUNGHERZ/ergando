# Erste Schritte

Dieses Kapitel zeigt dir, wie du dich bei Ergando anmeldest, wie die Oberfläche aufgebaut ist und wie du einen ersten Agenten von der Quelle bis zum ersten Lauf einrichtest. Am Ende steht, wo du Hilfe und die übrigen Kapitel findest.

## Anmelden {#sign-in}

Die Oberfläche von Ergando liegt unter der Adresse deines Servers mit `/ui/`, etwa `https://ergando.example.de/ui/`.

1. Gib dein Token unter „API-Token“ ein. Das kann das Start-Token sein (`API_TOKEN` aus der Umgebung des Servers) oder ein Client-Token aus „Anbindungen“ → „MCP und Tokens“.
2. Wähle „Anmelden“.

Gut zu wissen:

- Das Token bleibt nur in diesem Browser. „Abmelden“ im Kontomenü löscht es.
- Unter der Anmeldekarte schaltest du die Sprache zwischen DE und EN um; später steht im Kontomenü „Sprache“.
- Weist der Server das Token ab, steht da „Token ungültig oder abgelaufen – bitte neu anmelden.“
- Das Start-Token darf alles. Ein Client-Token darf weniger: Es legt keine Tokens an und widerruft keine, schreibt keine Modell-Anbindungen und keine Webhook-Abos, setzt keine Werte im Tresor, speichert keine Quelle mit Passwort oder Signier-Secret und gibt keinem Agenten das öffentliche Netz der Sandbox. Die Oberfläche zeigt dann die Ablehnung des Servers. Ein Token mit vollen Rechten, die nur das Start-Token vergibt, darf all das außer Tokens verwalten. Mehr dazu steht unter [Anbindungen](connections.md#start-token).

## Der Aufbau {#layout}

Ergando hat fünf Orte: „Übersicht“, „Agenten“, „Läufe“, „Bausteine“ und „Anbindungen“.

- Ab 1100 px Breite steht links eine Leiste mit den Namen. Schmaler schwebt eine Leiste am unteren Rand.
- Jede Seite hat einen Kopf in einer Zeile: den Titel, was er zählt (etwa „3 Agenten · 3 aktiv“), die Reiter des Orts, den Punkt „Live verbunden“ und die Hauptaktion, etwa „Neuer Agent“ oder „Lauf starten“.
- An „Läufe“ zählt ein Zeichen, was auf dich wartet, etwa „2 warten auf dich“.
- Wo ein Modell ihn betreiben kann, steht „Assistent“ neben dem „?“ in jedem Kopf: Frag ihn zu Ergando, oder lass ihn einen Agenten anlegen und im Trockenlauf prüfen. Über den Läufen und den Agenten filtert „Mit einem Satz filtern“ die Liste. Siehe [Assistent](assistant.md).
- Unten in der Leiste liegen der Schalter für die Darstellung („Hell“, „Dunkel“, „Automatisch“) und das Kontomenü mit „Sprache“, „Deckende Flächen“, „App installieren“ und „Abmelden“. Mit der Leiste am unteren Rand stehen beide im Kopf der Übersicht. Solange du „Deckende Flächen“ nicht selbst ein- oder ausgeschaltet hast, folgt Ergando deinem System: Wünscht es weniger Transparenz und gibt dein Browser das weiter (Chrome und Edge tun es, Safari und Firefox nicht), sind die Flächen deckend.
- Reißt die Live-Verbindung ab, sagt der Punkt „Nicht verbunden“. Die Liste der Läufe nennt dann ihren Stand und bietet „Jetzt verbinden“.

Orte mit einer Liste zeigen sie links, das Gewählte in der Mitte und rechts einen Test, eine Version oder „Heute“. Am Telefon ist jedes geöffnete Ding eine eigene Seite; „Zurück zur Liste“ führt zurück.

## Dein erster Agent {#first-agent}

Der kürzeste Weg von nichts zu einem Agenten, der arbeitet:

1. **Quelle:** Öffne „Bausteine“ → „Quellen“ → „Neue Quelle“. Für einen ersten Versuch wählst du „Manuell“ oder „Fake (Demo)“, gibst einen Namen ein, wählst „Weiter“ und dann „Anlegen“. Siehe [Quellen](sources.md#create).
2. **Agent:** Öffne „Agenten“ → „Neuer Agent“. Fülle „Name“, „Beschreibung“ und „Auftrag (instruction)“ aus und wähle unter „Werkzeuge und Policy“ die Werkzeuge. „Anlegen“ speichert Version 1; der Agent startet ausgeschaltet. Siehe [Agenten](agents.md#form).
3. **Trigger:** Lege auf dem Reiter „Trigger“ des Agenten mit „Trigger“ einen an. Wähle deine Quelle, schreib den Auftrag und wähle „Übernehmen“. Siehe [Agenten](agents.md#triggers).
4. **Trockenlauf:** Wähle „Trockenlauf“ im Kopf des Agenten. Der Agent bearbeitet die neuesten Items wie im Ernstfall, aber nichts ändert sich. Siehe [Agenten](agents.md#dry-run).
5. **Einschalten:** Wähle „Einschalten“ im Trockenlauf oder im Hinweis über den Reitern des Agenten.
6. **Zusehen:** Wähle „Lauf starten“. Bei einer manuellen Quelle gibst du einen Auftrag und Dateien mit. Der Lauf erscheint unter „Läufe“. Siehe [Läufe](runs.md#run).

## Hilfe im Handbuch {#handbook}

Dieses Handbuch gehört zu Ergando:

- Das „?“ im Kopf jedes Orts öffnet das Kapitel zu diesem Ort und Reiter als Blatt am Rand, ohne dass du den Ort verlässt. Verweise auf andere Kapitel öffnen sich im selben Blatt.
- Von dort kommst du zur Handbuchseite mit allen Kapiteln und einer Suche. Auch das Kontomenü öffnet sie.
- Der [Assistent](assistant.md#ask) sucht für dich in denselben Kapiteln und nennt das, das deine Frage beantwortet.
- Agenten lesen dieselben Kapitel über MCP: mit den Operationen `handbook.list`, `handbook.get` und `handbook.search` und den Ressourcen `ergando://handbook/<sprache>/<kapitel>`. Siehe [Claude Code](claude-code.md#handbook).

## Ergando als App {#app}

Ergando lässt sich als App mit eigenem Fenster installieren.

- In Chrome und Edge wählst du „App installieren“ im Kontomenü. Nach der ersten Anmeldung auf einem Gerät bietet Ergando außerdem einmal „Installieren“ an; „Nicht jetzt“ blendet das Angebot aus.
- In Safari zeigt derselbe Eintrag die Schritte: Auf iPhone und iPad tippst du auf „Teilen“ und dann auf „Zum Home-Bildschirm“, auf dem Mac wählst du „Ablage“ → „Zum Dock hinzufügen …“. Die App hat ihren eigenen Speicher, du meldest dich dort einmal an.
- Antwortet der Server nicht, zeigt Ergando „Keine Verbindung zu Ergando“ und versucht es selbst wieder. „Neu verbinden“ versucht es sofort.
- Gibt es eine neue Version, bietet Ergando „Neue Version von Ergando“ mit „Neu laden“ an.

## Wo du was findest {#where-to-find}

- [Übersicht](overview.md): die Startseite mit den Zahlen von heute, dem, was auf dich wartet, Budgets und dem Monat.
- [Agenten](agents.md): die Liste, ein Agent, das Formular, Trigger, Trockenlauf, Versionen und Papierkorb.
- [Läufe](runs.md): die Liste, ein Lauf, Läufe von Hand, Live-Ansicht, Freigaben, Eskalationen und schlafende Läufe.
- [Quellen](sources.md): Postfächer, Mails an Ergando, Webhooks, Zeitpläne und Eingaben von Hand.
- [Skills](skills.md): Skill-Bündel mit Wissen und Skripten.
- [Tresor](vault.md): Passwörter und Schlüssel, die niemand zurücklesen kann.
- [Gedächtnis](memory.md): Dateien, die über Läufe hinweg bleiben.
- [Sandbox](sandbox.md): der Container, in dem ein Agent Befehle ausführt und Dateien hält.
- [Anbindungen](connections.md): Modell-Anbindungen, Zugang per MCP, API-Tokens und Webhooks.
- [Assistent](assistant.md): Fragen und Aufträge im Gespräch, und „Mit einem Satz filtern“.
- [Remote-CLI](remote-cli.md): Ergando im Terminal.
- [Claude Code](claude-code.md): Ergando aus einem KI-Agenten über MCP.
- [Begriffe](concepts.md): die Begriffe in Kürze.
