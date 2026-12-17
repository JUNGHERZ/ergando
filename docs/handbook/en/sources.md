# Sources

A source is where the items for your agents come from: a mailbox, mail sent to Ergando, a Notion database, a webhook, a schedule or input by hand. This chapter shows how to create a source under "Blocks" → "Sources", what each kind needs, how to test it and how to see what it delivered.

## Kinds of sources {#kinds}

| Kind | What it delivers |
|---|---|
| "IMAP mailbox" | New mails of a mailbox over IMAP. Its password goes into the vault. |
| "Fake (demo)" | Mails of a mailbox simulated in the file system, for trying things out. |
| "Own SMTP inbound" | Mails to an address of its own, such as `invoices@in.example.com`, that Ergando receives over SMTP itself. Every sender is checked. |
| "Mailverse inbound" | Mails that Mailverse posts to Ergando through its Mail-to-API, signed with the endpoint's secret and with Mailverse's check of the sender. |
| "Webhook" | Events that other systems post to an address of Ergando, with the webhook token. |
| "Schedule (cron)" | One item each time a cron expression comes due, in its time zone. |
| "Manual" | A task and files handed in by hand, from "Start a run" or `agents.run`. |
| "Notion" | Pages of a Notion database that come into a filter, each once, with properties and content. The integration's token goes into the vault. |

A pass collects the new items of every switched-on source into the inbox, each exactly once. Then every switched-on agent with a fitting trigger gets a run; per agent the first fitting trigger takes the item. A source without a trigger has no effect; its page says "No agent listens to this source yet".

