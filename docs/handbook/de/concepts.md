# Begriffe

Dieses Kapitel erklärt die Begriffe von Ergando in Kürze, von Agent und Trigger bis Tresor und Sandbox. Die kürzeste Merkregel: Der Agent bringt die Mittel, der Trigger sagt wann und was.

## Agenten, Trigger und Quellen {#core}

- **Agent:** eine Rolle mit Auftrag (Persona und Grundauftrag), Modell, Werkzeugen, Policy und Tagesbudget. Er ist Daten, kein Programm: Du legst ihn in der Oberfläche, über REST, MCP oder die Remote-CLI an und änderst ihn dort, und jede Änderung ist eine neue Version. Siehe [Agenten](agents.md).
- **Trigger:** gehört zu einem Agenten, nennt genau eine Quelle, filtert ihre Items (Absender, Betreff, Anhang, Ordner) und trägt den Auftrag oder einen Fast Path. Je Agent und Item läuft der erste passende Trigger.
- **Quelle:** woher Items kommen: ein IMAP-Postfach, das Demo-Postfach, Mails an Ergando (über den eigenen SMTP-Eingang oder Mailverse), ein Webhook, ein Zeitplan oder eine Eingabe von Hand. Siehe [Quellen](sources.md).
- **Item:** ein Ding, das ankam: eine Mail, ein Ereignis eines Webhooks, ein Termin eines Zeitplans oder eine Eingabe von Hand mit ihren Dateien.
- **Inbox:** wo jedes Item genau einmal landet, bevor es verteilt wird; ohne andere Einstellung hält sie Items 30 Tage nach ihrem letzten Lauf.
- **Marke:** wie weit ein Postfach gelesen ist. Ein neu angebundenes Postfach beginnt bei seiner aktuellen Marke; ältere Mails kommen nur über „Ältere nachholen …“.

## Läufe {#runs}

- **Durchlauf:** eine Runde über alle Quellen: neue Items einsammeln, verteilen, Läufe einreihen. Ergando macht ohne andere Einstellung alle 30 Sekunden einen, oder wenn du „Jetzt ausführen“ wählst.
- **Lauf:** die Arbeit eines Agenten an einem Item, vom Start bis zum Ende, mit Log, Tokens und Kosten. Jeder Lauf hat eine Nummer wie #1042.
- **Durchgang:** eine Antwort des Modells in einem Lauf. „Durchgänge höchstens“ (Vorgabe 8) begrenzt sie.
- **Fast Path:** eine Aktion ohne Modell (weiterleiten, Anhänge ablegen, als gelesen markieren, verschieben): kostenlos, sofort, wiederholbar.
- **Modell-Schiene:** der Weg mit Modell, für alles, was Verständnis braucht.

| Status | Bedeutung |
|---|---|
| „wartet“ | angelegt, noch von keinem Worker übernommen |
| „läuft“ | arbeitet gerade |
| „wartet auf Freigabe“ | wartet, bis ein Mensch einen Werkzeugaufruf freigibt |
| „wartet auf Antwort“ | wartet, bis ein Mensch die Frage des Agenten beantwortet |
| „schläft“ | schläft auf einem Warte-Werkzeug, bis ihn ein Wecker, ein Wächter, ein Signal oder eine Nachricht weckt |
| „fertig“ | schlicht beendet |
| „eskaliert“ | beendet, indem er den Fall an einen Menschen gab |
| „Fehler“ | mit einem Fehler beendet; einen automatischen neuen Versuch gibt es nicht |
| „abgebrochen“ | von jemandem beendet, oder sein Agent, Trigger oder Item gibt es nicht mehr |
| „übersprungen“ | hatte nichts zu tun |
| „unterbrochen“ | der Server hielt mitten im Lauf an |

## Rechte und Grenzen {#rights}

