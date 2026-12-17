# Quellen

Eine Quelle ist der Ort, von dem die Items für deine Agenten kommen: ein Postfach, Mails an Ergando, eine Notion-Datenbank, ein Webhook, ein Zeitplan oder eine Eingabe von Hand. Dieses Kapitel zeigt, wie du unter „Bausteine“ → „Quellen“ eine Quelle anlegst, was jede Art braucht, wie du sie testest und wie du siehst, was sie geliefert hat.

## Arten von Quellen {#kinds}

| Art | Was sie liefert |
|---|---|
| „IMAP-Postfach“ | Neue Mails eines Postfachs über IMAP. Sein Passwort kommt in den Tresor. |
| „Fake (Demo)“ | Mails eines im Dateisystem simulierten Postfachs, zum Ausprobieren. |
| „Eigener SMTP-Eingang“ | Mails an eine eigene Adresse, etwa `rechnungen@in.example.com`, die Ergando selbst per SMTP empfängt. Jeder Absender wird geprüft. |
| „Mailverse-Eingang“ | Mails, die Mailverse über seine Mail-to-API an Ergando postet, signiert mit dem Secret des Endpoints und mit Mailverses Prüfung des Absenders. |
| „Webhook“ | Ereignisse, die andere Systeme per POST an eine Adresse von Ergando schicken, mit dem Webhook-Token. |
| „Zeitplan (cron)“ | Ein Item zu jedem Termin eines Cron-Ausdrucks, in seiner Zeitzone. |
| „Manuell“ | Auftrag und Dateien, von Hand gegeben, aus „Lauf starten“ oder `agents.run`. |
| „Notion“ | Seiten einer Notion-Datenbank, die in einen Filter kommen, jede einmal, mit Eigenschaften und Inhalt. Das Token der Integration kommt in den Tresor. |

Ein Durchlauf sammelt die neuen Items jeder eingeschalteten Quelle in die Inbox, jedes genau einmal. Dann bekommt jeder eingeschaltete Agent mit passendem Trigger einen Lauf; je Agent nimmt der erste passende Trigger das Item. Eine Quelle ohne Trigger bewirkt nichts; ihre Seite sagt dann „Noch hört kein Agent auf diese Quelle“.

