[🇬🇧 English](SECRETS.md) · **🇩🇪 Deutsch**

# Geheimnisse und Tresor

Diese Seite beschreibt, wie Ergando Zugangsdaten hält: Passwörter von Postfächern, Schlüssel von Modell-Anbindungen, Tokens von Notion-Integrationen und die Signier-Geheimnisse ausgehender Webhooks. Die Begriffe stehen in [CONCEPTS.de.md](CONCEPTS.de.md), der Betrieb in [OPERATIONS.de.md](OPERATIONS.de.md).

## Die Regel

Ein Geheimnis steht nie als Wert in einem Dokument, das Ergando speichert, zeigt oder protokolliert. Eine Quelle oder Anbindung nennt es nur als **Verweis**, und Ergando öffnet den Wert erst dort, wo es die Quelle oder Anbindung baut:

| Verweis | Woher der Wert kommt |
|---|---|
| `${vault:<tresor>/<eintrag>}` | aus dem Tresor, versiegelt in der Datenbank (empfohlen) |
| `${env:NAME}` | aus der Umgebung des Cores (der `.env`) |

Ein Verweis gilt nur in Geheimnis-Feldern, deren Name `pass`, `token`, `secret` oder `key` enthält (etwa `password` einer IMAP-Quelle, `signing_secret` einer Mailverse-Quelle, `token` einer Notion-Quelle oder Skill-Bibliothek, `api_key` einer Anbindung), also genau den Feldern, die jede Übersicht maskiert. In anderen Feldern bleibt er Text, und die Quelle sagt, warum sie nicht startet. Ein Klartext-Passwort lehnt die Prüfung ab. `${vault:…}` öffnet nur Einträge der Arten `secret` und `static_bearer`; ein Eintrag der Art `environment_variable` gehört allein dem Egress-Proxy (unten). `${env:…}` erreicht nie Ergandos eigene Geheimnisse (`API_TOKEN`, das Admin-Token `ERGANDO_ADMIN_TOKEN`, `ERGANDO_MASTER_KEY`, `MONGO_URI`, `RUNNER_TOKEN`, `SMTP_PASS` und jedes andere Geheimnis aus [CONFIGURATION.de.md](CONFIGURATION.de.md) außer den Modell-Schlüsseln), in keiner Quelle, Anbindung, Bibliothek, keinem MCP-Server und keinem Runner: Das Token eines Runners geht mit jeder Anfrage an dessen Adresse.

Quellen und Anbindungen mit einem Verweis legt nur das Start-Token (`API_TOKEN`) oder ein Token mit vollen Rechten (unten) an oder ändert sie, auch wenn der Verweis nur im gespeicherten Stand steht: Wer einen Verweis setzt, bestimmt auch, an welchen Host das Geheimnis geht. Skill-Bibliotheken legt in jedem Fall nur das Start-Token oder ein Token mit vollen Rechten an, ändert, löscht und synchronisiert sie.

## Wer was darf

| | Start-Token | Token mit vollen Rechten | Standard-Token |
|---|---|---|---|
| Tresore und Einträge auflisten (nie ein Wert) | ja | ja | ja |
| Tresore anlegen, Werte setzen und archivieren | ja | ja | nein |
| Quellen, Anbindungen und Bibliotheken mit `${vault:…}` oder `${env:…}` | ja | ja | nein |
| ein Netz für die Sandbox und Tresore für einen Agenten oder Trigger | ja | ja | nein |
| Werte unter einem anderen Hauptschlüssel setzen (`rekey`) | ja | nein | nein |
| Tokens anlegen und widerrufen, volle Rechte vergeben | ja | nein | nein |

