# Läufe

Ein Lauf ist die Arbeit eines Agenten an einem Item, vom ersten Durchgang bis zum Ende, mit jeder Antwort des Modells, jedem Werkzeugaufruf, den Kosten und jeder Entscheidung in seinem Log. Dieses Kapitel zeigt die Liste der Läufe, einen Lauf, seine Threads, Läufe von Hand, die Live-Ansicht, was auf dich wartet, und schlafende Läufe.

## Die Liste {#list}

Der Reiter „Läufe“ unter „Läufe“ listet jeden Lauf, den neuesten zuerst. Der Kopf zählt etwa „5 heute · 1 laufen“; mit einem Filter etwa „5 von 235 · Filter: Eskaliert“.

- **Chips** mit genauen Zählern: „Alle“, „Heute“, „Läuft“, „Wartet auf Freigabe“, „Wartet auf Antwort“, „Eskaliert“, „Fehler“. „Wartet auf Freigabe“ zählt die Läufe, die darauf warten, dass du einen Schritt freigibst, „Wartet auf Antwort“ die, deren Agent dir eine Frage gestellt hat; die Statusverteilung trennt sie genauso.
- **Spalten:** „Nr. · Agent“, „Status“, „Quelle“, „Gegenstand“, „Start“, „Dauer“, „Durchgänge · Tools“, „Tokens“ und „Kosten“ in US-Dollar; „Version“, „Threads“ (wie viele Threads ein Lauf begann, siehe [Threads](runs.md#threads)) und „Cache-Anteil“ sind anfangs ausgeblendet. Nummer, Start, Dauer und Kosten sortieren. Ein laufender Lauf sagt unter „Dauer“ „läuft“; einer, der auf eine Freigabe, eine Antwort oder einen Stapel wartet, zeigt, wie lange er lief, bevor er zu warten begann.
- **Zusammenfassungszeile** unter den Spaltennamen: Läufe je Woche, die Statusverteilung, Schnitt der Dauer, Tokens und Kosten aller Läufe des Filters. Ein Teil der Verteilung filtert die Liste; der Chip „Status: …“ nimmt den Filter wieder weg.
- **„Spalten“** stellt die „Zeilenhöhe“ ein und welche Spalten in welcher Reihenfolge stehen; die Wahl gilt je Gerät.
- **Läufe wählen:** Die Kästchen vor den Zeilen wählen Läufe; das Band darüber bietet „Abbrechen“, „Exportieren“ (eine JSON-Datei) und „Auswahl aufheben“.
- **Seiten** mit 25, 50 oder 100 Läufen; neue Läufe kommen oben auf der ersten Seite dazu.

Die Status erklärt [Begriffe](concepts.md#runs).

## Ein Lauf {#run}

Wähle eine Zeile, um den Lauf zu öffnen: auf breiten Bildschirmen neben der Tabelle, sonst als Blatt. „Ganz öffnen“ macht ihn breit, „Lauf schließen“ schließt ihn. Ein Punkt zeigt, ob die Ansicht dem Lauf live folgt.

Der Lauf nennt „Gegenstand“, „Trigger“, „Modell“ (mit Denkstufe und Anbindung) und „Start · Dauer“. Seine Durchgänge stehen als Schritte da, jeder nach seinem ersten Werkzeug benannt („Weiterleiten“, „Ablegen“, „Eskalieren“, „Ausführen“ für einen Befehl in der Sandbox; „Netz“ für einen Durchgang, der nur über den Egress-Proxy hinausging), dann wie der Lauf endete und warum, seine „Tokens“, „Kosten“ und „Cache-Trefferquote“. Dateien, die er in seiner Sandbox hinterließ, stehen unter „Ergebnisse“, jede zum Herunterladen; siehe [Sandbox](sandbox.md#results).

„Aktivität“ listet jeden Eintrag je Durchgang, mit den Reitern „Alles“, „Modell“, „Tools“, „Policy“ und „Freigaben“. Ein Aufruf, den die Policy stoppte, heißt „abgelehnt“, einer, den ein Mensch nicht freigab, „nicht freigegeben“. Wähle einen Eintrag, um das Event im Einzelnen zu sehen, mit Argumenten und „Ergebnis an das Modell“; Geheimnisse und Inhalte von außen erscheinen geschwärzt oder gekürzt.

Eine Sandbox mit dem Netz Liste (siehe [Sandbox](sandbox.md#allowlist)) bringt für jeden Zugriff über den Egress-Proxy eine Zeile mit einem Globus: die Anfrage als Titel, etwa „PATCH api.notion.com“, darunter der Pfad und welche Variablen eingesetzt wurden („NOTION_API_KEY eingesetzt“), daneben der Status der Antwort. Ein Platzhalter, der blieb, wie er war, sagt warum, etwa „Platzhalter in Pfad oder Query nicht ersetzt“. Ein nicht erlaubter Host ist „abgelehnt“, steht rot unter dem Durchgang und zählt unter „Policy“. Geöffnet zeigt ein Zugriff „Host“, „Anfrage“, „Status“, „Eingesetzt“, „Bytes“ und „Dauer“, nie einen Wert. Nach 500 Zugriffen zählt eine Zeile „Weitere Netzzugriffe“ den Rest.

Am Fuß, je nach Zustand:

- **„Als JSON exportieren“** bei einem beendeten Lauf: sein ganzes Log als Datei; mit einem gewählten Thread nimmt „t1 als JSON exportieren“ nur die Events dieses Threads.
- **„Erneut versuchen“** bei einem gescheiterten, abgebrochenen, eskalierten oder unterbrochenen Lauf: ein neuer Versuch mit demselben Item, solange es noch in der Inbox liegt (Vorgabe 30 Tage). Der erste Versuch bleibt, wie er ist.
- **„Lauf abbrechen“** (neben dem Nachrichtenfeld nur „Abbrechen“) bei einem wartenden, laufenden oder schlafenden Lauf. Ein wartender endet sofort; ein laufender hält nach dem aktuellen Schritt an, und eine begonnene Aktion wie eine Weiterleitung läuft noch zu Ende.
- **„Ablehnen“** und **„Freigeben“** bei einem Lauf, der auf eine Freigabe wartet; siehe [Wartet auf dich](runs.md#waiting).
- **„Eskalation auflösen“** bei einem eskalierten Lauf, mit einer Notiz, was du getan hast.
- **„Nachricht in den Lauf …“** bei einem Lauf auf der Modell-Schiene: Er liest deine Nachricht vor seiner nächsten Anfrage an das Modell. Strg/⌘+Enter sendet.

## Threads {#threads}

Ein Agent mit dem Werkzeug `agent.delegate` kann Teilaufträge eines Laufs an Threads geben: Jeder Thread arbeitet in einem eigenen Gespräch an einem Teilauftrag, mehrere zugleich, und das Modell des Laufs führt ihre Antworten zusammen. In „Aktivität“ stehen die Einträge eines Threads in dem Durchgang, der delegierte, dem Schritt „Delegieren“; sein Anfang und sein Ende sind eigene Einträge, mit der Nummer des Threads (t1, t2, …), seinen Werkzeugen und seiner Antwort. Wähle einen Eintrag, um zu sehen, zu welchem Thread er gehört: Sein Kopf sagt etwa „Event 12 von 40 · Durchgang 1 · Thread t2“. Durchgänge, Tokens und Kosten des Laufs enthalten die seiner Threads.

Ein Lauf, der delegiert hat, zeigt seine Threads als Baum über der „Aktivität“: oben der Lauf („Lauf · Agent“ mit seinen Durchgängen), darunter jeder Thread mit Nummer und Titel, etwa „t1 · Agenda lesen“, seinem Status („Läuft“, „Erfolgreich“, „Fehler“, „Eskaliert“, „Abgebrochen“), wessen Rolle er leiht (ein Agent aus „Delegieren an“ oder „inline“), seinen Durchgängen, Tokens und Kosten. Wähle einen Thread, um nur seine Einträge zu sehen: „Aktivität · t1“ listet sie nach den eigenen Durchgängen des Threads, neue Einträge des Threads kommen live dazu, die anderer Threads bleiben weg, und seine Events nennen den Durchgang des Threads. Bei einem beendeten Lauf sichert „t1 als JSON exportieren“ dann nur die Events dieses Threads, in einer Datei `ergando-run-<nummer>-t1.json`. Wähle oben den Lauf, um wieder alles zu sehen. Am Telefon und auf dem Tablet, wo der Lauf als Blatt aufgeht, stehen Status und Zahlen eines Threads unter seinem Titel.

Ein Thread tut nie mehr, als der Lauf darf: Er nutzt nur die Werkzeuge, Empfänger und Ordner des Laufs, verengt durch den Agenten, dessen Rolle er leiht, und durch die Werkzeuge, die die Delegation nennt, und ein Recht, das dem Agenten inzwischen genommen wurde, gilt bei seinem nächsten Schritt. Er kann nicht weiter delegieren, nicht warten und nicht nachfragen, und ein Werkzeug unter „Freigabe nötig für“ bleibt beim Lauf. „Lauf abbrechen“ beendet auch seine Threads; eine Eskalation in einem Thread eskaliert den Lauf.

## Einen Lauf von Hand starten {#start}

„Lauf starten“ steht im Kopf von „Übersicht“ und „Läufe“ und an jedem Agenten.

1. Wähle den „Agent“. Angeboten werden nur Agenten, die gerade laufen dürfen; die mit einem Trigger auf einer manuellen Quelle stehen vorn.
2. Für einen solchen Agenten schreibst du den „Auftrag (optional)“ und fügst Dateien hinzu („Datei hierher ziehen“ oder „Datei wählen“), bis 100 Dateien und zusammen 10 MB.
3. Wähle „Lauf starten“.

Ein Agent mit Sandbox-Werkzeugen findet die Dateien im Lauf unter `input/`, und was er nach `output/` schreibt, kommt als Ergebnis zurück. Ein Agent ohne manuellen Trigger holt stattdessen in einem Durchlauf, was in seinen Quellen liegt.

## Live {#live}

Der Reiter „Live“ zeigt, was gerade passiert: „Durchlauf läuft“ oder „bereit“, die Warteschlange und die Zeit bis zum nächsten Poll. „Jetzt ausführen“ reiht einen Durchlauf über alle Quellen ein. Darunter stehen die laufenden Läufe, „Letzte Läufe“ (ein Klick zeigt die Werkzeugschritte eines Laufs) und das „Live-Protokoll“ des Servers.

Der Punkt im Kopf sagt „Live verbunden“. Reißt die Verbindung ab, behält die Liste ihren letzten Stand und bietet „Jetzt verbinden“; nach dem Verbinden kommt alles Verpasste genau einmal.

## Wartet auf dich {#waiting}

Der Reiter „Wartet auf dich“ sammelt, was einen Menschen braucht, die längste Wartezeit zuerst. Sein Zähler und der an „Läufe“ zählen alle drei Arten.

- **„Freigaben“:** Läufe, die vor einem Werkzeugaufruf warten, weil der Agent das Werkzeug unter „Freigabe nötig für“ nennt. Du siehst Gegenstand, „Durchgang“, „Bisher“, die Argumente, „Eingabe an den Agenten (freiwillig)“ und „Notiz zur Entscheidung (freiwillig)“. „Freigeben“ lässt den Aufruf laufen; der Agent liest deine Eingabe nach dem Ergebnis des Schritts. „Ablehnen“ lässt ihn aus: Das Modell erfährt, dass ein Mensch nein gesagt hat, liest deine Eingabe als Grund (ohne Eingabe deine Notiz) und macht weiter; ein Fast Path endet ohne den Schritt. Ein Fast Path hat kein Modell: Dort steht die Eingabe nur im Log des Laufs, und das Feld sagt das. Die Notiz steht immer im Log.
- **„Fragen“:** Läufe, deren Agent dich mit `human.ask` etwas gefragt hat und auf deine Antwort wartet. Du siehst die Frage, wie der Agent sie schrieb, ihre „Frist“, den Gegenstand, „Durchgang“ und „Bisher“. Mit Auswahl ist jede Antwort ein Knopf: Ein Klick sendet sie, zusammen mit dem, was du unter „Dazu (freiwillig)“ geschrieben hast. Ohne Auswahl schreibst du „Deine Antwort“ und wählst „Antworten“. Die erste Antwort zählt. Antwortet bis zur Frist niemand, geht der Lauf ohne Antwort weiter: Der Agent entscheidet selbst, soweit sein Auftrag es erlaubt, oder eskaliert.
- **„Eskalationen“:** Fälle, die ein Agent an einen Menschen gab, mit Grund, Gegenstand und „Offen seit“. Schreib eine „Notiz zur Auflösung“ und wähle „Auflösen“. Der Lauf bleibt eskaliert; deine Notiz steht in seinem Log.

„Lauf ganz öffnen“ zeigt den Lauf neben der Liste der Läufe; auch dort lässt sich eine Frage beantworten und ein Lauf, der auf eine Antwort wartet, abbrechen. Ein Lauf, der auf eine Freigabe oder eine Antwort wartet, gibt seinen Platz frei und zählt nicht als laufend; eine Nachricht an ihn wartet, bis er weitergeht.

Kann der Server Mails senden, bekommen die Adressen unter „Freigabe per Mail an“ (leer: die Adresse für Eskalationen) dazu eine Mail mit Links zum Freigeben und Ablehnen, jeder einmal benutzbar und 72 Stunden gültig. Ein Link öffnet eine Seite, die zeigt, was er entscheiden würde; erst ihr Knopf entscheidet, und „Eingabe an den Agenten“ geht mit beiden mit. Auch eine Frage kommt per Mail, mit einem Link, 72 Stunden gültig: Seine Seite zeigt die Frage mit ihrer Auswahl als Knöpfe oder ein Textfeld und „Antworten“; Öffnen antwortet nichts. Eine Antwort-Mail entscheidet nie und antwortet nie.

## Schlafende Läufe {#sleeping}

Ein Agent mit den Warte-Werkzeugen `wait.timer`, `wait.until` oder `wait.event` kann seinen Lauf schlafen legen; der Lauf „schläft“ und kostet so lange keine Tokens. Der Lauf sagt, bis wann, bei einem Wächter, wie oft er geprüft hat, bei einem Signal, auf welchen Schlüssel er wartet.

- „Jetzt wecken“ weckt ihn sofort.
- „Verlängern“ legt das Aufwachen „Um eine Stunde“, „Um einen Tag“ oder „Um drei Tage“ später, höchstens so weit, wie die „Längste Wartezeit“ des Agenten ab jetzt reicht (Vorgabe 7 Tage).
- Eine Nachricht an den Lauf weckt ihn ebenfalls, und er liest sie gleich.

Signale kommen über `runs.signal` oder über eine Webhook-Quelle mit „Signal aus dem Feld“; siehe [Quellen](sources.md#settings).

## Wartet auf Stapel {#batch}

Ein Lauf eines Triggers mit „Ohne Eile“ schickt jeden Modellaufruf in einen Stapel (siehe [Agenten](agents.md#triggers)). Bis die Antwort kommt, sagt sein Status „wartet auf Stapel“; er belegt so lange keinen Platz und kostet nichts, aber eine Schätzung seiner Tokens zählt schon im Tagesbudget des Agenten. Der Lauf sagt, welcher Durchgang wartet, wann er eingereicht wurde und in welchem Stapel, oder dass er mit dem nächsten Stapel hinausgeht, und bis wann er höchstens wartet.

- Die meisten Antworten kommen binnen einer Stunde, alle binnen 24 Stunden; dann geht der Lauf von selbst weiter, und sein nächster Durchgang geht wieder in einen Stapel.
- „Sofort statt im Stapel“ lässt den wartenden Durchgang sofort laufen, zum vollen Preis; eine spätere Antwort des Stapels zählt nicht mehr.
- Kommt keine Antwort (ein Fehler, ein abgelaufener Stapel), läuft der Durchgang einmal sofort, und der Lauf sagt es. Nach 25 Stunden ohne Antwort geschieht dasselbe.
- Eine Nachricht an den Lauf weckt ihn nicht: Sie geht mit dem nächsten Modellaufruf mit.
- Die Schätzung ist mehr, als der Durchgang braucht; ist seine Antwort gebucht, zählt nur, was er verbrauchte. Ein Agent nahe an seinem Token-Budget hört darum etwas früher auf, solange seine Durchgänge warten.
- „Lauf abbrechen“ beendet den Lauf; seine Anfrage geht nicht mehr hinaus, und ein Stapel, auf den niemand mehr wartet, wird abgebrochen.

In der Zusammenfassungszeile der Liste zählen diese Läufe zu den schlafenden („Schläft oder wartet auf Stapel“). Jeder Durchgang aus einem Stapel zeigt in den Zeilen des Laufs „(im Stapel)“ und was er sparte; „Kosten“ enthält den halben Preis.

## Über MCP und die CLI {#operations}

| Was | Operation | Remote-CLI |
|---|---|---|
| Liste, ein Lauf | `runs.list`, `runs.get`, `runs.events` | `ergando runs list --status failed`, `ergando watch <lauf>` |
| Freigeben, ablehnen | `runs.approve`, `runs.deny` | `ergando runs approve <lauf> --input "…" --note "…"` |
| Eine Frage beantworten | `runs.answer` | `ergando runs answer <lauf> --choice Archiv` |
| Eskalationen | `escalations.list`, `escalations.resolve` | `ergando escalations resolve <id> --note "…"` |
| Nachricht, wecken, verlängern | `runs.message`, `runs.wake`, `runs.extend` | `ergando runs extend <lauf> --by 1d` |
| Signal | `runs.signal` | `ergando runs signal --agent <agent> --key <schlüssel>` |
| Abbrechen, erneut versuchen | `runs.cancel`, `runs.retry` | `ergando runs retry <lauf>` |
| Export, Ergebnisse | `runs.export`, `runs.artifacts` | `ergando runs artifacts <lauf>` |
| Ein Thread | `runs.get` (`threads`), `runs.events` und `runs.export` mit `thread`, der Stream des Laufs mit `thread` | `ergando runs events <lauf> --thread t1`, `ergando watch <lauf> --thread t1` |
| Wartet auf Freigabe oder Antwort | `runs.list` und `runs.summary` mit `step` (`approval`, `question`) | `ergando runs list --status waiting_approval --step question` |
| Starten | `agents.run` | `ergando run <agent>` |

Die MCP-Werkzeuge heißen genauso, mit `_` statt `.`, etwa `runs_approve`.
