# Remote-CLI

Die Remote-CLI führt jede Operation von Ergando im Terminal aus, dazu einige Befehle für den Alltag, ein Menü und das Mitlesen von Läufen. Sie meldet sich an einem laufenden Server an und braucht auf deinem Rechner nur Node.js 22.

## Installieren {#install}

Der Server liefert die CLI selbst aus:

```bash
curl -fsSL https://ergando.example.de/cli/install.sh | sh
ergando login --url https://ergando.example.de
```

Der Installer legt eine Datei nach `~/.local/bin/ergando` und sagt dir, wenn dieser Ordner nicht im PATH liegt. `ERGANDO_BIN_DIR=/usr/local/bin` wählt einen anderen Ordner. Ohne Installer lädst du `https://ergando.example.de/cli/ergando.mjs` herunter und machst die Datei ausführbar. `/cli` deines Servers zeigt genau diese Zeilen mit seiner echten Adresse, in der Sprache deines Browsers; curl bekommt Englisch, und mit `?lang=de` am Ende der Adresse des Installers (in Anführungszeichen) spricht er Deutsch, etwa `curl -fsSL "https://ergando.example.de/cli/install.sh?lang=de" | sh`.

## Anmelden {#sign-in}

`ergando login --url https://ergando.example.de` fragt verdeckt nach dem Token und legt es in `~/.ergando/config.json` ab. Ohne gespeicherte Anmeldung fragt schon ein schlichtes `ergando` nach Adresse und Token. `ergando logout` löscht die Anmeldung.

- In Skripten kommt das Token aus einer Datei oder von stdin: `--token @token.txt` oder `--token @-`.
- `ERGANDO_URL` und `ERGANDO_TOKEN` gehen ebenso. Ein Token geht nur an den Server, für den es gegeben wurde.
- `--url` und `--token` stehen vor dem Befehl: `ergando --url https://… runs list`.

Nimm das Start-Token für alles oder ein eigenes Client-Token für die CLI; siehe [Anbindungen](connections.md#start-token).

## Jede Operation {#operations}

Jede Operation von Ergando ist ein Befehl, in zwei gleichwertigen Schreibweisen: `ergando runs list` und `ergando runs.list`. Die CLI liest die Operationen vom Server; eine neue Operation geht also ohne neue CLI. Einige Beispiele:

```bash
ergando runs list --status failed --limit 5
ergando runs get 0193b2c4-…
ergando runs approve 0193b2c4-… --note "passt"
ergando agents pause rechnungen --reason "Urlaub bis Montag"
ergando agents create --agent @rechnungen.yaml
ergando agents dryrun rechnungen --limit 5
ergando sources test eingang
ergando skills upload --files @./protokoll/
ergando escalations resolve 12 --note "Rechnung von Hand gebucht"
ergando system metrics --tz Europe/Berlin
```

Die anderen Kapitel nennen im letzten Abschnitt die Befehle zu ihrem Thema, etwa [Läufe](runs.md#operations).

## Eingaben {#input}

- **Pfadparameter** sind Wörter in der Reihenfolge des Pfads: `ergando credentials set <tresor> <eintrag>`, `ergando memory resolve <store> <id>`.
- **Alles andere** ist `--name wert` oder `--name=wert`; `-` und `_` sind gleich (`--call-id` = `--call_id`).
- **Listen** als Wörter mit Kommas (`run.failed,run.escalated`), als JSON oder mit derselben Option mehrmals. Schalter als `--all` oder `--all false`.
- **`@datei`** liest eine Datei: JSON oder YAML wird ein Objekt, Text bleibt Text, alles andere wird Base64, wo die Operation es nimmt (ein ZIP für `skills upload`), und anderswo abgewiesen. **`@ordner/`** macht aus jeder Datei eines Ordners die Form, die `skills.upload` und `agents.run` als `files` nehmen. **`@-`** liest stdin.

## Ausgabe und Exit-Codes {#output}

Ohne Option zeigt die CLI Antworten für Menschen: Werte als ausgerichtete Zeilen, Listen als Spalten, lange Texte gekürzt. Ein Hinweis wie „(gekürzt; --json zeigt alles)“ sagt, wenn etwas fehlt. `--json` gibt bei jedem Befehl die rohe Antwort aus.

Exit-Codes: 0 erledigt, 1 Fehler (des Servers, der Verbindung oder eines Laufs, auch eine Antwort, die ein Scheitern meldet, etwa ein gescheiterter Test), 2 falscher Aufruf, 3 nicht bestätigt.

## Löschen {#deleting}

Löschen geht in Ergando in zwei Schritten: erst eine Vorschau, dann die Bestätigung. Die CLI macht daraus einen Schritt: Sie zeigt die Vorschau und fragt. `--yes` (oder `-y`) bestätigt ohne Rückfrage. Ohne Terminal und ohne `--yes` zeigt sie die Vorschau, löscht nichts und endet mit Exit-Code 3; ein Skript kann dann binnen fünf Minuten `--confirm_token <token>` nachreichen.

```bash
ergando sources delete altes-postfach
ergando sources delete altes-postfach --yes
```

## Geheimnisse {#secrets}

Geheimnisse gehören nicht auf die Befehlszeile, denn dort landen sie in der Shell-History. Fehlt der Wert von `credentials set` (oder eines Felds wie password, secret, token oder api_key), fragt die CLI verdeckt danach. In Skripten kommt er von stdin oder aus einer Datei:

```bash
ergando credentials set postfach eingang-passwort
printf '%s' "$EINGANG_PASSWORT" | ergando credentials set postfach eingang-passwort --value @-
```

## Befehle für den Alltag {#commands}

Einzelne Wörter bleiben kurze Befehle:

| Befehl | Was er tut |
|---|---|
| `ergando stats` | Zahlen: Items, Events, offene Eskalationen, Läufe |
| `ergando agents` | Agenten mit Modell, Werkzeugen, Tagesbudget und Triggern |
| `ergando sources` | Quellen mit Zustand und Ladefehlern |
| `ergando escalations` | offene Eskalationen; `ergando resolve <id>` löst eine auf |
| `ergando events [n]` | das Audit-Log |
| `ergando runs [n]` | die letzten Läufe |
| `ergando run [agent]` | reiht einen Durchlauf ein und verfolgt ihn bis zum Ende |
| `ergando watch [lauf]` | liest alles live mit, oder einen Lauf bis zu seinem Ende; `--thread t1` nur einen seiner Threads |
| `ergando reload` | lädt Quellen und Agenten neu |

Ganz ohne Befehl öffnet `ergando` im Terminal ein Menü: Pfeiltasten wählen, Enter nimmt, Esc geht zurück.

## Hilfe und Sprache {#help}

`ergando help` listet die Befehle und alle Operationen nach Bereich. `ergando help runs` zeigt einen Bereich, `ergando help runs.list` (oder `ergando runs list --help`) eine Operation mit ihren Parametern. Ein Tippfehler bekommt Vorschläge wie „Meintest du: runs list?“. `ergando --version` (oder `-v`) zeigt die Version deiner CLI, auch vor dem Anmelden und ohne Server.

Die CLI spricht Deutsch und Englisch: `--lang de` oder `--lang en`, sonst die Sprache deiner Shell (`LC_ALL`, `LC_MESSAGES`, `LANG`), sonst Englisch. Die Beschreibungen der Operationen kommen vom Server auf Englisch. Mehr steht in `docs/REMOTE-CLI.de.md`.
