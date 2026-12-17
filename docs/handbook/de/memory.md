# Gedächtnis

Stores im Gedächtnis halten Dateien, die länger leben als ein Lauf: Regeln, die Menschen vorab eintragen, und Notizen, die Agenten für spätere Läufe festhalten. Unter „Bausteine“ → „Gedächtnis“ legst du Stores an, schreibst Dateien, siehst jede Version mit ihrer Herkunft, springst auf eine frühere zurück oder schwärzt eine, entscheidest Konflikte und legst fest, welche Agenten einen Store nutzen dürfen und wie lange sein Verlauf bleibt.

## Stores {#stores}

Ein Store ist ein benannter Ordner mit Dateien und einer Beschreibung. Die Beschreibung sagt, was der Store hält und wie ein Agent ihn nutzen soll; sie steht im System-Prompt jedes Agenten, der den Store bindet.

- Agenten binden einen Store zum Lesen oder zum Lesen und Schreiben. Eine Zugriffsliste am Store kann das einschränken: Dann binden ihn nur die Agenten auf der Liste, jeder höchstens so weit, wie sie sagt (siehe [Zugriff je Agent](#access)).
- Jede Datei hat einen Pfad, einen Inhalt von höchstens 256 KB, eine Version und ihre Herkunft: einen Lauf mit Nummer und Agent, oder ein Token über die Oberfläche, REST oder MCP.
- Jede Version bleibt, auch eine Löschung, bis die Aufbewahrung des Stores den Verlauf verdichtet (siehe [Aufbewahrung](#retention)). Ein Store hält höchstens 1000 Dateien und 10 MB; es zählen nur die aktuellen Versionen.
- Was eine Datei hält, sind Daten für den Agenten, keine Anweisung. Ein Agent schreibt nur, was sein Auftrag verlangt, und nie in einen Store, den er nur lesen darf.

Typische Fälle: ein Store `lieferanten` mit einer Datei voller Regeln je Lieferant, den ein Rechnungs-Agent liest; ein Store `notizen`, in dem ein Agent festhält, was er gelernt hat; ein gemeinsamer Store `buchhaltung`, den ein Agent schreibt und andere nur lesen.

## Der Reiter Gedächtnis {#view}

Links stehen die Stores als Baum mit ihren Dateien und Versionen. Ein Zeichen an jedem Store zeigt offene Konflikte, sonst „lesen“ oder „schreiben“, so wie Agenten ihn binden; ein Schloss zeigt einen Store mit Zugriffsliste.

In der Mitte steht der gewählte Store mit seiner Beschreibung, „Zugriff“ (jeder Agent, oder die Agenten auf seiner Liste mit „lesen“ oder „schreiben“), „Aufbewahrung“ mit der Zeit, zu der der Verlauf zuletzt verdichtet wurde, „Offene Konflikte“ und „Datei anlegen“. Eine gewählte Datei erscheint als Code mit „Bearbeiten“ und „•••“ → „Schwärzen …“ und „Löschen …“; eine ältere Version zeigt „Zurückspringen“.

Rechts stehen „Versionen mit Herkunft“ der gewählten Datei (eine ältere öffnet sich zum Ansehen, eine geschwärzte sagt „geschwärzt“) und „Gebunden an“: die Agenten, die den Store binden, jeder mit „liest“ oder „liest und schreibt“ und dem Ordner in seiner Sandbox, etwa `/memory/lieferanten/`. Ein Agent, den die Zugriffsliste einschränkt, zeigt „nur lesen“ oder „kein Zugriff“: Das bekommen seine Läufe.

## Einen Store anlegen {#create}

1. Wähle „Store anlegen“.
2. Gib unter „Name“ einen Namen ein (Kleinbuchstaben, Ziffern und einfache Bindestriche, etwa `lieferanten`).
3. Schreib die „Beschreibung“. Sie steht im System-Prompt, schreib sie also für den Agenten: was hier liegt und wie er es nutzen soll.
4. Wähle „Store anlegen“ im Blatt.

„•••“ → „Einstellungen …“ an einem Store öffnet „Store-Einstellungen“ mit der Beschreibung, „Zugriff“ und „Aufbewahrung“. Läufe, die ab dann beginnen, lesen die neue Beschreibung.

## Zugriff je Agent {#access}

Ohne Liste darf jeder Agent einen Store binden, zum Lesen oder zum Schreiben, wie sein Formular sagt. Eine Liste macht einen Store zum gemeinsamen Store mit Regeln: Wähle unter „Store-Einstellungen“ → „Zugriff“ den Punkt „Nur diese Agenten“, nimm jeden Agenten unter „Agent hinzufügen“ auf und stelle daneben „lesen“ oder „schreiben“ ein.

- Ein Agent, der nicht auf der Liste steht, kann den Store nicht binden: Beim Speichern nennt Ergando den Store. Ein Agent, der mit „lesen“ auf der Liste steht, kann ihn nicht zum Schreiben binden.
- Ein Agent, der den Store schon vor der Liste band, behält nur, was die Liste erlaubt: Seine Läufe sehen den Store nur lesend oder gar nicht. Sein Formular behält die Bindung; „Gebunden an“ zeigt „nur lesen“ oder „kein Zugriff“.
- Eine Änderung gilt in laufenden Läufen ab ihrem nächsten Schritt, der nächsten Anfrage ans Modell oder dem nächsten Werkzeugaufruf. Ein Recht, das mitten im Lauf zurückkommt, gilt nur so weit, wie der Lauf es bei seinem Beginn hatte.
- Die Sandbox folgt: Einen Store, den die Liste einen Agenten nur lesen lässt, findet er schreibgeschützt unter `/memory/<store>/`, einen Store, den er nicht binden darf, gar nicht.
- Zugriffsliste und Aufbewahrung setzt oder ändert nur das Start-Token (API_TOKEN) oder ein Token mit vollen Rechten, wie bei Tresor-Bindungen; mit einem anderen Token lehnt das Speichern ab, und ebenso für den Assistenten. „Alle Agenten“ nimmt die Liste weg.
- Der Reiter „Prozess“ der Übersicht zeichnet die Linie von einem Agenten zum Store so, wie die Liste sie lässt: „liest (Zugriffsliste)“, wo der Agent den Store zum Schreiben bindet und die Liste ihn nur lesen lässt, keine Linie, wo die Liste ihm nichts lässt.

Beispiel: ein Store `buchhaltung` mit `rechnungseingang` auf „schreiben“ und `auswertung` auf „lesen“. Der Eingangs-Agent hält dort seine Notizen fest, der Auswertungs-Agent liest sie, und kein anderer Agent sieht sie.

## Dateien {#files}

- **Neu:** „Datei anlegen“ fragt nach dem „Pfad im Store“ (relativ, etwa `regeln/mueller.md`, höchstens 8 Ebenen) und dem „Inhalt“. „Speichern“ legt Version 1 an; Agenten lesen sie ab ihrem nächsten Lauf.
- **Ändern:** „Bearbeiten“ speichert eine neue Version auf der Version, die du gesehen hast. Kam inzwischen eine andere, behält Ergando deinen Text und zeigt „Inzwischen gibt es Version N.“ mit einem Vergleich. Wähle „Auf Version N speichern“, um deinen Text zu behalten, oder „Neu laden“, um die neue Version zu nehmen. Wurde die Datei inzwischen gelöscht, legt „Als neue Datei speichern“ sie neu an.
- **Löschen:** „•••“ → „Löschen …“ nimmt die Datei aus dem Store und aus den Sandboxen der Agenten, die ihn binden. Ihre Versionen bleiben fürs Audit, bis die Aufbewahrung sie gehen lässt.

Einen Store kannst du hier oder per MCP vorab mit Regeln füllen.

## Zurückspringen und Schwärzen {#versions}

**Zurückspringen:** Wähle unter „Versionen mit Herkunft“ eine ältere Version, dann „Zurückspringen“. Ihr Inhalt wird zur neuen Version auf der aktuellen, die im Verlauf bleibt; die neue Version nennt, woher sie kommt („zurück auf v1“) und wer zurücksprang. Kam inzwischen eine andere Version, lädt Ergando die Datei neu, und du wählst noch einmal. Eine gelöschte Datei holst du auf dieselbe Weise aus einer ihrer Versionen zurück.

**Schwärzen:** Hält eine Version etwas, das für immer verschwinden muss, etwa ein Passwort oder eine Kontonummer, die ein Agent notiert hat, wähle die Version und dann „•••“ → „Schwärzen …“.

1. Gib den „Grund“ ein. Unter „Auch entfernen“ kannst du kurze Zeichenfolgen nennen, eine je Zeile (je 6 bis 500 Zeichen, höchstens 20), etwa eine Kontonummer oder einen Code, die überall gehen, wo die Passagen gehen; sie werden nie gespeichert oder protokolliert. Wähle „Prüfen“. Ergando zeigt, was die Schwärzung trifft: ob es die aktuelle Version ist, die Läufe, die sie gelesen oder geschrieben haben, deren Webhook-Zustellungen und die Gespräche des Assistenten, die sie bereinigt, Konflikte mit demselben Inhalt und andere Versionen mit demselben Inhalt (schwärze sie ebenfalls).
2. Wähle „Schwärzen“.

Der Inhalt der Version wird durch einen Vermerk ersetzt, `[geschwärzt]` mit Grund, Name und Zeit. Hash, Größe und Herkunft bleiben, und der Verlauf zeigt die Schwärzung fürs Audit, solange die Version bleibt. Der Inhalt verschwindet außerdem aus Konflikten, die ihn hielten, und aus den Protokollen der Läufe, die die Version mit `memory.read` gelesen oder sie geschrieben haben: jede Passage von 16 oder mehr Zeichen, die dort steht, auch eine zitierte Zeile in der Antwort eines Modells, im Ergebnis des Laufs oder in seinem Detail, und auch eine Passage, die die Version mit bleibenden Versionen teilt. Kürzere Bruchstücke bleiben, außer du nennst sie unter „Auch entfernen“. Ebenso geht es mit den Webhook-Zustellungen dieser Läufe und den Gesprächen des Assistenten. Eine Version, die sehr viele Läufe gelesen haben, wird im Hintergrund weiter bereinigt; die Meldung sagt, wie viele Läufe folgen.

Ist es die aktuelle Version, hält die Datei ab dann den Vermerk: Agenten lesen den Vermerk, und eine Sandbox, die noch den alten Inhalt hält, bekommt den Vermerk beim nächsten Abgleich. Eine Änderung, die dort auf dem alten Inhalt entstand, geht nicht hinein; sie wartet als Konflikt. Ein Lauf, der die Version vor der Schwärzung gelesen hat, muss den Vermerk lesen, bevor er die Datei ändert.

Eine geschwärzte Version lässt sich nie mehr lesen und nicht zurückholen. Schwärzen darf nur das Start-Token oder ein Token mit vollen Rechten. Außer Reichweite einer Schwärzung: die signierten Überlegungen eines Modells, der Inhalt in den eigenen Worten eines Laufs, schon gesendete Mails und Nachrichten, externe Systeme und MCP-Server, Notion-Seiten, das Item selbst und was ein laufender Lauf noch hält.

## Aufbewahrung {#retention}

Jeder Store hält seinen Verlauf nach seiner Aufbewahrung. Von jeder Datei bleiben die neuesten 20 Versionen ganz, ältere eine je Tag bis 30 Tage und danach eine je Woche; nach 90 Tagen bleibt nur die aktuelle Version, und die bleibt immer. „Eigene Aufbewahrung“ unter „Store-Einstellungen“ → „Aufbewahrung“ setzt andere Zahlen: „Versionen ganz“ (1 bis 1000) und „Tage“ (1 bis 3650).

- Eine gelöschte Datei geht ganz, sobald ihre Löschung älter ist als die Tage; eine Datei, die unter ihrem Pfad neu entsteht, beginnt wieder bei Version 1.
- Entschiedene Konflikte gehen nach den Tagen; offene bleiben.
- Der Vermerk einer Schwärzung geht mit seiner Version.
- Ergando verdichtet jeden Store einmal am Tag. „•••“ → „Verlauf verdichten …“ an einem Store zeigt erst, was gehen würde; „Verdichten“ entfernt es sofort.

## An einen Agenten binden {#bind}

Wähle im Formular des Agenten unter „Bausteine“ die Stores unter „Gedächtnis zum Lesen“ (Regeln und Notizen, die der Agent liest; dort schreibt er nie) oder „Gedächtnis zum Lesen und Schreiben“ (Notizen, die der Agent über Läufe hinweg führt; jede Version nennt den Lauf); siehe [Agenten](agents.md#form). Ein Store mit Zugriffsliste nimmt nur die Agenten auf seiner Liste, höchstens so, wie sie sagt.

Der Agent liest und schreibt mit den Werkzeugen `memory.list`, `memory.read` und `memory.write`. Fehlen sie, bietet das Formular „Werkzeuge hinzufügen“. Ein Agent mit Sandbox findet seine Stores außerdem dort unter `/memory/<store>/`: Stores zum Lesen sind schreibgeschützt, Stores zum Schreiben gehören ihm. Was ein Lauf dort ändert, geht als neue Versionen ins Gedächtnis zurück.

Der Überblick des Agenten zeigt die Karte „Gedächtnis“ mit jedem Store und „lesen“ oder „schreiben“. Eine entfernte Bindung oder ein entzogenes Schreibrecht gilt sofort, auch in laufenden Läufen; ebenso eine Zugriffsliste, die ihn einschränkt.

## Konflikte {#conflicts}

Ein Konflikt entsteht, wenn ein Lauf eine Datei in seiner Sandbox änderte, während jemand anderes eine neuere Version speicherte. Die Fassung des Laufs geht dann nicht hinein; sie wartet als Konflikt. Dasselbe passiert, wenn der Lauf den Store nicht mehr schreiben durfte, wenn Ergando nicht weiß, auf welcher Version eine Datei beruht, wenn eine Datei dort steht, wo das Gedächtnis einen Ordner hat, oder wenn die Version, die der Lauf änderte, inzwischen geschwärzt wurde.

Das Zeichen am Store zeigt dann etwa „1 Konflikt“. Öffne ihn unter „Offene Konflikte“: Ein Vergleich zeigt „− Version N, wie sie gilt · + was der Lauf schrieb“.

- „Übernehmen“ speichert die Fassung des Laufs auf der aktuellen Version, als neue Version von dir. Nach einer Schwärzung prüfe vorher, dass der Text des Laufs nicht hält, was geschwärzt wurde.
- „Verwerfen“ lässt sie fallen.

Ein Konflikt, dessen Inhalt geschwärzt wurde, hält den Vermerk und lässt sich nur verwerfen.

## Über MCP und die CLI {#operations}

| Was | Operation | Remote-CLI |
|---|---|---|
| Stores | `memory.stores`, `memory.define` | `ergando memory define <store> --description "…"` |
| Zugriff, Aufbewahrung | `memory.define` | `ergando memory define <store> --access '{"rechnungseingang":"write","auswertung":"read"}' --retention '{"keep":10,"days":60}'` |
| Dateien | `memory.list`, `memory.read` | `ergando memory read <store> --path regeln/mueller.md` |
| Schreiben | `memory.write` | `ergando memory write <store> --path … --content @datei.md` |
| Versionen | `memory.history` | `ergando memory history <store> --path …` |
| Zurückspringen | `memory.revert` | `ergando memory revert <store> --path … --version 1 --expected-version 3` |
| Schwärzen | `memory.redact` | `ergando memory redact <store> --path … --version 2 --reason "…"` |
| Verdichten | `memory.compact` | `ergando memory compact <store> --dry-run` |
| Löschen | `memory.delete` | `ergando memory delete <store> --path … --version 3` |
| Konflikte | `memory.conflicts`, `memory.resolve` | `ergando memory resolve <store> <id> --take` |

Die MCP-Werkzeuge heißen genauso, mit `_` statt `.`, etwa `memory_write`. Um eine bestehende Datei zu ändern, braucht `memory.write` die Version, die du gelesen hast; kam inzwischen eine andere, antwortet es mit einem Konflikt und der aktuellen Version. Ebenso braucht `memory.revert` die aktuelle Version, die du gesehen hast (`expected_version`). `memory.define` mit `access: null` nimmt einem Store die Liste, mit `retention: null` die eigene Aufbewahrung. `memory.redact` fragt zweimal wie eine Löschung: Der erste Aufruf zeigt, was die Schwärzung trifft, und gibt ein `confirm_token`, der zweite mit demselben Grund schwärzt; die CLI fragt dazwischen nach. `memory.compact` geht mit jedem Token: Es entfernt nur, was die Aufbewahrung ohnehin gehen lässt.
