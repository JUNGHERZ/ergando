// The words of a run's activity rows in more than one language (since 0.11.7). A row keeps its German `detail`, as
// rows always had, and beside it its `line`: a code with parameters that this module says in German or English. The
// German text of a code is the row's detail word for word, so a row from before, a caller that knows no lines and a
// German reader see what they saw. Free text (a subject, a note, a task, a name) is only ever a parameter.
//
// A line may stand for the start of a detail: a read's head before its data block, a command's exit before its
// output. `localDetail` then says the head in the wanted language and keeps the rest as the detail has it. A detail
// that does not begin with its line's German (or English) words — cut, scrubbed, from an older Ergando — stays as it
// is, and so does a row without a line or with a code this module does not know.
//
// Templates: `{name}` takes a parameter; a list parameter is joined with ", ", or with the separator `sep.<name>` of
// `{name|<name>}`; a number with digits (`{ num, digits }`) uses the language's decimal mark; with a numeric `count`
// the code's `_one` or `_other` form is used where it has them. Kept free of imports and of Node: the web UI bundles
// it (ui/src/row-lines.ts) to say rows in its own language, also right after the language changes.

/** A row's words as a code and its parameters */
export interface RowLine {
  code: string;
  params?: Readonly<Record<string, RowParam>>;
}

/** A number said with digits after the decimal mark, which differs by language (1,5 s and 1.5 s) */
export interface RowNumber {
  num: number;
  digits: number;
}

/** A parameter: a word or number as it is, a number with digits, a line said in the same language, or a list */
export type RowParam = string | number | RowNumber | RowLine | readonly RowParam[];

export type RowLocale = "de" | "en";

export const ROW_LOCALES: readonly RowLocale[] = ["de", "en"];

/** The language of a locale such as de-DE or en: German for de, English for everything else */
export function rowLocale(locale: string | undefined): RowLocale {
  return typeof locale === "string" && locale.toLowerCase().startsWith("de") ? "de" : "en";
}

