// Redacting memory versions, and the process graph. A redaction takes every passage of 16 characters or more that
// a run's free text shares with the redacted content, and the strings named in `also`, from the run logs, their
// rows and detail, the webhook deliveries of those runs and the assistant's conversations, while what a resumed
// run reads back keeps the exact rules only; a read whose result is not in its run's log yet is waited for and its
// run scrubbed again, and a read noted after the commit gives the marker (no timed sweep: the tests hold reads
// with barriers); with the master key a redaction cut short is finished by the next daemon; the readers are read a
// page at a time. system.graph draws a memory edge as the store's access list leaves it. Setting access and
// retention and redacting take administering: full rights too, never a call capped at standard rights.

import { strict as assert } from "node:assert";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import { seedRun } from "../testing/runs.js";
import { Runner } from "../engine/runner.js";
import { jobFromAgent } from "../engine/jobs.js";
import type { ModelCallOptions, ModelTurn } from "../model/types.js";
import type { FakeMailAdapter } from "../tools/mail-fake.js";
import { DEMO } from "../scripts/seed-demo-mailbox.js";
import type { Runtime } from "../engine/runtime.js";
import type { MailMessage } from "./types.js";
import type { StoredEvent } from "./run-log.js";
import { OPERATIONS } from "../api/operations.js";
import type { OpContext } from "../api/catalog.js";
import { AssistantService } from "../assistant/service.js";
import { AssistantStore } from "../assistant/store.js";
import { SecretBox } from "./secret-box.js";
import { MemoryRedactions } from "./memory-redactions.js";
import { scrubberOf, scrubEvent, type RedactTarget } from "./memory-redact.js";
import { sha256 } from "./memory.js";
import type { MongoStateStore } from "./store-mongo.js";

