# Sandbox

Jeder Agent kann in einer eigenen Sandbox arbeiten: einem Container mit Terminal und Dateien, für Python-Skripte, Tabellen und andere Arbeit an Dateien. Dieses Kapitel erklärt, wann es eine Sandbox gibt, wie groß sie ist, welches Netz sie erreicht, wie ein Skript dort einen Schlüssel nutzt, den es nie sieht, wo Eingaben und Ergebnisse liegen und wie du hineinsiehst.

## Grundlagen {#basics}

Ein Agent bekommt eine Sandbox, sobald er eines der Sandbox-Werkzeuge hat:

| Werkzeug | Was es tut |
|---|---|
| `sandbox.exec` | führt einen Bash-Befehl aus, ohne Angabe bis zu zwei Minuten, höchstens 30 |
| `sandbox.files` | listet, liest und schreibt Dateien |
| `sandbox.upload` | legt eine Datei aus der Ablage in die Sandbox |
| `sandbox.download` | holt eine Datei heraus in die Ablage, nur in die erlaubten Ordner des Agenten |

Das erste solche Werkzeug in einem Lauf öffnet die Sandbox; sie startet oder entsteht mit den Einstellungen des Agenten. Das eigene Image von Ergando enthält Ubuntu mit Python 3 (mit openpyxl und lxml), Node 22, git und curl. Der erste Bau dauert einige Minuten; so lange sagt die Karte der Sandbox „Das Sandbox-Image wird gebaut; der erste Befehl wartet darauf.“

Was ein Befehl ausgibt, kommt live in den Lauf. Das Modell bekommt den Exit-Code und das Ende der Ausgabe, als Daten markiert, nicht als Anweisung.

## Einstellungen {#settings}

