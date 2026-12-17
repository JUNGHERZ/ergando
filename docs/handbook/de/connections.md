# Anbindungen

Unter „Anbindungen“ richtest du die Modell-Anbindungen ein, die deine Agenten nutzen, den Zugang für MCP-Clients mit ihren API-Tokens, Webhook-Abos, die anderen Systemen von Läufen erzählen, die externen MCP-Server, deren Werkzeuge deine Agenten nutzen, und die Runner, auf denen ihre Sandboxen laufen. Die meisten Änderungen hier brauchen das Start-Token.

## Modelle {#models}

Der Reiter „Modelle“ listet links die Modell-Anbindungen. Die Standard-Anbindung aus der Umgebung des Servers steht oben und ist nur zum Ansehen: Agenten ohne Anbindung nutzen sie, und geändert wird sie in der Umgebung des Servers, nicht hier.

So legst du eine Anbindung an:

1. Wähle „Neue Anbindung“, wähle die Art, gib einen Namen ein und wähle „Weiter“.
   - „Anthropic Messages“: Anthropic direkt, Requesty und jeder Router für die Anthropic-Messages-API, mit Thinking, Denkstufe und Prompt-Caching ohne Abstriche.
   - „OpenAI-kompatibel“: OpenAI, OpenRouter, LiteLLM, Ollama, vLLM; Werkzeuge als Function Calling, die Denkstufe als `reasoning_effort`, wo das Modell sie kennt. Ein Claude-Modell dort (sein Name enthält „claude“) bekommt dieselben Cache-Breakpoints wie auf dem Anthropic-Weg, so greift das Prompt-Caching auch über OpenRouter, Requesty und LiteLLM; trage bei seinen Preisen „Cache schreiben“ ein.
2. Fülle „Adresse (base_url)“ aus (https; einfaches http nur für lokale Endpunkte) und „Schlüssel (api_key)“. Der Schlüssel geht beim Speichern in den Tresor „anbindungen“; die Anbindung behält nur den Verweis. Bei lokalen Endpunkten ohne Schlüssel bleibt das Feld leer.
3. Bei Bedarf: „Modell-Präfix“ (nur bei Routern, etwa `anthropic/` bei Requesty) und „Ausweich-Anbindung“ (derselben Art; sie übernimmt einen Durchgang, wenn diese nicht antwortet).
4. Unter „Preise je Modell“ fügst du mit „Modell hinzufügen“ ein Modell hinzu und trägst „Eingabe“, „Ausgabe“, „Cache schreiben“ und „Cache lesen“ in US-Dollar je Million Tokens ein. Ohne Preise bleiben die Kosten der Läufe unbekannt.
5. Wähle „Anlegen“.

