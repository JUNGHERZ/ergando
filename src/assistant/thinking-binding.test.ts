// The assistant's conversations and the thinking in their history: the API checks every thinking block against the
// system prompt and tools of the request that replays it and refuses it once they changed. Ergando's prompt names
// its version and its tools follow the catalog, so a new version changes both: a conversation from before an update
// leaves its earlier thinking out once, for good, and keeps what it produces from then on.

import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { TOKEN, withServer } from "../testing/server.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { ModelCaller, ModelCallOptions, ModelTurn } from "../model/types.js";
import { AssistantService } from "./service.js";
import { AssistantStore, stripThinking, type ConversationDoc, type HistoryMessage } from "./store.js";

/** One answer with a thinking block before its text, as Claude gives it */
function thinkingTurn(text: string, signature: string): ModelTurn {
  return {
    stopReason: "end_turn",
    text,
    toolCalls: [],
    content: [
      { type: "thinking", thinking: "", signature },
      { type: "text", text },
    ],
    usage: { in: 1000, out: 50, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0.002,
  };
}

/** The signatures of the thinking blocks in a history, in order */
function thinking(messages: readonly HistoryMessage[]): string[] {
  return messages.flatMap((m) =>
    Array.isArray(m.content) ? (m.content as Array<{ type?: string; signature?: string }>).filter((b) => b.type === "thinking").map((b) => b.signature ?? "") : [],
  );
}

/** The assistant with a model that answers each message with thinking and keeps what it was given */
function setUp(rt: Parameters<Parameters<typeof withServer>[0]>[0]) {
  const seen: ModelCallOptions[] = [];
  const call: ModelCaller = (opts) => {
    seen.push(structuredClone(opts));
    return Promise.resolve(thinkingTurn(`Antwort ${seen.length}`, `sig-${seen.length}`));
  };
  const db = (rt.store as MongoStateStore).connection().db;
  const store = new AssistantStore(db);
  rt.assistant = new AssistantService({ store, resolve: () => ({ ok: true, provider: "", model: "fake-model", call }), maxTokens: 8000 });
  return { seen, store, conversations: db.collection<ConversationDoc>("assistant_conversations") };
}

async function ask(app: FastifyInstance, conversation: string, message: string): Promise<void> {
  const res = await app.inject({
    method: "POST",
    url: "/api/assistant/ask",
    headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" },
    payload: { conversation, message },
  });
  assert.equal(res.statusCode, 200, res.body);
}

test("Verlauf ohne Denkblöcke: alle fallen weg, in der Reihenfolge der übrigen; eine Antwort nur aus Denken geht ganz", () => {
  const history: HistoryMessage[] = [
    { role: "user", content: [{ type: "text", text: "a" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s1" }, { type: "text", text: "b" }, { type: "tool_use", id: "t1", name: "x", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    { role: "assistant", content: [{ type: "redacted_thinking", data: "x" }] },
    { role: "user", content: [{ type: "text", text: "c" }] },
    { role: "assistant", content: "nur Text" },
  ];
  assert.equal(stripThinking(history), true);
  assert.deepEqual(history, [
    { role: "user", content: [{ type: "text", text: "a" }] },
    { role: "assistant", content: [{ type: "text", text: "b" }, { type: "tool_use", id: "t1", name: "x", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    { role: "user", content: [{ type: "text", text: "c" }] },
    { role: "assistant", content: "nur Text" },
  ]);
  assert.equal(stripThinking(history), false, "nichts mehr zu tun");
});

test("Assistent: Denkblöcke gehen zurück, solange Systemprompt und Werkzeuge gleich bleiben; nach einem Update fallen die älteren einmal und für immer weg, auch in einem Gespräch von vor dieser Prüfung", () =>
  withServer(async (rt, app) => {
    const { seen, conversations } = setUp(rt);
    const id = randomUUID();
    await ask(app, id, "Hallo");
    // Same prompt and tools: the first answer's thinking goes back as it came
    await ask(app, id, "Und weiter");
    assert.deepEqual(thinking(seen[1]!.messages as HistoryMessage[]), ["sig-1"]);

    // A conversation from another version: its thinking fits the prompt and tools of now no more
    await conversations.updateOne({ _id: id }, { $set: { prefix: "eine-version-davor" } });
    await ask(app, id, "Nach dem Update");
    assert.deepEqual(thinking(seen[2]!.messages as HistoryMessage[]), [], "keine Denkblöcke von davor");
    // What was said stays: only the thinking goes
    assert.ok(JSON.stringify(seen[2]!.messages).includes("Antwort 1"));
    assert.ok(JSON.stringify(seen[2]!.messages).includes("Antwort 2"));
    // For good: stored without them, under the prompt and tools of now, with the thinking produced since
    const doc = await conversations.findOne({ _id: id });
    assert.ok(doc);
    assert.notEqual(doc.prefix, "eine-version-davor");
    assert.match(doc.prefix ?? "", /^[0-9a-f]{64}$/);
    assert.deepEqual(thinking(JSON.parse(doc.history) as HistoryMessage[]), ["sig-3"]);
    // The thinking produced since goes back again
    await ask(app, id, "Noch eine Frage");
    assert.deepEqual(thinking(seen[3]!.messages as HistoryMessage[]), ["sig-3"]);

    // A conversation stored before this check knew of it (no prefix): the same, once
    await conversations.updateOne({ _id: id }, { $unset: { prefix: "" } });
    await ask(app, id, "Und jetzt");
    assert.deepEqual(thinking(seen[4]!.messages as HistoryMessage[]), []);
    await ask(app, id, "Zum Schluss");
    assert.deepEqual(thinking(seen[5]!.messages as HistoryMessage[]), ["sig-5"]);
  }));

/** A 400 of the API as the router passes it on: status kept, message as the API wrote it */
function refused(message: string): Error {
  return Object.assign(new Error(message), { status: 400 });
}

test("Assistent: lehnt die API einen Denkblock trotz gleichem Systemprompt ab (400), geht das Gespräch einmal ohne Denken weiter, für immer", () =>
  withServer(async (rt, app) => {
    const seen: ModelCallOptions[] = [];
    // A thinking block the API no longer takes (another account answered it): every request that holds it is refused
    const call: ModelCaller = (opts) => {
      seen.push(structuredClone(opts));
      if (thinking(opts.messages as HistoryMessage[]).some((s) => s.startsWith("fremd"))) {
        return Promise.reject(refused("400 messages.1.content.0: Invalid signature in thinking block"));
      }
      return Promise.resolve(thinkingTurn(`Antwort ${seen.length}`, seen.length === 1 ? "fremd-1" : `sig-${seen.length}`));
    };
    const db = (rt.store as MongoStateStore).connection().db;
    rt.assistant = new AssistantService({ store: new AssistantStore(db), resolve: () => ({ ok: true, provider: "", model: "fake-model", call }), maxTokens: 8000 });
    const conversations = db.collection<ConversationDoc>("assistant_conversations");
    const id = randomUUID();
    await ask(app, id, "Hallo");
    // Refused with the block, asked once more without it: one message, two requests, an answer
    await ask(app, id, "Und weiter");
    assert.equal(seen.length, 3);
    assert.deepEqual(thinking(seen[1]!.messages as HistoryMessage[]), ["fremd-1"]);
    assert.deepEqual(thinking(seen[2]!.messages as HistoryMessage[]), []);
    assert.ok(JSON.stringify(seen[2]!.messages).includes("Antwort 1"), "was gesagt wurde, bleibt");
    // For good: the stored history holds only the thinking produced since
    const doc = await conversations.findOne({ _id: id });
    assert.ok(doc);
    assert.deepEqual(thinking(JSON.parse(doc.history) as HistoryMessage[]), ["sig-3"]);
    assert.ok(!doc.entries.some((e) => e.kind === "notice"), "kein Hinweis auf ein gescheitertes Modell");
    await ask(app, id, "Noch eine Frage");
    assert.equal(seen.length, 4);
    assert.deepEqual(thinking(seen[3]!.messages as HistoryMessage[]), ["sig-3"]);
  }));

test("Assistent: ein anderer 400 ohne Denken im Verlauf wird nicht wiederholt, und einer, der bleibt, nur einmal", () =>
  withServer(async (rt, app) => {
    let calls = 0;
    let failing = true;
    const call: ModelCaller = () => {
      calls++;
      if (failing) return Promise.reject(refused("400 invalid_request_error: something else"));
      return Promise.resolve(thinkingTurn("Antwort", `sig-${calls}`));
    };
    const db = (rt.store as MongoStateStore).connection().db;
    rt.assistant = new AssistantService({ store: new AssistantStore(db), resolve: () => ({ ok: true, provider: "", model: "fake-model", call }), maxTokens: 8000 });
    const conversations = db.collection<ConversationDoc>("assistant_conversations");
    const send = (conversation: string, message: string) =>
      app.inject({ method: "POST", url: "/api/assistant/ask", headers: { authorization: `Bearer ${TOKEN}`, "accept-language": "de" }, payload: { conversation, message } });

    // No thinking in the history: the error is the answer, after one request
    const fresh = randomUUID();
    assert.equal((await send(fresh, "Hallo")).statusCode, 502);
    assert.equal(calls, 1);

    // Thinking in the history and a 400 that stays: one more request without it, then the error
    failing = false;
    const id = randomUUID();
    assert.equal((await send(id, "Frage")).statusCode, 200);
    failing = true;
    calls = 0;
    const res = await send(id, "Und weiter");
    assert.equal(res.statusCode, 502, res.body);
    assert.equal(calls, 2);
    const doc = await conversations.findOne({ _id: id });
    assert.ok(doc);
    assert.deepEqual(thinking(JSON.parse(doc.history) as HistoryMessage[]), [], "auch gescheitert ohne Denken gespeichert");
    assert.equal(doc.entries.filter((e) => e.kind === "notice").length, 1);
  }));

test("Assistent: eine Schwärzung nimmt mit den Wörtern auch die Denkblöcke aus dem Verlauf, und das Gespräch geht ohne sie weiter", () =>
  withServer(async (rt, app) => {
    const { seen, store, conversations } = setUp(rt);
    const id = randomUUID();
    await ask(app, id, "Die Kundennummer ist K-4711");
    const res = await store.rewriteTexts((text) => text.replaceAll("K-4711", "[geschwärzt]"));
    assert.equal(res.changed, 1);
    const doc = await conversations.findOne({ _id: id });
    assert.ok(doc);
    assert.ok(!doc.history.includes("K-4711"));
    assert.ok(doc.history.includes("[geschwärzt]"));
    assert.deepEqual(thinking(JSON.parse(doc.history) as HistoryMessage[]), [], "kein Denkblock, der die Wörter wiederholen könnte");
    await ask(app, id, "Weiter");
    assert.deepEqual(thinking(seen[1]!.messages as HistoryMessage[]), []);
  }));
