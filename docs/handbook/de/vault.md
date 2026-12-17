# Tresor

Der Tresor hält die Passwörter und Schlüssel, die Quellen, Modell-Anbindungen und Skripte in einer Sandbox brauchen. Du kannst einen Wert setzen, aber niemand kann ihn zurücklesen, weder in der Oberfläche noch über die API noch über MCP.

## Verweise {#references}

Eine Quelle oder eine Modell-Anbindung hält nie ein Geheimnis selbst, nur einen Verweis darauf:

| Verweis | Woher der Wert kommt |
|---|---|
| `${vault:<tresor>/<eintrag>}` | aus dem Tresor, versiegelt in der Datenbank (empfohlen) |
| `${env:NAME}` | aus der Umgebung des Servers |

Verweise wirken nur in Geheimnis-Feldern, etwa im Passwort eines Postfachs oder im `api_key` einer Anbindung. Ein Passwort im Klartext lehnt Ergando ab. Werte erreichen nie ein Modell, das Log eines Laufs oder eine Sandbox; nur der Kern von Ergando öffnet sie, wenn er eine Quelle oder Anbindung verbindet, und sein Egress-Proxy für Schlüssel von Skripten (siehe [Schlüssel für Skripte](vault.md#environment)).

Werte setzen und Quellen und Anbindungen mit Verweisen speichern darf nur das Start-Token oder ein Token mit vollen Rechten; siehe [Anbindungen](connections.md#start-token).

## Tresore {#vaults}

Öffne „Bausteine“ → „Tresor“. Links stehen die Tresore, jeder mit seiner Zahl, etwa „3 Einträge · 2 gesetzt“. Ein Tresor ist ein benannter Ordner für Geheimnisse, etwa einer je Bereich oder Kunde.

Zum Anlegen wählst du „Tresor anlegen“, gibst unter „Name“ einen Namen ein (Kleinbuchstaben, Ziffern und einfache Bindestriche, etwa `buchhaltung`) und, wenn du magst, eine „Beschreibung (freiwillig)“. Dann wählst du „Tresor anlegen“ im Blatt.

## Einträge {#entries}

Der gewählte Tresor listet seine Einträge mit „Name“, „Art“, „Gesetzt“, „Zuletzt geändert von“ und „Verwendet in“. Am Telefon stehen sie als Karten da.

So legst du einen Eintrag an:

1. Wähle „Eintrag“ im Kopf des Tresors.
2. Gib unter „Name des Eintrags“ einen Namen ein, etwa `imap-passwort`.
3. Wähle die „Art“: `secret` für ein Passwort (etwa für ein IMAP-Postfach), `static_bearer` für einen festen Schlüssel (etwa für eine Modell-Anbindung) oder `environment_variable` für einen Schlüssel, den ein Skript in einer Sandbox nutzt (siehe [Schlüssel für Skripte](vault.md#environment)).
4. Tipp den Wert unter „Neuer Wert“ ein. „Eingabe zeigen“ deckt nur deine eigene Eingabe auf.
5. Wähle „Setzen“.

„Wert setzen“ in einer Zeile ersetzt einen Wert. Der alte Wert ist danach für immer weg; Quellen und Anbindungen nehmen den neuen ab ihrer nächsten Verbindung, ohne Neustart. Ein Wert enthält keine Steuerzeichen wie Zeilenumbrüche; ein Schlüssel der Art `static_bearer` nur sichtbare ASCII-Zeichen, ohne Leerzeichen.

## Schlüssel für Skripte {#environment}

Ein Eintrag der Art `environment_variable` hält einen Schlüssel für Skripte in einer Sandbox, etwa den Schlüssel einer API. Die Sandbox sieht nur einen Platzhalter; der Egress-Proxy von Ergando setzt den Wert ein, wo eine Anfrage an einen der Hosts des Eintrags geht. Wie ein Skript ihn nutzt, steht unter [Sandbox](sandbox.md#placeholders).

Mit dieser Art fragt das Blatt nach mehr:

- „Variable“: der Name, den ein Skript liest, etwa `NOTION_API_KEY`: Großbuchstaben, Ziffern und `_`. Namen, die Ergando selbst setzt oder die Programme steuern (etwa `PATH`, `HTTPS_PROXY` oder `NODE_OPTIONS`), lehnt Ergando ab. In einem Tresor gehört eine Variable zu einem Eintrag.
- „Hosts“: 1 bis 20 Hosts, bei denen der Wert eingesetzt wird, etwa `api.notion.com`; `*.example.com` für jede Subdomain.
- „Wo der Wert eingesetzt wird“: „Header“ (die Vorgabe), „Bodys“ oder „Beides“. Nie in Pfad oder Query einer Adresse; in einen Body nur ohne Kompression und bis 8 MB.
- „Neuer Wert“: mindestens 8 sichtbare ASCII-Zeichen, ohne Leerzeichen. Der Proxy tauscht den Wert in jeder Antwort zurück gegen seinen Platzhalter, und ein kürzerer ersetzte auch gewöhnlichen Text.

Die Tabelle zeigt einen solchen Eintrag mit seiner Variable, seinen Hosts und wo sein Wert eingesetzt wird, nie den Wert. „Wert setzen“ behält die Art und bietet Variable, Hosts und Ort wieder an; der Platzhalter bleibt, sodass ein Skript oder eine Datei, die ihn hält, weiter funktioniert. Das Blatt zeigt den Platzhalter (`ergando_ph_…`): Er ist kein Geheimnis.

Ein Agent nutzt diese Einträge, wenn er den Tresor unter „Tresore für die Sandbox“ in seinem Formular bindet und das Netz „Liste“ hat; siehe [Agenten](agents.md#form). „Verwendet in“ nennt ihn dann, etwa als Agent „berichte“.

## Aus den Formularen {#forms}

Direkt brauchst du den Tresor selten. Das Passwortfeld einer IMAP-Quelle und die Schlüsselfelder einer Modell-Anbindung und eines externen MCP-Servers legen den Wert beim Speichern in den Tresor:

- das Passwort einer Quelle in den Tresor „quellen“ als `<quelle>-passwort`,
- den Schlüssel einer Anbindung in den Tresor „anbindungen“ als `<anbindung>-schluessel`,
- den Schlüssel eines externen MCP-Servers in den Tresor „anbindungen“ als `<server>-schluessel`.

Die Quelle oder Anbindung behält nur den Verweis. Das Feld zeigt danach „im Tresor · gesetzt …“ und „Neu setzen“. Ergando speichert zuerst das Dokument und danach den Wert; eine abgelehnte Quelle hinterlässt also nichts im Tresor. Einen Eintrag, den etwas anderes nutzt, übernimmt Ergando nie; der Wert bekommt dann einen freien Namen daneben, etwa `<quelle>-passwort-2`.

Der Zugang eines externen MCP-Servers mit OAuth steht in „anbindungen“ als `mcp-<server>`, von der Art `mcp_oauth`: Ihn schreibt nur Ergando, wenn du dich anmeldest, darum hat seine Zeile kein „Wert setzen“: Sie sagt es in Worten, und wie der Zugang steht, „Angemeldet“ mit seiner Gültigkeit, „Anmeldung nötig“ oder „Erneuern gescheitert“ mit dem Grund ([Anbindungen](connections.md#external-mcp-servers)).

## Archivieren {#archive}

Der Knopf zum Archivieren in einer Zeile archiviert einen Eintrag: Sein Wert wird gelöscht, der Eintrag bleibt fürs Audit, und was ihn nennt, hält an, bis er wieder einen Wert bekommt. „•••“ → „Archivieren …“ im Kopf des Tresors archiviert den ganzen Tresor: Jeder Wert darin wird gelöscht, die Einträge bleiben, und Quellen und Anbindungen, die einen davon nennen, halten an. Ein archivierter Tresor kommt nur in seiner eigenen Gruppe zurück: Ihn ohne Wahl einer Gruppe neu anzulegen oder einen externen MCP-Server dieser Gruppe anzumelden, der ihn nennt, holt ihn dorthin zurück, wo er war.

## Der Hauptschlüssel {#master-key}

Ergando versiegelt die Werte mit dem Hauptschlüssel `ERGANDO_MASTER_KEY` aus der Umgebung des Servers. Über der Tabelle warnt Ergando, wenn etwas nicht stimmt:

- „Der Hauptschlüssel fehlt.“: Der Tresor hält Werte, aber der Schlüssel ist nicht gesetzt.
- „Der Hauptschlüssel passt nicht.“: Die Werte wurden mit einem anderen Schlüssel versiegelt; Quellen und Anbindungen, die sie nutzen, bleiben aus.
- Ganz ohne Schlüssel lässt sich kein Wert setzen; das sagen die Felder.

Einträge, die unter einem anderen Schlüssel versiegelt sind, tragen „anderer Schlüssel“. Einen bewussten Wechsel des Schlüssels machst du mit `credentials.set` und `rekey: true` für jeden Wert; `docs/SECRETS.de.md` beschreibt das.

## Über MCP und die CLI {#operations}

| Was | Operation | Remote-CLI |
|---|---|---|
| Tresore | `vaults.list`, `vaults.create` | `ergando vaults list`, `ergando vaults create <name>` |
| Einträge | `credentials.list` | `ergando credentials list` |
| Wert setzen | `credentials.set` | `ergando credentials set <tresor> <eintrag>` (fragt verdeckt); ein Schlüssel für Skripte mit `--type environment_variable --secret-name NOTION_API_KEY --allowed-hosts api.notion.com` |
| Archivieren | `credentials.archive`, `vaults.archive` | `ergando credentials archive <tresor> <eintrag>` |

Die MCP-Werkzeuge heißen genauso, mit `_` statt `.`, etwa `credentials_set`. Keine Operation gibt einen Wert heraus. Über MCP gilt `credentials_set` als destruktiv, weil es einen Wert unwiderruflich ersetzt.