Das Formular des Agenten hat den Abschnitt „Sandbox“; siehe [Agenten](agents.md#form):

- „CPUs“: leer 1; mindestens 0,1, höchstens, was der Server erlaubt.
- „Speicher“: etwa `512m`, `1g` oder `2g`; mindestens `64m`, leer `1g`. Darüber endet der Befehl.
- „Leerlauf“: So lange ohne Befehl, dann stoppt die Sandbox; ihre Dateien bleiben. Leer `10m`; `0` stoppt nie.
- „Gilt je“: „Agent“ (eine Sandbox für alle Läufe, ihr Home bleibt) oder „Lauf“ (je Lauf eine neue, mit seinem Ende weg).
- „Image“: leer heißt das eigene von Ergando. Ein anderes muss der Docker der Sandboxen haben, und es muss darauf aufbauen.

Unter „Werkzeuge und Policy“ entscheidet „Netzwerk“, was die Sandbox erreicht: „Keins“ erreicht nichts außerhalb; „Liste“ erreicht nur die „Erlaubten Hosts“, über den Egress-Proxy von Ergando (siehe [Das Netz Liste](sandbox.md#allowlist)); „Öffentlich“ erreicht das Internet, aber nie das eigene Netz von Ergando. „Liste“ und „Öffentlich“ darf nur das Start-Token oder ein Token mit vollen Rechten setzen. Jedes Netz hat eine eigene Sandbox mit eigenem Home: `agent-<name>` ohne Netz, `agent-<name>--egress` mit der Liste, `agent-<name>--net` mit öffentlichem Netz. Ein Trigger darf das Netz einschränken (Keins, dann Liste, dann Öffentlich), nie erweitern.

Mit mehr als einem Runner hat der Abschnitt außerdem „Wo sie läuft“: welche Runner die Sandbox nutzen darf, was ein Runner haben muss und wie einer gewählt wird; siehe [Runner](sandbox.md#runners).

Die Einstellungen wirken, sobald der Agent ein Sandbox-Werkzeug hat; bis dahin sagt das Formular es.

## Ordner in der Sandbox {#folders}

Jeder Lauf arbeitet in einem eigenen Ordner im Home, `/home/agent/work/<lauf>`; relative Pfade der Sandbox-Werkzeuge beginnen dort:

- `input/` hält die Dateien des Items: die Anhänge einer Mail oder die Dateien eines Laufs, den du von Hand gestartet hast.
- `output/` ist für Ergebnisse; was dort am Ende des Laufs liegt, kommt zu dir zurück.
- Die Variablen `RUN_ID`, `WORK_DIR`, `INPUT_DIR` und `OUTPUT_DIR` nennen diese Ordner.
- Skill-Bündel liegen schreibgeschützt unter `/skills/<name>`; siehe [Skills](skills.md#bundles).
- Stores im Gedächtnis liegen unter `/memory/<store>/`; siehe [Gedächtnis](memory.md#bind).

Steht „Gilt je“ auf „Agent“, bleibt, was der Agent in seinem Home außerhalb der Lauf-Ordner ablegt, für den nächsten Lauf; der Ordner jedes Laufs geht mit dem Ende des Laufs. Werte aus dem Tresor erreichen nie eine Sandbox; ein Schlüssel für ein Skript erreicht sie nur als Platzhalter (siehe [Schlüssel für Skripte](sandbox.md#placeholders)).

## Das Netz Liste {#allowlist}

Mit dem Netz „Liste“ erreicht eine Sandbox das Internet nur über den Egress-Proxy von Ergando, und der Proxy lässt nur die Hosts unter „Erlaubte Hosts“ des Agenten durch:

- Ein Host ist ein Name wie `api.notion.com`. `*.example.com` erlaubt jede Subdomain von example.com, aber nicht example.com selbst. Keine IP-Adresse, kein Port, kein Pfad; bis zu 50 Hosts. Das Formular sagt sofort, wenn ein Eintrag kein Host ist, etwa `https://api.notion.com/v1`.
- HTTPS geht an Port 443, einfaches `http://` an Port 80. Alles andere lehnt der Proxy ab: einen anderen Port, eine IP-Adresse, einen Namen, der in ein internes Netz führt, ein anderes Protokoll wie SSH oder eine Datenbankverbindung.
- Die Programme in der Sandbox finden den Proxy von selbst: Jeder Befehl bekommt `HTTPS_PROXY` und die anderen üblichen Variablen, dazu das Zertifikat des Proxys von Ergando. curl, Python (`requests`, `httpx`, `urllib`), Node (`fetch`), git und pip folgen ihnen.
- Ein Trigger darf weniger Hosts nennen als sein Agent, nie andere; siehe [Agenten](agents.md#triggers). Unter einem Agenten mit öffentlichem Netz engen Hosts, die ein Trigger nennt, es ein: Die Läufe dieses Triggers nutzen die Liste mit genau diesen Hosts.

Jeder Zugriff ist ein Eintrag des Laufs: die Anfrage, ihr Status und welche Variablen eingesetzt wurden. Ein nicht erlaubter Host steht als „abgelehnt“ da und zählt unter „Policy“; siehe [Läufe](runs.md#run).

Wie streng die Liste gilt, hängt von der Installation ab. Im Container (`ERGANDO_MODE` `single` oder `split`) erreicht die Sandbox nichts als den Proxy. In der Entwicklung (`dev`) ist sie kooperativ: Ein Programm, das die Variablen des Proxys übergeht, erreicht trotzdem das Internet; das Formular sagt es unter „Erlaubte Hosts“. Eine Installation ohne Liste sagt, warum, etwa „Diese Installation hat kein Netz Liste: der Egress-Proxy wurde nicht gestartet“.

## Schlüssel für Skripte {#placeholders}

Ein Skript in der Sandbox kann eine API mit einem Schlüssel aufrufen, den es nie sieht. Der Schlüssel liegt im Tresor als Eintrag der Art `environment_variable`, mit dem Namen einer Variablen wie `NOTION_API_KEY` und den Hosts, für die er gedacht ist; siehe [Tresor](vault.md#environment). Der Agent bindet diesen Tresor unter „Tresore für die Sandbox“ im Abschnitt „Bausteine“ seines Formulars und braucht das Netz „Liste“.

In der Sandbox hält die Variable einen Platzhalter, `ergando_ph_` und 26 Buchstaben und Ziffern. Ein Skript nutzt ihn, als wäre er der Schlüssel:

```bash
curl -H "Authorization: Bearer $NOTION_API_KEY" https://api.notion.com/v1/users/me
```

Der Egress-Proxy setzt den echten Wert ein, wo die Anfrage an einen der Hosts des Eintrags geht, und nur, wenn auch der Agent diesen Host erlaubt: in die Header, in den Body oder in beides, wie der Eintrag es sagt. In der Antwort macht er aus dem Wert wieder den Platzhalter, sodass das Skript ihn nie sieht, auch nicht, wenn ein Server ihn wiederholt.

Was das nicht kann:

- Nie in Pfad oder Query einer Adresse: Ein Platzhalter dort geht unverändert hinaus.
- In einen Body nur ohne Kompression und bis 8 MB.
- Über einfaches `http://` wird nichts eingesetzt.
- Ein Client, der seine Anfragen selbst signiert (etwa für AWS) oder den Schlüssel erst gegen ein Token tauscht, kommt mit einem Platzhalter nicht aus.
- Der Proxy findet den Wert nur so, wie er ist: Schickt ein Server ihn in anderer Form zurück (Base64, maskiert, zerteilt), kommt er so durch.

Die Karte „Sandbox“ nennt die Variablen, die die Sandbox eines Agenten bekommt, nie einen Wert oder Platzhalter.

## Die Karte der Sandbox {#card}

Der Reiter „Überblick“ des Agenten hat die Karte „Sandbox“:

- „Größe“ (CPUs und Speicher), „Image“, „Leerlauf“ („stoppt nach 10 Minuten“ oder „stoppt nie“), „Gilt je“.
- „Variablen“: die Namen der Variablen aus „Tresore für die Sandbox“, „nur die Namen“; mit einem anderen Netz als der Liste „nur mit dem Netz Liste: Die Sandbox bekommt jetzt keine“.
- Der Zustand: „läuft“, „gestoppt“ oder „noch nicht angelegt“, dazu „Zuletzt benutzt“.
- „Läuft gerade“: was in diesem Moment in ihr läuft. Steht „Gilt je“ auf „Lauf“: die „Sandboxen von Läufen“.
- Eine zweite Sandbox des Agenten mit einem anderen Netz steht darunter, etwa „Außerdem mit öffentlichem Netz“ oder „Außerdem mit dem Netz Liste“, mit einem eigenen Weg zum Löschen.
- „Runner“ (mit mehr als einem Runner oder wenn der Agent Runner nennt): der Runner, auf dem die Sandbox lebt, mit seinem Zustand, oder solange es keine gibt, wo der Agent sie laufen lässt.
- „gestrandet“: Ihr Runner ist weg; die Karte sagt warum, und „Neu anlegen“ setzt sie zurück (siehe [Runner](sandbox.md#runners)). Ein Runner, der gerade nicht antwortet, steht über den Knöpfen, und seine Sandboxen fehlen auf der Karte, bis er wieder antwortet.

Die Knöpfe:

- „Dateien“ öffnet „Dateien der Sandbox“: das Home als Baum, dessen Ordner erst beim Öffnen laden, und eine Datei als Code, bis 512 KB. Eine gestoppte Sandbox startet dafür.
- „Stoppen“ hält die Sandbox an; ihre Dateien bleiben. Läuft gerade etwas in ihr, fragt Ergando vorher.
- „Löschen“ nimmt den Container samt Dateien weg; der nächste Lauf des Agenten beginnt mit leerem Home.

Kann hier keine Sandbox laufen, sagt die Karte warum, etwa „Hier kann keine Sandbox laufen: Docker ist nicht erreichbar“.

## Runner {#runners}

Eine Sandbox läuft auf einem Runner: dem impliziten Runner `default` (dem Docker dieses Rechners oder `RUNNER_URL`) oder einem, der unter [Anbindungen](connections.md#runners) hinzukam. Mit mehr als einem Runner wählt Ergando, wo eine neue Sandbox läuft. Im Abschnitt „Sandbox“ des Formulars grenzt „Wo sie läuft“ das ein:

- „Runner“: leer jeder Runner; einer, immer dieser; mehrere, einer davon.
- „Ort“, „Knoten“, „Architektur“ und „Labels“: was ein Runner haben muss.
- „Strategie“: wie eine neue Sandbox unter den passenden Runnern wählt, „am wenigsten ausgelastet“, „der erste passende“ oder „reihum“; leer, wie für Ergando eingestellt (`ERGANDO_RUNNER_STRATEGY`).

Ein Trigger darf die Runner und Anforderungen weiter einschränken (`sandbox.runners` und `sandbox.requires` des Triggers im Dokument des Agenten), nie erweitern. Die Prüfung nennt eine Platzierung, die kein Runner jetzt bedienen kann, etwa wenn kein Runner an diesem Ort das Netz Liste anbietet.

Nur ein Runner, der eingeschaltet, erreichbar, unter seiner Grenze ist und das Netz anbietet, nimmt eine neue Sandbox; mit der Liste nur einer, der Ergandos Egress-Proxy erreicht. Passt keiner, fragt der Lauf einen Menschen, mit dem Grund.

Die Sandbox des Agenten („Gilt je“ „Agent“) bleibt auf dem Runner, auf dem sie entstand, denn dort lebt ihr Home; die Sandbox eines Laufs geht, wohin die Strategie sagt. Fällt ein Runner aus, beginnt die Sandbox eines Laufs leer auf einem anderen neu; die Sandbox eines Agenten wartet auf ihren Runner, und bis dahin sagen die Werkzeuge dem Modell, dass keine Sandbox verfügbar ist. Sie ist **gestrandet**, wenn ihr Runner gelöscht wurde, wenn der Agent diesen Runner nicht mehr zulässt, wenn der Runner deinen Mandanten nicht mehr bedient oder wenn der Runner seit fünf Minuten und länger nicht antwortet. Dann eskalieren ihre Läufe mit dem Grund, und die Karte sagt es. „Neu anlegen“ fragt erst, entfernt dann die Sandbox, wo ihr Runner noch antwortet, und vergisst, wo sie lebte; der nächste Lauf des Agenten legt sie neu an, wo die Strategie es sagt, mit leerem Home. Auf einem Runner, der nicht antwortet, bleiben ihre Dateien auf dem Host dieses Runners.

Die eine Sandbox des Agenten dient allen seinen Triggern: Ein Trigger, der die Runner einschränkt, ist nur erfüllt, solange die Sandbox dort lebt, wo der Trigger es zulässt, und die Prüfung weist darauf hin. Mit „Gilt je“ „Lauf“ bekommt jeder Lauf eine eigene Sandbox, wo sein Trigger es zulässt.

Ein Befehl, dessen Verbindung zum Runner abreißt, während er läuft, wird nie wiederholt: Mit einem Netz kann er draußen etwas getan haben, also fragt der Lauf einen Menschen.

## Ergebnisse {#results}

Bevor ein Lauf endet (auch abgebrochen, gescheitert oder eskaliert), sammelt Ergando die Dateien aus `output/` ein, höchstens 100 Dateien und 100 MB, und bewahrt sie auf. Der Lauf zeigt sie unter „Ergebnisse“ mit Pfad und Größe; jede lädst du mit einem Klick herunter. Über MCP listet `runs.artifacts` sie, und jede ist auch eine Ressource `ergando://runs/<lauf>/artifacts/<pfad>`.

Ein typischer Lauf von Hand: „Lauf starten“ mit einer Vorlage und einem Transkript als Dateien, der Auftrag „Protokoll ausfüllen“, und der Agent legt das fertige Dokument nach `output/`; siehe [Läufe](runs.md#start).

## Grenzen {#limits}

- Mit der Liste gehen nur HTTPS und einfaches HTTP hinaus, an die erlaubten Hosts.
- Geheimnisse aus dem Tresor kommen nicht in eine Sandbox. Ein Schlüssel für ein Skript erreicht sie nur als Platzhalter, und der Proxy setzt den Wert nur bei den Hosts dieses Schlüssels ein.
- Bricht ein Lauf ab, endet ein laufender Befehl sofort.
- Im Trockenlauf sagen die Sandbox-Werkzeuge nur, was sie täten.
- Ohne Docker auf dem Server und ohne einen anderen Runner läuft keine Sandbox; die Werkzeuge sagen das dem Modell.

## Über MCP und die CLI {#operations}

| Was | Operation | Remote-CLI |
|---|---|---|
| Liste, eine Sandbox | `sandboxes.list`, `sandboxes.get` | `ergando sandboxes list` |
| Hineinsehen | `sandboxes.files` | `ergando sandboxes files agent-<name> --path /home/agent` |
| Stoppen | `sandboxes.stop` | `ergando sandboxes stop agent-<name>` |
| Löschen | `sandboxes.delete` | `ergando sandboxes delete agent-<name>` |
| Anderswo neu anlegen | `sandboxes.reset` | `ergando sandboxes reset agent-<name>` |
| Ergebnisse eines Laufs | `runs.artifacts` | `ergando runs artifacts <lauf>` |

Die MCP-Werkzeuge heißen genauso, mit `_` statt `.`, etwa `sandboxes_files`.