const DE: Record<string, string> = {
  // ---------- Parts ----------
  "sep.comma": ", ",
  "sep.semi": "; ",
  "sep.nl": "\n",
  "sep.or": " oder ",
  "sep.pipe": " | ",
  "list.nl": "{items|nl}",
  "list.semi": "{items|semi}",
  "unit.s": "{n} s",
  "unit.min": "{n} min",
  "unit.bytes": "{n} Bytes",
  "unit.kb": "{n} KB",
  dry: "(Trockenlauf) {what}",
  fast_path: "Fast Path: {what}",
  "sfx.colon": ": {text}",
  "sfx.dash": " — {text}",
  "sfx.paren": " ({text})",
  "sfx.list": " ({items})",
  "sfx.by": " von {by}",
  "sfx.on": ", am {at}",
  "sfx.comment": " (Kommentar: {comment})",
  "sfx.input": " · Eingabe: {input}",
  "sfx.cut": " (gekürzt)",
  "sfx.first": ", hier die ersten {size}",
  "sfx.unread": " (nicht mehr gelesen, der Lauf endete)",
  "how.rest": " über die REST-API",
  "how.mcp": " über MCP",
  "how.ui": " in der Web-Oberfläche",
  "how.other": " über {channel}",

  // ---------- Model turns and batches ----------
  turn: "Durchgang {turn}{batch}: {usage} · {stop}{cost}{saved}",
  "turn.batch": " (im Stapel)",
  "turn.fallback": " (sofort statt im Stapel: {why})",
  "turn.fallback_errored": "Stapelanfrage gescheitert",
  "turn.fallback_expired": "Stapel abgelaufen",
  "turn.fallback_canceled": "Stapel abgebrochen",
  "turn.fallback_missing": "ohne Antwort des Stapels",
  "turn.usage": "Eingabe {in} · Ausgabe {out} · Cache gelesen {cache_read} · Cache geschrieben {cache_write}",
  "turn.usage_missing": "Verbrauch unbekannt (keine Angabe der Anbindung)",
  "turn.cost": " · {usd} USD",
  "turn.cost_unknown": " · Kosten unbekannt",
  "turn.saved": " · {usd} USD gespart",
  "batch.waiting": "Durchgang {turn} wartet auf einen Stapel (spätestens bis {until}, dann sofort)",
  "batch.submitted": "Durchgang {turn} im Stapel {batch}, eingereicht {at}{recovered}",
  "batch.recovered": " (beim Anbieter wiedergefunden)",
  "batch.done": "Stapel {batch} fertig: Antwort für Durchgang {turn}",
  "batch.failed": "Stapelanfrage für Durchgang {turn} {why}; der Durchgang läuft einmal sofort",
  "batch.why_expired": "abgelaufen (24 Stunden)",
  "batch.why_canceled": "abgebrochen",
  "batch.why_errored": "gescheitert ({type}{message})",
  "batch.error_word": "Fehler",

  // ---------- Approvals and questions ----------
  "approval.waiting": "Wartet auf Freigabe",
  "approval.approved": "Freigegeben von {by}{note}{input}",
  "approval.denied": "Abgelehnt von {by}{note}{input}",
  "question.asked": "Fragt: {question}{choices}",
  "question.choices": " (Auswahl: {choices|pipe})",
  "question.no_answer": "Keine Antwort bis zur Frist ({at})",
  "question.answer": "Antwort von {by}: {text}",
  "ask.would_ask": "würde fragen: {question}{choices}; bis {until}",
  "ask.no_answer": "Bis zur Frist ({at}) hat niemand geantwortet. Ohne Antwort weitermachen: selbst entscheiden, soweit der Auftrag es erlaubt, oder eskalieren.",
  "ask.answered": "Ein Mensch hat geantwortet: {by}{how}, am {at}. {what} steht im Datenblock.",
  "ask.choice_word": "Seine Wahl",
  "ask.answer_word": "Seine Antwort",
  "tool.denied": "Abgelehnt von {by}{note}: Ein Mensch hat diesen Schritt nicht freigegeben. Nicht noch einmal versuchen.",
  "tool.denied_why": "Abgelehnt von {by}{how}{at}: Ein Mensch hat diesen Schritt nicht freigegeben. Nicht noch einmal versuchen. Seine Begründung steht im Datenblock.",
  "tool.not_for_run": "Das Werkzeug {tool} ist für diesen Lauf nicht freigegeben.",
  "tool.not_for_agent": 'Policy: Tool "{tool}" ist für diesen Agenten nicht erlaubt. Erlaubt: {allowed}',
  "effect.done_elsewhere": "Schon erledigt in Lauf {run}: nicht noch einmal ({tool}).",

  // ---------- Waits ----------
  "wait.check": "Wartet bis spätestens {until}, bis {check}{note}",
  "wait.signal": "Wartet bis spätestens {until} auf das Signal „{key}“{note}",
  "wait.sleep": "Schläft bis {until}{note}",
  "wait.would_sleep": "würde bis {until} schlafen",
  "wait.fired": "Geweckt ({reason}){by}: {why}",
  "wait.extended": "Verlängert bis {until} von {by}",
  "wake.timer": "Der Wecker ist abgelaufen.",
  "wake.condition": "Die Bedingung des Wächters ist eingetreten.",
  "wake.signal": "Ein Signal von außen ist eingetroffen.",
  "wake.deadline": "Die Frist ist abgelaufen, ohne dass die Bedingung eintrat.",
  "wake.check_failing": "Die Prüfung des Wächters scheiterte immer wieder.",
  "wake.woken": "Ein Mensch hat den Lauf geweckt.",
  "wake.message": "Eine Nachricht kam für den Lauf; sie folgt.",
  "wake.result": "Der Stapel ist fertig.",
  "wake.head": "Geweckt ({reason}): {why}",
  "wake.slept": "Geschlafen von {from} bis {to} ({min} min).",
  "wake.by": "Geweckt von: {by}.",
  "wake.watcher": "Wächter: {check}.",
  "wake.key": "Signal: {key}.",
  "wake.checks": "Prüfungen: {count}.",
  "wake.error": "Die Prüfung scheiterte zuletzt; der Fehler steht im Datenblock.",
  "wake.note": "Deine Notiz: {note}",
  "check.run": "Lauf {run} ist beendet",
  "check.sandbox": "der Befehl in der Sandbox gibt eine Zeile aus: {command}",
  "check.mail": "eine neue Mail in der Quelle des Laufs{parts}",
  "check.from": "Absender enthält {values|or}",
  "check.subject": "Betreff enthält {values|or}",
  "check.http": "GET {url}{expect}",
  "check.status": "Status {status}",
  "check.contains": "enthält „{text}“",
  "check.json": "{path}{cond}",
  "check.equals": " = {value}",
  "check.greater": " > {value}",
  "check.less": " < {value}",
  "check.changed": " hat sich geändert",

  // ---------- Escalations, messages, notes ----------
  "escalation.resolved": "Eskalation Nr. {id} aufgelöst von {by}{note}",
  "escalation.suggestion": "{reason} — Vorschlag: {suggestion}",
  "message.schedule": "Termin des Zeitplans {schedule}{unread}: {occurrence}",
  "message.item": "Item zum selben Vorgang von {from}{unread}: {item}",
  "message.text": "Nachricht von {from}{unread}: {text}",
  "notify.approval_mail": "Freigabe-Mail an {to} versendet",
  "notify.question_mail": "Mail mit der Frage an {to} versendet",
  "notify.escalation_mail": "Benachrichtigung versendet (#{id})",
  "notify.retry": "{error} (wird später erneut versucht)",

  // ---------- Sandbox, results, memory mirror ----------
  "artifacts.error": "Ergebnisse nicht eingesammelt: {error}",
  "artifacts.none": "Keine Ergebnisse im Ordner output/",
  "artifacts.files_one": "{count} Ergebnis: {files}{skipped}",
  "artifacts.files_other": "{count} Ergebnisse: {files}{skipped}",
  "artifacts.skipped": "; nicht aufgenommen: {names}",
  "mirror.saved": "Gedächtnis gespeichert: {files}",
  "mirror.version": "{path} v{version}",
  "mirror.deleted": "{path} gelöscht",
  "mirror.conflict": "Konflikt: {path} (Version {current} statt {base})",
  "mirror.refused": "nicht übernommen: {paths}{total}",
  "mirror.total": " ({count} insgesamt)",
  "mirror.failed": "Abgleich gescheitert: {error}",
  "sandbox.would_exec": "würde in der Sandbox ausführen: {command}",
  "exec.exit": "Exit-Code {code} nach {time}.",
  "exec.timeout": "Nach {time} beendet: Frist überschritten. Der Befehl und alles, was er startete, ist beendet.",
  "exec.memory": "Speichergrenze der Sandbox erreicht ({size}): Der Kernel hat den Befehl beendet. Weniger Daten auf einmal verarbeiten.",
  "exec.disk": "Beendet: Der Datenträger der Sandboxen ist fast voll. Große Dateien löschen; bis Platz frei ist, startet kein Befehl.",
  "exec.aborted": "Abgebrochen: Der Lauf wird beendet, der Befehl ist es schon.",
  "exec.quiet": "{head}\n(keine Ausgabe)",
  "sandbox.would_write": "würde schreiben: {path} ({size})",
  "sandbox.would_list": "würde in der Sandbox auflisten: {path}",
  "sandbox.would_read": "würde in der Sandbox lesen: {path}",
  "sandbox.listed_one": "{path}: {count} Einträge{cut}",
  "sandbox.listed_other": "{path}: {count} Einträge{cut}",
  "sandbox.binary": "{path}: Binärdatei, {size}; mit einem Befehl verarbeiten.",
  "sandbox.read": "{path}: {size}{first}",
  "sandbox.written": "Geschrieben: {path} ({size})",
  "sandbox.would_upload": "würde {from} in die Sandbox legen: {to}",
  "sandbox.uploaded": "In die Sandbox gelegt: {to} ({size})",
  "sandbox.would_download": "würde {from} in die Ablage legen: {to}",
  "sandbox.downloaded": "In die Ablage gelegt: {to} ({size})",

  // ---------- Schedules ----------
  "schedule.created": "Zeitplan {id} angelegt: {what}; nächster Termin {next}, endet spätestens {ends}{max}",
  "schedule.cron": "Cron {cron} ({tz}){offset}",
  "schedule.offset": ", {min} min versetzt",
  "schedule.offset_why": ", {min} min versetzt, damit nicht alle Zeitpläne zur vollen oder halben Stunde zugleich starten",
  "schedule.once": "einmal um {at}",
  "schedule.max_runs": " oder nach {count} Terminen",
  "schedule.cancelled": "Zeitplan {id} beendet ({runs} Läufe gestartet, {messages} Termine in den Lauf, der ihn anlegte)",
  "schedule.words":
    "{head}: {rhythm}. Nächster Termin: {next}. {ends} Jeder Termin geht in diesen Lauf, solange er offen ist (schläft er, wacht er auf); sonst startet er einen neuen Lauf dieses Triggers. Die Aufgabe kommt dann als Datenblock. Beenden mit schedule.cancel.",
  "schedule.head_new": "Zeitplan {id} angelegt",
  "schedule.head_again": "Zeitplan {id} besteht schon (in diesem Aufruf angelegt)",
  "schedule.next_none": "keiner mehr",
  "schedule.ends_once": "Nach diesem einen Termin endet er.",
  "schedule.ends": "Er endet spätestens {at} ({by}){left}.",
  "schedule.ends_left_one": " oder nach {count} weiteren Terminen (max_runs)",
  "schedule.ends_left_other": " oder nach {count} weiteren Terminen (max_runs)",
  "schedule.would": "würde {words}",
  "schedule.would_refuse": "würde abgelehnt: der Agent hat schon {count} offene Zeitpläne (policy.max_schedules)",
  "schedule.none": "Keine offenen Zeitpläne (erlaubt sind {max}).",
  "schedule.listed_one": "{count} offene Zeitpläne (erlaubt sind {max}); ihre Aufgaben stehen im Datenblock darunter:",
  "schedule.listed_other": "{count} offene Zeitpläne (erlaubt sind {max}); ihre Aufgaben stehen im Datenblock darunter:",
  "schedule.would_cancel": "würde Zeitplan {id} beenden ({rhythm}).",
  "schedule.was_ended": "Zeitplan {id} war schon beendet ({reason}).",
  "schedule.ended_word": "beendet",
  "schedule.cancel_done": "Zeitplan {id} beendet; er hatte {runs} Läufe gestartet und {messages} Termine in den anlegenden Lauf gegeben.",

  // ---------- Threads ----------
  "thread.started": "Teilauftrag {thread} begonnen{title} ({role}; Werkzeuge: {tools})",
  "thread.role_of": "Rolle von {agent} (Version {version})",
  "thread.role_own": "eigene Rolle",
  "thread.no_tools": "keine",
  "thread.done": "Teilauftrag {thread} fertig {after}: {text}",
  "thread.failed": "Teilauftrag {thread} endete ohne Ergebnis {after}: {error}",
  "thread.after_one": "nach {count} Durchgang",
  "thread.after_other": "nach {count} Durchgängen",
  "thread.result": "Ergebnis von Teilauftrag {thread}:",
  "thread.ended_escalated": "Teilauftrag {thread} endete mit der Eskalation des Laufs: {error}",
  "thread.ended_cancelled": "Teilauftrag {thread} wurde abgebrochen: {error}",
  "thread.ended_failed": "Teilauftrag {thread} endete ohne Ergebnis: {error}",
  "thread.no_reason": "ohne Grund",

  // ---------- Mail and storage ----------
  "mail.recipient_refused": 'Empfänger "{to}" ist laut Policy nicht erlaubt. Erlaubt sind nur: {allowed}',
  "mail.none": "(keine)",
  "mail.would_forward": "würde weiterleiten an {to}{comment}",
  "mail.forwarded": "E-Mail weitergeleitet an {to}{comment}",
  "mail.already_in": 'Mail ist bereits in "{folder}" – kein Verschieben nötig.',
  "mail.would_move": "würde verschieben: {from} → {to}",
  "mail.moved": "E-Mail verschoben: {from} → {to}",
  "mail.would_mark": "würde als gelesen markieren.",
  "mail.marked": "E-Mail als gelesen markiert.",
  "mail.no_attachments": "Die E-Mail hat keine Anhänge.",
  "mail.attachments_one": "{count} Anhang/Anhänge:",
  "mail.attachments_other": "{count} Anhang/Anhänge:",
  "storage.would_save_one": "würde {count} Anhang/Anhänge speichern unter {dir}: {names}",
  "storage.would_save_other": "würde {count} Anhang/Anhänge speichern unter {dir}: {names}",
  "storage.saved_one": "{count} Anhang/Anhänge gespeichert unter {dir}: {names}",
  "storage.saved_other": "{count} Anhang/Anhänge gespeichert unter {dir}: {names}",
  "storage.would_save_file_one": "würde speichern: {path} ({count} Zeichen)",
  "storage.would_save_file_other": "würde speichern: {path} ({count} Zeichen)",
  "storage.file_saved_one": "Datei gespeichert: {path} ({count} Zeichen)",
  "storage.file_saved_other": "Datei gespeichert: {path} ({count} Zeichen)",

  // ---------- Memory ----------
  "memory.listed_one": "{store}{prefix}: {count} Dateien{cut}",
  "memory.listed_other": "{store}{prefix}: {count} Dateien{cut}",
  "memory.prefix": " unter {prefix}",
  "memory.read": "{path} · Version {version} · {size} · geschrieben von {by}{redacted}{first}",
  "memory.redacted": " · geschwärzt",
  "memory.binary": "{head}\nBinärdatei; lesen lässt sie sich nur in der Sandbox.",
  "memory.by_run": "Lauf {run} (Agent {agent})",
  "memory.by_person": "{who} über {door}{revert}",
  "memory.revert": ", zurück auf Version {version}",
  "door.ui": "die Oberfläche",
  "door.mcp": "MCP",
  "door.assistant": "den Assistenten",
  "door.rest": "REST",
  "memory.would_delete": "würde {path} löschen (Version {version})",
  "memory.deleted": "Gelöscht: {path} (als Version {version})",
  "memory.would_write": "würde {path} schreiben ({size}{base})",
  "memory.on_version": ", auf Version {version}",
  "memory.new": ", neu",
  "memory.written": "Geschrieben: {path}, jetzt Version {version} ({size})",
  "memory.unchanged": "Unverändert: {path} hat diesen Inhalt schon (Version {version})",

  // ---------- Notion and MCP servers ----------
  "notion.page": "Notion-Seite {id} ({link})",
  "notion.query_one": "{count} Seite(n) aus „{title}“ (Quelle {source}){more}",
  "notion.query_other": "{count} Seite(n) aus „{title}“ (Quelle {source}){more}",
  "notion.more": "\n(weitere Seiten passen; höchstens {limit} gezeigt)",
  "notion.would_set": "würde auf der Seite {page} setzen: {list}",
  "notion.set": "Gesetzt auf der Seite {page}: {list}",
  "notion.would_append_one": "würde {count} Zeichen Markdown an die Seite {page} anhängen.",
  "notion.would_append_other": "würde {count} Zeichen Markdown an die Seite {page} anhängen.",
  "notion.appended_one": "{count} Zeichen Markdown an die Seite {page} angehängt.",
  "notion.appended_other": "{count} Zeichen Markdown an die Seite {page} angehängt.",
  "notion.would_comment": "würde die Seite {page} kommentieren: {text}",
  "notion.commented": "Kommentar auf der Seite {page}: {text}",
  "notion.would_create": "würde in „{title}“ (Quelle {source}) eine Seite anlegen: {values}",
  "notion.created": "Seite angelegt in „{title}“ (Quelle {source}): {id} ({link}){where}",
  "notion.elsewhere": " (nicht in der erwarteten Datenquelle)",
  "mcp.answer": "MCP-Server {server}, Werkzeug {tool}: Antwort.",
  "mcp.would_call": "würde {tool} auf dem MCP-Server {server} aufrufen (Klasse {class}) mit {args}.",

  // ---------- Who acted (since 0.11.9): the server's words for a token (src/api/access.ts actorText) ----------
  "actor.start": "Start-Token",
  "actor.admin": "Admin-Token",
  "actor.client": "Token „{name}“",
  "actor.client_full": "Token „{name}“ (volle Rechte)",

  // ---------- How a run ended (since 0.11.9): the detail of a run that was cancelled, skipped or given up ----------
  "end.cancelled": "Abgebrochen von {by}{reason}",
  "end.agent_gone": 'Den Agenten "{agent}" gibt es nicht mehr',
  "end.trigger_gone": 'Den Trigger "{trigger}" von "{agent}" gibt es nicht mehr',
  "end.trigger_off": 'Der Trigger "{trigger}" läuft nicht',
  "end.item_missing": "Das Item fehlt in der Inbox",
  "end.not_matched": "der Trigger nimmt das Item nicht mehr",
  "end.processed": "bereits verarbeitet",
  "end.gone_no_resume": "Den Agenten oder Trigger von {agent} gibt es nicht mehr; der Lauf lässt sich nicht fortsetzen",
  "end.item_missing_no_resume": "Das Item fehlt in der Inbox; der Lauf lässt sich nicht fortsetzen",
  "end.gave_up": "Nach {max} Fortsetzungen aufgegeben: der Lauf bricht immer wieder ab.",
  "end.internal_error": "Interner Fehler: {error}",
};