type Method = "GET" | "POST" | "PUT" | "DELETE";
type Json = Record<string, unknown>;
const call = (app: FastifyInstance, method: Method, url: string, payload?: unknown, token = TOKEN) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "en" }, ...(payload !== undefined ? { payload: payload as Json } : {}) });
const json = (body: string) => JSON.parse(body) as Json;
const dbOf = (rt: Runtime) => (rt.store as MongoStateStore).connection().db;
const toolTurn = (calls: Array<[string, string, Json]>): ModelTurn => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: calls.map(([id, name, args]) => ({ id, name, args })),
  content: calls.map(([id, name, args]) => ({ type: "tool_use", id, name: name.replace(/\./g, "__"), input: args })),
  usage: { in: 10, out: 5 },
});
const endTurn = (text: string): ModelTurn => ({ stopReason: "end_turn", text, toolCalls: [], content: [{ type: "text", text }], usage: { in: 10, out: 5 } });
function demoMail(id: string): MailMessage {
  const m = DEMO.find((d) => d.id === id);
  if (!m) throw new Error(`Demo-Mail ${id} fehlt`);
  return structuredClone(m);
}
/** Lines the server writes to the log while `fn` runs */
async function logged(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

// The case these tests follow: a run reads v2 of regeln.md and quotes its second rule
const V1 = "# Regeln\n\nRegel 1: Antworte knapp und auf Deutsch.\n";
const LINE2 = "Regel 2: Interner Testhinweis ABN-4711-GEHEIM, nur für die Abnahme.";
const V2 = `${V1}${LINE2}\n`;
const SECRET = "ABN-4711-GEHEIM";
const MARKER = '[geschwärzt] Grund: Regel "2" · von Start-Token über REST · am 2026-12-16 10:00 UTC';
const target = (over: Partial<RedactTarget> = {}): RedactTarget => ({ store: "s", path: "regeln.md", version: 2, sha256: "x", text: V2, marker: MARKER, ...over });
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// ---------- The passages ----------

test("Schwärzen: jede Passage ab 16 Zeichen geht, roh, JSON-escaped und in NFC; kürzere bleiben, außer sie stehen in also; ein zweites Mal ändert nichts", () => {
  const s = scrubberOf(target());
  // A quoted line, not the whole file
  const quoted = `Die Regeln lauten:\n- ${LINE2}\nDanke.`;
  const out = s.free(quoted);
  assert.ok(!out.includes(SECRET), out);
  assert.ok(out.startsWith(`Die Regeln lauten:\n- ${MARKER}`), out);
  assert.ok(out.endsWith("Danke."), out);
  // Fifteen characters in a row are no passage; named in also they go
  assert.equal(s.free(`Code:${SECRET}`), `Code:${SECRET}`);
  assert.equal(scrubberOf(target({ also: [SECRET] })).free(`Code:${SECRET}`), `Code:${MARKER}`);
  // JSON-escaped in a text that is no JSON (cut): the marker JSON-escaped too, so the text stays well-formed
  const cut = JSON.stringify({ path: "regeln.md", content: V2 }).slice(0, -12);
  const scrubbedCut = s.free(cut);
  assert.ok(!scrubbedCut.includes(SECRET), scrubbedCut);
  assert.ok(scrubbedCut.includes(JSON.stringify(MARKER).slice(1, -1)), scrubbedCut);
  // The content in NFD, the quote in NFC
  assert.ok(!scrubberOf(target({ text: V2.normalize("NFD") })).free(`Zitat: ${LINE2}`).includes(SECRET));
  // The marker may quote the content (its reason): it is never looked into, so a second pass changes nothing
  const quoting = scrubberOf(target({ marker: `[geschwärzt] Grund: ${LINE2} · von Start-Token über REST · am 2026-12-16 10:00 UTC` }));
  const once = quoting.free(quoted);
  assert.notEqual(once, quoted);
  assert.equal(quoting.free(once), once);
  assert.equal(s.free(out), out);
  // A passage that begins inside a character made of two code units takes the whole character
  const emoji = scrubberOf(target({ text: "Kennwort: 😀😀 abcdefghijklmnop" }));
  const e = emoji.free("x🈀 abcdefghijklmnop y");
  assert.equal(e, `x${MARKER} y`);
  assert.ok(!lone.test(e));
});

test("Schwärzen: was ein fortgesetzter Lauf so zurückliest, behält seine Passagen; freier Text verliert sie; signierte Gedanken bleiben", () => {
  const s = scrubberOf(target({ also: ["K-4711-X"] }));
  const ev = (type: string, data: unknown) => ({ run_id: "r", seq: 1, thread_id: "main", epoch: 1, type, ts: "2026-12-16T10:00:00.000Z", data }) as StoredEvent;
  const said = `Zitat: ${LINE2} Kurzcode K-4711-X`;
  // Structural: the snapshot (request frame), the input, approvals, questions, the start of a thread stay as they are
  for (const [type, data] of [
    ["run.snapshot", { request: { system: said } }],
    ["run.input", { text: said }],
    ["approval.requested", { name: "notify.log", args: { message: said } }],
    ["question.asked", { question: said }],
    ["thread.started", { request: { task: said } }],
  ] as const) {
    assert.equal(scrubEvent(ev(type, data), s), undefined, type);
  }
  // Free text: model answers with their tool calls, tool calls and results, results of runs and threads, a batch's answer
  const response = scrubEvent(
    ev("model.response", {
      turn: 1,
      content: [
        { type: "thinking", thinking: said, signature: "sig" },
        { type: "text", text: said },
        { type: "tool_use", id: "tu_1", name: "notify__log", input: { message: said } },
      ],
      tool_calls: [{ id: "tu_1", name: "notify.log", args: { message: said } }],
    }),
    s,
  ) as { content: Array<Record<string, unknown>>; tool_calls: Array<{ args: Json }> };
  assert.ok(response);
  assert.deepEqual(response.content[0], { type: "thinking", thinking: said, signature: "sig" }, "signed thinking goes back to the model as it was");
  assert.equal(response.content[1]!["text"], `Zitat: ${MARKER} Kurzcode ${MARKER}`);
  assert.equal((response.content[2]!["input"] as Json)["message"], `Zitat: ${MARKER} Kurzcode ${MARKER}`);
  assert.equal(response.tool_calls[0]!.args["message"], `Zitat: ${MARKER} Kurzcode ${MARKER}`);
  for (const [type, data] of [
    ["tool.call", { id: "tu_1", name: "notify.log", args: { message: said } }],
    ["tool.result", { id: "tu_1", name: "notify.log", ok: true, content: JSON.stringify({ summary: said }) }],
    ["run.result", { text: said }],
    ["thread.ended", { thread_id: "t1", text: said }],
    ["run.message", { text: said }],
    ["model.batch_result", { custom_id: "c", batch_id: "b", turn: 1, type: "succeeded", message: { content: [{ type: "text", text: said }] } }],
  ] as const) {
    const next = scrubEvent(ev(type, data), s);
    assert.ok(next, type);
    assert.ok(!JSON.stringify(next).includes(SECRET) && !JSON.stringify(next).includes("K-4711-X"), `${type}: ${JSON.stringify(next)}`);
  }
});

test("Schwärzen: die Passagen in linearer Zeit, auch bei großem Inhalt und langem Text", () => {
  // Words of two alphabets: the text shares nothing with the content but the passages put into it
  let seed = 7;
  const rnd = (): number => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const word = (letters: string): string => Array.from({ length: 3 + Math.floor(rnd() * 8) }, () => letters[Math.floor(rnd() * letters.length)]).join("");
  const content = Array.from({ length: 30_000 }, () => word("abcdefghij")).join(" ").slice(0, 250_000);
  const passages = Array.from({ length: 20 }, (_, i) => content.slice(i * 10_000, i * 10_000 + 40));
  const parts: string[] = [];
  for (let i = 0; i < 20; i++) parts.push(Array.from({ length: 20_000 }, () => word("KLMNOPQRST")).join(" "), passages[i]!);
  const text = parts.join(" ");
  const started = performance.now();
  const s = scrubberOf(target({ text: content }));
  const out = s.free(text);
  const took = performance.now() - started;
  for (const p of passages) assert.ok(!out.includes(p));
  assert.equal(out.split(MARKER).length - 1, 20);
  assert.ok(took < 4000, `${Math.round(took)} ms for ${text.length} characters against ${content.length}`);
});

// ---------- A run that quotes the version, through the runner ----------

const AGENT = (name: string, store: string, access: "read" | "write") => ({
  name,
  description: `Agent ${name}`,
  tools: ["memory.read", "memory.write", "notify.log"],
  memory: [{ store, access }],
  triggers: [{ id: "eingang", source: "demo-postfach", match: {}, task: "Arbeite mit den Regeln." }],
});

async function runAgent(rt: Runtime, doc: ReturnType<typeof AGENT>, mailId: string, answers: Array<ModelTurn | (() => Promise<ModelTurn>)>): Promise<string> {
  let n = 0;
  const runner = new Runner(
    {
      mail: rt.mail,
      store: rt.store,
      ablageRoot: rt.ablageRoot,
      model: "m",
      log: () => {},
      memory: rt.memory!,
      callModel: async () => {
        const a = answers[n++];
        return typeof a === "function" ? a() : (a ?? endTurn("Ende."));
      },
    },
    rt.registry,
  );
  const msg = demoMail(mailId);
  await (rt.mail as FakeMailAdapter).seed(msg);
  return (await runner.processMail(jobFromAgent(doc), msg)).runId!;
}

const holding = async (rt: Runtime, run: string, text: string) =>
  (await rt.store.eventsByRun(run)).filter((e) => JSON.stringify(e.data).includes(text)).map((e) => `${e.seq}:${e.type}`);

test("Schwärzen: eine zitierte Zeile der geschwärzten Version geht aus model.response, Ergebnis, Detail, Zeilen und Export; also nimmt kurze Zeichenfolgen mit, auch nachträglich", () =>
  withServer(async (rt, app) => {
    const store = "abnahme-gemeinsam";
    assert.equal((await call(app, "PUT", `/api/memory/stores/${store}`, { description: "Gemeinsame Regeln" })).statusCode, 200);
    assert.equal((await call(app, "PUT", `/api/memory/file/${store}`, { path: "regeln.md", content: V1 })).statusCode, 200);
    // A writer run writes v2; a reader reads it, logs the line and quotes both rules with two short codes
    const writer = await runAgent(rt, AGENT("schreiber", store, "write"), "m-001", [
      toolTurn([["tu_1", "memory.write", { store, path: "regeln.md", content: V2, version: 1 }]]),
      endTurn("Regel 2 ergänzt."),
    ]);
    const quote = `Die Regeln lauten:\n- Regel 1: Antworte knapp und auf Deutsch.\n- ${LINE2}\nKurzcode K-4711-X, Ticket T-0815-Z.`;
    const reader = await runAgent(rt, AGENT("leser", store, "read"), "m-002", [
      toolTurn([["tu_1", "memory.read", { store, path: "regeln.md" }]]),
      toolTurn([["tu_2", "notify.log", { message: `Gelesen: ${LINE2}` }]]),
      endTurn(quote),
    ]);
    assert.ok((await holding(rt, reader, SECRET)).length >= 4, "vorher: Lesen, Notiz, Antwort, Ergebnis");
    assert.ok(JSON.stringify(json((await call(app, "GET", `/api/runs/${reader}`)).body)).includes("K-4711-X"));

    // Back to v1 (v3), then v2 redacted with one short code named
    assert.equal((await call(app, "POST", `/api/memory/revert/${store}`, { path: "regeln.md", version: 1, expected_version: 2 })).statusCode, 200);
    const body = { path: "regeln.md", version: 2, reason: "Abnahme: geheimer Testhinweis", also: ["K-4711-X"] };
    const preview = json((await call(app, "POST", `/api/memory/redact/${store}`, body)).body);
    const shown = preview.preview as Json;
    assert.deepEqual([shown.runs_total, shown.also, shown.conversations, shown.deliveries], [2, 1, 0, 0]);
    assert.match(String(shown.effect), /16 characters or more/);
    assert.match(String(shown.effect), /versions that stay/);
    // The token binds the strings: others, or none, do not confirm it
    const otherAlso = await call(app, "POST", `/api/memory/redact/${store}`, { ...body, also: ["K-4711-Y"], confirm_token: preview.confirm_token });
    assert.deepEqual([otherAlso.statusCode, json(otherAlso.body).code], [400, "confirm_invalid"]);
    const noAlso = await call(app, "POST", `/api/memory/redact/${store}`, { ...body, also: undefined, confirm_token: preview.confirm_token });
    assert.equal(noAlso.statusCode, 400);
    const fresh = json((await call(app, "POST", `/api/memory/redact/${store}`, body)).body);
    let done: Json = {};
    const lines = await logged(async () => {
      done = json((await call(app, "POST", `/api/memory/redact/${store}`, { ...body, also: ["K-4711-X", "K-4711-X"], confirm_token: fresh.confirm_token })).body);
    });
    assert.deepEqual([done.done, done.already, done.runs, done.also, done.pending_runs], [true, false, 2, 1, 0], JSON.stringify(done));
    assert.ok((done.events as number) >= 5, JSON.stringify(done));
    assert.ok(!lines.join("\n").includes("K-4711-X"), "the strings named are never logged");
    assert.ok(lines.some((l) => l.includes("1 genannte Zeichenfolgen")), lines.join("\n"));
    await rt.redactions!.settled();

    // Nowhere in the reader's or the writer's log, rows, detail or export
    for (const run of [reader, writer]) {
      assert.deepEqual(await holding(rt, run, SECRET), [], run);
      assert.deepEqual(await holding(rt, run, "K-4711-X"), [], run);
      const got = (await call(app, "GET", `/api/runs/${run}`)).body;
      assert.ok(!got.includes(SECRET) && !got.includes("K-4711-X"), got);
      const exported = (await call(app, "GET", `/api/runs/${run}/export`)).body;
      assert.ok(!exported.includes(SECRET), "export");
    }
    const answer = (await rt.store.eventsByRun(reader)).filter((e) => e.type === "model.response").at(-1)!.data as { content: Array<{ text?: string }> };
    const text = answer.content[0]!.text!;
    assert.ok(text.startsWith("Die Regeln lauten:\n- "), text);
    assert.ok(text.includes("[geschwärzt] Grund: Abnahme: geheimer Testhinweis"), text);
    assert.ok(!text.includes("Antworte knapp und auf Deutsch"), "a passage shared with versions that stay goes from these logs too");
    assert.ok(text.includes("T-0815-Z"), "a short string not named stays");
    // No master key: nothing kept beside the redaction
    assert.equal(await dbOf(rt).collection("memory_redactions").countDocuments(), 0);

    // Called again with another string: two steps, then it goes from the logs by the exact rules and also
    const againBody = { path: "regeln.md", version: 2, reason: "nachträglich", also: ["T-0815-Z"] };
    const again = json((await call(app, "POST", `/api/memory/redact/${store}`, againBody)).body);
    assert.deepEqual([again.done, (again.preview as Json).already, (again.preview as Json).also], [false, true, 1]);
    const againDone = json((await call(app, "POST", `/api/memory/redact/${store}`, { ...againBody, confirm_token: again.confirm_token })).body);
    assert.deepEqual([againDone.done, againDone.already, againDone.also], [true, true, 1]);
    assert.deepEqual(await holding(rt, reader, "T-0815-Z"), []);
    // Without strings it needs no confirming
    assert.deepEqual([json((await call(app, "POST", `/api/memory/redact/${store}`, { path: "regeln.md", version: 2, reason: "x" })).body).already], [true]);
    // Bad strings are refused
    for (const also of [["kurz"], ["mit\tTab-Zeichen"], Array.from({ length: 21 }, (_, i) => `Zeichenfolge-${i}`)]) {
      const bad = await call(app, "POST", `/api/memory/redact/${store}`, { ...againBody, also });
      assert.equal(bad.statusCode, 400, JSON.stringify(also));
    }
  }));

/** A promise with its resolve, for the barriers below */
function barrier(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

/**
 * Holds the next memory.read of a run right after it was noted (its call open, its result not yet in the log) until
 * the test lets it go: `noted` comes when it is held
 */
function holdNextNote(rt: Runtime): { noted: Promise<void>; release: () => void; restore: () => void } {
  const memory = rt.memory!;
  const orig = memory.noteRead.bind(memory);
  const noted = barrier();
  const gate = barrier();
  let armed = true;
  memory.noteRead = async (...a: Parameters<typeof orig>) => {
    const res = await orig(...a);
    if (armed) {
      armed = false;
      noted.open();
      await gate.promise;
    }
    return res;
  };
  return { noted: noted.promise, release: gate.open, restore: () => (memory.noteRead = orig) };
}

const ZUGANG = "ZUGANG-9988-XYZ";
const V_ZUGANG = `Geheimer Zugang: ${ZUGANG} bitte nicht weitergeben.\n`;

test("Schwärzen: ein Lesen, dessen Ergebnis noch nicht im Protokoll steht, wird abgewartet und sein Lauf danach noch einmal bereinigt", () =>
  withServer(async (rt, app) => {
    const store = "s";
    rt.redactions!.settlePollMs = 10;
    rt.redactions!.readsSettleMs = 60_000;
    assert.equal((await call(app, "PUT", `/api/memory/stores/${store}`, { description: "S" })).statusCode, 200);
    assert.equal((await call(app, "PUT", `/api/memory/file/${store}`, { path: "regeln.md", content: V_ZUGANG })).statusCode, 200);
    // The read is noted (a known reader at the start) and held before its result goes into the log
    const hold = holdNextNote(rt);
    const running = runAgent(rt, AGENT("leser", store, "read"), "m-001", [toolTurn([["tu_1", "memory.read", { store, path: "regeln.md" }]]), endTurn("Fertig.")]);
    await hold.noted;
    const reader = (await rt.memory!.readers(store, "regeln.md", 1))[0]!;
    assert.deepEqual(await rt.memory!.openReads(store, "regeln.md", 1, [reader]), [{ run: reader, open: [`${reader}#tu_1`] }]);
    const body = { path: "regeln.md", version: 1, reason: "Zugang" };
    const preview = json((await call(app, "POST", `/api/memory/redact/${store}`, body)).body);
    const done = json((await call(app, "POST", `/api/memory/redact/${store}`, { ...body, confirm_token: preview.confirm_token })).body);
    assert.equal(done.done, true, JSON.stringify(done));
    // Its read is still on its way: the run is left for the background, which waits for it
    assert.equal(done.pending_runs, 1, JSON.stringify(done));
    hold.release();
    hold.restore();
    await running;
    await rt.redactions!.settled();
    // The result was written after the run was scrubbed, and the content went from it all the same
    assert.deepEqual(await holding(rt, reader, ZUGANG), []);
    assert.ok(!(await call(app, "GET", `/api/runs/${reader}/export`)).body.includes(ZUGANG));
    // The runner took the call out once its result was written
    assert.deepEqual(await rt.memory!.openReads(store, "regeln.md", 1, [reader]), []);
  }));

test("Schwärzen: ein bekannter Leser, der die Version während der Schwärzung noch einmal liest, wird noch einmal bereinigt, auch wenn das Ergebnis später kommt", () =>
  withServer(async (rt, app) => {
    const store = "s";
    rt.redactions!.settlePollMs = 10;
    rt.redactions!.readsSettleMs = 60_000;
    assert.equal((await call(app, "PUT", `/api/memory/stores/${store}`, { description: "S" })).statusCode, 200);
    assert.equal((await call(app, "PUT", `/api/memory/file/${store}`, { path: "regeln.md", content: V_ZUGANG })).statusCode, 200);
    // The first read goes into the log whole: the model's second turn begins only after it
    const second = barrier();
    const go = barrier();
    const running = runAgent(rt, AGENT("leser", store, "read"), "m-001", [
      toolTurn([["tu_1", "memory.read", { store, path: "regeln.md" }]]),
      async () => {
        second.open();
        await go.promise;
        return toolTurn([["tu_2", "memory.read", { store, path: "regeln.md" }]]);
      },
      endTurn("Fertig."),
    ]);
    await second.promise;
    const reader = (await rt.memory!.readers(store, "regeln.md", 1))[0]!;
    assert.ok((await holding(rt, reader, ZUGANG)).length > 0);
    // Right after its first scrub the reader reads the version once more, before the memory is redacted; that read
    // is held after its note, so its result reaches the log only after the answer
    const hold = holdNextNote(rt);
    const orig = rt.store.rewriteRunLog.bind(rt.store);
    let first = true;
    rt.store.rewriteRunLog = async (runId, edit) => {
      const changed = await orig(runId, edit);
      if (first && runId === reader) {
        first = false;
        go.open();
        await hold.noted;
      }
      return changed;
    };
    try {
      const body = { path: "regeln.md", version: 1, reason: "Zugang" };
      const preview = json((await call(app, "POST", `/api/memory/redact/${store}`, body)).body);
      const done = json((await call(app, "POST", `/api/memory/redact/${store}`, { ...body, confirm_token: preview.confirm_token })).body);
      assert.equal(done.done, true, JSON.stringify(done));
      assert.equal(done.pending_runs, 1, JSON.stringify(done));
    } finally {
      rt.store.rewriteRunLog = orig;
    }
    hold.release();
    hold.restore();
    await running;
    await rt.redactions!.settled();
    assert.deepEqual(await holding(rt, reader, ZUGANG), []);
    assert.ok(!(await call(app, "GET", `/api/runs/${reader}/export`)).body.includes(ZUGANG));
  }));

test("Schwärzen: ein Lesen, das den Inhalt vor der Schwärzung holte und erst danach vermerkt wird, gibt den Vermerk weiter", () =>
  withServer(async (rt, app) => {
    const store = "s";
    rt.redactions!.settlePollMs = 10;
    assert.equal((await call(app, "PUT", `/api/memory/stores/${store}`, { description: "S" })).statusCode, 200);
    assert.equal((await call(app, "PUT", `/api/memory/file/${store}`, { path: "regeln.md", content: V_ZUGANG })).statusCode, 200);
    // The read fetches the content and is held before it is noted: no redaction can know of it
    const memory = rt.memory!;
    const origRead = memory.read.bind(memory);
    const fetched = barrier();
    const gate = barrier();
    let armed = true;
    memory.read = async (...a: Parameters<typeof origRead>) => {
      const res = await origRead(...a);
      if (armed && a[2] === undefined) {
        armed = false;
        fetched.open();
        await gate.promise;
      }
      return res;
    };
    const running = runAgent(rt, AGENT("leser", store, "read"), "m-001", [toolTurn([["tu_1", "memory.read", { store, path: "regeln.md" }]]), endTurn("Fertig.")]);
    await fetched.promise;
    memory.read = origRead;
    const body = { path: "regeln.md", version: 1, reason: "Zugang" };
    const preview = json((await call(app, "POST", `/api/memory/redact/${store}`, body)).body);
    assert.deepEqual((preview.preview as Json).runs, []);
    const done = json((await call(app, "POST", `/api/memory/redact/${store}`, { ...body, confirm_token: preview.confirm_token })).body);
    assert.equal(done.done, true, JSON.stringify(done));
    // The redaction is over before the read is noted
    await rt.redactions!.settled();
    gate.open();
    const reader = await running;
    const results = (await rt.store.eventsByRun(reader)).filter((e) => e.type === "tool.result");
    assert.equal(results.length, 1);
    const text = JSON.stringify(results[0]!.data);
    assert.ok(!text.includes(ZUGANG), text);
    assert.match(text, /geschwärzt/);
    assert.ok(!(await call(app, "GET", `/api/runs/${reader}/export`)).body.includes(ZUGANG));
  }));

// ---------- Copies outside the run logs ----------

let seq = 0;
function turn({ text, calls = [] }: { text?: string; calls?: Array<{ name: string; args: Json }> }): ModelTurn {
  const cs = calls.map((c) => ({ id: `toolu_${++seq}`, name: c.name, args: c.args }));
  return {
    stopReason: cs.length ? "tool_use" : "end_turn",
    text: text ?? "",
    toolCalls: cs,
    content: [...(text ? [{ type: "text", text }] : []), ...cs.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.args }))],
    usage: { in: 10, out: 5 },
  };
}

