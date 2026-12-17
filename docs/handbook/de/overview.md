# Übersicht

Die Übersicht ist die Startseite von Ergando: die Zahlen von heute, was auf dich wartet, die Tagesbudgets und die Läufe der Woche und des Monats. Jede Zahl öffnet die Läufe dahinter, mit dem passenden Filter. Ihr zweiter Reiter, „Prozess“, zeigt, wie deine Quellen, Trigger, Agenten und das, was sie nutzen, zusammenhängen und wo gerade Läufe arbeiten; siehe [Prozess](#process).

## Der Kopf {#head}

Der Kopf zeigt den Titel „Übersicht“ und das heutige Datum. Fährst du mit der Maus über das Datum, siehst du Betriebsart und Standardmodell, etwa „Betriebsart fake · Standardmodell claude-opus-5-5“. „Lauf starten“ öffnet das Blatt für einen Lauf von Hand; siehe [Läufe](runs.md#start). „Assistent“ neben dem „?“ öffnet den [Assistenten](assistant.md), der Fragen zu Ergando beantwortet und es für dich bedient.

„Heute“, die Woche und der Monat folgen dem Kalender und der Zeitzone deines Browsers, wie der Chip „Heute“ in der Liste der Läufe. Nur das Tagesbudget rechnet nach UTC.

## Die vier Kennzahlen {#figures}

Oben stehen vier Kennzahlen:

| Kennzahl | Was sie zählt |
|---|---|
| „Läufe heute“ | Läufe, die heute begonnen haben, mit kleinen Säulen: „Läufe je Stunde, letzte 8 Stunden“. |
| „Laufen gerade“ | Läufe, die in diesem Moment arbeiten, aus der Live-Verbindung. Ein Lauf, der auf eine Freigabe wartet oder schläft, zählt nicht mit. |
| „Kosten heute“ | Was die Läufe von heute gekostet haben, in US-Dollar. Läufe ohne bekannte Kosten fehlen darin. |
| „Aus dem Cache, 7 Tage“ | Der Anteil der Eingabe-Tokens, den die Modell-Anbindung aus ihrem Cache las, mit einem Meter. Ein hoher Anteil heißt: günstiger und schneller. |

Wähle eine Kennzahl, um den Ort zu öffnen, den sie zählt. „Läufe heute“ etwa öffnet die Liste der Läufe mit dem Chip „Heute“.

## Wartet auf dich {#waiting}

Die leuchtende Karte „Wartet auf dich“ nennt die Läufe, die auf eine Freigabe warten, und die offenen Eskalationen, etwa „2 warten“. Jede Zeile öffnet unter „Läufe“ den Reiter „Wartet auf dich“, wo du entscheidest. „Alle ansehen“ öffnet den ganzen Reiter. Wartet nichts, steht dort „Gerade wartet nichts auf dich.“

Darunter nennt „Wartet auf …“ die schlafenden Läufe, den frühesten zuerst, jeden mit dem, worauf er wartet:

- „schläft bis …“: ein Wecker,
- „prüft bis spätestens …“: ein Wächter, der eine Bedingung prüft,
- „wartet auf ein Signal bis spätestens …“: ein Signal von außen.

Eine Zeile öffnet den Lauf neben der Liste der Läufe. Dort weckst du ihn sofort oder verlängerst seinen Schlaf; siehe [Läufe](runs.md#sleeping).

Am Telefon steht „Wartet auf dich“ ganz oben.

## Tagesbudget {#budget}

„Tagesbudget je Agent“ zeigt einen Meter für jeden Agenten mit Tagesbudget: die heute verbrauchten Läufe oder Tokens gegen die Grenze. Solange Durchgänge von Läufen ohne Eile in einem Stapel warten, sagt die Zeile auch, wie viele Tokens sie vorgemerkt haben, und der Meter zählt sie mit. Der Hinweis „setzt um 00:00 UTC zurück“ erinnert daran, dass der Budgettag nach UTC geht. Ohne jedes Budget steht dort „Kein Agent hat ein Tagesbudget.“

Erreicht ein Agent sein Budget, warten seine neuen Läufe bis zum nächsten UTC-Tag in der Warteschlange. Alle anderen Agenten arbeiten weiter. Das Budget stellst du im Formular des Agenten unter „Budget“ ein; siehe [Agenten](agents.md#form).

## Die Woche {#week}

„Status diese Woche“ zeigt die Läufe der laufenden Woche als Verteilung nach Status, mit dem Anteil der schlicht erledigten. Wähle einen Teil, um die Liste der Läufe mit diesem Status zu öffnen; ein Chip „Status: …“ zeigt den Filter und nimmt ihn wieder weg.

„Cache-Trefferquote je Agent“ zeigt je Agent den Anteil aus dem Cache über sieben Tage. „ohne Angabe“ steht bei einem Agenten, dessen Läufe keine Cache-Zahlen melden.

## Der Monat {#month}

„Läufe je Tag“ ist ein Kalender des Monats. Jeder Tag zeigt je Art des Endes eine Zahl:

- grün: Läufe, die schlicht endeten,
- gelb: eskalierte Läufe,
- rot: gescheiterte Läufe,
- blau: Läufe, die Zeitpläne noch starten werden (geplant).

„Voriger Monat“, „Nächster Monat“ und „Heute“ blättern im Kalender. Wähle eine Zahl, um genau diese Läufe des Tages in der Liste der Läufe zu öffnen. Der Chip „Tag: …“ nimmt den Tag wieder weg; ein Status-Chip der Liste beendet beide Filter.

Am Telefon entfällt der Monat.

## Prozess {#process}

Der Reiter „Prozess“ im Kopf der Übersicht zeigt deinen Aufbau als Graph, in vier Spalten von links nach rechts:

- „Quellen“: woher Arbeit kommt, etwa ein Postfach, ein Zeitplan oder ein Webhook, mit den Items des Zeitraums.
- „Trigger“: welchen Agenten eine Quelle startet, und wie: über den Fast Path, etwa „Fast Path: weiterleiten“, oder über das Modell.
- „Agenten“: mit Modell, ihren Läufen und dem Tagesbudget von heute.
- „Werkzeuge & Bausteine“: was die Agenten nutzen, gruppiert in Werkzeugfamilien (Mail, Ablage, Sandbox, Notion, Gedächtnis und mehr), externe MCP-Server, Gedächtnisse, Skill-Bundles, Notion-Ziele und Tresore.

Linien verbinden die Knoten. Je dicker eine Linie, desto mehr Läufe gingen im Zeitraum über sie; die Zahl an ihrem Ende, vor dem Knoten, zu dem sie führt, zählt sie. An einem Gedächtnis sagt die Linie „liest“ oder „schreibt“, so wie die Zugriffsliste des Stores es dem Agenten lässt: „liest (Zugriffsliste)“, wo der Agent ihn zum Schreiben bindet und die Liste ihn nur lesen lässt, und keine Linie, wo die Liste ihm nichts lässt. Eine gestrichelte Linie führt zu etwas, das aus ist oder fehlt.

Jeder Knoten hat einen Statuspunkt. Ist etwas nicht schlicht in Ordnung, sagt der Knoten es auch in Worten, etwa „aus“, „pausiert“, „nicht angeheftet“ bei einem MCP-Server, dessen Werkzeuge noch niemand angeheftet hat, oder „fehlt“ bei einer Quelle, die ein Trigger nennt, die es aber nicht gibt.

**Was jetzt läuft.** Eine Linie, auf der gerade ein Lauf arbeitet, bewegt sich, und an ihren Knoten pulsiert ein Punkt; die Knoten sagen dazu „1 läuft“. Über dem Graphen nennt „Jetzt“ die Läufe, die arbeiten, auf eine Freigabe warten oder schlafen, jeden mit seinem Schritt, etwa „Werkzeug mcp.wiki.suchen“ oder „wartet auf Freigabe von mail.forward“. Wähle einen, um den Lauf zu öffnen. Der Graph folgt der Live-Verbindung: Ein Lauf, der beginnt oder endet, zeigt sich sofort, und die Zahlen werden höchstens alle 10 Sekunden neu gelesen. Wünscht dein System weniger Bewegung, stehen die Linien still, und nur Punkte und Worte zeigen, was läuft.

**Filter.** „Alle Agenten“ öffnet ein Menü, das den Graphen auf einen Agenten eingrenzt, mit seinen Triggern, deren Quellen und dem, was er nutzt. „24 Stunden“ und „7 Tage“ wählen den Zeitraum der Zahlen. Die Übersicht behält beides, während du dir andere Orte ansiehst.

**Einzelheiten und Orte.** Zeig auf einen Knoten oder erreiche ihn mit der Tab-Taste, um seine Einzelheiten zu sehen: einen Trigger als Satz, etwa „Wenn in „eingang“ eine Mail kommt, nur wenn der Betreff „Rechnung“ enthält → Fast Path: weiterleiten“, die Läufe nach ihrem Ende und womit er verbunden ist. Die übrigen Linien treten dabei zurück. Wähle einen Knoten, um seinen Ort zu öffnen:

| Knoten | Öffnet |
|---|---|
| Eine Quelle | die Quelle unter [Bausteine](sources.md) |
| Ein Trigger | die Liste der Läufe dieses Triggers, mit dem Chip „Trigger: Agent / Trigger“; der Chip nimmt den Filter wieder weg |
| Ein Agent | den Agenten unter [Agenten](agents.md); „Läufe“ an seinem Knoten öffnet seine Läufe mit dem Chip „Agent: …“ |
| Ein externer MCP-Server | den Server unter [Anbindungen](connections.md#external-mcp-servers) |
| Ein Gedächtnis, ein Skill-Bundle, ein Tresor | seinen Ort unter Bausteine |

Eine Werkzeugfamilie öffnet nichts; ihre Einzelheiten nennen die Werkzeuge, die die Agenten nutzen dürfen.

Am Telefon und in schmalen Fenstern stehen die Spalten untereinander, von den Quellen hinunter zu den Werkzeugen, ohne Linien. Jeder Knoten sagt dann in Worten, womit er verbunden ist, etwa „von eingang an rechnung“ oder „genutzt von rechnung, auswertung“.

## Über MCP und die CLI {#operations}

Die Übersicht liest alle ihre Zahlen mit einem Aufruf von `system.metrics` (MCP-Werkzeug `system_metrics`), nach dem Kalender einer Zeitzone: `ergando system metrics --tz Europe/Berlin`. `runs.summary` fasst die Läufe eines beliebigen Filters zusammen, so wie die Zusammenfassungszeile der Liste der Läufe: `ergando runs summary --agent <name> --since 2026-12-01T00:00:00Z`.

Der Reiter „Prozess“ liest `system.graph` (MCP-Werkzeug `system_graph`): die Knoten, die Linien mit den Zahlen eines Zeitraums von 1 bis 168 Stunden (Vorgabe 24) und die Läufe, die gerade arbeiten, für alle Agenten oder einen: `ergando system graph --hours 168 --agent <name>`.