const EN: Record<string, string> = {
  // ---------- Parts ----------
  "sep.comma": ", ",
  "sep.semi": "; ",
  "sep.nl": "\n",
  "sep.or": " or ",
  "sep.pipe": " | ",
  "list.nl": "{items|nl}",
  "list.semi": "{items|semi}",
  "unit.s": "{n} s",
  "unit.min": "{n} min",
  "unit.bytes": "{n} bytes",
  "unit.kb": "{n} KB",
  dry: "(dry run) {what}",
  fast_path: "Fast path: {what}",
  "sfx.colon": ": {text}",
  "sfx.dash": " — {text}",
  "sfx.paren": " ({text})",
  "sfx.list": " ({items})",
  "sfx.by": " by {by}",
  "sfx.on": ", on {at}",
  "sfx.comment": " (comment: {comment})",
  "sfx.input": " · Input: {input}",
  "sfx.cut": " (cut short)",
  "sfx.first": ", here the first {size}",
  "sfx.unread": " (no longer read, the run ended)",
  "how.rest": " through the REST API",
  "how.mcp": " through MCP",
  "how.ui": " in the web UI",
  "how.other": " through {channel}",

  // ---------- Model turns and batches ----------
  turn: "Turn {turn}{batch}: {usage} · {stop}{cost}{saved}",
  "turn.batch": " (in a batch)",
  "turn.fallback": " (at once instead of in a batch: {why})",
  "turn.fallback_errored": "the batch request failed",
  "turn.fallback_expired": "the batch expired",
  "turn.fallback_canceled": "the batch was canceled",
  "turn.fallback_missing": "no answer from the batch",
  "turn.usage": "Input {in} · Output {out} · Cache read {cache_read} · Cache written {cache_write}",
  "turn.usage_missing": "Usage unknown (the connection gave none)",
  "turn.cost": " · {usd} USD",
  "turn.cost_unknown": " · Cost unknown",
  "turn.saved": " · {usd} USD saved",
  "batch.waiting": "Turn {turn} waits for a batch (until {until} at the latest, then at once)",
  "batch.submitted": "Turn {turn} in batch {batch}, submitted {at}{recovered}",
  "batch.recovered": " (found again at the provider)",
  "batch.done": "Batch {batch} done: the answer for turn {turn}",
  "batch.failed": "Batch request for turn {turn} {why}; the turn runs once at once",
  "batch.why_expired": "expired (24 hours)",
  "batch.why_canceled": "canceled",
  "batch.why_errored": "failed ({type}{message})",
  "batch.error_word": "error",

  // ---------- Approvals and questions ----------
  "approval.waiting": "Waiting for approval",
  "approval.approved": "Approved by {by}{note}{input}",
  "approval.denied": "Denied by {by}{note}{input}",
  "question.asked": "Asks: {question}{choices}",
  "question.choices": " (choices: {choices|pipe})",
  "question.no_answer": "No answer by the deadline ({at})",
  "question.answer": "Answer from {by}: {text}",
  "ask.would_ask": "would ask: {question}{choices}; until {until}",
  "ask.no_answer": "Nobody answered by the deadline ({at}). Go on without an answer: decide yourself as far as the task allows, or escalate.",
  "ask.answered": "A human answered: {by}{how}, on {at}. {what} stands in the data block.",
  "ask.choice_word": "Their choice",
  "ask.answer_word": "Their answer",
  "tool.denied": "Denied by {by}{note}: a human did not approve this step. Do not try again.",
  "tool.denied_why": "Denied by {by}{how}{at}: a human did not approve this step. Do not try again. Their reason stands in the data block.",
  "tool.not_for_run": "The tool {tool} is not allowed for this run.",
  "tool.not_for_agent": 'Policy: the tool "{tool}" is not allowed for this agent. Allowed: {allowed}',
  "effect.done_elsewhere": "Done already in run {run}: not again ({tool}).",

  // ---------- Waits ----------
  "wait.check": "Waits until {until} at the latest, until {check}{note}",
  "wait.signal": "Waits until {until} at the latest for the signal “{key}”{note}",
  "wait.sleep": "Sleeps until {until}{note}",
  "wait.would_sleep": "would sleep until {until}",
  "wait.fired": "Woken ({reason}){by}: {why}",
  "wait.extended": "Extended until {until} by {by}",
  "wake.timer": "The timer ran out.",
  "wake.condition": "The watcher's condition holds.",
  "wake.signal": "A signal came from outside.",
  "wake.deadline": "The deadline passed without the condition holding.",
  "wake.check_failing": "The watcher's check kept failing.",
  "wake.woken": "A human woke the run.",
  "wake.message": "A message came for the run; it follows.",
  "wake.result": "The batch is done.",
  "wake.head": "Woken ({reason}): {why}",
  "wake.slept": "Slept from {from} to {to} ({min} min).",
  "wake.by": "Woken by: {by}.",
  "wake.watcher": "Watcher: {check}.",
  "wake.key": "Signal: {key}.",
  "wake.checks": "Checks: {count}.",
  "wake.error": "The check failed last; the error stands in the data block.",
  "wake.note": "Your note: {note}",
  "check.run": "run {run} has ended",
  "check.sandbox": "the command in the sandbox prints a line: {command}",
  "check.mail": "a new mail in the run's source{parts}",
  "check.from": "sender contains {values|or}",
  "check.subject": "subject contains {values|or}",
  "check.http": "GET {url}{expect}",
  "check.status": "status {status}",
  "check.contains": "contains “{text}”",
  "check.json": "{path}{cond}",
  "check.equals": " = {value}",
  "check.greater": " > {value}",
  "check.less": " < {value}",
  "check.changed": " has changed",

  // ---------- Escalations, messages, notes ----------
  "escalation.resolved": "Escalation No. {id} resolved by {by}{note}",
  "escalation.suggestion": "{reason} — suggestion: {suggestion}",
  "message.schedule": "Occurrence of schedule {schedule}{unread}: {occurrence}",
  "message.item": "Item on the same matter from {from}{unread}: {item}",
  "message.text": "Message from {from}{unread}: {text}",
  "notify.approval_mail": "Approval mail sent to {to}",
  "notify.question_mail": "Mail with the question sent to {to}",
  "notify.escalation_mail": "Notification sent (#{id})",
  "notify.retry": "{error} (will be tried again later)",

  // ---------- Sandbox, results, memory mirror ----------
  "artifacts.error": "Results not collected: {error}",
  "artifacts.none": "No results in the folder output/",
  "artifacts.files_one": "{count} result: {files}{skipped}",
  "artifacts.files_other": "{count} results: {files}{skipped}",
  "artifacts.skipped": "; not taken: {names}",
  "mirror.saved": "Memory saved: {files}",
  "mirror.version": "{path} v{version}",
  "mirror.deleted": "{path} deleted",
  "mirror.conflict": "Conflict: {path} (version {current} instead of {base})",
  "mirror.refused": "not taken over: {paths}{total}",
  "mirror.total": " ({count} in all)",
  "mirror.failed": "Sync failed: {error}",
  "sandbox.would_exec": "would run in the sandbox: {command}",
  "exec.exit": "Exit code {code} after {time}.",
  "exec.timeout": "Ended after {time}: past the deadline. The command and everything it started have ended.",
  "exec.memory": "The sandbox's memory limit was reached ({size}): the kernel ended the command. Process less data at once.",
  "exec.disk": "Ended: the sandboxes' disk is almost full. Delete large files; no command starts until there is room.",
  "exec.aborted": "Aborted: the run is ending, the command has ended already.",
  "exec.quiet": "{head}\n(no output)",
  "sandbox.would_write": "would write: {path} ({size})",
  "sandbox.would_list": "would list in the sandbox: {path}",
  "sandbox.would_read": "would read in the sandbox: {path}",
  "sandbox.listed_one": "{path}: {count} entry{cut}",
  "sandbox.listed_other": "{path}: {count} entries{cut}",
  "sandbox.binary": "{path}: a binary file, {size}; process it with a command.",
  "sandbox.read": "{path}: {size}{first}",
  "sandbox.written": "Written: {path} ({size})",
  "sandbox.would_upload": "would put {from} into the sandbox: {to}",
  "sandbox.uploaded": "Put into the sandbox: {to} ({size})",
  "sandbox.would_download": "would put {from} into the storage: {to}",
  "sandbox.downloaded": "Put into the storage: {to} ({size})",

  // ---------- Schedules ----------
  "schedule.created": "Schedule {id} created: {what}; next occurrence {next}, ends at the latest {ends}{max}",
  "schedule.cron": "Cron {cron} ({tz}){offset}",
  "schedule.offset": ", offset by {min} min",
  "schedule.offset_why": ", offset by {min} min, so that not all schedules start on the full or half hour together",
  "schedule.once": "once at {at}",
  "schedule.max_runs": " or after {count} occurrences",
  "schedule.cancelled": "Schedule {id} ended ({runs} runs started, {messages} occurrences into the run that created it)",
  "schedule.words":
    "{head}: {rhythm}. Next occurrence: {next}. {ends} Every occurrence goes into this run while it is open (asleep, it wakes); otherwise it starts a new run of this trigger. The task then comes as a data block. End it with schedule.cancel.",
  "schedule.head_new": "Schedule {id} created",
  "schedule.head_again": "Schedule {id} exists already (created in this call)",
  "schedule.next_none": "none any more",
  "schedule.ends_once": "It ends after this one occurrence.",
  "schedule.ends": "It ends at the latest {at} ({by}){left}.",
  "schedule.ends_left_one": " or after {count} more occurrence (max_runs)",
  "schedule.ends_left_other": " or after {count} more occurrences (max_runs)",
  "schedule.would": "would be: {words}",
  "schedule.would_refuse": "would be refused: the agent has {count} open schedules already (policy.max_schedules)",
  "schedule.none": "No open schedules ({max} allowed).",
  "schedule.listed_one": "{count} open schedule ({max} allowed); its task stands in the data block below:",
  "schedule.listed_other": "{count} open schedules ({max} allowed); their tasks stand in the data block below:",
  "schedule.would_cancel": "would end schedule {id} ({rhythm}).",
  "schedule.was_ended": "Schedule {id} had ended already ({reason}).",
  "schedule.ended_word": "ended",
  "schedule.cancel_done": "Schedule {id} ended; it had started {runs} runs and given {messages} occurrences to the run that created it.",

  // ---------- Threads ----------
  "thread.started": "Thread {thread} started{title} ({role}; tools: {tools})",
  "thread.role_of": "role of {agent} (version {version})",
  "thread.role_own": "own role",
  "thread.no_tools": "none",
  "thread.done": "Thread {thread} done {after}: {text}",
  "thread.failed": "Thread {thread} ended without a result {after}: {error}",
  "thread.after_one": "after {count} turn",
  "thread.after_other": "after {count} turns",
  "thread.result": "Result of thread {thread}:",
  "thread.ended_escalated": "Thread {thread} ended with the run's escalation: {error}",
  "thread.ended_cancelled": "Thread {thread} was cancelled: {error}",
  "thread.ended_failed": "Thread {thread} ended without a result: {error}",
  "thread.no_reason": "no reason given",

  // ---------- Mail and storage ----------
  "mail.recipient_refused": 'The policy does not allow the recipient "{to}". Allowed are only: {allowed}',
  "mail.none": "(none)",
  "mail.would_forward": "would forward to {to}{comment}",
  "mail.forwarded": "Mail forwarded to {to}{comment}",
  "mail.already_in": 'The mail is in "{folder}" already – no move needed.',
  "mail.would_move": "would move: {from} → {to}",
  "mail.moved": "Mail moved: {from} → {to}",
  "mail.would_mark": "would mark as read.",
  "mail.marked": "Mail marked as read.",
  "mail.no_attachments": "The mail has no attachments.",
  "mail.attachments_one": "{count} attachment:",
  "mail.attachments_other": "{count} attachments:",
  "storage.would_save_one": "would save {count} attachment under {dir}: {names}",
  "storage.would_save_other": "would save {count} attachments under {dir}: {names}",
  "storage.saved_one": "{count} attachment saved under {dir}: {names}",
  "storage.saved_other": "{count} attachments saved under {dir}: {names}",
  "storage.would_save_file_one": "would save: {path} ({count} character)",
  "storage.would_save_file_other": "would save: {path} ({count} characters)",
  "storage.file_saved_one": "File saved: {path} ({count} character)",
  "storage.file_saved_other": "File saved: {path} ({count} characters)",

  // ---------- Memory ----------
  "memory.listed_one": "{store}{prefix}: {count} file{cut}",
  "memory.listed_other": "{store}{prefix}: {count} files{cut}",
  "memory.prefix": " under {prefix}",
  "memory.read": "{path} · version {version} · {size} · written by {by}{redacted}{first}",
  "memory.redacted": " · redacted",
  "memory.binary": "{head}\nA binary file; it can only be read in the sandbox.",
  "memory.by_run": "run {run} (agent {agent})",
  "memory.by_person": "{who} through {door}{revert}",
  "memory.revert": ", back to version {version}",
  "door.ui": "the web UI",
  "door.mcp": "MCP",
  "door.assistant": "the assistant",
  "door.rest": "REST",
  "memory.would_delete": "would delete {path} (version {version})",
  "memory.deleted": "Deleted: {path} (as version {version})",
  "memory.would_write": "would write {path} ({size}{base})",
  "memory.on_version": ", on version {version}",
  "memory.new": ", new",
  "memory.written": "Written: {path}, now version {version} ({size})",
  "memory.unchanged": "Unchanged: {path} has this content already (version {version})",

  // ---------- Notion and MCP servers ----------
  "notion.page": "Notion page {id} ({link})",
  "notion.query_one": "{count} page from “{title}” (source {source}){more}",
  "notion.query_other": "{count} pages from “{title}” (source {source}){more}",
  "notion.more": "\n(more pages match; at most {limit} shown)",
  "notion.would_set": "would set on the page {page}: {list}",
  "notion.set": "Set on the page {page}: {list}",
  "notion.would_append_one": "would append {count} character of Markdown to the page {page}.",
  "notion.would_append_other": "would append {count} characters of Markdown to the page {page}.",
  "notion.appended_one": "{count} character of Markdown appended to the page {page}.",
  "notion.appended_other": "{count} characters of Markdown appended to the page {page}.",
  "notion.would_comment": "would comment on the page {page}: {text}",
  "notion.commented": "Comment on the page {page}: {text}",
  "notion.would_create": "would create a page in “{title}” (source {source}): {values}",
  "notion.created": "Page created in “{title}” (source {source}): {id} ({link}){where}",
  "notion.elsewhere": " (not in the expected data source)",
  "mcp.answer": "MCP server {server}, tool {tool}: answer.",
  "mcp.would_call": "would call {tool} on the MCP server {server} (class {class}) with {args}.",

  // ---------- Who acted (since 0.11.9) ----------
  "actor.start": "start token",
  "actor.admin": "admin token",
  "actor.client": "token “{name}”",
  "actor.client_full": "token “{name}” (full rights)",

  // ---------- How a run ended (since 0.11.9) ----------
  "end.cancelled": "Cancelled by {by}{reason}",
  "end.agent_gone": 'The agent "{agent}" no longer exists',
  "end.trigger_gone": 'The trigger "{trigger}" of "{agent}" no longer exists',
  "end.trigger_off": 'The trigger "{trigger}" is not running',
  "end.item_missing": "The item is missing from the inbox",
  "end.not_matched": "the trigger no longer takes the item",
  "end.processed": "already handled",
  "end.gone_no_resume": "The agent or trigger of {agent} no longer exists; the run cannot go on",
  "end.item_missing_no_resume": "The item is missing from the inbox; the run cannot go on",
  "end.gave_up": "Given up after {max} resumptions: the run keeps breaking off.",
  "end.internal_error": "Internal error: {error}",
};