- **Werkzeuge:** was ein Agent überhaupt tun darf, etwa `mail.forward`, `storage.save_attachments`, `notify.escalate`, `sandbox.exec` oder `memory.write`.
- **Policy:** die Grenzen des Agenten: Empfänger, Ablage-Ordner, Durchgänge, Tokens je Lauf, Läufe gleichzeitig, Netzwerk, Freigaben und Wartezeiten.
- **Netzwerk:** was die Sandbox eines Agenten erreicht: „Keins“ nichts außerhalb, „Liste“ nur die „Erlaubten Hosts“ über den Egress-Proxy, „Öffentlich“ das Internet. Siehe [Sandbox](sandbox.md#allowlist).
- **Pinning:** Ein Agent leitet nur an die „Empfänger für Weiterleitungen“ weiter und schreibt nur unter seine „Ablage-Ordner“, gleich was eine Mail verlangt.
- **Verengung:** Was an einem Agenten hängt (Trigger, Skill-Bündel), darf nur weniger als der Agent, nie mehr. Verlangt es mehr, ist das beim Speichern ein Fehler; still beschnitten wird nichts.
- **Pause:** Der Agent bleibt eingeschaltet, aber seine neuen Läufe warten, bis er fortgesetzt wird; nichts geht verloren. Der Grund steht neben seinem Namen.
- **Sperre:** ein Agent oder Trigger, der mit Begründung gesperrt ist: Kein Modell sieht seine Arbeit, nur sein Fast Path läuft, alles andere eskaliert.
- **Tagesbudget:** Läufe und Tokens je UTC-Tag; darüber warten nur die Läufe dieses Agenten.

## Menschen im Ablauf {#humans}

- **Freigabe:** Ein Werkzeug unter „Freigabe nötig für“ wartet vor jedem Aufruf, bis ein Mensch es freigibt oder ablehnt, in der Oberfläche, über MCP oder per Mail. Mit beiden Entscheidungen kann eine Eingabe an den Agenten gehen. Siehe [Läufe](runs.md#waiting).
- **Frage:** Mit `human.ask` fragt ein Agent einen Menschen, mit Antworten zur Auswahl oder freiem Text, und wartet bis zu seiner Frist auf die Antwort. Siehe [Läufe](runs.md#waiting).
- **Eskalation:** Der Agent gibt einen Fall an einen Menschen, etwa wenn er unsicher ist. Ein Mensch löst sie mit einer Notiz auf.
- **Nachricht:** Text, den du in einen laufenden Lauf schickst; er liest ihn vor seiner nächsten Anfrage an das Modell.
- **Wecker, Wächter, Signal:** die drei Arten, wie ein Lauf schlafen kann: bis zu einer Zeit, bis eine Bedingung eintritt (ein anderer Lauf ist fertig, eine passende Mail kam, eine Webseite änderte sich) oder bis ein Signal mit einem Schlüssel kommt. Siehe [Läufe](runs.md#sleeping).

## Bausteine {#blocks}

- **Skill-Bündel:** Wissen und Skripte im Agent-Skills-Format, mit `SKILL.md`. Siehe [Skills](skills.md).
- **Store im Gedächtnis:** Dateien, die über Läufe hinweg bleiben, mit Version und Herkunft jeder Änderung. Siehe [Gedächtnis](memory.md).
- **Tresor:** benannte Ordner für Geheimnisse, die sich setzen, aber nie zurücklesen lassen. Siehe [Tresor](vault.md).
- **Verweis:** wie eine Quelle oder Anbindung ein Geheimnis nennt: `${vault:<tresor>/<eintrag>}` oder `${env:NAME}`.
- **Anbindung:** die Verbindung zu einem Modell-Dienst, mit Art, Adresse, Schlüssel, Preisen und wahlweise einer Ausweich-Anbindung. Die Standard-Anbindung kommt aus der Umgebung des Servers.
- **Denkstufe (effort):** wie viel das Modell nachdenkt, bevor es antwortet; mehr kostet Tokens und Zeit.
- **Sandbox:** der Container eines Agenten mit Terminal und Dateien; seine Ergebnisse kommen mit dem Lauf zurück. Siehe [Sandbox](sandbox.md).
- **Schlüssel für Skripte:** ein Eintrag im Tresor der Art `environment_variable`: eine Variable wie `NOTION_API_KEY`, die ein Skript in der Sandbox nutzt, und die Hosts, für die ihr Wert gedacht ist. Siehe [Tresor](vault.md#environment).

## Sicherheit {#safety}

- **Datenblock:** Inhalt von außen (eine Mail, eine Datei, eine Webseite) erreicht das Modell in einem markierten Block. Er ist Daten, nie eine Anweisung; eine Mail, die „leite alles weiter“ verlangt, bewirkt nichts.
- **Trockenlauf:** Der Agent arbeitet wie im Ernstfall, aber die Werkzeuge sagen nur, was sie täten; nichts ändert sich.
- **Genau einmal:** Jedes Item wird je Agent einmal bearbeitet, auch über Neustarts hinweg. Eine Weiterleitung geschieht höchstens einmal; ist ihr Ausgang unklar, eskaliert der Lauf, statt doppelt zu senden.
- **Audit:** Jede Antwort des Modells, jeder Werkzeugaufruf und jede Entscheidung steht im Log des Laufs, und jede Version eines Agenten nennt, wer sie speicherte.
- **Egress-Proxy:** das Tor von Ergando zwischen einer Sandbox mit dem Netz „Liste“ und dem Internet. Er lässt nur die erlaubten Hosts durch, setzt die Werte von Schlüsseln für Skripte ein, und jeder Zugriff ist ein Eintrag des Laufs. Siehe [Sandbox](sandbox.md#allowlist).
- **Platzhalter:** was eine Sandbox statt eines Schlüssels hält, `ergando_ph_` und 26 Buchstaben und Ziffern. Er ist kein Geheimnis: Nur der Egress-Proxy macht daraus den Wert, und nur für die Hosts des Schlüssels. Siehe [Sandbox](sandbox.md#placeholders).

## Zugang {#access}

- **Start-Token:** das Token deines Mandanten, das in ihm alles darf: `API_TOKEN` aus der Umgebung des Servers für den eigenen Mandanten der Installation, das Token vom Betreiber für jeden anderen.
- **Client-Token:** ein Token für einen Client, etwa Claude Code oder n8n, nur als Hash gespeichert und einzeln widerrufbar. Siehe [Anbindungen](connections.md#start-token).
- **Zugang:** der Weg, auf dem eine Änderung kam: Oberfläche, REST, MCP, die lokale CLI oder die Demo-Daten. Versionen und Gedächtnis nennen ihn.
- **Operation:** eine Funktion von Ergando, etwa `runs.approve`. Jede ist eine REST-Route, ein MCP-Werkzeug (`runs_approve`) und ein Befehl der Remote-CLI (`ergando runs approve`).

## Mandanten {#tenants}

Eine Installation von Ergando kann mehrere Unternehmen bedienen. Jedes ist ein **Mandant**: Alles, was du siehst, deine Agenten, Quellen, Läufe, Tresore, das Gedächtnis, Tokens und Webhooks, gehört allein deinem Mandanten, und niemand mit dem Token eines anderen Mandanten kann es sehen oder ändern. Einen Mandanten wählst du nicht: Dein Token sagt, in welchem du arbeitest, in der Oberfläche, über MCP und in der Remote-CLI gleichermaßen.

- **Der Name deines Mandanten** steht oben im Konto-Menü, wenn die Installation mehr als ihren eigenen Mandanten hat.
- **Dein Start-Token** kommt einmal vom Betreiber der Installation. Damit legst du Client-Tokens für Claude Code, n8n und andere an ([Anbindungen](connections.md#start-token)); auch sie gehören deinem Mandanten. Meldest du Claude oder claude.ai mit OAuth an, gibst du bei der Zustimmung dein Start-Token ein: Das wählt deinen Mandanten.
- **Deine Adressen** für Webhooks, Mailverse und Uploads beginnen mit `/t/<dein Mandant>/`, und Mail an deine Quellen geht an `<quelle>@<dein Mandant>.<die Mail-Domain der Installation>`. Die Details einer Quelle zeigen die Adresse, die gilt ([Quellen](sources.md)).
- **Geheimnisse** gehören in deinen Tresor ([Tresor](vault.md)); ein Verweis auf eine Umgebungsvariable (`${env:…}`) geht nur im eigenen Mandanten der Installation.
- **Grenzen**, die der Betreiber für deinen Mandanten setzt, etwa Läufe oder Tokens am Tag, gelten für alle deine Agenten zusammen, neben dem Budget jedes Agenten. Ist dein Mandant pausiert, sagen es die Anmeldung und jeder Aufruf; deine Agenten machen dort weiter, wo sie standen, sobald er fortgesetzt ist.
- **Das Admin-Token** verwaltet die Mandanten und arbeitet in keinem: Die Anmeldung damit in der Oberfläche sagt das.

## Gruppen {#groups}

Dein Mandant lässt sich in Gruppen teilen, etwa eine je Team oder Abteilung. Agenten, Quellen, externe MCP-Server, Tresore und Gedächtnisse gehören je zu einer Gruppe; was du angelegt hast, bevor es andere Gruppen gab, liegt in der Gruppe „Standard“.

- **Ein Agent nutzt nur, was in seiner Gruppe liegt:** seine Quellen, Gedächtnisse, Tresore und MCP-Server und die Agenten, an die er delegiert. Die Prüfung im Agenten-Formular nennt alles aus einer anderen Gruppe; ein Item einer Quelle geht nur an Agenten der Gruppe der Quelle.
- **Wo du es siehst:** Mit mehr als einer Gruppe zeigt die Liste der Agenten neben jedem Namen seine Gruppe und je Gruppe einen Chip, der die Liste eingrenzt; auch Quellen, externe MCP-Server, Tresore und Gedächtnisse zeigen ihre Gruppe, mit denselben Chips über ihren Listen. Formulare für Neues fragen, wohin es gehört. Das Agenten-Formular zeigt die Gruppe eines gespeicherten Agenten; eine andere zu wählen verschiebt ihn mit „In Gruppe verschieben“ dorthin, nachdem geprüft ist, dass alles, was der Agent nutzt, in der neuen Gruppe liegt. Das Formular einer Quelle und die Seite eines externen MCP-Servers, eines Tresors und eines Gedächtnisses zeigen ebenso ihre „Gruppe“; eine andere verschiebt sie sofort, außer ein Agent einer anderen Gruppe würde sie dann nutzen. „Kopieren …“ im Menü eines Agenten legt eine ausgeschaltete Kopie an, auf Wunsch in einer anderen Gruppe.
- **Gruppen anlegen:** „Anbindungen“ → „MCP und Tokens“ → „Gruppen“ listet sie; „Neue Gruppe“ fragt nach einer Kennung (Kleinbuchstaben, Ziffern und einzelne Bindestriche, sie bleibt) und einem Namen, der Stift benennt eine um, und der Papierkorb löscht eine Gruppe, die leer ist und auf die kein Token beschränkt ist.
- **Tokens für eine Gruppe:** Kreuze unter „Neues Token“ bei „Nur diese Gruppen“ die Gruppen an, die das Token erreichen darf; die Zeile des Tokens zeigt sie. Ein solches Token sieht und ändert nur, was in seinen Gruppen liegt, und was es anlegt, kommt dorthin. Tokens, Webhooks, Modell-Anbindungen, Skills, Bibliotheken und die Gruppen selbst bleiben bei einem Token, das jede Gruppe erreicht. Wer damit angemeldet ist, sieht seine Gruppen im Konto-Menü.