Der Kopf einer Anbindung sagt, wie viele Agenten sie nutzen. „Testen“ macht einen kleinen Aufruf („Der Test fragt das Modell kurz; das kostet ein paar Tokens.“) und zeigt Antwortzeit, wie viele Modelle `models.list` meldet, den Anteil der Eingabe aus dem Cache und die Antwort. Eine Anbindung, die Agenten noch nutzen, lässt sich nicht löschen. Im Formular des Agenten wählst du dann Anbindung, Modell und Denkstufe; siehe [Agenten](agents.md#form).

## MCP und Tokens {#mcp-and-tokens}

Die Karte „Ergando als MCP-Server“ sagt: „Alles, was diese Oberfläche kann, kann auch ein MCP-Client“. Sie zeigt die „Adresse“ von `/mcp`, den Befehl unter „Einrichten in Claude Code“ zum Kopieren (beide mit der Sprache der Oberfläche, `?lang=de`), die „Sprache“ der Werkzeug-Titel, die „Parität“ (wie viele Operationen, jede als REST-Route und als MCP-Werkzeug) und wo sie beschrieben sind. Wie du Claude Code verbindest, steht unter [Claude Code](claude-code.md#connect).

Ist `ERGANDO_PUBLIC_URL` gesetzt, zeigt die Karte auch die Schritte „In claude.ai (Web, Desktop, Handy)“, und unter „Einrichten in Claude Code“ zuerst den Befehl „Ohne Token: Anmeldung im Browser“, dann den „Oder mit einem eigenen Token (rechts)“. Beide melden sich per OAuth auf einer Seite von Ergando an, die nach dem Start-Token fragt; siehe [Anmelden mit OAuth](claude-code.md#oauth). Ohne die Adresse sagt ein Hinweis, dass nur der Weg mit einem Token offen ist.

„API-Tokens“ listet die Client-Tokens mit „Name“, „Angelegt“ und „Zuletzt benutzt“, samt Zugang: REST, MCP oder Oberfläche.

1. Wähle „Neues Token“ und gib ein, wer es nutzt, etwa „Claude Code“ oder „n8n“.
2. Lass „Volle Rechte wie das Start-Token“ leer, außer der Client soll auch Modell-Anbindungen, Webhooks, den Tresor, Netze für Sandboxen, externe MCP-Server und Bibliotheken ändern. Angekreuzt sagt eine Warnung, was das bedeutet; siehe [Start-Token und Client-Tokens](#start-token).
3. Gibt es mehr als eine Gruppe, kreuze unter „Nur diese Gruppen“ an, welche das Token erreichen darf; ohne Auswahl erreicht es jede. Siehe [Gruppen](concepts.md#groups).
4. Wähle „Token anlegen“. Das Token ist nur jetzt zu sehen; kopiere es in seinen Client und bestätige mit „Ich habe es kopiert“. Ein Token mit vollen Rechten sagt es noch einmal: Bewahre es wie das Start-Token auf.

„Widerrufen“ in einer Zeile fragt nach. Danach werden Aufrufe mit diesem Token abgewiesen, und ein offener Live-Stream endet; das lässt sich nicht rückgängig machen. Gib jedem Client ein eigenes Token: Versionen und Audit nennen es dann, und du kannst es einzeln widerrufen. Ergando hält Tokens nur als Hash.

Ein Token mit vollen Rechten trägt in der Liste das Abzeichen „volle Rechte“, ein auf Gruppen beschränktes die Namen seiner Gruppen. Ein Token behält die Rechte und Gruppen, mit denen es angelegt wurde: Für andere legst du ein neues Token an und widerrufst das alte.

Unter der Karte „Ergando als MCP-Server“ listet „Gruppen“ die Gruppen des Mandanten mit „Name“ und „Kennung“. „Neue Gruppe“ fragt nach „Kennung“ und „Name“ und legt sie mit „Gruppe anlegen“ an; der Stift benennt eine Gruppe um, der Papierkorb löscht eine leere, auf die kein Token beschränkt ist. Wer mit einem auf Gruppen beschränkten Token angemeldet ist, sieht weder „Gruppen“ noch „Neues Token“, sondern einen Hinweis, dass ein Token, das jede Gruppe erreicht, beides verwaltet.

Eine per OAuth verbundene App steht in derselben Liste, mit ihrem Namen, dem Abzeichen „OAuth“ (auch „volle Rechte“, wenn auf der Seite von Ergando das Kästchen angekreuzt war) und dem Host, zu dem sie zurückkehrt („geprüft“, wenn Ergando die Beschreibung der App unter ihrer Adresse geprüft hat). Ihr Zugang gilt, solange die App ihn nutzt, bis 30 Tage nach der letzten Nutzung; ein beendeter zeigt „abgelaufen“. „Widerrufen“ fragt „Zugang von … widerrufen?“ und beendet den Zugang mit allen seinen Tokens; die App muss sich dann neu verbinden.

## Webhooks {#webhooks}

Der Reiter „Webhooks“ hält die „Webhook-Abos“. Ein Abo meldet einer Adresse, wenn Läufe enden, scheitern, eskalieren oder auf eine Freigabe warten.

1. Wähle „Abo anlegen“.
2. Gib die „Adresse“ ein (nur https; interne Adressen werden abgelehnt) und eine „Beschreibung“.
3. Wähle die „Ereignisse“: `run.finished` (jedes Ende), `run.failed`, `run.escalated`, `run.waiting_approval`. Unter „Nur für Agenten“ wählst du Agenten, oder keinen für alle Agenten.
4. Wähle „Abo anlegen“ im Blatt. Das „Signier-Geheimnis“ ist nur jetzt zu sehen; kopiere es in dein Zielsystem und bestätige mit „Ich habe es kopiert“.

Ein gewähltes Abo zeigt „Test senden“ (ein signierter Ping mit einem Versuch, etwa „Ping zugestellt: 200 in 85 ms“) und „Abo löschen“. Ereignisse und Agenten sind Chips, die beim Umschalten speichern; „Für alle Agenten“ lässt das Abo für alle Agenten gelten. „Zustellungen“ listet „Zeit“, „Ereignis“, „Lauf“, „Antwort“, „Versuche“ und „delivery_id“, alle 10 Sekunden neu gelesen. Ein gescheiterter Versuch kommt wieder, jedes Mal später, bis zu 24 Stunden lang. In der Liste zeigt ein Punkt die neueste Zustellung: grün angekommen, rot gescheitert, gelb unterwegs.

Jede Zustellung ist ein POST mit der Momentaufnahme des Laufs, signiert mit HMAC-SHA256 in der Kopfzeile `X-Ergando-Signature` (mit Zeitstempel); `X-Ergando-Delivery` bleibt in jedem Versuch gleich, so erkennt der Empfänger Doppel.

## Externe MCP-Server {#external-mcp-servers}

Der Reiter „Externe MCP-Server“ listet die MCP-Server, deren Werkzeuge deine Agenten nutzen: ein Wiki, ein Ticketsystem, ein eigener Dienst. Es ist die andere Richtung als bei „MCP und Tokens“: Dort nutzt ein Client Ergando, hier ist Ergando der Client. Ergando ruft diese Server selbst auf, aus dem Core, nie aus einer Sandbox; das Sandbox-Netz eines Agenten spielt für sie keine Rolle. In der Liste zeigt ein Punkt den Zustand: grün bereit, gelb fehlt eine Anmeldung oder fehlen angeheftete Werkzeuge, rot ein Zugang, der sich nicht erneuern ließ.

So legst du einen Server an:

1. Wähle „Neuer MCP-Server“ (das + über der Liste).
2. Gib einen „Name“ ein (Kleinbuchstaben, Ziffern und Bindestriche, höchstens 30 Zeichen; seine Werkzeuge heißen `mcp.<name>.<werkzeug>`), die „Adresse“ (die Streamable-HTTP-Adresse des Servers, nur https; das alte HTTP+SSE-Protokoll wird nicht unterstützt) und eine „Beschreibung“.
3. Wähle die „Anmeldung“:
   - „Ohne Anmeldung“ für einen Server, der keine braucht.
   - „Schlüssel“: Tipp den Schlüssel ein oder einen Verweis `${vault:…}` oder `${env:NAME}`. Ein eingetippter Schlüssel kommt beim Speichern in den Tresor „anbindungen“ als `<name>-schluessel`; der Server behält nur den Verweis.
   - „OAuth“ für einen Server mit eigener Anmeldung (etwa Notion). „Scope“ ist optional. „Client-ID“ und „Client-Secret“ nur für einen Server ohne Registrierung: der Client, den du dort von Hand eingetragen hast, mit der Rücksprungadresse `ERGANDO_PUBLIC_URL/oauth/mcp-callback`. Lass „Antworten ohne iss erlauben“ aus, es sei denn, der Autorisierungsserver des Servers sendet kein `iss` („Testen“ sagt es dir) und du vertraust dem Server: Ohne `iss` kann Ergando seine Antwort nicht von der eines anderen Autorisierungsservers unterscheiden, und ein Server mit falschen Angaben könnte Code und Verifier einer Anmeldung dort bekommen. Ist das Häkchen aus, scheitert eine solche Anmeldung, und der Tab sagt, warum.
4. Wähle „Server anlegen“.

**Anmelden (OAuth):** „Anmelden“ öffnet die Anmeldeseite des Servers in einem neuen Tab. Ergando findet den Autorisierungsserver des Servers, registriert sich dort, wo der Server es erlaubt, und hält den Zugang im Tresoreintrag `anbindungen/mcp-<name>` (Art `mcp_oauth`, siehe [Tresor](vault.md)); den Zugang erneuert es selbst. Der Link hinter dem Knopf gilt einmal und 15 Minuten lang, und er ist für dich, nie für einen Agenten. Nach der Anmeldung sagt der Tab es, und die Seite des Servers zeigt „Angemeldet“ mit dem Autorisierungsserver, dem Scope und wie lange der Zugang gilt. Scheitert die Anmeldung, weil der Autorisierungsserver ablehnt oder seine Antwort nicht passt, sagt die Seite es mit dem Grund, und der Server behält „Letzte Anmeldung gescheitert“ mit Zeit und Grund über seinen Angaben, bis eine Anmeldung gelingt (`last_login` in `mcp_servers.get`). Kommst du in das Fenster von Ergando zurück, liest die Seite den Server neu. Zeigt die Seite des Servers unter „Anmeldung“ „Antworten ohne iss erlaubt“, ist das Häkchen oben gesetzt. Scheitert das Erneuern („Erneuern gescheitert“), wähle „Neu anmelden“; bis dahin hält ein Lauf, der eines seiner Werkzeuge aufruft, an und wartet mit dem Grund auf einen Menschen. Anmelden braucht `ERGANDO_PUBLIC_URL` und den Hauptschlüssel.

**Testen und anheften:** „Testen“ verbindet sich mit dem Server und listet seine Werkzeuge: Name und Version des Servers, wie viele Werkzeuge er bietet, und gegenüber der angehefteten Liste, was „Neu“, „Geändert“ und „Entfernt“ ist. Für jedes neue oder geänderte Werkzeug zeigt er ganz, was ein Modell nach dem Anheften bekommt: die Beschreibung mit ihren Zeilenumbrüchen und das Eingabeschema als Code; bei einem geänderten die angeheftete Fassung („bisher“) und die des Servers („jetzt“) nebeneinander. Agenten sehen nie die aktuelle Liste des Servers, nur die **angeheftete**: „Anheften“ übernimmt die Liste, die der Test gezeigt hat. Ändert der Server später ein Werkzeug oder seine Beschreibung, ändert das für deine Agenten nichts, bis du erneut testest und anheftest; so kann er einem Agenten keine neuen Anweisungen unbemerkt unterschieben. Hat sich die Liste zwischen Test und Anheften geändert, wird nichts angeheftet, und die Seite zeigt die neue Liste. Ein Werkzeug, das beim Anheften fehlt, wird zum Befund jedes Agenten, der es nennt.

„Angeheftete Werkzeuge“ listet jedes Werkzeug mit Ergandos Namen, seiner Klasse und seiner Beschreibung (zwei Zeilen; „Mehr anzeigen“ zeigt den Rest). Die Klasse sagt, wie oft ein Aufruf laufen darf: „nur lesend“ (läuft auch im Trockenlauf), „wiederholbar“ (darf noch einmal laufen) und „höchstens einmal“ (läuft nie doppelt, wie eine gesendete Mail; ein Aufruf, dessen Ausgang nach einem Absturz unklar ist, geht an einen Menschen). Die Annotationen des Servers bestimmen die Klasse; über die API (`classes` in `mcp_servers.update`) setzt du eine je Werkzeug („von Hand gesetzt“). Eine Beschreibung über 8.000 Zeichen wird mit sichtbarer Marke gekürzt („gekürzt“). „Genutzt von“ nennt die Agenten mit seinen Werkzeugen. Ohne „Eingeschaltet“ sehen Agenten die Werkzeuge des Servers nicht, und gelöscht wird nichts.

**Im Formular eines Agenten** stehen die angehefteten Werkzeuge jedes Servers unter „Werkzeuge“ in einem eigenen Feld, „MCP-Server „<name>““. Sie zählen wie andere Werkzeuge: Ein Trigger und ein Skill-Bündel können sie nur verengen, und „Freigabe nötig für“ bietet sie ebenfalls an, mit dem Namen des Servers. Werkzeuge eines Servers mit Anmeldung (Schlüssel oder OAuth) gibt einem Agenten nur das Start-Token oder ein Token mit vollen Rechten; ein Client-Token darf sie behalten, wenn es den Agenten ändert. Siehe [Agenten](agents.md#form).

„Server löschen“ fragt zuerst den Server, was das Löschen mitnimmt, und zeigt es: die Agenten, deren Werkzeuge ihn jetzt nennen, mit den Werkzeugen, und den Tresoreintrag des Zugangs; gelöscht wird dann genau das Gezeigte. Agenten, die seine Werkzeuge nennen, behalten die Namen; beim Speichern gelten die Werkzeuge als unbekannt, bis sie entfernt sind. Der Tresoreintrag des Zugangs wird mit dem Server archiviert.

## Runner {#runners}

Der Reiter „Runner“ listet die Rechner, auf denen die Sandboxen deiner Agenten laufen. Der erste ist immer der implizite Runner `default`: der Runner aus `RUNNER_URL` oder das Docker dieses Rechners. Adresse und Token kommen aus der Umgebung des Servers; hier kannst du ihm eine Beschreibung, Attribute und Grenzen geben, löschen kannst du ihn nicht. Jeder weitere Runner ist ein Runner-Prozess auf einem anderen Host, den Ergando über HTTPS mit einem eigenen Token erreicht; wie man einen einrichtet, steht in der Betriebsanleitung (OPERATIONS, „Runner auf anderen Hosts“). In der Liste zeigt ein Punkt den Zustand: grün bereit, gelb sein Sandbox-Image wird gebaut, rot nicht erreichbar oder nicht nutzbar (sein Token lässt sich nicht öffnen), grau ausgeschaltet oder noch nicht geprüft. Unter der Liste steht, wie eine neue Sandbox unter den Runnern wählt, die ein Agent zulässt: „am wenigsten ausgelastet“ (die Vorgabe), „der erste passende“ (in der Reihenfolge, in der der Agent seine Runner nennt, sonst nach Priorität, dann Name; ist er voll, der nächste) oder „reihum“. `ERGANDO_RUNNER_STRATEGY` stellt es für die Installation ein; ein Agent kann selbst wählen.

So fügst du einen Runner hinzu:

1. Wähle „Neuer Runner“ (das + über der Liste).
2. Gib einen „Name“ ein (Kleinbuchstaben, Ziffern und Bindestriche; so nennen ihn Agenten), die „Adresse“ (https, der Reverse-Proxy auf seinem Host beendet TLS; http nur im privaten Netz) und das „Token“: das `RUNNER_TOKEN` des Runners. Ein eingegebenes Token kommt beim Speichern in den Tresor „anbindungen“ als `<name>-token`; der Runner behält nur den Verweis. `${vault:…}` oder `${env:NAME}` bleibt ein Verweis.
3. Wenn du magst, „Ort“ und „Knoten“ (wo er steht und auf welchem Rechner), „Labels“ (was er sonst bietet, etwa `gpu`), „Höchstens Sandboxen“ (leer: keine Grenze außer seiner Last) und „Priorität“ (kleiner zuerst, wo die Reihenfolge zählt; leer 100).
4. Wähle „Runner hinzufügen“.

Die Seite des Runners zeigt, was sein letzter Blick fand: den Zustand mit dem Grund, die Version, die Architektur, ob er das Netz Liste anbietet („durchgesetzt“, „kooperativ“ oder „aus“ mit dem Grund; nur ein Runner, der Ergandos Egress-Proxy erreicht, nimmt Sandboxen mit der Liste) und das öffentliche Netz, und unter „Last“ seine Sandboxen (hier platziert, laufend und die Grenze), die Befehle jetzt, die Prozessoren mit ihrer Last, Speicher und Platte. Ergando sieht alle 20 Sekunden nach jedem Runner; „Testen“ sieht jetzt nach und sagt, wie lange die Antwort brauchte. „Sandboxen hier“ listet die Sandboxen auf ihm, „Genannt von“ die Agenten, deren Sandbox oder Trigger ihn nennt.

Mit „Nimmt neue Sandboxen“ ausgeschaltet läuft der Runner leer: Er nimmt keine neuen Sandboxen, die vorhandenen laufen weiter; die Sandbox eines Agenten bleibt, wo ihr Home ist. „Runner löschen“ lehnt ab, solange ein Agent oder Trigger den Runner nennt; sonst nennt der Dialog die Sandboxen von Agenten, die dort leben. Sie sind danach gestrandet: Die Läufe ihres Agenten eskalieren, bis du jede an ihrer Karte neu anlegst (siehe [Sandbox](sandbox.md#runners)). Die Sandbox eines Laufs dort beginnt anderswo neu. Der Runner selbst und die Dateien seiner Sandboxen bleiben auf seinem Host.

Runner gehören der ganzen Installation und werden im Standard-Mandanten verwaltet. Dort hat das Formular auch „Alle Mandanten“ und „Mandanten“: Ist „Alle Mandanten“ eingeschaltet, darf jeder Mandant Sandboxen auf den Runner legen; sonst nur die Mandanten, die du nennst, und ohne Namen nur der Standard-Mandant (der implizite Runner `default` bedient jeden Mandanten, bis du welche nennst). Die Sandbox eines Agenten eines Mandanten, den der Runner nicht mehr bedient, ist dann gestrandet (siehe [Sandbox](sandbox.md#runners)). Ein Runner sieht Daten und Lauf-Tokens der Mandanten, die er bedient; nenne also nur die, deren Daten sein Host sehen darf. „Runner löschen“ wird auch abgelehnt, solange ein Agent eines anderen Mandanten den Runner nennt; die Meldung zählt solche Agenten, ohne sie zu nennen. In einem anderen Mandanten und mit einem auf Gruppen begrenzten Token zeigt der Reiter nur die Runner, die du nutzen darfst, mit Zustand, Attributen und Last, ohne Adresse und Token, und mit einem auf Gruppen begrenzten Token an ihnen nur die Agenten und Sandboxen deiner Gruppen; Hinzufügen, Testen, Bearbeiten, Schalten und Löschen gibt es dort nicht.

## Start-Token und Client-Tokens {#start-token}

Das Start-Token (`API_TOKEN` in der Umgebung des Servers) darf alles. Ein Client-Token hat Standardrechte: Es darf alles lesen und Agenten, Trigger, Läufe, Skill-Bündel und das Gedächtnis ändern. Nur das Start-Token oder ein Token mit vollen Rechten darf:

- Modell-Anbindungen anlegen, ändern und löschen,
- Webhook-Abos anlegen, ändern, testen und löschen,
- externe MCP-Server anlegen, ändern, anheften und löschen, sich bei ihnen anmelden und einem Agenten Werkzeuge eines Servers mit Anmeldung geben,
- Runner hinzufügen, ändern und löschen,
- Tresore anlegen und archivieren sowie Werte setzen und archivieren,
- Quellen und Anbindungen mit Passwort oder einem anderen Verweis (`${vault:…}`, `${env:…}`) speichern,
- einem Agenten oder Trigger ein Netz für seine Sandbox (eine Liste von Hosts oder öffentlich) oder Tresore geben,
- Skill-Bibliotheken anlegen, ändern, löschen und synchronisieren.

Nur das Start-Token, nie ein Token mit vollen Rechten, darf Tokens anlegen und widerrufen, volle Rechte vergeben und Werte unter einem neuen Hauptschlüssel setzen (`rekey`). So kann sich kein Token einen Ersatz machen, der seinen Widerruf überlebt.

Ein Client-Token mit Standardrechten kann sich in falschen Händen weder ein neues Token anlegen noch Geheimnisse an einen Host seiner Wahl schicken. Ein Token mit vollen Rechten kann Letzteres: Wer es hat oder seinen Client dazu überredet, darf Geheimnisse setzen und den Server Daten überallhin senden lassen, und ein Chat lässt sich von dem, was er liest, zu Dingen überreden. Gib volle Rechte nur einem Client, dem du wie dem Start-Token vertraust, etwa deinem eigenen Claude Code, und widerrufe sein Token, sobald er sie nicht mehr braucht. Versionen und Audit nennen ein solches Token mit „(volle Rechte)“.

## Über MCP und die CLI {#operations}

| Was | Operation | Remote-CLI |
|---|---|---|
| Anbindungen | `providers.list`, `providers.create`, `providers.update`, `providers.delete` | `ergando providers create --provider @anbindung.yaml` |
| Testen, Modelle | `providers.test`, `models.list` | `ergando providers test --name <anbindung>` |
| Tokens | `tokens.list`, `tokens.create`, `tokens.revoke` | `ergando tokens create --name claude-code` (`--rights full` für volle Rechte) |
| Webhooks | `webhooks.list`, `webhooks.create`, `webhooks.update`, `webhooks.delete` | `ergando webhooks create --url https://hooks.example.de/ergando --events run.failed` |
| Test, Zustellungen | `webhooks.test`, `webhooks.deliveries` | `ergando webhooks deliveries` |
| Externe MCP-Server | `mcp_servers.list`, `mcp_servers.get`, `mcp_servers.create`, `mcp_servers.update`, `mcp_servers.delete` | `ergando mcp_servers create --name wiki --url https://mcp.example.de/mcp --auth oauth` |
| Testen, anheften, anmelden | `mcp_servers.test`, `mcp_servers.pin`, `mcp_servers.login` | `ergando mcp_servers test wiki` |
| Runner | `runners.list`, `runners.get`, `runners.create`, `runners.update`, `runners.delete` | `ergando runners create --name heim --url https://runner.example.de --token '${vault:anbindungen/heim-token}'` (`--tenants '*'` für jeden Mandanten) |
| Runner testen | `runners.test` | `ergando runners test heim` |

Die MCP-Werkzeuge heißen genauso, mit `_` statt `.`, etwa `providers_test`.