/** The texts of the rows per language; both hold the same codes with the same placeholders (row-lines.test.ts) */
export const ROW_TEXTS: Readonly<Record<RowLocale, Readonly<Record<string, string>>>> = { de: DE, en: EN };

/** The deepest a line may nest: lines are made by Ergando, never this deep */
const MAX_DEPTH = 8;

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** Whether a value is a line: a code, and parameters if any */
export function isRowLine(x: unknown): x is RowLine {
  return isRecord(x) && typeof x.code === "string" && (x.params === undefined || isRecord(x.params));
}

function isRowNumber(x: unknown): x is RowNumber {
  return isRecord(x) && typeof x.num === "number" && typeof x.digits === "number" && x.code === undefined;
}

/** The template of a code, its `_one` or `_other` form with a numeric count where it has them */
function template(texts: Readonly<Record<string, string>>, line: RowLine): string | undefined {
  const count = line.params?.["count"];
  if (typeof count === "number") {
    const form = texts[`${line.code}${count === 1 ? "_one" : "_other"}`];
    if (form !== undefined) return form;
  }
  return Object.prototype.hasOwnProperty.call(texts, line.code) ? texts[line.code] : undefined;
}

/** A parameter in words, or null when a line in it cannot be said */
function param(locale: RowLocale, value: unknown, sep: string, depth: number): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const v of value) {
      const said = param(locale, v, ", ", depth + 1);
      if (said === null) return null;
      parts.push(said);
    }
    return parts.join(sep);
  }
  if (isRowNumber(value)) {
    if (!Number.isFinite(value.num)) return null;
    const text = value.num.toFixed(Math.max(0, Math.min(6, Math.trunc(value.digits))));
    return locale === "de" ? text.replace(".", ",") : text;
  }
  if (isRowLine(value)) return say(locale, value, depth + 1);
  return null;
}

