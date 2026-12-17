# Agenten

Ein Agent ist eine Rolle mit Auftrag, Modell, Werkzeugen, Policy und Budget; seine Trigger sagen, wann er arbeitet und woran. Dieses Kapitel zeigt die Liste, einen Agenten, das Formular, Trigger, Trockenlauf, Versionen, Papierkorb und die Läufe eines Agenten.

## Die Liste {#list}

„Agenten“ zeigt alle Agenten als Tabelle oder als Kacheln („Liste“, „Kacheln“). Chips mit Zählern filtern nach Zustand: „Alle“, „Aktiv“, „Pausiert“, „Ausgeschaltet“, „Gesperrt“. Die Spalten zeigen den Agenten (ein Klick auf den Namen öffnet ihn), „Status“, „Modell · Denkstufe“, „Trigger“, „Budget heute“, „Läufe · 12 Wochen“ und „Version“.

Das Menü „•••“ einer Zeile bietet, was zum Zustand passt: „Lauf starten“, „Trockenlauf“, „Bearbeiten“, „Kopieren …“, „Pausieren …“, „Fortsetzen“, „Einschalten“, „Ausschalten“ und „In den Papierkorb …“. „Neuer Agent“ im Kopf öffnet das Formular, „Papierkorb“ den Papierkorb.

