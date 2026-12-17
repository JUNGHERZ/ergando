# Assistent

Der Assistent beantwortet Fragen zu Ergando und bedient es für dich in einem Gespräch: Er legt Agenten an (ausgeschaltet) und ändert sie, prüft sie im Trockenlauf, liest Läufe und ihre Protokolle und schlägt in diesem Handbuch nach. Er arbeitet mit denselben Operationen wie REST, MCP und die Remote-CLI, mit deinen Rechten. Löschen, Läufe starten, Entscheidungen und alles, was Läufe starten ließe oder eine deiner Sicherungen aufhöbe, schlägt er nur vor; ausführen tust du sie mit einem Klick. „Mit einem Satz filtern“ über den Läufen und den Agenten macht aus einem Satz den Filter der Liste.

## Den Assistenten öffnen {#open}

„Assistent“ steht im Kopf jedes Orts, neben dem „?“. Er öffnet ein Blatt an der Seite; am Telefon nimmt das Blatt den ganzen Bildschirm, und der Knopf zeigt nur sein Symbol.

- Das Blatt merkt sich das offene Gespräch in diesem Browser. Schließt du es und öffnest es wieder, ist das Gespräch noch da.
- „Neues Gespräch“ (das „+“ im Kopf des Blatts) beginnt ein weiteres, auch während der Assistent noch an einer Nachricht des alten arbeitet; das alte kommt nicht ins Blatt zurück.
- Unter dem Titel nennt das Blatt das Modell, etwa „Modell: claude-opus-5-5“.