The two inbound kinds collect nothing: their mails come by themselves, are in the inbox before Ergando answers, and start a pass at once; see [Mail that comes in by itself](sources.md#inbound).

## Creating a source {#create}

1. Open "Blocks" → "Sources" and choose "New source".
2. Choose a kind, enter a "Name" (lowercase letters, digits and hyphens; it cannot be changed later) and choose "Next".
3. Fill in the fields of the kind (see below) and choose "Create".

Later you change a source with "Save". "Switched on" switches a source off without deleting it. Changes apply from the next pass, without a restart.

A source with a password, a signing secret or a token is saved only with the start token or a token with full rights, because the value becomes a reference into the vault; see [Vault](vault.md#forms).

## Settings per kind {#settings}

### IMAP mailbox

- "Connection": "Server", "Port" (usually 993), "User" and "Password". "TLS" stays on for most servers; with TLS off, "Encrypt with STARTTLS" appears. "Check the server's certificate" stays on unless the server has a certificate of its own.
- The password goes into the vault "quellen" as entry `<source>-passwort` on saving; the source keeps only the reference. The field then shows "in the vault · set …" and "Set again". A reference like `${env:NAME}` stays a reference to an environment variable.
- "Collecting": "Folders", "Mails per pass at most" (empty: 25) and "Wait for new mail (IMAP IDLE)".

With "Wait for new mail (IMAP IDLE)" on (the default), a new mail starts its work within seconds instead of with the next pass: while Ergando runs, a second connection waits in the folder for news, where the server offers IDLE. Switched off, new mail comes with the poll interval, and Ergando holds one connection less to the server; the note under the switch says so. Switch it off when the provider allows only few connections at once or keeps dropping the waiting one (see "New mail" under [What the source did](sources.md#activity)).

A newly connected mailbox begins with the mails that arrive from then on. "Collect older …" fetches older ones: choose the date under "From" and "Collect". They come in the next pass; mails the inbox already has do not come twice.

### Fake (demo)

Only a "Folder". The demo mailbox collects every mail in it, which suits trying out agents.

### Own SMTP inbound

"Address for mails" shows the address to copy: "Local part" (empty: the source's name), an @ and "Domain" (empty: the server's `ERGANDO_INBOUND_DOMAIN`). A +tag after the local part, such as `invoices+march@in.example.com`, reaches the same source; upper and lower case do not matter. Without any domain the form says "No address yet …".

The domain's MX record has to point to the server, and the server's receiver has to listen (`ERGANDO_INBOUND_SMTP_PORT`); while it does not, the form says "Ergando's SMTP receiver is off …".

### Mailverse inbound

"Address for Mailverse (endpoint URL)" shows the address to enter in Mailverse, `…/trigger/mailverse/<name>`, with a button to copy it. It is the address the server names, built from `ERGANDO_PUBLIC_URL`; where that is not set, and before the source is created, the field shows this browser's address with a note, because Mailverse must reach the address from the internet, and behind a tunnel or an internal host name that is another one. "Signing secret" takes the endpoint's secret from Mailverse (`whsec_…`). On saving it goes into the vault "quellen" as entry `<source>-secret`, and the source keeps only the reference, as with the password of a mailbox; the field then shows "in the vault · set …".

### Schedule (cron)

"Schedule (cron)" takes five fields, for example `0 7 * * 1-5` for weekdays at 7:00. "Time zone" defaults to Europe/Berlin. "Text of each item" says what the run at that time is for. Occurrences missed during a pause come as one item. Trigger cards show the schedule in words, for example "Every Monday at 07:00 (Europe/Berlin, cron 0 7 * * 1)".

### Webhook

"Address" shows the "Address for POST" (`…/trigger/webhook/<name>`) and the "Headers" to send: `Authorization: Bearer <WEBHOOK_TOKEN>` and `Idempotency-Key: <unique>`. Ergando stores the event before it answers 202; the same Idempotency-Key makes no second item. The server takes webhooks only while `TRIGGER_WEBHOOK_ENABLED` is on.

"Signal from the field" names a dotted path in the posted JSON, such as `order.id`. Its value wakes the runs of this source's agents that sleep on that signal; see [Runs](runs.md#sleeping).

### Manual

No fields. Items come from "Start a run" on an agent or from `agents.run` with a task and files; see [Runs](runs.md#start).

### Notion

- "Connection": "Token" and "Database". The token is the secret of a Notion integration; like the IMAP password, it goes into the vault "quellen" on saving, and the source keeps only the reference. "Database" takes the database's link or ID; a view in the link does not matter. If the database holds several data sources, the test says so and names them: then enter the ID of the one you mean.
- "Collecting": "Filter", "Start" and "Pages per pass at most" (empty: 10). "Filter" takes a Notion filter as JSON, for example `{"property": "Status", "status": {"equals": "To do"}}`; empty, every page of the database counts. A condition on `status` also fits a property of the type `select`, and the other way round. "Start" "From now on" (the default, `now`) begins with the pages that come into the filter from then on; with "All in the filter" (`all`), the pages already in it come too.

How to set up the integration and share the database: see [Notion: integration and sharing](sources.md#notion).

## Notion: integration and sharing {#notion}

Ergando works with Notion through an internal integration of your workspace. The integration sees only the pages and databases that are shared with it. You set it up once, in Notion:

1. Open "Settings" → "Connections" → "Develop or manage integrations" (or notion.so/profile/integrations) and choose "New integration": type "Internal", a name such as "Ergando", your workspace.
2. Under "Capabilities" allow reading, updating and inserting content, and inserting comments. Reading comments is not needed. For a source, user information is not needed either; for a [skills library](skills.md#libraries) allow "Read user information without email addresses", so the library can tell other integrations' bots from people. Save.
3. Copy the "Internal Integration Secret" and enter it under "Token" of the source; on saving it goes into the vault. Or put it into the vault yourself as an entry of the kind `secret` and enter the reference, for example `${vault:notion/team}`; see [Vault](vault.md#forms).
4. Share the database with the integration: open it (or a page above it), choose "•••" → "Connections" and add the integration. Pages below a shared page are shared too.
5. Copy the database's link ("Share" → "Copy link", or from the address bar) into "Database".

Then "Test" checks token, sharing and filter. "Notion does not show … to the integration" means the sharing is missing or the ID is wrong.

**What becomes an item:** A page that comes into the filter is one item, once, however often it is edited while it stays in the filter. A page that leaves the filter and comes back later is a new item. Each pass looks at the whole filter; Notion does not notify Ergando, so a page arrives with the next pass. Several new pages come oldest edit first, at most "Pages per pass at most" per pass; the rest follow in the next passes.

Keep the filter narrow: it is meant for the pages still to work on, such as a status "To do". A filter that matches more than 1000 pages makes the source not ready; the test and the failed fetch say so ("narrow the filter"), and nothing comes until it matches fewer. A page Notion refuses to give out (too large, refused, gone) does not hold the others back: they come, and after three passes the source goes on without that page. The source's mark in `sources.get` names it under `skipped` until the page leaves the filter; when it comes back, it is tried again. A pass that Notion does not answer ends after a minute, and the next one tries again.

The item comes from "Notion", with the page's title as its subject, on one line and at most 200 characters. Its text begins with the whole title (on one line), then holds the properties, one line each ("Status: To do"), and the page's content as Markdown, at most 12,000 characters; images and files appear only by name. The folder is the name of the data source. What Ergando changes itself starts nothing: if the integration made the last edit of a page that comes into the filter, it brings no item. So an agent that works on its pages does not start itself over and over. Agents read and change pages with the Notion tools; see [Agents](agents.md#form). What an agent appends, comments or puts into a new page never contains Notion's tags for existing pages, databases or blocks (such as `<page>` or `<database>`): they could move a page somewhere the agent may not go. Ergando refuses them; a link or a mention (`<mention url="…"/>`) works instead.

## Mail that comes in by itself {#inbound}

"Own SMTP inbound" and "Mailverse inbound" take mail that is sent to Ergando, instead of fetching it from a mailbox. Ergando stores each mail in the inbox before it answers; until then the sending side keeps the mail and tries again later. The same mail a second time (the same Message-ID, from the same domain, with the same result of the sender check) is accepted too, but not handed on again. A forged mail that copies the Message-ID of a real one does not stop the real one: they are two mails.

**Which of the two:** Own SMTP inbound needs a server on which Ergando gets port 25, an MX record of the domain that points to it, and a certificate for that name, so that senders can encrypt. Where another service holds port 25, or the domain's mail is with Mailverse anyway, Mailverse takes the mail and posts it to Ergando.

**Setting up Mailverse:**

1. Create a source of kind "Mailverse inbound" and copy the "Address for Mailverse (endpoint URL)".
2. In Mailverse under Mail-to-API, create a new endpoint with this address and choose the format "json+raw": Ergando needs the raw mail.
3. Enter the endpoint's secret (`whsec_…`) under "Signing secret" and save.
4. Send the test delivery in Mailverse. Ergando accepts it and stores nothing.
5. In Mailverse, choose the endpoint as the target of your address, under forwardings or as a catch-all.

If something is not right yet (a wrong secret, a format without the raw mail), Ergando refuses the delivery and Mailverse tries again later; once it is right, the mail follows. The same holds while Ergando takes too many mails at once. A source that is switched off, a mail over the size limit and a mail that cannot be read are refused for good.

**The sender check:** Anyone can write any sender into a mail. For every mail of these two kinds the sender is therefore checked: SPF (may the sending server send for the domain?), DKIM (is the domain's signature intact?) and DMARC (does the domain in "From" fit them, as its owner demands?). For own SMTP inbound Ergando checks itself; for Mailverse inbound, Mailverse's check at its own inbound counts. A trigger on these sources takes a mail only when its sender passed DMARC, unless its "Only if: the sender" says "whatever the check found"; see [Agents](agents.md#triggers). So a forged sender starts no run, and neither does a domain that publishes no DMARC policy. DMARC proves the domain, not the person.

A trigger's "Only if: the sender contains" (and a sender pattern, `from_regex`) looks at the one address in "From". A "From" that names a group or several addresses has no sender: no such condition matches it, and a passed check does not count for it: it may have passed for another domain than the one the group's name shows. When the DNS lookups for the check fail or take too long, own SMTP inbound asks the sending server to try again later and stores nothing yet.

Mailboxes (IMAP, demo) are not checked: there the mail server took the mail, and their triggers take every mail.

**What agents can do with such a mail:** It lies in no mailbox. "Forward" sends the original as an attachment (the server needs `SMTP_HOST` for it), and "Save the attachments" works as with a mailbox. "Mark as read" does nothing, and "Move" fails; a trigger's fast path offers only "Forward" and "Save the attachments" here.

## Testing {#test}

"Test" in the head checks the saved source as a pass would use it and changes nothing. Save your changes first; otherwise it says "The test checks the saved state: save the changes first."

The pane "Test" shows each step with its duration: for a mailbox "Connect" ("connected and signed in", for IMAP with what the server offers: "offers IDLE and CONDSTORE", "offers IDLE, no CONDSTORE", "offers CONDSTORE, no IDLE" or "offers neither IDLE nor CONDSTORE"; without IDLE the mailbox collects with the poll interval alone, without CONDSTORE every pass searches the folder), "Read folder" ("INBOX: 312 mails · UIDVALIDITY 771") and "Count new" ("3 new mails since the mark"; when more wait than one pass fetches: "30 new mails since the mark, the next pass takes 25"); for a schedule "Check schedule" with the next occurrence; for a manual source "Read queue"; for a webhook "Check address"; for own SMTP inbound "Check the receiver" with the address and the port ("invoices@in.example.com on port 2525, with STARTTLS"), failed while the receiver is off or the source has no address; for Mailverse inbound "Check address" with the endpoint URL; for Notion "Connect" (the integration's name), "Check access" (the data source with its number of properties) and "Count new" (the pages in the filter and how many the next pass takes; failed when the filter matches more than 1000 pages). A test that gets no answer ends after 30 seconds and names its step. At the end: "passed" or "failed", the "Duration", "Changed: nothing" and the answer of `sources.test` to copy. Below stand the agents whose triggers listen to the source.

## What the source did {#activity}

The list shows for each source its kind and what it did last, for example "IMAP · last fetch 09:44", "last event …", "last occurrence …", "last mail …" or "fetch failed …", and a dot: green ready, red error, grey off. List and open source refresh every 30 seconds.

Below the fields of an open source:

- "Mark": for a mailbox the folder, UIDVALIDITY and the last UID taken; "Collecting older" while a backfill runs. For Notion instead "In the filter" (the pages in the filter at the last look, those delivered and those waiting) and "Last look"; `sources.get` also names the pages skipped in the filter (`skipped`) with their failure.
- "New mail": for an IMAP mailbox how it learns of new mail: "waiting with IDLE, since today, 08:05", or "at the poll interval, since …" with the reason: "IDLE is switched off", "no daemon is waiting", "the connection for IDLE is being made", the error with "next attempt …", or "the server offers no IDLE". If the server refused the sign-in three times in a row (a wrong password, a locked account), the line names its refusal and "IDLE rests until the source or its credentials change, or collecting can sign in again": Ergando then signs in for IDLE no more, so that it never adds to the failed sign-ins a provider counts towards a lockout. Either way new mail comes at the latest with the poll interval.
- "Sign-in": for an IMAP mailbox whose server refused the sign-in of collecting, how often and since when, and the next attempt: "refused 3 times in a row, first today, 08:05; next attempt 08:12, at once after a test that signs in". Collecting then waits 1 minute after the first refusal, then 2, 4 … at most 30 minutes, instead of signing in with every pass; a run's steps on the mailbox fail meanwhile and say why. A changed source or password signs in at once, and so does a "Test" that signs in.
- "Last fetch", and for a schedule "Position" and "Next occurrence".
- "Today": for example "41 mails collected · 0 duplicates", for the inbound kinds "3 mails arrived · 1 duplicate".
- A failed fetch stands on top with its reason.

"Latest events" shows the ten newest items with time, sender and what became of them: "accepted" with a chip per agent such as "#1033 · agent" (it opens the run; its tooltip says how the run stands, such as "waiting for approval", "waiting for an answer" or "waiting for a batch"), "duplicate" ("same key", "same Message-ID"), "no run" ("no trigger took it") or "waiting" ("not routed yet"). For the inbound kinds each row also says how the sender check went: "sender verified (DMARC pass)", "sender failed: DMARC fail, SPF fail, DKIM none" or "sender unverified: …".

An item is routed once, when it arrives. An agent switched on later does not get older items by itself; use its dry run with "Then process … for real", or `agents.backfill`.

## Deleting {#delete}

Choose "•••" → "Delete …" in the source's head. The confirmation says what happens: "The source goes. Triggers that listen on it must be removed first." So change or remove those triggers before you delete the source; an agent that names the source as a Notion target holds it too. The mails and entries of a deleted source stay readable in the runs that worked them, and a source you make later under the same name starts without them.

## Over MCP and the CLI {#operations}

| What | Operation | Remote CLI |
|---|---|---|
| List, show | `sources.list`, `sources.get` | `ergando sources`, `ergando sources get <name>` |
| Create, change | `sources.create`, `sources.update` | `ergando sources create --source @source.yaml` |
| Test | `sources.test` | `ergando sources test <name>` |
| Latest items | `sources.items` | `ergando sources items <name>` |
| Older mails | `sources.backfill` | `ergando sources backfill <name> --since 2026-12-01` |
| Delete | `sources.delete` | `ergando sources delete <name>` |
| Kinds and fields | `triggers.kinds` | `ergando triggers kinds` |

The MCP tools have the same names with `_`, for example `sources_test`.

`sources.list` and `sources.get` also name the address of an own SMTP inbound (`address`) and the endpoint of a Mailverse inbound (`endpoint`); `sources.items` names the sender check of each mail (`sender_auth`). `sources.get` says how an IMAP mailbox learns of new mail (`watch`), `sources.list` and `sources.get` how its collecting waits after refused sign-ins (`sign_in`), `sources.test` whether its server offers IDLE and CONDSTORE (`idle`, `condstore`); the switch is the parameter `idle` (`idle: false` switches it off).