Gibt es mehr als eine Gruppe, steht neben jedem Namen seine Gruppe, und eine zweite Reihe Chips („Alle Gruppen“ und je Gruppe mit Zähler) zeigt nur die Agenten einer Gruppe. „Kopieren …“ legt die aktuelle Version unter einem neuen „Name der Kopie“ an, ausgeschaltet und ohne Läufe, auf Wunsch in einer anderen „Gruppe“; dort darf die Kopie nur nutzen, was in dieser Gruppe liegt (siehe [Gruppen](concepts.md#groups)).

| Zustand | Was er heißt | Weg zurück |
|---|---|---|
| „Aktiv“ | Eingeschaltet; nimmt neue Items an. | – |
| „Pausiert“ | Eingeschaltet, aber mit einem „Grund“ pausiert. Neue Läufe warten; nichts geht verloren. | „Fortsetzen“ |
| „Ausgeschaltet“ | Nimmt keine neuen Items an. | „Einschalten“ |
| „Gesperrt“ | Mit Begründung gesperrt: Kein Modell sieht seine Arbeit, nur Fast Paths laufen, alles andere eskaliert. | Nur im Dokument des Agenten, über die API. |

## Ein Agent {#agent}

Der Kopf eines Agenten zeigt Zustand und Version, „Trockenlauf“, „Bearbeiten“, „Lauf starten“ (solange er eingeschaltet und nicht pausiert ist) und „•••“ mit den übrigen Aktionen; darunter seine Beschreibung, in zwei Zeilen mit „Mehr anzeigen“, wenn sie länger ist. Über den Reitern sagt ein Hinweis, warum er nicht läuft: „Gesperrt: …“, „Pausiert: …“ mit „Fortsetzen“ oder „Ausgeschaltet.“ mit „Einschalten“.

Die Reiter heißen „Überblick“, „Trigger“, „Versionen“ und „Läufe“. Der „Überblick“ hat Karten für „Auftrag“, „Werkzeuge“, „Skill-Bündel“, „Gedächtnis“, „Modell und Denkstufe“, „Policy“ (mit dem „Netzwerk“ und bei der Liste ihren „Hosts“; mit `agent.delegate` auch „Delegiert an“, „Threads gleichzeitig“ und „Delegationen je Lauf“), „Sandbox“ (mit den „Variablen“, die ein Skript dort bekommt; siehe [Sandbox](sandbox.md#card)) und „Tagesbudget“. Daneben zeigt „Heute“ das Budget des UTC-Tags, den Anteil aus dem Cache über sieben Tage und die Liste „Letzte Läufe“.

## Das Formular {#form}

„Neuer Agent“ und „Bearbeiten“ öffnen das Formular: links die Abschnitte, in der Mitte die Felder, rechts die „Prüfung“.

- „Grundlagen“: „Name“ (lässt sich später nicht ändern), „Beschreibung“ und „Auftrag (instruction)“ mit Persona und Grundauftrag; mit mehr als einer Gruppe auch „Gruppe“. Eine andere Gruppe verschiebt den Agenten beim Speichern, ohne neue Version; vorher wird geprüft, ob alles, was er nutzt, in der neuen Gruppe liegt. Ist nur die Gruppe geändert, heißt der Knopf „In Gruppe verschieben“.
- „Modell und Denkstufe“: „Anbindung“, „Modell“, „Denkstufe (effort)“, „Thinking“, „Anzeige im Lauf“ und „Größte Antwort (max_tokens)“.
- „Werkzeuge und Policy“: „Werkzeuge“ (die Obergrenze für Trigger und Skill-Bündel; darunter die angehefteten Werkzeuge jedes externen MCP-Servers in einem eigenen Feld, siehe [Anbindungen](connections.md#external-mcp-servers)), „Empfänger für Weiterleitungen“ und „Ablage-Ordner“ (ohne sie wird nichts weitergeleitet und nichts geschrieben), „Freigabe nötig für“ und „Freigabe per Mail an“ (siehe [Läufe](runs.md#waiting)), „Durchgänge höchstens“ (leer: 8), „Läufe gleichzeitig“ (leer: 1), „Netzwerk“, „Tokens je Lauf“ und „Notion-Ziele“ (unten). Mit dem Netz „Liste“ erscheint darunter das Feld „Erlaubte Hosts“; siehe [Sandbox](sandbox.md#allowlist). Mit einem Warte-Werkzeug kommen „Wächter dürfen prüfen“ und „Längste Wartezeit“ dazu; mit `human.ask` „Längste Wartezeit“ (wie lange eine Frage höchstens auf ihre Antwort wartet); mit `agent.delegate` „Delegieren an“, „Threads gleichzeitig“ und „Delegationen je Lauf“ (siehe [Delegation](agents.md#delegation)).
- „Bausteine“: „Skill-Bündel“, „Tresore für die Sandbox“, „Gedächtnis zum Lesen“, „Gedächtnis zum Lesen und Schreiben“. Ein Tresor für die Sandbox bringt seine Schlüssel für Skripte; unter dem Feld steht, welche Variablen die Sandbox bekommt, etwa „In der Sandbox: NOTION_API_KEY“. Siehe [Tresor](vault.md#environment).
- „Sandbox“: siehe [Sandbox](sandbox.md#settings); mit mehr als einem Runner auch „Wo sie läuft“, siehe [Runner](sandbox.md#runners).
- „Budget“: „Läufe am Tag“ und „Tokens am Tag“; darüber setzt der Agent bis Mitternacht UTC aus.

Die „Prüfung“ testet jede Änderung so, wie das Speichern es täte: „gültig“ oder die Hinweise mit Feld und Grund. Gelbe Hinweise nennen, was das Speichern erlaubt, aber nicht wie gedacht wirkt, etwa einen Tresor, dessen Schlüssel für einen Host gedacht ist, den der Agent nicht erlaubt; sie halten das Speichern nicht auf.

Die Netze „Liste“ und „Öffentlich“ und Tresore für die Sandbox darf nur das Start-Token oder ein Token mit vollen Rechten speichern; das Formular sagt es dort, wo es sie anbietet. „Anlegen“ speichert Version 1 eines neuen Agenten, ausgeschaltet; „Speichern als vN“ speichert eine Änderung; „Verwerfen“ verlässt das Formular.

Mit dem Werkzeug `human.ask` fragt ein Agent einen Menschen, wenn er selbst nicht entscheiden kann: eine Frage, bis zu acht Antworten zur Auswahl und eine Frist (höchstens „Längste Wartezeit“, Vorgabe 7 Tage). Der Lauf wartet unter „Wartet auf dich“, und die Adressen unter „Freigabe per Mail an“ bekommen die Frage per Mail; siehe [Läufe](runs.md#waiting). Das Werkzeug steht nie unter den Vorgabe-Werkzeugen und braucht nie eine Freigabe, deshalb bietet „Freigabe nötig für“ es nicht an. Ein Trockenlauf fragt nicht; er sagt, was er fragen würde.

Tipp: Ein Mail-Agent braucht zwei bis vier Durchgänge, 8 reichen also. Ein Agent, der mit Skill-Bündeln in seiner Sandbox arbeitet, braucht 10 bis 20; setz „Durchgänge höchstens“ für ihn höher.

„Notion-Ziele“ erscheint, sobald der Agent ein `notion.*`-Werkzeug hat, und sagt, wo die Notion-Werkzeuge wirken dürfen: `item` nur auf der Seite des Items, um das es geht, der Name einer Notion-Quelle auf jeder Seite ihrer Datenbank, mit dem Token dieser Quelle. Lesen, Eigenschaften setzen, Anhängen, Kommentieren und Anlegen prüfen das; Abfragen und Anlegen brauchen eine Quelle. Ohne Auswahl gilt nur `item`. Unter „Skill-Bündel“ warnt das Formular, wenn ein gewähltes Bündel aus seiner Bibliothek zurückgezogen ist: Die Läufe des Agenten warten, bis es wieder freigegeben ist. Ein Trigger darf Ziele nur wegnehmen. Im Trockenlauf sagen die schreibenden Notion-Werkzeuge nur, was sie täten. Wie Notion angebunden wird: siehe [Quellen](sources.md#notion).

## Trigger {#triggers}

Der Reiter „Trigger“ zeigt jeden Trigger als Satz, etwa „Wenn in eingang eine Mail kommt, nur wenn der Absender @lieferant.example.de enthält“. Je Agent nimmt der erste passende Trigger ein Item, die Reihenfolge zählt also: Zieh eine Karte, oder nimm „Nach oben“ und „Nach unten“ in ihrem Menü. Jede Karte hat außerdem einen Schalter, „Bearbeiten“ und „Entfernen“. Jede Änderung speichert eine neue Version.

„Trigger“ legt einen an, mit diesen Feldern:

- „Quelle“, „Kennung“, „Nur wenn: Absender enthält“ (ein Text mit Domain nach dem @, etwa `@lieferant.example`, muss die Adresse beenden: Er nimmt `rechnung@lieferant.example`, aber nicht `x@lieferant.example.andere.example`; jeder andere Text darf irgendwo im Absender stehen), „Nur wenn: Betreff enthält“, „Anhang“; bei einer Quelle der Art „Eigener SMTP-Eingang“ oder „Mailverse-Eingang“ außerdem „Nur wenn: der Absender“: „DMARC bestanden hat (empfohlen)“ oder „egal, wie die Prüfung ausging“ (siehe [Quellen](sources.md#inbound)).
- „Dann“: „Agent mit Auftrag“ mit „Auftrag (task)“, „Modell“ und „Denkstufe (effort)“, oder „Fast Path“ mit einer „Aktion“ ohne Modell: „Weiterleiten“, „Anhänge ablegen“, „Als gelesen markieren“ oder „Verschieben“. Bei den beiden Eingängen nur „Weiterleiten“ und „Anhänge ablegen“, weil ihre Mails in keinem Postfach liegen.
- „Ohne Eile (Stapel: halber Preis, Antwort meist binnen einer Stunde, höchstens 24 Stunden)“ bei „Agent mit Auftrag“: Jeder Modellaufruf der Läufe des Triggers geht zum halben Preis in einen Stapel; Werkzeuge laufen sofort. Der Schalter wirkt nur, wo das Modell auf Anthropic direkt (api.anthropic.com) läuft oder auf einer Anbindung mit `batch: true`; sonst bleibt er aus und sagt, warum, und das Speichern lehnt ihn ab, ebenso mit einem Fast Path. Kommt keine Antwort, läuft der Durchgang einmal sofort, zum vollen Preis. Die Karte sagt dann „ohne Eile“; wie so ein Lauf wartet, steht unter [Läufe](runs.md#batch).
- „Zustellung“ bei Postfächern und Webhooks: „Neuer Lauf“ oder „In laufenden Lauf“ für Antworten im selben Vorgang; ein Webhook braucht dazu den „Schlüssel des Vorgangs“, etwa `order.id`.
- „Wenn noch ein Lauf läuft“: „Einreihen“ oder „Überspringen“.
- „Werkzeuge einschränken“.
- Mit `agent.delegate` unter den Werkzeugen des Agenten: „Delegieren an“ (nur Agenten, die der Agent nennt), „Threads gleichzeitig“ und „Delegationen je Lauf“ (leer: wie der Agent; höchstens seine Werte).
- „Netzwerk“ („Wie der Agent“ oder ein engeres) und mit der Liste „Erlaubte Hosts“: leer heißt die des Agenten; sonst weniger, etwa ein Host unter einem `*.example.com` des Agenten. Unter einem Agenten mit öffentlichem Netz engen hier genannte Hosts es ein: Die Läufe des Triggers nutzen die Liste mit genau diesen Hosts, und die Karte sagt „Netz Liste“. Mit dem Netz „Keins“ gelten die Hosts nicht.

„Übernehmen“ speichert. Ein Trigger darf Werkzeuge und Policy des Agenten nur einschränken, nie erweitern; mehr lehnt das Speichern ab.

Ein Trigger auf einem Zeitplan zeigt unter den Karten seinen Monat: die Läufe, die er startete, und in Blau die geplanten. Seine Legende nennt die Farben: Grün gelaufen, Gelb eskaliert, Rot Fehler, Blau geplant und, wo der Monat solche Läufe zeigt, Orange für offene und Grau für abgebrochene oder übersprungene. Startet er nichts, sagt er warum, etwa „die Quelle ist aus“.

## Selbst geplante Läufe {#schedules}

Mit den Werkzeugen `schedule.create`, `schedule.list` und `schedule.cancel` setzt sich ein Agent in einem Lauf selbst einen Zeitplan, etwa „jeden Werktag um 09:00 nachsehen, ob die Lieferanten geantwortet haben“ oder „einmal am Freitag um 14:00 nachfassen“, mit einer Aufgabe für seine Termine. Der Zeitplan überdauert den Lauf und einen Neustart. Ein Termin geht in den Lauf, der den Zeitplan anlegte, solange dieser offen ist (ein schlafender Lauf wacht dafür auf); sonst startet er einen neuen Lauf desselben Triggers, mit den Rechten, die Agent und Trigger dann haben. Diese Läufe zählen zum Tagesbudget. Solange Agent oder Trigger ausgeschaltet oder gesperrt sind, fallen seine Termine aus; die Läufe eines pausierten Agenten warten in der Warteschlange.

Solange der Agent offene Zeitpläne hat, zeigt der Reiter „Trigger“ sie unter den Karten als „Selbst geplant“: wann, in Worten oder als Cron-Ausdruck; die Aufgabe, in zwei Zeilen mit „Mehr anzeigen“; „angelegt in Lauf #N“, das diesen Lauf öffnet; den Trigger, den nächsten Termin, die bisherigen Läufe und wann er endet. „Beenden“ fragt erst nach und beendet dann den Zeitplan; Läufe, die er gestartet hat, laufen weiter. Der Monat des Triggers zeigt die kommenden Termine mit einer Uhr neben den geplanten.

Sobald ein Zeitplan-Werkzeug unter den „Werkzeugen“ ist, zeigt das Formular unter „Werkzeuge und Policy“ drei Grenzen: „Offene Zeitpläne“ (leer: 5), „Kürzester Abstand“ zwischen zwei Terminen (leer: 15m) und „Längste Laufzeit“ (leer: 30d: So lange nach dem Anlegen endet ein Zeitplan spätestens). Ein Trigger darf sie nur senken. Ein Zeitplan zur vollen oder halben Stunde startet bis zu vier Minuten später, damit nicht jeder Agent zugleich startet.

Tipp: Gib die Werkzeuge nur einem Agenten, der etwas über Tage verfolgt, und halte „Offene Zeitpläne“ klein. Im Trockenlauf sagen die Werkzeuge nur, was sie täten.

## Delegation {#delegation}

Mit dem Werkzeug `agent.delegate` unter seinen „Werkzeugen“ kann ein Agent Teilaufträge eines Laufs an Threads geben, die zugleich arbeiten, und führt ihre Antworten zusammen; siehe [Läufe](runs.md#threads). Ein Thread nimmt seine Rolle aus der Delegation oder leiht Rolle, Modell und Skill-Bündel eines anderen Agenten, der in `policy.delegate_to` des Agenten steht; ein solcher Agent darf ausgeschaltet sein und nur dafür bestehen. Zwei Grenzen gelten: `policy.max_threads`, die Threads zugleich (1 bis 8, Vorgabe 3), und `policy.max_delegations`, die Threads eines Laufs insgesamt (1 bis 50, Vorgabe 10).

Im Formular bietet die Werkzeugliste `agent.delegate` mit einem kurzen Hinweis an („Gibt Teilaufgaben an Threads desselben Laufs, mit höchstens dessen Rechten“). Ist es gewählt, erscheinen unter „Werkzeuge und Policy“ drei Felder: „Delegieren an“ (`delegate_to`) bietet die gespeicherten Agenten und diesen Agenten selbst an, „Threads gleichzeitig“ (`max_threads`, 1 bis 8) und „Delegationen je Lauf“ (`max_delegations`, 1 bis 50); leer heißt nur Threads inline und die Vorgaben. Das Formular prüft sie wie das Speichern, etwa „höchstens 8“ oder einen Agenten, den es nicht gibt, und Speichern legt eine neue Version an. Die Karte „Policy“ im „Überblick“ nennt sie. Ein Trigger darf sie nur verengen (siehe [Trigger](agents.md#triggers)), und ein Agent in `delegate_to` muss bestehen.

Ein Thread bekommt nie mehr als der Lauf: die Werkzeuge, Empfänger und Ordner des Laufs, verengt durch den Agenten, dessen Rolle er leiht, und durch die Werkzeuge, die die Delegation nennt. Er kann nicht weiter delegieren, nicht warten, keine Zeitpläne setzen und nicht nachfragen, und ein Werkzeug unter „Freigabe nötig für“ bleibt beim Lauf.

## Trockenlauf {#dry-run}

„Trockenlauf“ lässt den Agenten die neuesten Items seiner Quellen bearbeiten wie im Ernstfall. Das Modell wird gefragt, das kostet Tokens, aber die Werkzeuge melden nur, was sie täten. Geschrieben wird nichts: kein Lauf, keine Eskalation, Postfach und Ablage bleiben unberührt.

Bei einem Agenten mit einem Trigger auf einer manuellen Quelle fragt das Blatt „Womit?“: „Neueste Items“ oder „Auftrag und Dateien“, dann „Trockenlauf starten“. Je Item siehst du die Durchgänge, „Was der Agent täte“ mit jedem Werkzeug als „nur protokolliert“ oder „ausgeführt“ und dazu Tokens, Kosten und Dauer. „Noch einmal“ wiederholt ihn.

Ein Item erreicht einen Agenten nur einmal, wenn es ankommt; ein Agent, den du später einschaltest, bekommt ältere Items also nicht von selbst. Für einen ausgeschalteten oder pausierten Agenten bietet das Blatt „Einschalten“ (oder „Fortsetzen“); ist „Die N gezeigten Items danach echt verarbeiten“ an, bekommt er die gezeigten Items dazu. Im Formular macht „Speichern und scharfschalten“ dasselbe für einen Entwurf. Das Formular testet den Entwurf in der Gruppe, die unter „Grundlagen“ gewählt ist, wie seine Prüfung.

## Versionen {#versions}

Jedes Speichern ist eine neue Version, die sich nie mehr ändert. Der Reiter „Versionen“ listet sie, jede mit dem, was sich änderte („Denkstufe von mittel auf hoch“), wann, wer sie über welchen Zugang speicherte (etwa über MCP mit dem Token „Claude Code“) und wie viele Läufe sie hatte. Der „Vergleich“ zeigt die Zeilen, die sich unterscheiden. „v6 als neue Version speichern“ holt einen alten Inhalt als neueste Version zurück; Ein/Aus, Pause und Sperre bleiben, wie sie jetzt sind.

## Papierkorb {#trash}

„In den Papierkorb …“ zeigt eine Vorschau: Versionen und Läufe bleiben für das Audit lesbar, die Trigger enden sofort. „Papierkorb“ listet gelöschte Agenten mit „Archiviert“, „Von“, „Versionen“ und „Läufe“. „Wiederherstellen“ holt den letzten Stand als neue Version zurück, ausgeschaltet.

## Die Läufe des Agenten {#runs}

Der Reiter „Läufe“ listet die neuesten 50 Läufe des Agenten mit Nummer, Gegenstand, Start, Dauer, Kosten und Status; sein Zähler nennt die Läufe von heute. Wähle einen Lauf, um ihn neben der Liste der Läufe zu öffnen; siehe [Läufe](runs.md#run).

## Über MCP und die CLI {#operations}

| Was | Operation | Remote-CLI |
|---|---|---|
| Liste, ein Agent | `agents.list`, `agents.get` | `ergando agents get <name>` |
| Anlegen, ändern, prüfen | `agents.create`, `agents.update`, `agents.validate` | `ergando agents create --agent @agent.yaml` |
| Trockenlauf, dann echt | `agents.dryrun`, `agents.backfill` | `ergando agents dryrun <name>` |
| Ein, aus, pausieren | `agents.enable`, `agents.disable`, `agents.pause` | `ergando agents pause <name> --reason "…"` |
| Versionen, Papierkorb | `agents.versions`, `agents.restore`, `agents.delete` | `ergando agents restore <name> --version 6` |
| Selbst geplante Zeitpläne: Liste, einer, beenden | `schedules.list`, `schedules.get`, `schedules.cancel` | `ergando schedules list --agent <name>`, `ergando schedules cancel <id>` |

Die MCP-Werkzeuge heißen genauso, mit `_` statt `.`, etwa `agents_dryrun`.