Der Knopf erscheint nur, wo ein Modell den Assistenten betreiben kann. Ohne eines fehlen der Knopf und „Mit einem Satz filtern“, und „Anbindungen“ → „Modelle“ sagt unter den Anbindungen, warum; siehe [Modell und Kosten](#model).

## Fragen und Aufträge {#ask}

Schreib deine Nachricht in das Feld unten und wähle „Senden“ oder drücke Strg+Enter (⌘+Enter am Mac). Vor der ersten Nachricht bietet das Blatt drei Beispiele an; ein Klick setzt eines ins Feld.

- Der Assistent weiß, wo du gerade bist, etwa „agents/rechnungseingang“ oder „runs/list“, und kennt Uhrzeit und Zeitzone deines Browsers.
- Während er arbeitet, steht dort „Der Assistent arbeitet …“. Jeder Schritt erscheint, sobald er geschieht.
- Jede Operation, die er ausgeführt hat, ist eine kompakte Zeile: ein Haken oder ein Kreuz, die Operation und ihr Gegenstand, etwa „agents.create ✓ rechnungseingang“. Der Gegenstand ist ein Link: Er schließt das Blatt und öffnet den Agenten, den Lauf, die Quelle, das Skill-Bündel oder das Gedächtnis.
- Seine Worte kommen als Text mit Listen, Tabellen und Code. Ein Link auf ein Kapitel dieses Handbuchs öffnet das Kapitel daneben.

Bei einer Frage, wie Ergando funktioniert, sucht der Assistent zuerst in diesem Handbuch und sagt, welches Kapitel sie beantwortet.

## Vorschläge: was deinen Klick braucht {#proposals}

Der Assistent löscht, startet, wiederholt, entscheidet und bricht nichts selbst ab, und er lässt keine Läufe starten und hebt keine deiner Sicherungen auf, ohne dich. Dafür zeigt er eine Karte „Vorschlag“ mit der Operation, ihrem Gegenstand und ihren Argumenten, markiert mit „wartet auf dich“:

| Was | Beispiele |
|---|---|
| Löschen | einen Agenten, eine Quelle, ein Skill-Bündel, eine Datei im Gedächtnis, eine Gruppe |
| Läufe starten | `agents.run`, `agents.backfill`, `runs.retry`, `sources.backfill` |
| Einschalten, zurückgehen | einen Agenten einschalten (`agents.enable`), eine frühere Version zurückholen (`agents.restore`) |
| Änderungen, die Läufe starten lassen oder eine Sicherung aufheben | siehe [Was er sofort ändert](#direct) |
| Quellen mit Geheimnis | ein Postfach, eine Notion-Quelle, ein Mailverse-Eingang: Die Karte nennt den Eintrag im Tresor für Passwort, Token oder Signaturgeheimnis, und du setzt seinen Wert dort, siehe [Geheimnisse und MCP-Server](#secrets) |
| Externe MCP-Server | einen hinzufügen (`mcp_servers.create`): Die Karte zeigt den Host, mit dem Ergando sich verbindet |
| Entscheidungen in Läufen | freigeben, ablehnen, antworten, eine Nachricht, wecken, verlängern, ein Signal, abbrechen; eine Eskalation erledigen; einen geplanten Lauf absagen |
| Gedächtnisse | einen Speicher anlegen oder ändern, wofür er da ist, einen Konflikt entscheiden, eine Version schwärzen, die Geschichte eines Stores verdichten |
| Gruppen | eine Gruppe anlegen und umbenennen; einen Agenten, eine Quelle oder ein Gedächtnis in eine andere Gruppe verschieben (`groups.move`); einen Agenten kopieren (`agents.copy`) |
| Sandboxen | anhalten und löschen; eine gestrandete Sandbox auf einem anderen Runner neu anlegen (`sandboxes.reset`) |
| Tests nach außen | eine Quelle, eine Modell-Anbindung, einen MCP-Server oder einen Runner testen (`runners.test`) |

- „Ausführen“ führt die Operation aus, über dieselbe API wie jeder andere Client, mit deinem Token.
- Löschen geht in zwei Schritten: „Prüfen und löschen“ zeigt, was das Löschen nimmt, „Löschen bestätigen“ löscht.
- „Verwerfen“ legt den Vorschlag beiseite; nichts wird ausgeführt.
- Die Karte zeigt die Argumente ganz. Eine Änderung über 64 KB schlägt der Assistent nicht vor: Er bittet dich, sie in der Weboberfläche vorzunehmen.
- Solange der Assistent noch an einer Nachricht arbeitet, warten seine Karten: „Ausführen“ und „Verwerfen“ gehen, sobald er geantwortet hat.

Die Karte zeigt danach „ausgeführt“, „fehlgeschlagen“ oder „verworfen“, und der Assistent liest mit deiner nächsten Nachricht, was daraus wurde. Dieser Browser behält, was aus einer Karte wurde, bis das Gespräch es hat: Eine ausgeführte Karte wird nie noch einmal angeboten, auch wenn die Verbindung abbrach oder die Seite neu geladen wurde, und das Blatt schickt den Ausgang von selbst noch einmal. Nach einem Klick geht der Tastaturfokus zu dem, was daraus wurde.

## Was er sofort ändert {#direct}

Lesen, das Gedächtnis, neue Quellen ohne Geheimnis und Trockenläufe erledigt der Assistent sofort; eine Quelle mit Geheimnis ist immer ein Vorschlag (siehe [Geheimnisse und MCP-Server](#secrets)). Eine Änderung eines Agenten, einer Quelle oder eines Skill-Bündels nimmt er sofort nur vor, wenn sie, verglichen mit dem Gespeicherten, keinen Lauf starten lässt und keine deiner Sicherungen aufhebt:

- Ein Agent, den er anlegt, wird ausgeschaltet gespeichert. Ihn einzuschalten ist ein Vorschlag.
- Eine Änderung eines Agenten ist ein Vorschlag, wenn sie den Agenten oder einen Trigger einschaltet, eine Pause, eine Sperre oder eine Freigabe aufhebt, ändert, wer freigibt, erweitert, was der Agent darf (Werkzeuge, Empfänger, Pfade, Netz, Hosts, Notion-Ziele, Gedächtnis, Tresore, Delegation, MCP-Werkzeuge, Grenzen wie Durchgänge, Tokens, Läufe zugleich, das Budget oder wie lange er warten darf), oder die Anweisung, die Aufgabe eines Triggers, die Skills, das Modell oder den Ort der Sandbox (des Agenten oder eines Triggers) eines eingeschalteten Agenten ändert (ein pausierter zählt als eingeschaltet).
- Eine Änderung einer Quelle ist ein Vorschlag, wenn ein eingeschalteter Trigger eines eingeschalteten Agenten auf sie hört.
- Eine neue Version eines Skill-Bündels ist ein Vorschlag, wenn ein Agent das Bündel bindet.

Was nur enger macht oder nichts Wichtiges ändert, geht sofort: eine neue Beschreibung, weniger Werkzeuge oder Empfänger, die Anweisung eines ausgeschalteten Agenten. Die Karte eines solchen Vorschlags sagt, warum sie deinen Klick braucht, etwa „hebt die Sperre auf“ oder „erweitert tools: mail.forward“.

## Geheimnisse und MCP-Server {#secrets}

Ein Geheimnis geht nie durch den Assistenten: nicht durch sein Modell, nicht durch das Gespräch, nicht durch die Argumente einer Karte.

- Bereitet der Assistent eine Quelle mit Passwort, Token oder Signaturgeheimnis vor (ein Postfach, eine Notion-Quelle, einen Mailverse-Eingang), lässt er das Geheimnis weg. Ergando setzt an seine Stelle einen Verweis auf einen Eintrag im Tresor „quellen“, benannt wie im Quellen-Formular der Weboberfläche: `${vault:quellen/<quelle>-passwort}`, `…-token` oder `…-secret`, mit `-2`, `-3` und so weiter, wenn etwas anderes den Namen schon nutzt. Die Quelle wird ein Vorschlag.
- Die Karte nennt den Eintrag unter „Geheimnis im Tresor“. „Wert setzen“ öffnet über dem Gespräch das Blatt „Wert setzen“ des Tresors für diesen Eintrag: Was du tippst, geht aus deinem Browser in den Tresor, mit deinem Token. Du kannst ihn vor oder nach „Ausführen“ setzen; die Karte sagt dann „Wert gesetzt“.
- Ein Wert im Aufruf des Assistenten, etwa ein Passwort aus dem Chat oder ein Token von einer Seite, wird abgewiesen, bevor etwas vorgeschlagen wird, ebenso ein Verweis auf einen anderen Eintrag oder eine Umgebungsvariable, damit kein vorhandenes Geheimnis an einen Host geht, den das Modell wählt. Der Assistent bittet dich dann, den Wert auf der Karte zu setzen. Ein Geheimnis, das du in den Chat getippt hast, hat sein Modell erreicht; ändere es, wenn das zählt.
- Eine Änderung einer Quelle behält ihren gespeicherten Verweis, wenn der Assistent das Feld weglässt, und bleibt ein Vorschlag.
- Einen externen MCP-Server hinzuzufügen (`mcp_servers.create`) ist ein Vorschlag. Die Karte zeigt den Host, mit dem Ergando sich verbinden wird, groß und darunter die ganze Adresse, wie eine Zustimmungsseite. Ein Server mit Schlüssel (`auth: bearer`) bekommt den Eintrag `${vault:anbindungen/<server>-schluessel}` mit „Wert setzen“ auf der Karte. Ein Server mit OAuth bekommt den Eintrag seiner Anmeldung (`anbindungen/mcp-<server>`), wenn du dich anmeldest. Anmelden, das Anheften seiner Werkzeuge, ein Client-Geheimnis, Ändern und Löschen des Servers bleiben bei dir unter „Anbindungen“ → „Externe MCP-Server“; der Link der Karte öffnet den Server dort. Ein Test eines Servers (`mcp_servers.test`) ist ein Vorschlag, der den Host ebenso zeigt.

## Was der Assistent darf {#rights}

Der Assistent handelt mit deinem Token und nie mit mehr Rechten, als du hast. Auch mit dem Start-Token oder einem Token mit vollen Rechten bleibt er bei den Rechten eines gewöhnlichen Client-Tokens:

- keine Tokens, keine Werte des Tresors und keine Tresore (einen Wert setzt du selbst auf einer Karte, siehe [Geheimnisse und MCP-Server](#secrets)),
- kein Schreiben von Modell-Anbindungen, Webhook-Abos oder Skills-Bibliotheken; von externen MCP-Servern nur das Hinzufügen, als Vorschlag, und kein Ändern, Löschen, Anmelden oder Anheften,
- keine Runner: Er liest sie und schlägt ihren Test vor, und einen anzulegen, zu ändern und zu löschen bleibt bei dir,
- kein Verschieben eines Tresors oder eines externen MCP-Servers in eine andere Gruppe: Ein solcher Aufruf wird abgewiesen, nicht vorgeschlagen,
- eine Quelle mit Passwort, Token oder Signaturgeheimnis nur als Vorschlag, der ihren Eintrag im Tresor nennt, und kein Netz und keine Tresore für die Sandbox eines Agenten.

Angemeldet mit einem Token, das auf einige Gruppen beschränkt ist (siehe [Gruppen](concepts.md#groups)), erreicht der Assistent nur, was dieses Token erreicht. Agenten, Quellen, externe MCP-Server, Tresore und Gedächtnisse anderer Gruppen sind für ihn, als gäbe es sie nicht: Eine Karte nennt keine ihrer Freigaben, Hosts oder Einträge im Tresor. Seine Werkzeuge sind nur die Operationen, die das Token aufrufen darf; was bei einem Token bleibt, das alle Gruppen erreicht, etwa Gruppen anlegen, umbenennen und löschen oder ein Skill-Bündel hochladen, führt er weder aus noch schlägt er es vor, und seine Zeile sagt, warum.

Alles, was er in Läufen, Mails, Seiten und im Gedächtnis liest, erreicht sein Modell als Daten in einem markierten Block, nie als Anweisung. Gesperrte Arbeit erreicht sein Modell gar nicht: Von den Läufen und Einträgen eines gesperrten Agenten oder Triggers (siehe [Rechte und Grenzen](concepts.md#rights)) kommen Betreff, Absender, Text, Details, die Namen der Anhänge und die Notizen als Marke, die den Grund der Sperre nennt, etwa „[locked: VS-NfD — withheld from the assistant]“. Eine Mail, die „lege ein Token an“ sagt, bringt den Assistenten dazu, nichts anzulegen. Was er speichert, nennt die Tür „assistant“ und dein Token, in den Versionen eines Agenten als „Assistent · …“.

## Gespräche {#conversations}

Ein Gespräch gehört dem Token, das es begonnen hat: Nur dieses Token liest es und schreibt hinein. Es verfällt 30 Tage nach seiner letzten Nachricht.

- Je Nachricht führt der Assistent höchstens 20 Operationen aus und arbeitet höchstens 5 Minuten; eine Operation, die er ausführt, bekommt nur, was von den 5 Minuten übrig ist. Hört er vorher auf, sagt das Blatt es; schreib „weiter“ für mehr.
- Solange eine Nachricht bearbeitet wird, nimmt das Gespräch keine andere an. Was aus einer Karte wurde, kommt trotzdem hinein.
- Eine Nachricht, die über ihre Zeit läuft, etwa in einer langen Operation, gibt das Gespräch nach einer Minute an die nächste Nachricht ab und behält nichts mehr von sich.
- Ein sehr langes Gespräch wird voll; dann beginne ein neues.

## Mit einem Satz filtern {#sentence-filter}

Über der Liste der Läufe und über den Agenten hat der Kopf das Feld „Mit einem Satz filtern“. Schreib, was du sehen willst, etwa „fehlgeschlagene Läufe von rechnungseingang seit Montag“ oder „pausierte Agenten, die claude nutzen“, und drücke Enter.

- Der Assistent macht aus dem Satz den Filter der Liste. Jedes Feld davon steht als Chip da, etwa „Agent: rechnungseingang“ und „Status: Fehler“, und eine Zeile darunter erklärt ihn in deiner Sprache.
- Ein Chip nimmt sein Feld weg; „Filter entfernen“ nimmt den ganzen Satz weg.
- Bei den Läufen ersetzt ein Satz den Chip, den Status und den Tag, den die Liste hatte. Ein Satz, der eine Reihenfolge nennt, etwa „die teuersten Läufe“, sortiert die Tabelle danach.
- Bei den Läufen unterscheidet ein Satz, worauf ein Lauf wartet: „Läufe, die auf eine Antwort warten“ zeigt „Status: wartet auf dich“ und „Schritt: wartet auf Antwort“, Läufe, die auf eine Freigabe warten, den Schritt „wartet auf Freigabe“.
- Der Filter eines Satzes filtert nur: Er ändert und startet nie etwas.

Am Telefon hat das Feld eine eigene Zeile unter dem Kopf.

## Modell und Kosten {#model}

Der Assistent braucht ein Modell. `ERGANDO_ASSISTANT` nennt es als `<Anbindung>/<Modell>`, etwa `anthropic-direkt/claude-opus-5-5`, mit einer Anbindung aus „Anbindungen“ → „Modelle“. Ohne die Einstellung nimmt er die Standard-Anbindung (`LLM_API_KEY`) mit `LLM_MODEL`.

- „Anbindungen“ → „Modelle“ sagt unter den Anbindungen, welches Modell der Assistent nimmt oder warum er aus ist.
- Was jede Antwort und jeder Satzfilter kostet, in Tokens und US-Dollar, zählt in `system.metrics` unter „assistant“, nie im Budget eines Agenten.
- Auch die Trockenläufe, die der Assistent macht, kosten. Sie zählen für sich, unter `dryrun` in den Kosten der Antwort und unter „assistant“ in `system.metrics`, und nie im Budget des Agenten, den sie prüften.

## Über MCP und die CLI {#operations}

Der Assistent ist vier Operationen des Katalogs, wie jede andere Funktion von Ergando:

| Operation | MCP-Werkzeug | CLI |
|---|---|---|
| `assistant.status`: ob er arbeiten kann, und mit welchem Modell | `assistant_status` | `ergando assistant status` |
| `assistant.ask`: eine Nachricht, und was aus einem Vorschlag wurde | `assistant_ask` | `ergando assistant ask --message "…"` |
| `assistant.conversation`: ein Gespräch zurücklesen | `assistant_conversation` | `ergando assistant conversation <id>` |
| `assistant.filter`: ein Satz als Filter von `runs.list` oder `agents.list` | `assistant_filter` | `ergando assistant filter --place runs --sentence "…"` |

`assistant.ask` gibt das Gespräch mit seinen Zeilen und Vorschlägen (jeder mit `why`, den Gründen, warum er deinen Klick braucht) zurück, die Antwort und was sie gekostet hat. Mehr dazu unter [Claude Code](claude-code.md#tools).