test("Schwärzen: die Schwärzung erreicht die Gespräche des Assistenten (auch eines, das gerade arbeitet) und die Webhook-Zustellungen ihrer Läufe", () =>
  withServer(async (rt, app) => {
    const CONTENT = "IBAN DE89 3704 0044 0532 0130 00, Diagnose: SECRET-PII-123";
    const PII = "SECRET-PII-123";
    rt.redactions!.settlePollMs = 10;
    rt.redactions!.busyPollMs = 20;
    assert.equal((await call(app, "PUT", "/api/memory/stores/kunden", { description: "Kundennotizen" })).statusCode, 200);
    assert.equal((await call(app, "PUT", "/api/memory/file/kunden", { path: "mueller.md", content: CONTENT })).statusCode, 200);

    // The assistant reads the file in a conversation
    const seen: string[] = [];
    const steps = [() => turn({ calls: [{ name: "memory_read", args: { store: "kunden", path: "mueller.md" } }] }), () => turn({ text: "Gelesen." }), () => turn({ text: "Noch etwas?" })];
    const conversations = new AssistantStore(dbOf(rt));
    rt.assistant = new AssistantService({
      store: conversations,
      resolve: () => ({
        ok: true,
        provider: "",
        model: "fake",
        call: (o: ModelCallOptions) => {
          seen.push(JSON.stringify(o.messages));
          return Promise.resolve(steps[seen.length - 1]!());
        },
      }),
      maxTokens: 8000,
    });
    const first = await call(app, "POST", "/api/assistant/ask", { message: "Was steht bei Mueller?" });
    assert.equal(first.statusCode, 200, first.body);
    const conversation = String((json(first.body).conversation as Json).id);
    const stored = () => conversations.conversations.findOne({ _id: conversation });
    assert.ok(JSON.stringify(await stored()).includes(PII));
    // Another one, of another token, busy with a message that holds the content and writes it back when it ends
    const now = new Date();
    const busy = (await conversations.create("anderer", now, new Date(now.getTime() + 5 * 60_000)))!;
    const holdingDoc = { ...busy, title: "Mueller", history: JSON.stringify([{ role: "user", content: [{ type: "text", text: `Daten: ${CONTENT}` }] }]) };
    await conversations.save(holdingDoc, now, false);

    // A run that read the version, with a webhook delivery that tells of it; another run's delivery is no business of this redaction
    for (const runId of ["r-leser", "r-fremd"]) {
      await seedRun(rt.store, {
        runId,
        skill: "a/t",
        agent: "a",
        trigger: "t",
        itemId: `i-${runId}`,
        subject: "Mueller",
        mode: "agent",
        events: [{ type: "tool.result", data: { id: "tu_1", name: "memory.read", ok: true, content: JSON.stringify({ summary: `kunden/mueller.md · Version 1 · ${CONTENT}` }) } }],
        summary: { detail: `Gelesen: ${CONTENT}` },
      });
    }
    await rt.memory!.noteRead("kunden", "mueller.md", 1, "r-leser", "a");
    const deliveries = dbOf(rt).collection<{ _id: string; run_id: string; payload: string }>("webhook_deliveries");
    for (const runId of ["r-leser", "r-fremd"]) {
      await deliveries.insertOne({
        _id: `d-${runId}`,
        webhook_id: "w-1",
        event: "run.finished",
        run_id: runId,
        agent: "a",
        payload: JSON.stringify({ id: `d-${runId}`, event: "run.finished", created_at: now.toISOString(), run: { run_id: runId, detail: `Gelesen: ${CONTENT}` } }),
        state: "pending",
        created_at: now.toISOString(),
        next_at: now.toISOString(),
        attempts: [],
      } as never);
    }

    const body = { path: "mueller.md", version: 1, reason: "Art. 17 DSGVO" };
    const preview = json((await call(app, "POST", "/api/memory/redact/kunden", body)).body);
    assert.deepEqual([(preview.preview as Json).conversations, (preview.preview as Json).deliveries, (preview.preview as Json).runs_total], [2, 1, 1]);
    assert.ok(JSON.stringify(await stored()).includes(PII), "the preview changes nothing");
    const done = json((await call(app, "POST", "/api/memory/redact/kunden", { ...body, confirm_token: preview.confirm_token })).body);
    assert.deepEqual([done.conversations, done.deliveries, done.runs], [2, 1, 1], JSON.stringify(done));

    // The conversation and the delivery of the reader's run: the marker; the other run's delivery as it was
    assert.ok(!JSON.stringify(await stored()).includes(PII));
    const payload = (await deliveries.findOne({ _id: "d-r-leser" }))!.payload;
    assert.ok(!payload.includes(PII));
    assert.match(String((JSON.parse(payload) as { run: Json }).run.detail), /^Gelesen: \[geschwärzt\] Grund: Art\. 17 DSGVO/);
    assert.ok((await deliveries.findOne({ _id: "d-r-fremd" }))!.payload.includes(PII));
    // The busy one: scrubbed now, and again once its message wrote back what it held
    assert.ok(!JSON.stringify(await conversations.conversations.findOne({ _id: busy._id })).includes(PII));
    await conversations.save(holdingDoc, new Date(), true);
    await rt.redactions!.settled();
    assert.ok(!JSON.stringify(await conversations.conversations.findOne({ _id: busy._id })).includes(PII), "looked at again once free");

    // The next message does not send the content to the model again
    const next = await call(app, "POST", "/api/assistant/ask", { conversation, message: "Danke" });
    assert.equal(next.statusCode, 200, next.body);
    assert.ok(!seen.at(-1)!.includes(PII));
    assert.ok(seen.at(-1)!.includes("[geschwärzt]"));
  }));