Die beiden Eingänge sammeln nichts ein: Ihre Mails kommen von selbst, liegen in der Inbox, bevor Ergando antwortet, und stoßen sofort einen Durchlauf an; siehe [Mails, die von selbst kommen](sources.md#inbound).

## Eine Quelle anlegen {#create}

1. Öffne „Bausteine“ → „Quellen“ und wähle „Neue Quelle“.
2. Wähle eine Art, gib unter „Name“ einen Namen ein (Kleinbuchstaben, Ziffern und Bindestriche; lässt sich später nicht ändern) und wähle „Weiter“.
3. Fülle die Felder der Art aus (siehe unten) und wähle „Anlegen“.

Später änderst du eine Quelle mit „Speichern“. „Eingeschaltet“ schaltet eine Quelle aus, ohne sie zu löschen. Änderungen gelten ab dem nächsten Durchlauf, ohne Neustart.

Eine Quelle mit Passwort, Signier-Secret oder Token speichert nur das Start-Token oder ein Token mit vollen Rechten, weil der Wert zu einem Verweis in den Tresor wird; siehe [Tresor](vault.md#forms).

## Einstellungen je Art {#settings}

### IMAP-Postfach

- „Verbindung“: „Server“, „Port“ (meist 993), „Benutzer“ und „Passwort“. „TLS“ bleibt bei den meisten Servern an; ist TLS aus, erscheint „Mit STARTTLS verschlüsseln“. „Zertifikat des Servers prüfen“ bleibt an, außer der Server hat ein eigenes Zertifikat.
- Das Passwort geht beim Speichern in den Tresor „quellen“ als Eintrag `<quelle>-passwort`; die Quelle behält nur den Verweis. Das Feld zeigt dann „im Tresor · gesetzt …“ und „Neu setzen“. Ein Verweis wie `${env:NAME}` bleibt ein Verweis auf eine Umgebungsvariable.
- „Abholen“: „Ordner“, „Mails je Durchlauf höchstens“ (leer: 25) und „Auf neue Post warten (IMAP IDLE)“.

Mit „Auf neue Post warten (IMAP IDLE)“ an (die Vorgabe) beginnt die Arbeit an einer neuen Mail binnen Sekunden statt mit dem nächsten Durchlauf: Solange Ergando läuft, wartet eine zweite Verbindung im Ordner auf Neues, wo der Server IDLE anbietet. Ausgeschaltet kommt neue Post mit dem Abholtakt, und Ergando hält eine Verbindung weniger zum Server; das sagt der Hinweis unter dem Schalter. Schalte es aus, wenn der Anbieter nur wenige Verbindungen zugleich erlaubt oder die wartende immer wieder kappt (siehe „Neue Post“ unter [Was die Quelle tat](sources.md#activity)).

Ein neu angebundenes Postfach beginnt mit den Mails, die ab dann ankommen. „Ältere nachholen …“ holt ältere: Wähle unter „Ab“ das Datum und dann „Nachholen“. Sie kommen im nächsten Durchlauf; was die Inbox schon hat, kommt nicht doppelt.

### Fake (Demo)

Nur ein „Ordner“. Das Demo-Postfach sammelt jede Mail darin ein; so lassen sich Agenten ausprobieren.

### Eigener SMTP-Eingang

„Adresse für Mails“ zeigt die Adresse zum Kopieren: „Lokaler Teil“ (leer: der Name der Quelle), ein @ und „Domain“ (leer: `ERGANDO_INBOUND_DOMAIN` des Servers). Ein +Zusatz hinter dem lokalen Teil, etwa `rechnungen+maerz@in.example.com`, erreicht dieselbe Quelle; Groß- und Kleinschreibung zählen nicht. Ganz ohne Domain sagt das Formular „Noch keine Adresse …“.

Der MX-Eintrag der Domain muss auf den Server zeigen, und dessen Empfang muss hören (`ERGANDO_INBOUND_SMTP_PORT`); solange er das nicht tut, sagt das Formular „Ergandos SMTP-Empfang ist aus …“.

### Mailverse-Eingang

„Adresse für Mailverse (Endpoint-URL)“ zeigt die Adresse, die in Mailverse eingetragen wird, `…/trigger/mailverse/<name>`, mit einer Schaltfläche zum Kopieren. Es ist die Adresse, die der Server nennt, gebildet aus `ERGANDO_PUBLIC_URL`; wo das nicht gesetzt ist, und bevor die Quelle angelegt ist, zeigt das Feld die Adresse dieses Browsers mit einem Hinweis, denn Mailverse muss die Adresse aus dem Internet erreichen, und hinter einem Tunnel oder einem internen Namen ist das eine andere. „Signier-Secret“ nimmt das Secret des Endpoints aus Mailverse (`whsec_…`). Beim Speichern geht es in den Tresor „quellen“ als Eintrag `<quelle>-secret`, und die Quelle behält nur den Verweis, wie beim Passwort eines Postfachs; das Feld zeigt dann „im Tresor · gesetzt …“.

### Zeitplan (cron)

„Zeitplan (cron)“ nimmt fünf Felder, etwa `0 7 * * 1-5` für werktags um 7:00. „Zeitzone“ ist ohne Angabe Europe/Berlin. „Text jedes Items“ sagt, wofür der Lauf zu dieser Zeit da ist. Termine, die während einer Pause verpasst wurden, kommen als ein Item. Trigger-Karten nennen den Zeitplan in Worten, etwa „Jeden Montag um 07:00 (Europe/Berlin, Cron 0 7 * * 1)“.

### Webhook

„Adresse“ zeigt die „Adresse für POST“ (`…/trigger/webhook/<name>`) und die „Kopfzeilen“, die mitgehen: `Authorization: Bearer <WEBHOOK_TOKEN>` und `Idempotency-Key: <eindeutig>`. Ergando speichert das Ereignis, bevor es mit 202 antwortet; ein gleicher Idempotency-Key erzeugt kein zweites Item. Der Server nimmt Webhooks nur an, solange `TRIGGER_WEBHOOK_ENABLED` an ist.

„Signal aus dem Feld“ nennt einen Pfad im geposteten JSON, etwa `order.id`. Sein Wert weckt die Läufe der Agenten dieser Quelle, die auf dieses Signal schlafen; siehe [Läufe](runs.md#sleeping).

### Manuell

Keine Felder. Items kommen über „Lauf starten“ an einem Agenten oder über `agents.run` mit Auftrag und Dateien; siehe [Läufe](runs.md#start).

### Notion

- „Verbindung“: „Token“ und „Datenbank“. Das Token ist das Geheimnis einer Notion-Integration; wie das IMAP-Passwort geht es beim Speichern in den Tresor „quellen“, und die Quelle behält nur den Verweis. „Datenbank“ nimmt den Link oder die ID der Datenbank; eine Ansicht im Link spielt keine Rolle. Enthält die Datenbank mehrere Datenquellen, sagt der Test das und nennt sie: Dann trag die ID der gemeinten ein.
- „Abholen“: „Filter“, „Beginn“ und „Seiten je Durchlauf höchstens“ (leer: 10). „Filter“ nimmt einen Notion-Filter als JSON, etwa `{"property": "Status", "status": {"equals": "Offen"}}`; leer zählt jede Seite der Datenbank. Eine Bedingung auf `status` passt auch zu einer Eigenschaft vom Typ `select` und umgekehrt. „Beginn“ „Ab jetzt“ (Vorgabe, `now`) beginnt mit den Seiten, die ab dann in den Filter kommen; mit „Alle im Filter“ (`all`) kommen auch die, die schon darin stehen.

Wie du die Integration einrichtest und die Datenbank teilst, steht unter [Notion: Integration und Freigabe](sources.md#notion).

## Notion: Integration und Freigabe {#notion}

Ergando arbeitet mit Notion über eine interne Integration deines Workspace. Die Integration sieht nur die Seiten und Datenbanken, die mit ihr geteilt sind. Du richtest sie einmal in Notion ein:

1. Öffne „Einstellungen“ → „Verbindungen“ → „Integrationen entwickeln oder verwalten“ (oder notion.so/profile/integrations) und leg eine neue Integration an: Typ „Intern“ (Internal), ein Name wie „Ergando“, dein Workspace.
2. Erlaube unter den Fähigkeiten (Capabilities), Inhalte zu lesen, zu aktualisieren und einzufügen und Kommentare einzufügen. Kommentare lesen braucht Ergando nicht. Für eine Quelle auch keine Nutzerinformationen; für eine [Skill-Bibliothek](skills.md#libraries) erlaube „Read user information without email addresses“, damit die Bibliothek die Bots anderer Integrationen von Menschen unterscheiden kann. Speichere.
3. Kopiere das Geheimnis der Integration („Internal Integration Secret“) und gib es bei der Quelle unter „Token“ ein; beim Speichern geht es in den Tresor. Oder leg es selbst als Eintrag der Art `secret` in den Tresor und trag den Verweis ein, etwa `${vault:notion/team}`; siehe [Tresor](vault.md#forms).
4. Teile die Datenbank mit der Integration: Öffne sie (oder eine Seite darüber), wähle „•••“ → „Verbindungen“ und füge die Integration hinzu. Seiten unter einer geteilten Seite sind mitgeteilt.
5. Kopiere den Link der Datenbank („Teilen“ → „Link kopieren“ oder aus der Adresszeile) nach „Datenbank“.

Danach prüft „Testen“ Token, Freigabe und Filter. „Notion zeigt der Integration … nicht“ heißt: Die Freigabe fehlt, oder die ID stimmt nicht.

**Was ein Item wird:** Eine Seite, die in den Filter kommt, ist ein Item, einmal, wie oft sie auch bearbeitet wird, solange sie im Filter bleibt. Eine Seite, die den Filter verlässt und später zurückkommt, ist ein neues Item. Jeder Durchlauf sieht sich den ganzen Filter an; Notion meldet Ergando nichts, eine Seite kommt also mit dem nächsten Durchlauf. Mehrere neue Seiten kommen älteste Bearbeitung zuerst, höchstens „Seiten je Durchlauf höchstens“ je Durchlauf; der Rest folgt in den nächsten Durchläufen.

Halte den Filter eng: Er ist für die Seiten gedacht, die noch zu bearbeiten sind, etwa einen Status „Offen“. Ein Filter, der mehr als 1000 Seiten trifft, macht die Quelle nicht bereit; Test und gescheiterte Abholung sagen es („bitte den Filter enger fassen“), und nichts kommt, bis er weniger trifft. Eine Seite, die Notion nicht herausgibt (zu groß, abgelehnt, verschwunden), hält die anderen nicht auf: Sie kommen, und nach drei Durchläufen geht die Quelle ohne diese Seite weiter. Die Marke der Quelle in `sources.get` nennt sie unter `skipped`, bis die Seite den Filter verlässt; kommt sie zurück, wird sie neu versucht. Ein Durchlauf, auf den Notion nicht antwortet, endet nach einer Minute, und der nächste versucht es wieder.

Das Item kommt von „Notion“, mit dem Titel der Seite als Betreff, auf einer Zeile und höchstens 200 Zeichen. Sein Text beginnt mit dem ganzen Titel (auf einer Zeile) und enthält dann die Eigenschaften, je eine Zeile („Status: Offen“), und den Inhalt der Seite als Markdown, höchstens 12.000 Zeichen; Bilder und Dateien stehen nur mit ihrem Namen darin. Der Ordner ist der Name der Datenquelle. Was Ergando selbst ändert, startet nichts: Hat die Integration eine Seite zuletzt bearbeitet, die in den Filter kommt, bringt sie kein Item. So startet sich ein Agent, der an seinen Seiten arbeitet, nicht immer wieder selbst. Mit den Notion-Werkzeugen lesen und ändern Agenten die Seiten; siehe [Agenten](agents.md#form). Was ein Agent anhängt, kommentiert oder in eine neue Seite schreibt, enthält nie Notions Tags für bestehende Seiten, Datenbanken oder Blöcke (etwa `<page>` oder `<database>`): Sie könnten eine Seite dorthin verschieben, wo der Agent nicht hin darf. Ergando lehnt sie ab; ein Link oder eine Erwähnung (`<mention url="…"/>`) geht stattdessen.

## Mails, die von selbst kommen {#inbound}

„Eigener SMTP-Eingang“ und „Mailverse-Eingang“ nehmen Mails, die an Ergando geschickt werden, statt sie aus einem Postfach zu holen. Ergando speichert jede Mail in der Inbox, bevor es antwortet; bis dahin behält die sendende Seite die Mail und versucht es später erneut. Dieselbe Mail ein zweites Mal (gleiche Message-ID, aus derselben Domain, mit demselben Ergebnis der Absenderprüfung) wird ebenfalls angenommen, aber nicht noch einmal weitergegeben. Eine gefälschte Mail, die die Message-ID einer echten übernimmt, hält die echte nicht auf: Es sind zwei Mails.

**Welcher von beiden:** Der eigene SMTP-Eingang braucht einen Server, auf dem Ergando Port 25 bekommt, einen MX-Eintrag der Domain, der auf ihn zeigt, und ein Zertifikat für diesen Namen, damit Absender verschlüsseln können. Wo ein anderer Dienst Port 25 hält oder die Mails der Domain ohnehin bei Mailverse liegen, nimmt Mailverse die Mails an und postet sie an Ergando.

**Mailverse einrichten:**

1. Lege eine Quelle der Art „Mailverse-Eingang“ an und kopiere die „Adresse für Mailverse (Endpoint-URL)“.
2. Lege in Mailverse unter Mail-to-API einen neuen Endpoint mit dieser Adresse an und wähle das Format „json+raw“: Ergando braucht die Rohmail.
3. Trage das Secret des Endpoints (`whsec_…`) unter „Signier-Secret“ ein und speichere.
4. Schicke in Mailverse die Testzustellung. Ergando nimmt sie an und speichert nichts.
5. Wähle in Mailverse den Endpoint als Ziel deiner Adresse, unter Weiterleitungen oder als Catch-all.

Stimmt etwas noch nicht (ein falsches Secret, ein Format ohne Rohmail), lehnt Ergando die Zustellung ab, und Mailverse versucht es später erneut; sobald es stimmt, kommt die Mail nach. Ebenso, solange Ergando gerade zu viele Mails zugleich annimmt. Eine ausgeschaltete Quelle, eine Mail über der Größengrenze und eine Mail, die sich nicht lesen lässt, lehnt Ergando endgültig ab.

**Die Absenderprüfung:** In eine Mail kann jeder jeden Absender schreiben. Bei jeder Mail dieser beiden Arten wird darum der Absender geprüft: SPF (darf der sendende Server für die Domain senden?), DKIM (ist die Signatur der Domain unversehrt?) und DMARC (passt die Domain im „Von“ dazu, so wie ihr Inhaber es verlangt?). Beim eigenen SMTP-Eingang prüft Ergando selbst, beim Mailverse-Eingang zählt Mailverses Prüfung an seinem eigenen Eingang. Ein Trigger auf diesen Quellen nimmt eine Mail nur, wenn ihr Absender DMARC bestanden hat, außer sein „Nur wenn: der Absender“ sagt „egal, wie die Prüfung ausging“; siehe [Agenten](agents.md#triggers). So startet ein gefälschter Absender keinen Lauf, und ebenso wenig eine Domain ohne DMARC-Richtlinie. DMARC beweist die Domain, nicht die Person.

„Nur wenn: Absender enthält“ eines Triggers (und ein Absender-Muster, `from_regex`) schaut auf die eine Adresse im „Von“. Ein „Von“, das eine Gruppe oder mehrere Adressen nennt, hat keinen Absender: Keine solche Bedingung passt darauf, und eine bestandene Prüfung zählt dafür nicht: Sie kann für eine andere Domain bestanden sein als die, die der Name der Gruppe zeigt. Scheitern die DNS-Abfragen für die Prüfung oder dauern sie zu lange, bittet der eigene SMTP-Eingang den sendenden Server, es später erneut zu versuchen, und speichert noch nichts.

Postfächer (IMAP, Demo) werden nicht geprüft: Dort hat der Mailserver die Mail angenommen, und ihre Trigger nehmen jede Mail.

**Was Agenten mit so einer Mail tun können:** Sie liegt in keinem Postfach. „Weiterleiten“ schickt das Original als Anhang (der Server braucht dafür `SMTP_HOST`), und „Anhänge ablegen“ geht wie bei einem Postfach. „Als gelesen markieren“ tut nichts, und „Verschieben“ scheitert; der Fast Path eines Triggers bietet hier nur „Weiterleiten“ und „Anhänge ablegen“ an.

## Testen {#test}

„Testen“ im Kopf prüft die gespeicherte Quelle so, wie ein Durchlauf sie nutzt, und verändert nichts. Speichere deine Änderungen vorher; sonst steht da „Der Test prüft den gespeicherten Stand: erst die Änderungen speichern.“

Die Fläche „Test“ zeigt jeden Schritt mit seiner Dauer: bei einem Postfach „Verbinden“ („verbunden und angemeldet“, bei IMAP mit dem, was der Server anbietet: „bietet IDLE und CONDSTORE“, „bietet IDLE, kein CONDSTORE“, „bietet CONDSTORE, kein IDLE“ oder „bietet weder IDLE noch CONDSTORE“; ohne IDLE holt das Postfach allein im Abholtakt ab, ohne CONDSTORE durchsucht jeder Durchlauf den Ordner), „Ordner lesen“ („INBOX: 312 Mails · UIDVALIDITY 771“) und „Neues zählen“ („3 neue Mails seit der Marke“; warten mehr, als ein Durchlauf holt: „30 neue Mails seit der Marke, der nächste Durchlauf holt 25“); bei einem Zeitplan „Zeitplan prüfen“ mit dem nächsten Termin; bei einer manuellen Quelle „Warteschlange lesen“; bei einem Webhook „Adresse prüfen“; beim eigenen SMTP-Eingang „Empfang prüfen“ mit Adresse und Port („rechnungen@in.example.com über Port 2525, mit STARTTLS“), fehlgeschlagen, solange der Empfang aus ist oder die Quelle keine Adresse hat; beim Mailverse-Eingang „Adresse prüfen“ mit der Endpoint-URL; bei Notion „Verbinden“ (der Name der Integration), „Zugriff prüfen“ (die Datenquelle mit der Zahl ihrer Eigenschaften) und „Neues zählen“ (die Seiten im Filter und wie viele der nächste Durchlauf holt). Am Ende stehen „bestanden“ oder „fehlgeschlagen“, die „Dauer“, „Verändert: nichts“ und die Antwort von `sources.test` zum Kopieren. Darunter stehen die Agenten, deren Trigger auf die Quelle hören.

## Was die Quelle tat {#activity}

Die Liste zeigt je Quelle ihre Art und was sie zuletzt tat, etwa „IMAP · letzte Abholung 09:44“, „letztes Ereignis …“, „letzter Termin …“, „letzte Mail …“ oder „Abholung gescheitert …“, und einen Punkt: grün bereit, rot Fehler, grau aus. Liste und offene Quelle lesen das alle 30 Sekunden neu.

Unter den Feldern einer offenen Quelle stehen:

- „Marke“: bei einem Postfach Ordner, UIDVALIDITY und die letzte übernommene UID; „Nachholen“, solange ältere Mails kommen. Bei Notion stattdessen „Im Filter“ (die Seiten im Filter bei der letzten Abfrage, die gelieferten und die wartenden) und „Letzte Abfrage“; `sources.get` nennt auch die im Filter übersprungenen Seiten (`skipped`) mit ihrem Fehler.
- „Neue Post“: bei einem IMAP-Postfach, wie es von neuer Post erfährt: „wartet per IDLE, seit heute, 08:05“, oder „im Abholtakt, seit …“ mit dem Grund: „IDLE ist ausgeschaltet“, „kein Daemon wartet“, „die Verbindung für IDLE entsteht“, der Fehler mit „neuer Versuch …“ oder „der Server bietet kein IDLE“. Hat der Server die Anmeldung dreimal hintereinander abgelehnt (ein falsches Passwort, ein gesperrtes Konto), nennt die Zeile seine Ablehnung und „IDLE ruht, bis sich Quelle oder Zugangsdaten ändern oder das Abholen sich wieder anmelden kann“: Ergando meldet sich dann für IDLE nicht mehr an, damit es nie zu den Fehlversuchen beiträgt, die ein Anbieter bis zur Sperre zählt. So oder so kommt neue Post spätestens mit dem Abholtakt.
- „Anmeldung“: bei einem IMAP-Postfach, dessen Server die Anmeldung des Abholens abgelehnt hat, wie oft und seit wann, und der nächste Versuch: „3-mal in Folge abgelehnt, zuerst heute, 08:05; neuer Versuch 08:12, nach einem Test mit gelungener Anmeldung sofort“. Das Abholen wartet dann nach der ersten Ablehnung 1 Minute, dann 2, 4 … höchstens 30 Minuten, statt sich mit jedem Durchlauf anzumelden; die Schritte eines Laufs am Postfach scheitern so lange und sagen, warum. Eine geänderte Quelle oder ein neues Passwort meldet sich sofort an, ebenso ein „Testen“, dessen Anmeldung gelingt.
- „Letzte Abholung“, bei einem Zeitplan „Stand“ und „Nächster Termin“.
- „Heute“: etwa „41 Mails eingesammelt · 0 doppelt“, bei den Eingängen „3 Mails angekommen · 1 doppelt“.
- Eine gescheiterte Abholung steht oben, mit ihrem Grund.

„Letzte Ereignisse“ zeigt die zehn neuesten Items mit Zeit, Absender und was daraus wurde: „angenommen“ mit je Agent einem Chip wie „#1033 · agent“ (er öffnet den Lauf; sein Hinweis sagt, wie es um den Lauf steht, etwa „wartet auf Freigabe“, „wartet auf Antwort“ oder „wartet auf Stapel“), „doppelt“ („gleicher Schlüssel“, „gleiche Message-ID“), „ohne Lauf“ („kein Trigger passt“) oder „wartet“ („noch nicht verteilt“). Bei den Eingängen sagt jede Zeile auch, wie die Absenderprüfung ausging: „Absender bestätigt (DMARC pass)“, „Absender durchgefallen: DMARC fail, SPF fail, DKIM none“ oder „Absender ungeprüft: …“.

Ein Item wird einmal verteilt, wenn es ankommt. Ein Agent, den du später einschaltest, bekommt ältere Items nicht von selbst; dafür gibt es seinen Trockenlauf mit „… danach echt verarbeiten“ oder `agents.backfill`.

## Löschen {#delete}

Wähle im Kopf der Quelle „•••“ → „Löschen …“. Die Rückfrage sagt, was passiert: „Die Quelle geht. Trigger, die auf sie hören, müssen vorher weg.“ Ändere oder entferne diese Trigger also, bevor du die Quelle löschst; ein Agent, der die Quelle als Notion-Ziel nennt, hält sie ebenso. Die Mails und Einträge einer gelöschten Quelle bleiben in den Läufen lesbar, die sie bearbeitet haben, und eine Quelle, die du später unter demselben Namen anlegst, beginnt ohne sie.

## Über MCP und die CLI {#operations}

| Was | Operation | Remote-CLI |
|---|---|---|
| Liste, eine Quelle | `sources.list`, `sources.get` | `ergando sources`, `ergando sources get <name>` |
| Anlegen, ändern | `sources.create`, `sources.update` | `ergando sources create --source @quelle.yaml` |
| Testen | `sources.test` | `ergando sources test <name>` |
| Neueste Items | `sources.items` | `ergando sources items <name>` |
| Ältere Mails | `sources.backfill` | `ergando sources backfill <name> --since 2026-12-01` |
| Löschen | `sources.delete` | `ergando sources delete <name>` |
| Arten und Felder | `triggers.kinds` | `ergando triggers kinds` |

Die MCP-Werkzeuge heißen genauso, mit `_` statt `.`, etwa `sources_test`.

`sources.list` und `sources.get` nennen außerdem die Adresse eines eigenen SMTP-Eingangs (`address`) und den Endpoint eines Mailverse-Eingangs (`endpoint`); `sources.items` nennt zu jeder Mail die Absenderprüfung (`sender_auth`). `sources.get` sagt, wie ein IMAP-Postfach von neuer Post erfährt (`watch`), `sources.list` und `sources.get`, wie sein Abholen nach abgelehnten Anmeldungen wartet (`sign_in`), `sources.test`, ob sein Server IDLE und CONDSTORE anbietet (`idle`, `condstore`); der Schalter ist der Parameter `idle` (`idle: false` schaltet ab).
