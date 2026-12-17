# Skills

Ein Skill-Bündel gibt Agenten Wissen und Skripte im offenen Agent-Skills-Format mit. Unter „Bausteine“ → „Skills“ lädst du Bündel als ZIP hoch, liest ihre Dateien und Versionen, siehst, ob ihre Werkzeuge zu den Agenten passen, die sie nutzen, und lädst sie wieder herunter. Bündel können auch aus einer Skill-Bibliothek in Notion kommen, die sie freigibt und zurückzieht.

## Skill-Bündel {#bundles}

Ein Bündel ist ein Ordner mit einer `SKILL.md` ganz oben: Frontmatter (`name`, `description`, `allowed-tools` und einige mehr) und Markdown-Text. Daneben dürfen `scripts/`, `assets/` und `references/` liegen. Eine Version hat höchstens 10 MB.

- Der Text der `SKILL.md` steht im System-Prompt jedes Agenten, der das Bündel bindet, nach dem Auftrag des Agenten und dem Auftrag des Triggers.
- In der Sandbox des Agenten liegen die Dateien des Bündels schreibgeschützt unter `/skills/<name>`; dort lassen sich Skripte und Vorlagen nutzen. Siehe [Sandbox](sandbox.md#folders).
- `allowed-tools` nennt die Werkzeuge, die das Bündel braucht. Ob und mit welchen Rechten ein Bündel zum Einsatz kommt, entscheiden der Agent und seine Trigger, nicht das Bündel.
- Jede inhaltliche Änderung ergibt eine neue Version; derselbe Inhalt ergibt keine.

## Der Reiter Skills {#view}

Links stehen die Bündel. In der Mitte zeigt das gewählte Bündel Name, Version und Knöpfe in einer Zeile, darunter seine Beschreibung in zwei Zeilen; „Mehr anzeigen“ zeigt den Rest, „Weniger anzeigen“ klappt ihn wieder ein. Darunter stehen seine Dateien als Baum, mit ganzen Namen und Größen; eine gewählte Datei öffnet sich unter dem Baum als Code. Begänne ihr Code unterhalb dessen, was du siehst, rollt er zu dir herauf; die Tastatur bleibt im Baum, so wählst du die nächste Datei mit den Pfeiltasten und der Eingabetaste. Eine Binärdatei oder eine sehr große Datei zeigt nur ihre Größe.

Rechts stehen „Größe der Version“, „allowed-tools“ (oder „Keine: Das Bündel verlangt keine Werkzeuge.“), „Verwendet von“ und „Versionen“ mit Zeit und Herkunft. Auch eine ältere Version lässt sich lesen.

Für die aktuelle Version sagt oben ein Hinweis, ob die Verengung eingehalten ist: „Verengung eingehalten: allowed-tools liegt in den Werkzeugen von …“ oder „Verengung verletzt:“ mit dem, was welchem Agenten fehlt. Nutzt noch kein Agent das Bündel, sagt er, dass die Prüfung folgt, sobald einer es bindet.

## Hochladen {#upload}

1. Wähle „Bündel hochladen“ im Kopf der Liste. Für ein vorhandenes Bündel wählst du „Neue Version hochladen“ in seinem Kopf (in einem schmalen Kopf, auch in der mittleren von drei Spalten, „Neue Version“); dann nimmt das Blatt nur dieses Bündel.
2. Zieh ein ZIP auf „ZIP hierher ziehen“ oder wähle eines. Es enthält ein Bündel, bis 10 MB.
3. Ergando prüft, bevor es etwas speichert, und zeigt „Prüfung vor dem Speichern“ mit vier Zeilen: „ZIP gelesen“, „SKILL.md gefunden“, „Größe“ und „allowed-tools“ gegen die Werkzeuge der Agenten, die das Bündel nutzen. Eine gescheiterte Prüfung zeigt ihren Grund und eine rote Marke („Verengung“, „zu groß“, „Fehler“); die Prüfungen danach sagen „nicht geprüft“.
4. „Gegenüber vN“ nennt neue, geänderte und entfernte Dateien, geänderte `allowed-tools` und wie viele Dateien gleich blieben. Bei gleichem Inhalt sagt das Blatt es, und Speichern legt keine neue Version an.
5. „Als vN speichern“ schreibt die ganze Version in einem Zug. Das geht erst nach bestandener Prüfung.

Den Namen des Bündels nimmt Ergando aus der `SKILL.md`; ein vorhandenes Bündel bekommt seine nächste Version.

## Herunterladen {#download}

„Bündel herunterladen“ im Kopf speichert die gezeigte Version, auch eine ältere, als `<name>-v<n>.zip`. Wieder hochgeladen ergibt die Datei denselben Inhalt und damit keine neue Version. So nimmst du ein Bündel in ein anderes Ergando mit oder änderst es bei dir.

## An einen Agenten binden {#bind}

Bündel bindest du im Formular des Agenten unter „Bausteine“ → „Skill-Bündel“; siehe [Agenten](agents.md#form). Dabei gilt eine Regel: „Die allowed-tools eines Bündels müssen in den Werkzeugen des Agenten liegen.“ Das Speichern des Agenten und das Speichern einer neuen Version des Bündels prüfen sie. Hält sie nicht, wird nichts gespeichert, und der Hinweis nennt den Agenten und das fehlende Werkzeug.

Der Überblick des Agenten nennt jedes gebundene Bündel mit Version und Zahl der Dateien. Damit der Agent die Skripte des Bündels ausführen kann, braucht er `sandbox.exec` und meist mehr Durchgänge: 10 bis 20 statt 8.

## Skill-Bibliotheken {#libraries}

Eine Skill-Bibliothek hält Bündel dort, wo dein Team sie schreibt: eine Notion-Datenbank mit einem Eintrag je Skill. Ergando synchronisiert sie von selbst, stündlich, wenn die Bibliothek keinen anderen Abstand nennt (mindestens 5 Minuten), und nur freigegebene Einträge laufen.

Unter „Bausteine“ → „Skills“ stehen die Bibliotheken unter den Bündeln bei „Bibliotheken“, jede mit ihrem Zustand und ihrer letzten Synchronisation. Eine geöffnete Bibliothek hat „Jetzt synchronisieren“ in ihrem Kopf und listet ihre Einträge und was aus jedem wurde: angelegt, neue Version, unverändert, wieder freigegeben, zurückgezogen, nicht freigegeben oder ein Problem mit seinem Grund. Ein Bündel aus einer Bibliothek nennt seine Herkunft: „aus Bibliothek …, Version …, freigegeben“ oder „zurückgezogen“ mit dem Grund.

Aus einem Eintrag wird so ein Bündel:

- „Name“, der Titel des Eintrags, ist der Name des Bündels: Kleinbuchstaben, Ziffern und einzelne Bindestriche, höchstens 64 Zeichen.
- „Description“, „Version“ und „Allowed tools“ kommen in die Frontmatter der `SKILL.md`; der Inhalt der Seite wird ihr Text.
- „Files“ darf ein ZIP mit den übrigen Dateien halten, etwa `scripts/` und `references/`. Eine `SKILL.md` darf es nicht enthalten; die kommt von der Seite.
- „Status“ entscheidet, ob das Bündel läuft; siehe unten.

Das sind die vorgegebenen Namen der Eigenschaften; eine Bibliothek kann andere nennen. Das Bündel besteht dieselben Prüfungen wie ein hochgeladenes, auch `allowed-tools` in den Werkzeugen jedes Agenten, der es bindet. Derselbe Inhalt ergibt keine neue Version; eine neue „Version“ ist neuer Inhalt.

„Neue Bibliothek“ im Kopf von „Bibliotheken“ (ohne Bündel auch in der leeren Ansicht) öffnet das Formular: „Name der Bibliothek“ (nach dem Anlegen fest), „Eingeschaltet“, unter „Verbindung“ „Token“ und „Datenbank“ (ihr Link oder ihre ID) einer Notion-Integration, eingerichtet wie für eine Notion-Quelle (siehe [Quellen](sources.md#notion)), und unter „Synchronisierung“ „Freigegeben bei Status“ (leer: Released), „Synchronisieren alle“ (leer: 1h; mindestens 5m, ein kürzerer Abstand wird abgelehnt, bevor etwas gespeichert ist) und, eingeklappt, „Datenbank-Eigenschaften“ mit den sechs Namen, die vorgegebenen in den Feldern angezeigt. Ein eingetipptes Token geht beim Speichern in den Tresor „bibliotheken“ als `<bibliothek>-token`, und die Bibliothek behält nur den Verweis, wie eine Quelle; ein Verweis `${env:…}` bleibt einer. Die erste Synchronisation kommt mit dem nächsten Blick des Daemons; „Jetzt synchronisieren“ liest die Bibliothek sofort. Eine geöffnete Bibliothek hat „Bibliothek bearbeiten“ und „Bibliothek löschen“ neben „Jetzt synchronisieren“; Löschen fragt vorher und nennt die Bündel, die die Bibliothek angelegt hat; sie bleiben. Am Telefon sind die Bibliothek und ihr Formular eigene Seiten, mit „Zurück zur Liste“.

Nur das Start-Token oder ein Token mit vollen Rechten legt eine Bibliothek an, ändert, löscht oder synchronisiert sie, in der Web-UI wie über MCP oder die CLI (`libraries.create`, siehe [die Tabelle](#operations)); mit einem anderen Token zeigt das Formular die Ablehnung des Servers.

### Freigegeben und zurückgezogen

Ein Eintrag mit dem Status „Released“ (eine Bibliothek kann einen anderen Wert nennen) ist freigegeben, solange ihn zuletzt ein Mensch bearbeitet hat: Die Bibliothek legt sein Bündel an oder aktualisiert es, und die Agenten, die es binden, arbeiten damit. Wechselt der Status auf etwas anderes, ist das Bündel zurückgezogen. Es behält seine Versionen, aber die Läufe jedes Agenten, der es bindet, warten, bis es wieder freigegeben ist oder der Agent es loslässt; das sagt auch die Prüfung des Agenten. Ein Eintrag, der die Datenbank verlässt (archiviert, gelöscht oder nicht mehr geteilt), zieht sein Bündel genauso zurück. Wieder freigegeben läuft dieselbe Version wieder; neu gespeichert wird nichts. Ein Lauf, der unterwegs war, als Ergando anhielt, wartet ebenso, statt mit dem zurückgezogenen Text weiterzumachen.

**Nur ein Mensch gibt frei.** Hat zuletzt eine Integration (ein Bot) einen Eintrag bearbeitet, etwa ein Agent, der mit der Integration einer Notion-Quelle zurückschreibt, gibt der Eintrag nichts frei: Sein Bündel bleibt, wie es war, und der Eintrag zeigt ein Problem, bis ein Mensch ihn wieder speichert. Sieh dir vorher den Inhalt an: Deine Bearbeitung gibt den Eintrag frei, wie er dann ist. Einen anderen Status setzen wirkt, wer immer es tut. Damit Ergando auch die Bots anderer Integrationen erkennt, gib der Integration der Bibliothek die Fähigkeit „Read user information without email addresses“; die eigenen Integrationen kennt Ergando ohnehin. Lass Agenten nicht in der Datenbank der Bibliothek arbeiten.

Ein Eintrag, den Notion nur zum Teil liefert (gekürzt oder mit Blöcken, die Notion nicht als Markdown schreiben kann), zeigt ein Problem, und sein Bündel bleibt auf seiner Version. Eine Kopie eines Eintrags mit demselben Namen, etwa ein Entwurf der nächsten Version, spielt keine Rolle, solange sie nicht freigegeben ist: Ziehst du das Original zurück, ist das Bündel zurückgezogen. Zwei Einträge mit demselben Namen, die beide freigegeben sind, zeigen ein Problem, und das Bündel bleibt, wie es ist.

Eine Bibliothek ändert nur die Bündel, die sie selbst angelegt hat. Wurde ein Bündel mit dem Namen des Eintrags von Hand hochgeladen oder stammt es aus einer anderen Bibliothek, zeigt der Eintrag ein Problem, und das Bündel bleibt, wie es ist. Lädst du ein Bündel aus einer Bibliothek von Hand hoch, gehört es nicht mehr zur Bibliothek, auch mit gleichem Inhalt. Ein fehlerhafter Eintrag, etwa ein Name, der kein Bündelname ist, zwei freigegebene Einträge gleichen Namens oder ein kaputtes ZIP, ist ein Problem nur dieses Eintrags. Lässt sich die Bibliothek gar nicht lesen (Token, Freigabe, eine fehlende Eigenschaft), scheitert die Synchronisation mit ihrem Grund, und nichts wird zurückgezogen.

Eine gelöschte Bibliothek lässt ihre Bündel, wie sie sind: Freigegebene laufen weiter, zurückgezogene bleiben zurückgezogen. Um ein zurückgezogenes Bündel ohne seine Bibliothek zurückzuholen, lade es noch einmal von Hand hoch („Herunterladen“, dann dasselbe ZIP hochladen): Von da an gehört es keiner Bibliothek und läuft wieder.

## Löschen {#delete}

Wähle im Kopf des Bündels „•••“ → „Löschen …“. Das Bündel geht mit allen Versionen. Agenten, die es binden, müssen es vorher loslassen.

## Über MCP und die CLI {#operations}

| Was | Operation | Remote-CLI |
|---|---|---|
| Liste, ein Bündel | `skills.list`, `skills.get` | `ergando skills list`, `ergando skills get <name>` |
| Eine Datei lesen | `skills.file` | `ergando skills file <name> --path SKILL.md` |
| Prüfen ohne Speichern | `skills.validate` | `ergando skills validate --zip @buendel.zip` |
| Hochladen | `skills.upload` | `ergando skills upload --zip @buendel.zip` oder `--files @ordner/` |
| Herunterladen | `skills.download` | `ergando skills download <name> --version 2` |
| Versionen | `skills.versions` | `ergando skills versions <name>` |
| Löschen | `skills.delete` | `ergando skills delete <name>` |
| Bibliotheken: Liste, eine | `libraries.list`, `libraries.get` | `ergando libraries list`, `ergando libraries get <name>` |
| Bibliothek anlegen, ändern, löschen | `libraries.create`, `libraries.update`, `libraries.delete` | `ergando libraries create --library @bibliothek.yaml` |
| Bibliothek jetzt synchronisieren | `libraries.sync` | `ergando libraries sync <name>` |

Die MCP-Werkzeuge heißen genauso, mit `_` statt `.`, etwa `skills_upload`. `skills.validate` liest nur, ein MCP-Client darf es also ohne Rückfrage aufrufen.