Volle Rechte vergibt nur das Start-Token: `tokens.create` mit `rights: "full"`, das Kästchen „Volle Rechte wie das Start-Token“ im Blatt für ein neues Token oder dasselbe Kästchen auf der Zustimmungsseite von OAuth ([MCP.de.md](MCP.de.md#rechte-standard-und-voll)). Tokens und OAuth-Zugänge ohne es haben Standardrechte. Ein Token behält seine Rechte; für andere ein neues anlegen und das alte widerrufen.

**Das Risiko:** Ein Token mit vollen Rechten darf Geheimnisse setzen und eine Quelle, eine Anbindung oder eine Sandbox auf jeden Host richten; wer es hat oder seinen Client dazu überredet, kann also ein Geheimnis schicken, wohin er will. Ein Chat lässt sich von dem, was er liest, zu Dingen überreden. Volle Rechte nur einem Client geben, dem man wie dem Start-Token vertraut, und das Token widerrufen, sobald er sie nicht mehr braucht. Was es setzt, nennt es mit seinen Rechten: `set_by` und `created_by` sagen `Token „<name>“ (volle Rechte)`, und der Daemon protokolliert, wenn ein solches Token angelegt, erteilt oder widerrufen wird, nie mit einem Wert. Tokens verwalten und `rekey` bleiben beim Start-Token, damit sich ein abgeflossenes Token keinen Ersatz machen und nicht entscheiden kann, welchem Hauptschlüssel der Tresor traut.

**Der Assistent** der Weboberfläche hält nie ein Geheimnis, mit welchem Token er auch arbeitet. Eine Quelle mit Passwort, Token oder Signaturgeheimnis oder einen externen MCP-Server mit Schlüssel bereitet er nur als Vorschlag vor, dessen Dokument einen Eintrag im Tresor nennt, den Ergando dafür gewählt hat (`${vault:quellen/<quelle>-passwort}`, `${vault:anbindungen/<server>-schluessel}`, so benannt wie in den Formularen der Weboberfläche). Den Wert tippt die Person auf der Karte („Wert setzen“, das eigene Blatt des Tresors, `credentials.set` mit ihrem Token), und den Vorschlag führt sie mit ihrem Token aus. Ein Wert oder ein Verweis, den das Modell wählt, wird abgewiesen, bevor etwas vorgeschlagen wird. Siehe [das Handbuch](handbook/de/assistant.md#secrets).

## Der Tresor

Ein **Tresor** ist ein benannter Ordner für Geheimnisse, etwa einer je Kunde oder Bereich (`buchhaltung`, `kunde-mueller`). Ein **Eintrag** darin hat einen Namen, eine Art und einen Wert:

| Art | Wofür |
|---|---|
| `secret` | ein Passwort, etwa für ein IMAP-Postfach |
| `static_bearer` | ein fester Schlüssel, etwa der einer Modell-Anbindung |
| `environment_variable` | ein Wert, den die Sandbox nur als Platzhalter sieht und den der Egress-Proxy bei erlaubten Hosts einsetzt |
| `mcp_oauth` | der Zugang bei einem externen MCP-Server mit OAuth, den nur Ergando schreibt und der Core erneuert (unten) |

Ein Eintrag der Art `environment_variable` und einer der Art `mcp_oauth` haben eigene Felder (unten).

**Namen und Zeichen**: Tresore und Einträge heißen wie alle Namen in Ergando, aus Kleinbuchstaben, Ziffern und einfachen Bindestrichen (`kunde-mueller`, `imap-passwort`); ein Schrägstrich oder anderes lehnt jede Tresor-Operation ab, so kann `a` mit `b/c` nicht dasselbe werden wie `a/b` mit `c`. Ein Wert enthält keine Steuerzeichen (Zeilenumbrüche, Tabulatoren, Nullbytes), ein fester Schlüssel (`static_bearer`) nur sichtbare ASCII-Zeichen, ohne Leerzeichen. Dieselbe Regel gilt, wo ein Schlüssel benutzt wird: Ein Schlüssel eines externen MCP-Servers mit anderen Zeichen (aus `${env:…}` oder aus einem Eintrag der Art `secret`) lässt den Aufruf `need_human` antworten, mit dem Verweis, nie dem Wert, und nichts geht hinaus; ein Access-Token, das ein Autorisierungsserver mit solchen Zeichen ausgibt, wird abgelehnt. Setzt `credentials.set` einen Wert ohne `type`, behält ein vorhandener Eintrag seine Art; ein neuer wird `secret`.

**Werte lassen sich setzen, aber nie ansehen.** Keine Operation gibt einen Wert zurück, auch nicht über MCP; es gibt kein `credentials.get`. `credentials.list` nennt je Eintrag Verweis, Art, ob ein Wert gesetzt ist, wann und von wem, und wo er verwendet wird (Quellen, Anbindungen, externe MCP-Server und Skill-Bibliotheken). Kein Log und kein Ereignis enthält einen Wert, das Log nennt nur, wer welchen Eintrag gesetzt oder archiviert hat.

**Ein neuer Wert gilt sofort, ohne Neustart.** Nach `credentials.set` baut Ergando die Quellen und Anbindungen neu, deren Wert sich geändert hat; die nächste Verbindung eines Postfachs und die nächste Anfrage an das Modell nehmen ihn. Eine Skill-Bibliothek öffnet ihr Token bei jeder Synchronisation neu.

**Archivieren löscht den Wert und behält den Eintrag** fürs Audit (Name, Art, wer ihn wann setzte und archivierte). Was ihn nennt, stoppt und sagt, warum („Der Eintrag … ist archiviert, sein Wert gelöscht“, in der Sprache des Aufrufers), bis der Eintrag wieder einen Wert bekommt. Ein archivierter Tresor archiviert alle seine Einträge; neu angelegt, beginnt er leer.

**Kein Wert gelangt in die Sandbox.** Werte öffnet nur der Core: beim Bauen einer Quelle oder Anbindung, beim Synchronisieren einer Skill-Bibliothek und in seinem Egress-Proxy für Einträge der Art `environment_variable` (unten). Ein Agent sieht sie nie, nicht im Prompt, nicht in einem Werkzeugergebnis, nicht als Variable: Einen Eintrag der Art `environment_variable` bekommt eine Sandbox nur als seinen Platzhalter.

## Schlüssel für Skripte in der Sandbox (environment_variable)

Ein Skript in einer Sandbox kann eine API mit einem Schlüssel aufrufen, den es nie sieht. Ein Eintrag der Art `environment_variable` nennt die Variable und die Hosts, für die der Schlüssel gedacht ist; die Sandbox bekommt in dieser Variable nur einen **Platzhalter**, und Ergandos Egress-Proxy setzt den echten Wert ein, wo eine Anfrage an einen dieser Hosts geht. Das gilt nur für einen Agenten mit dem Netz `allowlist` ([RUNTIME.de.md](RUNTIME.de.md), Der Egress-Proxy); anderswohin geht der Schlüssel nicht.

| Feld | Bedeutung |
|---|---|
| `secret_name` | die Variable, etwa `NOTION_API_KEY`: Großbuchstaben, Ziffern und `_`, nicht mit einer Ziffer vorn, höchstens 128 Zeichen; nie eine, die Ergando setzt oder die ein Programm steuert (`PATH`, `HOME`, jedes `*_PROXY`, `NODE_*`, `PYTHON*`, `LD_*`, `LC_*`, `SSL_CERT_*`, `OPENSSL_*`, `GIT_*`, `SSH_*`, `PIP_*`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `ERGANDO_*`, `RUN_ID`, `WORK_DIR`, `INPUT_DIR`, `OUTPUT_DIR` und andere) |
| `allowed_hosts` | 1 bis 20 Hostnamen wie `api.notion.com` oder `*.example.com` für jede Subdomain (nicht `example.com` selbst); keine IP-Adresse, kein Port |
| `injection_location` | wo der Proxy den Wert einsetzt: `header` (in die Werte der Kopfzeilen einer Anfrage; die Vorgabe) und `body` (auch in den Body einer Anfrage); mindestens eins von beiden |
| `placeholder` | macht Ergando: `ergando_ph_` und 26 Zeichen aus `a`–`z` und `2`–`7`; zufällig, aber kein Geheimnis |

Der Wert besteht nur aus sichtbaren ASCII-Zeichen (ohne Leerzeichen) und hat mindestens 8 davon: Der Proxy tauscht ihn in jeder Antwort gegen seinen Platzhalter zurück, ein kürzerer würde auch gewöhnlichen Text ersetzen. Gesetzt über REST:

```bash
curl -X PUT "$ERGANDO_URL/api/credentials/notion/api" -H "authorization: Bearer $API_TOKEN" -H 'content-type: application/json' \
  -d '{"type":"environment_variable","value":"…","secret_name":"NOTION_API_KEY","allowed_hosts":["api.notion.com"]}'
```

In der Remote-CLI: `ergando credentials set notion api --type environment_variable --secret-name NOTION_API_KEY --allowed-hosts api.notion.com --value @-` (mehrere Hosts durch Kommas getrennt; `--injection-location '{"header":true,"body":true}'`). Über MCP nimmt das Werkzeug `credentials_set` dieselben Felder. Erneut angegeben, ersetzt ein Feld, was der Eintrag hatte; weggelassen, bleibt es.

Der Agent bindet den Tresor mit `vaults: [notion]` (höchstens 10, in ihrer Reihenfolge; ein Trigger kann sie nicht ändern) und hat `policy.network: allowlist` mit `allow_hosts: [api.notion.com]`. Ein Skript nutzt die Variable, als hielte sie den Schlüssel: `curl -H "Authorization: Bearer $NOTION_API_KEY" https://api.notion.com/v1/users/me`. `agents.validate` vermerkt, wenn ein Agent solche Einträge ohne das Netz `allowlist` bindet, wenn die Hosts eines Eintrags außerhalb der `allow_hosts` des Agenten liegen und wenn der Hauptschlüssel fehlt.

**Der Platzhalter** entsteht, wenn ein Eintrag zum ersten Mal diese Art bekommt, und bleibt, wenn sich sein Wert ändert; ein Skript oder eine Datei in der Sandbox, die ihn hält, funktioniert also weiter. `credentials.list` zeigt ihn mit `secret_name`, `allowed_hosts` und `injection_location`, nie den Wert, und `used_in` nennt die Agenten, die den Tresor binden (`agent:<name>`). In einem Tresor gehört eine Variable zu einem Eintrag. Haben zwei Tresore eines Agenten einen Eintrag für dieselbe Variable, gewinnt der erste Tresor in der Reihenfolge des Agenten; das Log des Laufs sagt, welchen er verdeckt, und `agents.validate` sagt es vorher. Ein solcher Eintrag löst sich nie als `${vault:…}` auf (das bleibt bei `secret` und `static_bearer`): Er gehört allein dem Proxy.

**Wo der Wert hineinkommt:** nur in Anfragen über HTTPS an Port 443 zu einem Host, den sowohl die `allowed_hosts` des Eintrags als auch die `allow_hosts` des Laufs decken, nur in Läufen, deren Agent den Tresor bindet, in die Werte von Kopfzeilen (mit `header`) und in den Body (mit `body`: bis 8 MB, `Content-Length` neu berechnet; der Proxy hält höchstens 64 MB solcher Bodys zugleich, ein Lauf höchstens ein Viertel davon (16 MB, nie weniger als einen Body von 8 MB), gezählt nach den Bytes, die kamen; ein Body, dessen Länge nicht mehr passt oder der den Platz überwächst, während er kommt, geht unverändert weiter, mit `kept: body_busy`, und einer, der nicht binnen 30 s ganz da ist, wird mit 408 abgewiesen, nichts davon geht weiter). Nie in die Anfragezeile: Ein Platzhalter im Pfad oder in der Query geht unverändert weiter, und das Log des Laufs sagt es. Ein Body mit `Content-Encoding` (komprimiert) geht unverändert weiter, mit dem Platzhalter, und das Ereignis sagt, warum. Ein Platzhalter an einer Stelle, die sein Eintrag nicht erlaubt, geht weiter, wie er ist, weder ersetzt noch entfernt. Über einfaches `http://` wird nichts eingesetzt.

**Antworten werden bereinigt:** Wo der Proxy einen Wert eingesetzt hat, bittet er den Server um eine unkomprimierte Antwort (`Accept-Encoding: identity`). Jeder Wert der Einträge der Verbindung in den Kopfzeilen und im Body der Antwort wird wieder zum Platzhalter, während die Antwort fließt (auch Server-Sent Events). Eine komprimierte Antwort (gzip, deflate, br, zstd) wird entpackt und unkomprimiert weitergegeben; eine in einer Kodierung, die der Proxy nicht lesen kann, endet mit 502 und einem Ereignis. **Die Grenze davon:** Der Proxy findet einen Wert nur so, wie er ist. Wiederholt ein Server ihn in anderer Form — Base64, URL- oder JSON-maskiert, zerteilt, gehasht —, erreicht er so die Sandbox. Eine API, die Schlüssel so zurückgibt, eignet sich nicht für diese Art.

**Clients:**

- curl, Python (`urllib`, `requests`, `httpx`), Node (`fetch`, `https`), git und pip folgen den Variablen, die Ergando für einen solchen Befehl setzt (`HTTPS_PROXY`, `NODE_USE_ENV_PROXY=1`, die Egress-CA in `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, `PIP_CERT`). Node 22 würde auf stderr jedes Befehls sagen, dass seine Proxy-Unterstützung noch experimentell ist (`UNDICI-EHPA`); Ergando schaltet genau diese Warnung mit `NODE_OPTIONS=--disable-warning=UNDICI-EHPA` ab (eigene `NODE_OPTIONS` eines Images weichen ihm in diesen Befehlen).
- Ein Client, der `HTTPS_PROXY` übergeht, erreicht nichts (im Modus `dev` das Internet direkt, ohne Wert; [OPERATIONS.de.md](OPERATIONS.de.md)).
- Ein Client mit eigener Zertifikatsliste oder Certificate Pinning lehnt das Zertifikat des Proxys ab; man zeigt ihm `/skills/.ergando/ca-bundle.pem`.
- Durch den Proxy erreicht nur HTTP/1.1 den Server. Ein WebSocket (Upgrade) wird auf einer Verbindung abgewiesen, in die ein Wert kommen könnte; er geht nur durch einen bloßen Tunnel, zu einem Host ohne Eintrag.
- Clients, die ihre Anfragen selbst signieren (AWS SigV4 und ähnliche) oder einen Schlüssel erst gegen ein Token tauschen, können mit einem Platzhalter nicht arbeiten: Sie bleiben Werkzeuge des Cores.
- Durch einen bloßen Tunnel (ein Host ohne Eintrag) muss der TLS-Name des Clients der Host sein, nach dem er fragte; ein Client, der Encrypted Client Hello anbietet, wird abgewiesen (Chromium schickt es von sich aus: `--disable-features=EncryptedClientHello`).

**Das Token des Laufs in der Ausgabe:** Ein Befehl kann die Adresse des Proxys mit dem Token des Laufs ausgeben (`env`), ein gesprächiger Client seine Kopfzeile `Proxy-Authorization` mit dem Token in Base64 (`curl -v`). Beide Formen werden zu `[Proxy-Token]` in dem, was das Log des Laufs und das Modell sehen, auch über zwei Stücke der Ausgabe geteilt (auch die Base64-Form). Ein paar Zeichen an den Rändern der Base64-Form bleiben; sie tragen ein paar Bits des Tokens, nie das Token.

**Was offen bleibt:**

- **Die Egress-CA hat keine Namensbeschränkung.** Ihr Zertifikat begrenzt die Namen nicht, für die sie signieren darf: Wer ihren Schlüssel hätte, könnte für jeden Host signieren. Der Schlüssel verlässt den Core nie (versiegelt mit dem Hauptschlüssel, geöffnet nur im Proxy), der Proxy signiert nur für Hosts, die ein Lauf erreichen darf, und nur Sandboxen vertrauen der CA, deren Verkehr ohnehin durch diesen Proxy geht. Eine Beschränkung müsste jeden Host jedes Agenten nennen und sich mit jedem von ihnen ändern, während die CA einmal für alle entsteht. Der Weg dahin ist eine CA je Lauf, im Speicher gehalten und auf die Hosts der Einträge dieses Laufs beschränkt; aber die Läufe eines Agenten teilen seine Sandbox (`max_parallel` kann über 1 liegen), und die eine CA-Datei darin trägt nicht ohne weitere Arbeit die CAs zweier Läufe zugleich.
- **Parallele Läufe teilen eine Sandbox.** Der Neustart vor dem ersten Befehl eines anderen Laufs geschieht nicht, während ein Befehl eines anderen Laufs desselben Agenten läuft (`max_parallel` über 1): Ein Prozess des einen kann dann das Token des anderen in `/proc` lesen. Ein Agent, der diese Trennung braucht, behält `max_parallel` bei 1 oder gibt jedem Lauf seine Sandbox (`sandbox.scope: run`).
- **In einem bloßen Tunnel** sieht der Proxy den TLS-Namen, nicht den `Host`, den der Client in seinem TLS schickt; eine Front, die allein nach ihm leitet, bringt die Bytes dorthin, wo er sagt. Ein zweites ClientHello nach einem HelloRetryRequest wird nicht noch einmal gelesen.

## Zugänge bei externen MCP-Servern (mcp_oauth)

Ergando meldet sich bei externen MCP-Servern mit OAuth an ([MCP.de.md](MCP.de.md#externe-mcp-server)). Der Zugang steht in einem Eintrag der Art `mcp_oauth`, sonst `${vault:anbindungen/mcp-<server>}` (der Tresor wird angelegt, wenn er fehlt).

- **Was er versiegelt hält:** den Client, der Ergando beim Autorisierungsserver ist (seine `client_id`, ein Secret, wo der Autorisierungsserver eines gab), den Autorisierungsserver mit seinen Endpunkten, das Access-Token, das Refresh-Token und wann der Zugang abläuft. Es ist ein Wert, versiegelt wie jeder andere (`credential:<tresor>/<eintrag>`), nie im Klartext in der Datenbank.
- **Was sichtbar ist:** `credentials.list` und `mcp_servers.get` nennen unter `oauth` beziehungsweise `login` den Server, den Zustand (`ok`, `needs_login`, `refresh_failed`, `wrong_key`), den Autorisierungsserver (`issuer`), den Scope, wann der Zugang abläuft und wann er zuletzt erneuert wurde, und wie sich Ergando dort registriert hat (`cimd`, `dcr`, `manual`); nie ein Token.
- **Wer ihn schreibt:** nur Ergando, beim Anmelden und bei jeder Erneuerung. `credentials.set` lehnt einen solchen Eintrag ab (400 `oauth_only`), und `${vault:…}` öffnet nie einen; keine Quelle und keine Anbindung kann sich das Token leihen. Den Eintrag zu archivieren oder seinen Server zu löschen löscht die Tokens; der Server braucht dann eine neue Anmeldung. Ein von Ergando registrierter Client bleibt im Eintrag, wenn ein Zugang endet, so registriert eine neue Anmeldung nicht noch einmal.
- **Die Anmeldung:** `mcp_servers.login` (Start-Token oder ein Token mit vollen Rechten) antwortet mit einem Einmal-Link zu Ergando, `ERGANDO_PUBLIC_URL/oauth/mcp-login/<schlüssel>`, nie mit der Adresse des Autorisierungsservers. Der Schlüssel steht in der Datenbank nur als SHA-256-Hash (Sammlung `mcp_logins`) und gilt einmal, 15 Minuten lang. Geöffnet, erzeugt der Link den State und den PKCE-Verifier (S256; den State als Hash, den Verifier versiegelt) und schickt den Browser ohne Referrer weiter; die Antwort des Autorisierungsservers kommt an `ERGANDO_PUBLIC_URL/oauth/mcp-callback` zurück, wo Ergando den State und das `iss` (RFC 9207) prüft, den Code tauscht und die Tokens versiegelt. Eine Antwort ohne `iss` scheitert an der Anmeldung, was immer die Metadaten des Autorisierungsservers ankündigen (ein Mix-up: Ein Server, dessen Metadaten den Browser zu einem anderen Autorisierungsserver schicken, bekäme dessen Code und den Verifier); nur das Start-Token kann solche Antworten für einen Server erlauben (`iss_optional: true`), für einen Autorisierungsserver, der kein `iss` sendet, und einen Server, dem man vertraut. Der Link ist für einen Menschen: Er geht an die Weboberfläche, die API und die CLI, nie in einen Lauf oder ein Werkzeugergebnis.
- **Erneuern:** Der Core erneuert ein Access-Token vor einem Aufruf, wenn weniger als eine Minute bleibt, bei einem, das kürzer als zwei Minuten lebt, weniger als die Hälfte seiner Lebenszeit (Ergando vermerkt auch, wann ein Token kam: Ein Token von 60 Sekunden wird etwa alle 30 Sekunden erneuert, nicht bei jeder Anfrage), und einmal nach einem 401. Zwei Läufe oder zwei Prozesse erneuern denselben Eintrag nie zugleich: In einem Prozess wartet der zweite auf das Ergebnis des ersten, über Prozesse hinweg entscheidet eine kurze Sperre auf dem Eintrag (20 Sekunden), und geschrieben wird nur über die gelesene Revision. So geht das neuere Refresh-Token nie verloren, wenn der Autorisierungsserver es wechselt, und eines, das er nicht wechselt, bleibt. Lehnt der Autorisierungsserver das Refresh-Token ab (`invalid_grant`), endet der Zugang: Die Tokens werden gelöscht, der Zustand heißt `needs_login`, und ein Lauf, der eines der Werkzeuge des Servers aufruft, eskaliert mit dem Grund. Jeder andere Fehler behält die Tokens und sagt `refresh_failed`.
- **Sonst nirgends:** Kein Token, kein Code, kein Verifier und kein Client-Secret steht in einer Logzeile, einem Ereignis, auf dem Bus, in einem Fehlertext oder einer Antwort; die Tests suchen sie in jeder Sammlung, jedem Ereignis und jeder Logzeile.

## Versiegelung und Hauptschlüssel

Jeder Wert liegt mit AES-256-GCM versiegelt in der Collection `credentials`, unter `ERGANDO_MASTER_KEY` (32 Bytes als Base64 oder hex, etwa mit `openssl rand -base64 32` erzeugt). Der Schlüssel steht nur in der Umgebung des Cores, nie in der Datenbank und nie beim Runner. Ein versiegelter Wert ist an seinen Eintrag gebunden (`credential:<tresor>/<eintrag>` als zusätzliche Daten): In einen anderen Eintrag kopiert, lässt er sich nicht öffnen. Er trägt den Fingerabdruck des Schlüssels, der ihn versiegelte (zwölf Zeichen eines Hashes, nichts vom Schlüssel selbst).

So erkennt Ergando einen falschen Schlüssel sofort, statt irgendwo später zu scheitern:

- `vaults.list` nennt den Zustand des Hauptschlüssels: `ok`, `unused` (noch nichts versiegelt), `missing` (Werte da, Schlüssel fehlt) oder `wrong` mit dem Fingerabdruck, unter dem versiegelt wurde.
- `credentials.list` markiert jeden Eintrag, der unter einem anderen Schlüssel versiegelt ist (`wrong_key: true`).
- Eine Quelle oder Anbindung mit einem solchen Verweis startet nicht und sagt: „ERGANDO_MASTER_KEY passt nicht zu den gespeicherten Geheimnissen (sie wurden mit Schlüssel … versiegelt)“. Sie meldet sich nirgends an.
- Der Daemon sagt es beim Start im Log.

Der Hauptschlüssel gehört ins Backup der `.env`, getrennt von der Datenbank. **Schlüssel wechseln:** den neuen in die `.env` setzen und neu starten, dann jeden Wert mit `credentials.set` und `rekey: true` neu setzen (ein neu gesetzter Wert ersetzt den alten unter dem neuen Schlüssel; `rekey` sendet nur das Start-Token, ein Token mit vollen Rechten bekommt 403); bis dahin bleiben die Quellen und Anbindungen aus, die einen der alten nennen. Ohne `rekey: true` lehnt `credentials.set` jeden Wert ab (409 `vault_rekey_needed`), solange Werte unter einem anderen Schlüssel liegen: Ein vertippter Schlüssel soll keine neuen Werte unter sich versiegeln, die nach der Korrektur nicht mehr aufgehen. `vaults.list` nennt dann in `master_key.foreign_keys` jeden fremden Schlüssel mit der Zahl seiner Werte, und `master_key.configured` sagt, ob `ERGANDO_MASTER_KEY` überhaupt gesetzt ist; die Oberfläche setzt bei einem falschen Schlüssel keinen Wert und verweist auf diesen Weg. Die Signier-Geheimnisse ausgehender Webhooks lassen sich nicht neu setzen, ihre Abos werden neu angelegt.

**Mandanten:** Der Tresor jedes Mandanten ist mit einem eigenen Schlüssel versiegelt, abgeleitet aus `ERGANDO_MASTER_KEY` mit HKDF-SHA256 und der Kennung des Mandanten; der Hauptschlüssel allein öffnet keinen Wert eines anderen Mandanten, und ein Wert, in die Collection eines anderen Mandanten kopiert, geht nirgends auf. Die Werte des Standard-Mandanten sind mit dem Hauptschlüssel selbst versiegelt. Ein neuer Hauptschlüssel ändert den Schlüssel jedes Mandanten: Jeder Mandant setzt seine Werte mit `rekey: true` neu. `${env:…}`-Verweise lesen die Umgebung der Installation und gehören allein dem Standard-Mandanten; Quellen, Anbindungen, Bibliotheken und MCP-Server eines anderen Mandanten nennen ihre Geheimnisse in seinem Tresor, das Speichern mit `${env:…}` wird abgelehnt (403 `tenant_env_ref`). Ein Runner sieht Daten und Lauf-Tokens der Mandanten, die er bedient: Die Dateien ihrer Sandboxen liegen auf seinem Host, und seine Befehle tragen die Tokens ihrer Läufe zum Egress-Proxy. Ein als Daten angelegter Runner bedient nur den Standard-Mandanten, solange seine `tenants` keine anderen nennen (`*`: jeden Mandanten); nur die Mandanten nennen, deren Daten sein Host sehen darf.

**Gruppen:** Ein Tresor gehört zu einer Gruppe seines Mandanten, und ein Agent bindet nur Tresore seiner eigenen Gruppe. Ein auf Gruppen beschränktes Token listet, legt an, setzt und archiviert nur in den Tresoren seiner Gruppen, und eine Quelle oder ein MCP-Server, den es speichert, darf nur diese nennen (ein Tresor einer anderen Gruppe antwortet mit 404 wie ein unbekannter). Die Oberfläche und der Assistent legen ein eingegebenes Passwort, einen Schlüssel oder eine OAuth-Anmeldung eines Dings in den Tresor der Gruppe des Dings: `quellen` und `anbindungen` in der Standard-Gruppe, `quellen-<gruppe>` und `anbindungen-<gruppe>` in einer anderen, angelegt in dieser Gruppe, wenn er fehlt.

## Operationen

| Operation | Wer | Was |
|---|---|---|
| `vaults.list` | jedes Token | Tresore mit Zahl der Einträge und gesetzten Werte, dazu der Zustand des Hauptschlüssels |
| `vaults.create` | Start-Token oder volle Rechte | einen Tresor anlegen (oder einen archivierten neu) |
| `vaults.archive` | Start-Token oder volle Rechte | in zwei Schritten (`confirm_token`): alle Werte löschen, die Einträge bleiben |
| `credentials.list` | jedes Token | Einträge (eines Tresors oder aller), ohne Werte, mit `used_in`; bei `environment_variable` seine Felder und sein Platzhalter |
| `credentials.set` | Start-Token oder volle Rechte; `rekey` nur das Start-Token | einen Wert setzen; der Eintrag entsteht dabei, ein archivierter kommt zurück; bei `environment_variable` mit `secret_name`, `allowed_hosts`, `injection_location` |
| `credentials.archive` | Start-Token oder volle Rechte | in zwei Schritten: den Wert löschen, der Eintrag bleibt |

Ein Wert hat höchstens 64 KB. Über REST (Beispiel mit dem Start-Token):

```bash
curl -X POST "$ERGANDO_URL/api/vaults" -H "authorization: Bearer $API_TOKEN" -H 'content-type: application/json' -d '{"name":"buchhaltung"}'
```

```bash
curl -X PUT "$ERGANDO_URL/api/credentials/buchhaltung/imap-passwort" -H "authorization: Bearer $API_TOKEN" -H 'content-type: application/json' -d '{"type":"secret","value":"…"}'
```

Danach nennt die Quelle `password: ${vault:buchhaltung/imap-passwort}`, und die `.env` braucht das Passwort nicht mehr. Der Wert steht nur im JSON-Body; in der Adresse (`?value=…`) lehnt Ergando ihn ab (400 `body_only`), weil Adressen in Proxy-Logs und Verläufen landen. Ein Wert im Aufruf landet trotzdem in der Shell-Historie; besser liest ihn das Skript aus einer Datei oder einer Eingabe ohne Echo. Über MCP heißen die Werkzeuge `vaults_list`, `credentials_set` und so weiter ([MCP.de.md](MCP.de.md)); `credentials_set` gilt dort als destruktiv, weil es einen Wert unwiderruflich ersetzt.

**Aus der Oberfläche** geht das Passwort einer Quelle in den Tresor `quellen` als `<quelle>-passwort` (das Signier-Secret einer Mailverse-Quelle als `<quelle>-secret` und auch das Token einer Notion-Quelle), der Schlüssel einer Anbindung in `anbindungen` als `<anbindung>-schluessel`. Das Formular speichert zuerst das Dokument mit dem Verweis und erst danach den Wert: Lehnt der Server die Quelle ab, steht nichts im Tresor. Einen Eintrag, den eine andere Quelle oder Anbindung nennt oder der ungenutzt dasteht (etwa von einer gelöschten Quelle), übernimmt es nie; der Wert bekommt dann einen freien Namen daneben (`<quelle>-passwort-2`).

## Was Ergando sonst schützt

- **Fehlertexte:** Fehler einer Anbindung (auch Antworten der Gegenseite, die einen Schlüssel wiederholen) verlassen den Router ohne den Schlüssel und seine Teile; ein unbrauchbarer Schlüssel, auch aus der Umgebung oder `LLM_API_KEY`, lässt die Anbindung mit Begründung aus, statt einen Client zu bauen. Ein unerwarteter Fehler beim Öffnen eines Werts steht nur im Server-Log, nach außen heißt es, der Wert ließ sich nicht öffnen.
- **Export und Webhooks** schwärzen auch die Zeile des Laufs.
- **Jedes Geheimnis-Feld** hält genau einen ganzen Verweis und wird genau einmal aufgelöst; ein Wert aus der Umgebung, der wie ein Tresor-Verweis aussieht, wird nicht noch einmal gelesen.
- **Gleichzeitiges:** Setzen und Archivieren laufen als Transaktionen auf dem Dokument des Tresors, ein archivierter Tresor gibt keinen Wert mehr heraus; Quellen und Anbindungen werden in einem Durchgang zur Zeit neu gebaut, und ein laufender Lauf holt seine Anbindung bei jeder Anfrage neu, sodass ein neuer Wert ab der nächsten Anfrage gilt und ein archivierter den Lauf anhält.
- **Versiegelte Werte** öffnen sich nur im vollständigen Format (Version 1, 12-Byte-IV, 16-Byte-Prüfwert); ein beschädigter meldet sich als „lässt sich nicht lesen, neu setzen“.
- **OAuth für MCP-Clients** (claude.ai, Claude Code): Access-Tokens (`erg_oat_…`, eine Stunde gültig und nur an `/mcp`), Refresh-Tokens (`erg_ort_…`, bei jeder Nutzung ersetzt), Codes und offene Anfragen stehen in der Datenbank nur als SHA-256-Hash, wie Client-Tokens, und nie in einem Log, einem Ereignis oder einem Fehler. Das Start-Token, das jemand auf der Zustimmungsseite eingibt, wird in konstanter Zeit verglichen und nirgends geschrieben; die App sieht es nie. Ein Refresh-Token, das ein zweites Mal kommt, beendet seinen ganzen Zugang ([MCP.de.md](MCP.de.md)). Ein Zugang mit vollen Rechten (das Kästchen auf der Zustimmungsseite) darf Werte setzen wie ein Token mit vollen Rechten; seine Access-Tokens und deren Erneuerungen tragen die Rechte, nie mehr.
- **Notion**: Das Token der Integration steht nie in einem Fehler, einem Log, einem Ereignis oder der Antwort eines Werkzeugs; Fehler von Notion, die es wiederholen, verlieren es. Die ZIP-Dateien einer Bibliothek kommen nur über https von öffentlichen Adressen, gebunden an die geprüften Adressen, ohne Weiterleitungen und mit einer Größengrenze; ein Datei-Eintrag, der woandershin zeigt, erreicht so keinen internen Dienst. Nur ein Mensch gibt einen Eintrag einer Bibliothek frei: Um Ergandos eigene Bots zu kennen, öffnet eine Synchronisation auch das Token jeder Notion-Quelle, nur um Notion einmal zu fragen, als welcher Nutzer es handelt (`users/me`; je Token gemerkt, solange der Prozess läuft, nie gespeichert). Den Bot einer anderen Integration kennt sie nur, wenn die Integration der Bibliothek Nutzer lesen darf: ihr in den Einstellungen der Integration in Notion die Fähigkeit „Read user information without email addresses“ geben, sonst zählen die Bearbeitungen eines solchen Bots wie die eines Menschen.

## Weiterführend

- Begriffe (Quelle, Anbindung): [CONCEPTS.de.md](CONCEPTS.de.md)
- Betrieb und Hauptschlüssel: [OPERATIONS.de.md](OPERATIONS.de.md)
- Ausgehende Webhooks und ihre Signier-Geheimnisse, der Egress-Proxy: [RUNTIME.de.md](RUNTIME.de.md)
- Die Netze des Egress-Proxys und sein Relais: [ARCHITECTURE.de.md](ARCHITECTURE.de.md), seine Einstellungen: [OPERATIONS.de.md](OPERATIONS.de.md)
- API-Referenz: [API.de.md](API.de.md)
- Ergando über MCP (Claude Code und andere Agenten): [MCP.de.md](MCP.de.md)
- Bedienung im Handbuch: [handbook/de/vault.md](handbook/de/vault.md)
