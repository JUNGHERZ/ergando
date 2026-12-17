[🇬🇧 English](REMOTE-CLI.md) · **🇩🇪 Deutsch**

# Ergando Remote-CLI

Die Remote-CLI (`ergando`) ist der Bedienweg von außen: Sie meldet sich am laufenden Server an und bedient über dessen [API](API.de.md) **jede Operation des Befehlskatalogs**, dazu eine Handvoll handgeschriebener Befehle für den Alltag, ein Menü (Claude-Code-artig mit @clack/prompts und picocolors) und das Live-Mitlesen. Sie spricht Deutsch und Englisch. Sie ersetzt die Befehle der lokalen CLI (`node dist/cli.js`), die die API abdeckt; lokal bleiben nur Import, Demo-Daten und das Starten der Rollen ([unten](#lokale-cli)).

## Herunterladen (vom Server selbst)

Der Server liefert die CLI aus — kein Repo-Checkout, kein `npm install` auf dem Client. Nötig ist nur Node.js 22+:

```bash
curl -fsSL https://ergando.example.com/cli/install.sh | sh
ergando login --url https://ergando.example.com
```

Der Installer lädt ein einziges gebündeltes File (esbuild, alle Abhängigkeiten inline) nach `~/.local/bin/ergando`, macht es ausführbar und weist auf den PATH hin, falls das Verzeichnis nicht darin liegt. Zielverzeichnis überschreibbar: `ERGANDO_BIN_DIR=/usr/local/bin curl -fsSL …/cli/install.sh | sh`.

Ohne Installer, wenn das Kommando nur einmal gebraucht wird:

```bash
curl -fsSL https://ergando.example.com/cli/ergando.mjs -o ergando && chmod +x ergando
./ergando login --url https://ergando.example.com
```

`GET /cli` (im Browser oder per curl) zeigt genau diese Kurzanleitung mit der tatsächlichen Server-Adresse — die Routen erkennen ihre Base-URL aus der Anfrage (inklusive `X-Forwarded-Proto`/`-Host` hinter einem Reverse-Proxy). Seite und Installer sprechen die Sprache der Anfrage: `?lang=de` oder `Accept-Language` des Browsers, sonst Englisch, weil curl keine Sprache schickt; die deutsche Seite nennt den deutschen Installer, `curl -fsSL "…/cli/install.sh?lang=de" | sh` (die Anführungszeichen halten zsh davon ab, `?` als Muster zu lesen).

**Warum ohne Token?** `/cli/*` ist wie `/ui/*` frei: Das Bundle ist reiner Client-Code ohne Secrets. Der Token wird erst beim `ergando login` eingegeben und landet ausschließlich lokal in `~/.ergando/config.json` (0600).

**Aus npm:** Dasselbe Bundle erscheint mit jedem Release als Paket `@jungherz-de/ergando` (mit npm-Provenienz), für Rechner, die ihre Werkzeuge mit npm installieren: `npm install -g @jungherz-de/ergando`, dann `ergando login --url https://ergando.example.com`. Es trägt die Version seines Releases; das `/cli/install.sh` des Servers liefert die CLI in der Version des Servers. Das Paket enthält auch `SKILL.md`, den Skill für Agenten, die Ergando bedienen. `npm run cli:pack` stellt das Paket aus dem Build in `dist/npm/cli` zusammen (`src/scripts/pack-cli.ts`).

Aus dem Repo heraus (Entwicklung): `npm run build` baut den Harness **und** das CLI-Bundle (`dist/ergando-cli.mjs`); `npm run remote -- <befehl>` ruft die CLI direkt auf (oder `alias ergando="node $PWD/dist/ergando-cli.mjs"`), `npm run cli:build` baut nur das Bundle neu.

## Anmelden

Erster Start ohne gespeicherte Anmeldung → interaktiver Login direkt im Terminal:

```bash
ergando
# Ergando — Remote-CLI
# ◆ Server-URL: https://ergando.example.com
# ◇ API-Token: ●●●●●●●● (verdeckte Eingabe)
# ✔ Verbunden · Modell claude-opus-5-5 · gespeichert in ~/.ergando/config.json
```

`ergando login --url https://…` fragt nur noch den Token ab, verdeckt. Ohne Terminal (in Skripten) kommt der Token aus einer Datei oder von stdin: `ergando login --url https://… --token @token.txt` oder `… --token @-`; ein Token wörtlich auf der Befehlszeile geht auch, die CLI warnt dann, weil er in der Shell-History landet. `ergando logout` löscht die gespeicherte Anmeldung.

Welcher Server und welcher Token für einen Aufruf gelten: die URL aus `--url`, sonst aus `ERGANDO_URL`, sonst aus der Anmeldung; der Token aus `--token`, sonst aus `ERGANDO_TOKEN` (wenn `ERGANDO_URL` fehlt oder denselben Server nennt), sonst aus der Anmeldung, aber nur, wenn sie für denselben Server gilt. Ein Token geht so nie an einen anderen Server als den, für den er gegeben wurde. `--url` und `--token` stehen **vor** dem Befehl (`ergando --url https://… --token @token.txt runs list`); hinter einer Operation gehören gleichnamige Optionen der Operation selbst (`ergando webhooks create --url https://hooks.example.com/…`).

Fragt die CLI im Terminal nach dem Token für einen Server, der nur mit `--url` genannt ist, gilt der Token nur für diesen Aufruf; die gespeicherte Anmeldung bleibt (ein Server aus `ERGANDO_URL` wird ohne bestehende Anmeldung die erste, ersetzt aber nie eine für einen anderen Server). Ein Token muss sichtbares ASCII ohne Leerzeichen sein, Leerzeichen und Zeilenenden drumherum fallen weg; einen anderen weist die CLI vor jeder Anfrage mit Exit-Code 2 ab, ohne ihn zu zeigen, und sagt, woher er kam (`--token`, `ERGANDO_TOKEN`, die Datei der Anmeldung). `--token @-` zählt als der eine Wert von stdin, `--token @~/token.txt` geht.

**Mandanten:** Das Token sagt den Mandanten; die CLI braucht sonst nichts. Ein Start- oder Client-Token eines Mandanten arbeitet allein in diesem Mandanten, mit der Adresse des Servers. Auch das Admin-Token (`ERGANDO_ADMIN_TOKEN`) meldet sich an („Modell keins (Admin-Token: nur tenants.*)“) und führt `ergando tenants list`, `tenants create --id acme --name "ACME GmbH"` (antwortet einmal mit Start- und Webhook-Token des Mandanten), `tenants pause`, `resume`, `renew`, `usage` und `delete` aus; jede andere Operation antwortet, dass es in keinem Mandanten arbeitet. `ergando system whoami` nennt das Token und seinen Mandanten.

**Gruppen:** `ergando groups list`, `groups create --id vertrieb --name Vertrieb`, `groups rename`, `groups move --id vertrieb --kind agent --name angebote` und `groups delete` (fragt vorher) verwalten die Gruppen des Mandanten; `ergando tokens create --name team --groups vertrieb,einkauf` legt ein auf sie beschränktes Token an, und `ergando agents copy --name angebote --new_name angebote-2 --group einkauf` kopiert einen Agenten ausgeschaltet. Mit einem auf Gruppen beschränkten Token antwortet jeder Befehl allein über seine Gruppen; `ergando system whoami` nennt sie.

## Jede Operation: `ergando <bereich> <verb>`

Jede Operation des Befehlskatalogs ([API.de.md](API.de.md)) ist ein Befehl, in zwei gleichwertigen Schreibweisen: `ergando runs.list` und `ergando runs list`. Die Operationen liest die CLI aus `/api/openapi.json` des Servers und hält sie je Server und Server-Version unter `~/.ergando/catalog/` vor; ob die Version noch stimmt, fragt sie bei jedem Aufruf das offene `/health`. Eine Operation, die der Server neu bekommt, geht damit ohne neue CLI. Kennt der zwischengespeicherte Katalog einen Befehl oder eine Option nicht, holt die CLI ihn einmal neu, bevor sie „unbekannt“ sagt.

```bash
ergando runs list --status failed --limit 5
ergando runs.list --status failed,cancelled --since 2026-12-01 --sort cost
ergando runs get 0193b2c4-…
ergando runs retry 0193b2c4-…
ergando agents pause buchhaltung --reason "Urlaub bis Montag"
ergando agents create --agent @demo/de/agents/buchhaltung.yaml
ergando agents update buchhaltung --agent @buchhaltung.yaml --expected_version 3
ergando agents dryrun buchhaltung --limit 5
ergando sources create --source @eingang.yaml
ergando sources test eingang
ergando skills upload --files @./protokoll/
ergando skills upload --zip @protokoll.zip
ergando credentials set postfach eingang --value @-
ergando escalations resolve 12 --note "Rechnung von Hand gebucht"
ergando webhooks create --url https://hooks.example.com/ergando --events run.failed,run.escalated
ergando providers test --name anthropic --model claude-opus-5-5
ergando system metrics --tz Europe/Berlin
```

So kommen die Eingaben an:

- **Pfadparameter** als Wörter, in der Reihenfolge des Pfads: `ergando credentials set <tresor> <eintrag>`, `ergando memory resolve <store> <id>`. Sie gehen auch als Option (`--vault postfach`). Hat eine Operation keinen Pfadparameter mehr offen, nimmt aber ein Feld `name`, gilt ein einzelnes Wort als dieser Name: `ergando providers test anthropic-direkt`, `ergando vaults create quellen`.
- **Alles andere** als `--name wert` oder `--name=wert`; `-` und `_` im Namen sind gleich (`--call-id` = `--call_id`). Bei GET und DELETE landet es in der Query, sonst im JSON-Body, wie `/api/openapi.json` es sagt.
- **Typen** nach dem Schema der Operation: Zahlen als Ziffern (die CLI prüft sie vor dem Aufruf), Schalter als `--all` oder `--all false`, Listen als JSON (`'["run.failed","run.escalated"]'`) oder als Wörter mit Kommas (`run.failed,run.escalated`) oder mit derselben Option mehrmals, Objekte als JSON.
- **`@datei`** liest eine Datei (Pfade relativ zum aktuellen Ordner, `~` geht): ein Objekt oder eine Liste als JSON oder YAML, also auch die Agenten- und Quellen-Dateien aus `demo/`; ein Text als Text; eine Datei, die kein UTF-8-Text ist (ein ZIP, ein Bild), als Base64 nur dort, wo die Operation Base64 nimmt (`skills upload --zip @protokoll.zip`), oder mit `encoding: base64`, wo sie die Kodierung ihres Inhalts nennt (`memory write notizen --path logo.png --content @logo.png`); als Geheimnis und anderswo weist die CLI sie vor dem Aufruf ab (Exit-Code 2). **`@ordner/`** macht aus einem Ordner `{ "<pfad>": { "base64": "…" } }` für jede seiner Dateien (versteckte bleiben draußen), genau die Form, die `skills.upload` und `agents.run` als `files` nehmen. **`@-`** liest stdin (nur ein Wert je Aufruf, `--token @-` eingeschlossen), **`@@`** beginnt einen Wert mit `@`.

Die handgeschriebenen Befehle (unten) sind einzelne Wörter: `ergando runs 20` zeigt die letzten 20 Läufe. Zwei Wörter, die eine Operation nennen, gehen an sie: `ergando runs list` ist `runs.list`, `ergando agents get buchhaltung` ist `agents.get`. Ein Bereich allein (`ergando tokens`) zeigt seine Operationen. `skills` ist auch ein Wort für die Trigger; `ergando skills list` und die anderen Verben meinen die Skill-Bündel.

## Ausgabe: lesbar oder `--json`

Ohne Option zeigt die CLI eine Antwort für Menschen: einfache Werte als `schlüssel  wert`, Listen flacher Objekte als ausgerichtete Spalten (die Spalten, die eine Zeile benennen, wie `no`, `id`, `name` und `status`, zuerst, so viele, wie in die Breite des Terminals passen), Verschachteltes eingerückt, lange Texte gekürzt; was fehlt, sagt eine Zeile am Ende („--json zeigt alles“). Ein Text ganz oben in der Antwort (eine Datei aus dem Gedächtnis, eine Datei eines Skill-Bündels) kommt ganz. Die handgeschriebenen Befehle behalten ihre eigene Darstellung.

Zeichen, auf die ein Terminal reagieren würde (Steuerzeichen wie ESC und damit Escape-Sequenzen wie `ESC ] 52`, das die Zwischenablage schreibt; C1-Steuerzeichen; die Bidi-Steuerzeichen U+202A bis U+202E und U+2066 bis U+2069), zeigt jede Ausgabe für Menschen als Escapes (`\x1b`, `\u202e`), auch im Menü, in der Hilfe und in Fehlermeldungen; Zeilenende und Tabulator bleiben. `--json` gibt die Antwort Byte für Byte aus, `watch --json` jedes Ereignis ebenso.

**`--json`** gibt bei jedem Befehl die rohe Antwort aus, auch bei den handgeschriebenen: `ergando runs 20 --json`, `ergando agents --json`, `ergando run --json` (das Ergebnis des Durchlaufs mit `jobId`), `ergando help --json` (alle Befehle und Operationen mit ihren Parametern). `ergando watch --json` schreibt jedes Ereignis als eine Zeile JSON (NDJSON). Antwortet der Server mit einem Fehler, steht auch der als JSON auf stdout (mit `status`), und der Exit-Code ist 1.

## Löschen mit Bestätigung

Löschende Operationen brauchen zwei Aufrufe: eine Vorschau mit `confirm_token`, dann denselben Aufruf mit ihm. Die CLI macht daraus einen Schritt mit Rückfrage:

```bash
ergando sources delete alt-postfach
# Vorschau von sources.delete — noch ist nichts geändert:
#   source  alt-postfach
#   kind    imap
#   effect  deletes the source; agents that name it can no longer be saved
# ◆ sources.delete jetzt ausführen? Nein / Ja
```

Im Terminal zeigt sie die Vorschau und fragt; `--yes` (oder `-y`) bestätigt ohne Rückfrage. Ohne Terminal und ohne `--yes` zeigt sie die Vorschau (mit `--json` roh, samt `confirm_token`), löscht nichts und endet mit **Exit-Code 3**; den Token kann ein Skript mit `--confirm_token <token>` binnen fünf Minuten selbst nachreichen. Eine Absage an der Rückfrage endet ebenfalls mit 3.

## Geheimnisse

Werte, die geheim sind (der Wert von `credentials.set` und Felder mit Namen wie password, secret, token oder api_key), sollen nicht auf der Befehlszeile stehen: Dort landen sie in der Shell-History und in der Prozessliste. Fehlt der Wert, fragt die CLI im Terminal verdeckt danach; in Skripten kommt er mit `--value @-` von stdin oder mit `--value @datei` aus einer Datei, ein Zeilenende am Schluss (wie von `echo`) fällt dabei weg. Ein Wert wörtlich auf der Befehlszeile geht auch, die CLI warnt dann auf stderr. Der Wert geht im JSON-Body an den Server, nie in der Adresse.

```bash
ergando credentials set postfach eingang                       # fragt verdeckt
printf '%s' "$EINGANG_PASSWORT" | ergando credentials set postfach eingang --value @-
```

## Sprachen

Alles, was die CLI selbst sagt (Hilfe, Menü, Darstellungen, Rückfragen, Fehler), gibt es auf Deutsch und Englisch: `--lang de` oder `--lang en`, sonst nach `LC_ALL`, `LC_MESSAGES` und `LANG` (die erste gesetzte zählt; `de…` ist Deutsch), sonst Englisch. Jede Anfrage trägt die Sprache als `Accept-Language`, so kommen auch die Fehler des Servers in ihr. Die Beschreibungen der Operationen kommen aus dem Katalog des Servers und bleiben englisch, wie in `/api/openapi.json` und bei MCP. Die Kataloge liegen unter `src/remote/i18n/` (`en.ts` ist die Basis, `de.ts` muss jeden Schlüssel haben); `src/i18n/catalogs.test.ts` prüft sie wie die des Servers und der Oberfläche.

## Hilfe und Exit-Codes

`ergando help` listet die handgeschriebenen Befehle und die Operationen des Servers nach Bereich, jede mit dem ersten Satz ihrer Beschreibung; ohne Anmeldung nur die Befehle, ohne erreichbaren Server die Operationen aus dem Zwischenspeicher (mit Hinweis). `ergando help runs` zeigt einen Bereich, `ergando help runs.list` (oder `ergando runs list --help`) eine Operation mit Methode, Pfad, voller Beschreibung, Aufruf und ihren Parametern (Name, Typ, nötig, wo: path, query oder body, Vorgabe). Einen unbekannten Befehl oder eine unbekannte Option beantwortet die CLI mit den nächsten Treffern („Meintest du: runs list?“).

`ergando --version` (oder `-v`) gibt die Version der CLI selbst aus, die, mit der ihr Bündel gebaut wurde, auch ohne Anmeldung und ohne Server; mit `--json` als `{"version": …}`. Die Option steht vor einem Befehl: danach bleibt `--version` eine Eingabe der Operation, wie in `ergando agents restore <name> --version 2`.

Exit-Codes: **0** erledigt, **1** Fehler (des Servers, der Verbindung oder eines Laufs, auch eine Antwort, die ein Scheitern meldet: `ok: false` wie bei einem gescheiterten `sources test`, `providers test` oder `webhooks test`, `valid: false` bei `agents validate` und `skills validate`, auch mit `--json`), **2** falscher Aufruf (unbekannter Befehl, fehlende oder falsch getippte Eingabe), **3** nicht bestätigt (nichts gelöscht). Liest niemand mehr mit (`ergando runs | head -3`), schreibt die CLI nichts mehr, `watch` endet, und der Exit-Code bleibt der des Befehls.

## Menü (ohne Befehl)

```bash
ergando
# ◆ Was möchtest du tun?
# │  ● Dashboard          — Zahlen und Zustand der Quellen
# │  ○ Agenten            — Rollen: Modell, Werkzeuge, Budget
# │  ○ Trigger            — anzeigen, Auftrag lesen
# │  ○ Quellen            — Postfächer, Webhooks, Zeitpläne
# │  ○ Eskalationen       — Human-in-the-Loop
# │  ○ Events             — Audit-Log durchsehen
# │  ○ Live verfolgen     — Ereignisse mitlesen (Strg+C beendet)
# │  ○ Durchlauf starten  — einen Durchlauf einreihen und verfolgen
# │  ○ Neu laden          — Quellen und Agenten frisch laden
# │  ○ Beenden
```

Pfeiltasten navigieren, Enter wählt, Esc zurück, Strg+C beendet. Das Menü braucht ein Terminal; ohne eines zeigt `ergando` die Hilfe und endet mit Exit-Code 2.

## Handgeschriebene Befehle

```bash
ergando stats                    # Zahlen: Items, Events, offene Eskalationen, Läufe
ergando agents                   # Agenten mit Modell, Werkzeugen, Tagesbudget und Triggern (Quelle, Zustand, Fast Path)
ergando sources                  # Quellen mit Zustand, Parametern und Ladefehlern
ergando triggers                 # alle Trigger als agent/trigger (Wort: skills)
ergando trigger <agent/trigger>  # ein Trigger mit Auftrag, nur lesen (Wort: skill)
ergando escalations              # offene Eskalationen
ergando resolve <id>             # eine Eskalation als erledigt markieren
ergando events [n]               # Audit-Log, die letzten n Aktionen
ergando runs [n]                 # letzte Läufe mit Status, Modus und Schrittzahl
ergando run [agent]              # Durchlauf einreihen UND bis zum Ende verfolgen
ergando watch [lauf]             # live mitlesen (Strg+C beendet); mit Lauf-ID diesen Lauf bis zum Ende
ergando watch <lauf> --thread t1 # nur einen Thread des Laufs, bis zum Ende des Laufs
ergando reload                   # Quellen und Agenten neu laden
```

## Live mitlesen

`ergando watch` hängt sich an den Ereignis-Stream des Servers ([RUNTIME.de.md](RUNTIME.de.md)) und zeigt farbig, was passiert — Durchläufe, Läufe, jeden Tool-Schritt, Eskalationen und die Logzeilen des Daemons:

```
21:47:13 ▶ Durchlauf (api, Job 47b40065)
21:47:13 buchhaltung/rechnungen startet — Frühjahrssonderaktion: 20% auf alles!
21:47:13 🚨 Eskalation #5 Frühjahrssonderaktion — Inhalt ist keine erkennbare Rechnung
21:47:13   ↳ notify.escalate Absender ist Rechnungs-Lieferant, aber …
21:47:13 buchhaltung/rechnungen escalated (1 Schritt)
21:47:13 ■ Durchlauf fertig 1 neuer Lauf eingereiht
```

Die Zeiten sind die der Zeitzone des Terminals, und `watch` nennt die Zone zu Beginn. Einzelheiten und Betreff enden mit „…“, wo die Zeile des Terminals endet; in eine Pipe oder eine Datei geht eine Zeile ganz.

`ergando watch <lauf>` folgt einem Lauf bis zu seinem Ende und setzt nach einer Trennung mit `Last-Event-ID` dort wieder auf, wo er stand; endet der Lauf gescheitert, ist der Exit-Code 1. Mit `--thread t1` (oder `--thread=t1`) zeigt er nur die Zeilen dieses Threads des Laufs ([RUNTIME.de.md](RUNTIME.de.md)), dieselben, die `ergando runs events <lauf> --thread t1` danach auflistet, und endet weiter mit dem Lauf; `--thread` braucht eine Lauf-ID (sonst Exit-Code 2), und einen Thread, der nicht die Form `t1`, `t2`, … hat, lehnt der Server mit 400 ab (Exit-Code 1). `ergando run` nutzt denselben Stream: Der Durchlauf läuft asynchron im Scheduler, die Route quittiert nur das Einreihen. Das Kommando **hört deshalb zuerst zu und reiht erst dann ein** — wer es andersherum macht, verpasst bei einem schnellen Durchlauf sein eigenes Ergebnis und wartet ins Leere. Anders als `watch` blendet `run` die Daemon-Logzeilen aus (sie wiederholen die Lauf-Ereignisse); Warnungen und Fehler bleiben sichtbar. Die Logzeilen und Texte der Läufe kommen vom Server, wie er sie schreibt.

## Lokale CLI

Die lokale CLI (`node dist/cli.js`) arbeitet direkt auf der Datenbank ihrer Installation (`MONGO_URI` aus der Umgebung oder der `.env`) und braucht keinen laufenden Server. Sie kann nur, was die API nicht abdeckt:

```bash
node dist/cli.js import <datei.yaml>                 # Agent, Quelle oder Anbindung anlegen oder ändern (eine Datei mit kind: ist eine Quelle oder Anbindung); Alias: apply
node dist/cli.js seed [--demo] [--lang en|de]        # Demo-Postfach neu befüllen, mit --demo auch Demo-Agenten und -Quelle; --lang: die Sprache der Demo (sonst ERGANDO_DEMO_LANG)
node dist/cli.js core|runner|all                     # eine Rolle starten, wie node dist/main.js <rolle>
node dist/cli.js help                                # diese Befehle
```

`npm run dev` baut Oberfläche und Kern und startet den Daemon im Vordergrund (`node dist/cli.js core`); einen einmaligen Durchlauf löst dann `ergando run` aus und verfolgt ihn.

## Für Entwickler

Der Einstieg ist `src/remote-cli.ts`, die Arbeit macht `dispatch()` in `src/remote/dispatch.ts`: Es bekommt Argumente, Umgebung, die drei Ströme, die Ordner und die Rückfragen als Parameter, so laufen die Tests die ganze CLI im eigenen Prozess gegen einen Test-Server (`src/remote/cli.test.ts`), dazu das gebaute Bündel als Kindprozess. Der Katalog und sein Zwischenspeicher stehen in `src/remote/catalog.ts`, das Lesen der Befehlszeile in `src/remote/args.ts`, die allgemeine Darstellung in `src/remote/render.ts`, die Hilfe in `src/remote/help.ts`, die handgeschriebenen Befehle in `src/remote/commands.ts` und `src/remote/views.ts`. Ein Paritätstest prüft, dass jede Operation des Katalogs als `bereich.verb` und als `bereich verb` ein Befehl ist und jede ihrer Eingaben eine Option.

## Weiterführend

- Begriffe (Agent, Trigger, Quelle): [CONCEPTS.de.md](CONCEPTS.de.md)
- API-Referenz: [API.de.md](API.de.md)
- Laufzeit (Scheduler, Läufe, Stream): [RUNTIME.de.md](RUNTIME.de.md)
- Betrieb: [OPERATIONS.de.md](OPERATIONS.de.md)
- Übersicht: [ARCHITECTURE.de.md](ARCHITECTURE.de.md)
- Ergando über MCP (Claude Code und andere Agenten): [MCP.de.md](MCP.de.md)
- Bedienung im Handbuch: [handbook/de/remote-cli.md](handbook/de/remote-cli.md)