function say(locale: RowLocale, line: RowLine, depth: number): string | null {
  if (depth > MAX_DEPTH) return null;
  const texts = ROW_TEXTS[locale];
  const text = template(texts, line);
  if (text === undefined) return null;
  let failed = false;
  const out = text.replace(/\{(\w+)(?:\|(\w+))?\}/g, (_match, name: string, sepName: string | undefined) => {
    const value = line.params?.[name];
    const sep = sepName === undefined ? ", " : texts[`sep.${sepName}`];
    const said = value === undefined || sep === undefined ? null : param(locale, value, sep, depth);
    if (said === null) failed = true;
    return said ?? "";
  });
  return failed ? null : out;
}

/** A line in words of a language; null for a code or parameter this module cannot say (the row keeps its detail) */
export function sayRowLine(locale: string, line: unknown): string | null {
  return isRowLine(line) ? say(rowLocale(locale), line, 0) : null;
}

/**
 * A row's detail in the wanted language: its line said, and what the detail has after the line's words (a data
 * block, a command's output) as it is. A detail that does not begin with its line's words in either language stays
 * as it is.
 */
export function localDetail(locale: string, row: { detail: string; line?: unknown }): string {
  const detail = typeof row.detail === "string" ? row.detail : "";
  if (!isRowLine(row.line)) return detail;
  const wanted = rowLocale(locale);
  const said = say(wanted, row.line, 0);
  if (said === null) return detail;
  for (const lang of [wanted, ...ROW_LOCALES.filter((l) => l !== wanted)]) {
    const head = lang === wanted ? said : say(lang, row.line, 0);
    if (head !== null && detail.startsWith(head)) return said + detail.slice(head.length);
  }
  return detail;
}