// ---------- The sealed copy: a redaction cut short is finished ----------

const ENV = { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") };

async function readerRuns(rt: Runtime, store: string, path: string, content: string, runs: string[]): Promise<void> {
  for (const runId of runs) {
    await seedRun(rt.store, {
      runId,
      skill: "a/t",
      agent: "a",
      trigger: "t",
      itemId: `i-${runId}`,
      subject: "Notiz",
      mode: "agent",
      events: [
        { type: "tool.result", data: { id: "tu_1", name: "memory.read", ok: true, content: JSON.stringify({ summary: `${store}/${path} · Version 1 · gelesen` }) } },
        { type: "run.result", data: { text: `Zitat: ${content.slice(10, 60)}` } },
      ],
      summary: { detail: `Zitat: ${content.slice(10, 60)}` },
    });
    await rt.memory!.noteRead(store, path, 1, runId, "a");
  }
}

test("Schwärzen: mit Hauptschlüssel bleibt der Inhalt versiegelt, bis die Schwärzung fertig ist; ein abgebrochener Rest wird beim nächsten Daemon fertig", () =>
  withServer(async (rt, app) => {
    const db = dbOf(rt);
    const pending = db.collection<Json & { _id: string }>("memory_redactions");
    const CONTENT = "Vertraulich: Lieferant Müller zahlt mit Rabattcode RABATT-2026-XYZ bis Jahresende, nicht weitergeben.";
    await rt.memory!.defineStore({ name: "notizen", description: "Notizen", by: "test" });
    await rt.memory!.write("notizen", "a.md", Buffer.from(CONTENT), undefined, { kind: "api", via: "rest", who: "Start-Token" });
    const runs = ["r-1", "r-2", "r-3", "r-4", "r-5"];
    await readerRuns(rt, "notizen", "a.md", CONTENT, runs);
    const quoted = CONTENT.slice(10, 60);

    // Two runs in the request, the rest in the background; the third one fails as if the process died there
    rt.redactions!.inRequestRuns = 2;
    rt.redactions!.settlePollMs = 10;
    const orig = rt.store.rewriteRunLog.bind(rt.store);
    let calls = 0;
    rt.store.rewriteRunLog = async (runId, edit) => {
      if (++calls === 3) throw new Error("Prozess beendet");
      return orig(runId, edit);
    };
    const body = { path: "a.md", version: 1, reason: "Rabattcode" };
    const preview = json((await call(app, "POST", "/api/memory/redact/notizen", body)).body);
    assert.equal((preview.preview as Json).runs_total, 5);
    const done = json((await call(app, "POST", "/api/memory/redact/notizen", { ...body, confirm_token: preview.confirm_token })).body);
    assert.deepEqual([done.done, done.runs, done.pending_runs], [true, 2, 3], JSON.stringify(done));
    await rt.redactions!.settled();
    rt.store.rewriteRunLog = orig;
    assert.match((await rt.memory!.read("notizen", "a.md", 1)).content.toString(), /^\[geschwärzt\] Grund: Rabattcode/, "the memory is redacted");
    const left = [];
    for (const r of runs) if ((await holding(rt, r, quoted)).length > 0) left.push(r);
    assert.deepEqual(left, ["r-3", "r-4", "r-5"]);
    // The pending document holds the content only sealed
    const doc = (await pending.findOne({}))!;
    assert.ok(doc, "kept while not done");
    assert.ok(!JSON.stringify(doc).includes("RABATT-2026-XYZ"));
    assert.ok(doc["committed_at"] instanceof Date);

    // The next daemon (another process, the same master key) takes it over once its lease ran out, and finishes it
    const log: string[] = [];
    const next = new MemoryRedactions({ db, memory: rt.memory!, store: rt.store, conversations: new AssistantStore(db), box: rt.secretBox!, owner: "zweiter", log: (l) => log.push(l) });
    next.settlePollMs = 10;
    assert.equal(await next.resumeDue(), 0, "its lease still holds");
    await pending.updateMany({}, { $set: { lease_until: new Date(0) } });
    assert.equal(await next.resumeDue(), 1);
    await next.settled();
    for (const r of runs) assert.deepEqual(await holding(rt, r, quoted), [], r);
    assert.equal(await pending.countDocuments(), 0, "the sealed copy goes when the redaction is done");
    assert.ok(log.some((l) => l.includes("wird fortgesetzt")), log.join("\n"));

    // A process that died before the memory: the next one redacts it with the redaction as confirmed
    const B = "Zweite Notiz mit dem Kennwort KENNWORT-77-ALPHA für das Lieferantenportal.";
    await rt.memory!.write("notizen", "b.md", Buffer.from(B), undefined, { kind: "api", via: "rest", who: "Start-Token" });
    await readerRuns(rt, "notizen", "b.md", B, ["r-b"]);
    const id = randomUUID();
    const at = new Date();
    await pending.insertOne({
      _id: id,
      store: "notizen",
      path: "b.md",
      version: 1,
      sha256: sha256(Buffer.from(B)),
      reason: "Kennwort",
      who: "Start-Token",
      via: "rest",
      at,
      sealed: rt.secretBox!.seal(JSON.stringify({ text: B, also: [] }), `memory-redaction:${id}`),
      started_at: at,
      owner: "tot",
      lease_until: new Date(0),
      created_at: at,
    });
    // One sealed under another key does not open here: said, and left for a process that has it
    const foreign = randomUUID();
    await pending.insertOne({
      _id: foreign,
      store: "notizen",
      path: "b.md",
      version: 1,
      sha256: "x",
      reason: "fremd",
      who: "Start-Token",
      via: "rest",
      at,
      sealed: new SecretBox(randomBytes(32)).seal(JSON.stringify({ text: B, also: [] }), `memory-redaction:${foreign}`),
      started_at: at,
      owner: "tot",
      lease_until: new Date(0),
      created_at: at,
    });
    assert.equal(await next.resumeDue(), 1);
    await next.settled();
    assert.match((await rt.memory!.read("notizen", "b.md", 1)).content.toString(), /^\[geschwärzt\] Grund: Kennwort · von Start-Token/);
    assert.deepEqual(await holding(rt, "r-b", B.slice(10, 60)), []);
    assert.deepEqual((await pending.find({}).toArray()).map((d) => d._id), [foreign]);
    assert.ok(log.some((l) => l.includes("lässt sich nicht fortsetzen")), log.join("\n"));
    await next.stop();
  }, ENV));

test("Schwärzen, viele Leser: die Vorschau nennt die ersten 50 und zählt alle, der Rest läuft im Hintergrund", () =>
  withServer(async (rt, app) => {
    const CONTENT = "Eine Notiz, die sehr viele Läufe gelesen haben, mit einem Geheimnis darin.";
    await rt.memory!.defineStore({ name: "notizen", description: "Notizen", by: "test" });
    await rt.memory!.write("notizen", "viel.md", Buffer.from(CONTENT), undefined, { kind: "api", via: "rest", who: "Start-Token" });
    for (let i = 0; i < 60; i++) await rt.memory!.noteRead("notizen", "viel.md", 1, `r-${String(i).padStart(3, "0")}`, "a");
    assert.equal((await rt.memory!.readers("notizen", "viel.md", 1)).length, 50, "never all at once");
    assert.equal(await rt.memory!.readerCount("notizen", "viel.md", 1), 60);
    rt.redactions!.inRequestRuns = 10;
    rt.redactions!.settlePollMs = 10;
    const body = { path: "viel.md", version: 1, reason: "viele" };
    const preview = json((await call(app, "POST", "/api/memory/redact/notizen", body)).body);
    assert.deepEqual([((preview.preview as Json).runs as string[]).length, (preview.preview as Json).runs_total], [50, 60]);
    const done = json((await call(app, "POST", "/api/memory/redact/notizen", { ...body, confirm_token: preview.confirm_token })).body);
    assert.deepEqual([done.runs, done.pending_runs], [10, 50]);
    await rt.redactions!.settled();
  }));

// ---------- Rights, and the graph ----------

function opCall(rt: Runtime, name: string, raw: Json, ctx: Partial<OpContext>): Promise<unknown> {
  const op = OPERATIONS.find((o) => o.name === name)!;
  return Promise.resolve(op.run({ rt, locale: "en", caller: { kind: "start" }, ...ctx } as OpContext, op.input.parse(raw)));
}

test("Gedächtnis: Zugriffsliste, Aufbewahrung und Schwärzen auch mit vollen Rechten, nie in einem auf Standard begrenzten Aufruf; der Graph zeichnet, was die Liste lässt", () =>
  withServer(async (rt, app) => {
    const reg = rt.agentRegistry;
    assert.ok((await reg.saveSource({ name: "eingang", kind: "fake", params: { folder: "INBOX" } })).ok);
    await rt.triggers.refresh();
    assert.equal((await call(app, "PUT", "/api/memory/stores/regeln", { description: "Regeln" })).statusCode, 200);
    for (const [name, access] of [
      ["schreiber", "write"],
      ["fremd", "read"],
      ["leser", "read"],
    ] as const) {
      const saved = await reg.saveAgent({ name, description: `Agent ${name}`, tools: ["memory.read", "memory.write"], memory: [{ store: "regeln", access }], triggers: [{ id: "alle", source: "eingang" }] });
      assert.ok(saved.ok, JSON.stringify(saved));
    }
    const graphEdges = async () =>
      (json((await call(app, "GET", "/api/graph")).body).edges as Json[])
        .filter((e) => e.to === "memory:regeln")
        .map((e) => [e.from, e.access, e.narrowed_from ?? null])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    assert.deepEqual(await graphEdges(), [
      ["agent:fremd", "read", null],
      ["agent:leser", "read", null],
      ["agent:schreiber", "write", null],
    ]);

    // A token with full rights sets the list (a standard token may not, nor the start token capped at standard rights)
    const full = String(json((await call(app, "POST", "/api/tokens", { name: "voll", rights: "full" })).body).token);
    const standard = String(json((await call(app, "POST", "/api/tokens", { name: "n8n" })).body).token);
    const list = { access: { schreiber: "read", leser: "read" } };
    assert.equal((await call(app, "PUT", "/api/memory/stores/regeln", list, standard)).statusCode, 403);
    await assert.rejects(opCall(rt, "memory.define", { name: "regeln", ...list }, { cap: "standard", via: "assistant" }), (err: { code?: string; status?: number }) => err.status === 403 && err.code === "forbidden");
    const set = await call(app, "PUT", "/api/memory/stores/regeln", list, full);
    assert.equal(set.statusCode, 200, set.body);
    assert.equal((await call(app, "PUT", "/api/memory/stores/regeln", { retention: { keep: 5, days: 30 } }, full)).statusCode, 200);
    assert.equal((await call(app, "PUT", "/api/memory/stores/regeln", { retention: null }, standard)).statusCode, 403);

    // The graph as the list leaves the agents: the writer reads only, the one not on it has no edge
    assert.deepEqual(await graphEdges(), [
      ["agent:leser", "read", null],
      ["agent:schreiber", "read", "write"],
    ]);

    // Redacting: full rights in two steps; a standard token and a capped call get 403
    assert.equal((await call(app, "PUT", "/api/memory/file/regeln", { path: "a.md", content: "geheim geheim geheim geheim\n" })).statusCode, 200);
    const body = { path: "a.md", version: 1, reason: "weg" };
    assert.equal((await call(app, "POST", "/api/memory/redact/regeln", body, standard)).statusCode, 403);
    await assert.rejects(opCall(rt, "memory.redact", { store: "regeln", ...body }, { cap: "standard", via: "assistant" }), (err: { code?: string; status?: number }) => err.status === 403 && err.code === "forbidden");
    const preview = await call(app, "POST", "/api/memory/redact/regeln", body, full);
    assert.equal(preview.statusCode, 200, preview.body);
    const done = await call(app, "POST", "/api/memory/redact/regeln", { ...body, confirm_token: json(preview.body).confirm_token }, full);
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(((json(done.body).version as Json).redacted as Json).who, "Token „voll“ (volle Rechte)");
  }));