/** Rows with their details in the wanted language; their lines stay beside them */
export function localRows<T extends { detail: string; line?: unknown }>(locale: string, rows: readonly T[]): T[] {
  return rows.map((row) => (isRowLine(row.line) ? { ...row, detail: localDetail(locale, row) } : row));
}

/** A run with its end's detail in the wanted language (since 0.11.9); its detail_line stays beside it */
export function localRun<T extends { detail: string; detail_line?: unknown }>(locale: string, run: T): T {
  return isRowLine(run.detail_line) ? { ...run, detail: localDetail(locale, { detail: run.detail, line: run.detail_line }) } : run;
}

/** A line made of a code and its parameters, absent parameters left out */
export function rowLine(code: string, params?: Record<string, RowParam | undefined>): RowLine {
  if (!params) return { code };
  const kept: Record<string, RowParam> = {};
  for (const [k, v] of Object.entries(params)) if (v !== undefined) kept[k] = v;
  return { code, params: kept };
}

/** A line for an optional part: the part's line, or an empty word when it is absent */
export function maybe(on: unknown, code: string, params?: Record<string, RowParam | undefined>): RowLine | "" {
  return on ? rowLine(code, params) : "";
}

/** A client token as the server's German words name it, with full rights or without (src/api/access.ts actorText) */
const ACTOR_CLIENT_FULL = /^Token „(.+)“ \(volle Rechte\)$/s;
const ACTOR_CLIENT = /^Token „(.+)“$/s;

/**
 * Who acted, as a parameter of a line (since 0.11.9): the server's German words for the start token, the admin token
 * or a client token (actorText, kept so in the log and the export) as a line that says them in the reader's language;
 * any other words (a mail address, a name) as they are. Its German is the words given, letter for letter.
 */
export function actorLine(by: string): RowParam {
  if (by === "Start-Token") return { code: "actor.start" };
  if (by === "Admin-Token") return { code: "actor.admin" };
  const full = ACTOR_CLIENT_FULL.exec(by);
  if (full) return { code: "actor.client_full", params: { name: full[1]! } };
  const client = ACTOR_CLIENT.exec(by);
  return client ? { code: "actor.client", params: { name: client[1]! } } : by;
}

/**
 * The line of a run's end among those given whose German words are the detail exactly (since 0.11.9): a caller
 * names the lines its words may be, and gets the one that fits, or none (the detail then stays German everywhere)
 */
export function endLineOf(detail: string, candidates: readonly RowLine[]): RowLine | undefined {
  return candidates.find((line) => say("de", line, 0) === detail);
}
