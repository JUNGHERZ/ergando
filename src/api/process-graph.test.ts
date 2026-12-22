// system.graph gives the process as a graph, sources → triggers
// → agents → what they use, with the counts of a window and the runs going on
// now, from what the stores keep and with every read bounded. Over REST and
// MCP alike; `agent` narrows it to one agent, `hours` sets the window.

import { strict as assert } from "node:assert";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import type { Db } from "mongodb";
import { seedRun } from "../testing/runs.js";
import { TOKEN, withServer } from "../testing/server.js";
import type { MongoStateStore } from "../core/store-mongo.js";
import type { Runtime } from "../engine/runtime.js";
import type { NewEvent, RunCurrent, RunOutcome, RunStatus } from "../core/run-log.js";
import { mailToItem } from "../triggers/types.js";
import { processGraph, triggerText, type Graph } from "./graph-ops.js";

type Json = Record<string, unknown>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function get(app: FastifyInstance, url: string, lang = "de") {
  const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}`, "accept-language": lang } });
  return { status: res.statusCode, body: res.json() as Json };
}

const dbOf = (rt: Runtime): Db => (rt.store as MongoStateStore).connection().db;
const ago = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();

/** A run of an agent's trigger, started `hours` ago, with the tools it called and what it does now */
async function run(
  rt: Runtime,
  o: { id: string; agent: string; trigger: string; source: string; hours: number; status: RunStatus | "escalated"; outcome?: RunOutcome; tools?: string[]; current?: RunCurrent },
): Promise<void> {
  const events: NewEvent[] = (o.tools ?? []).map((name, i) => ({ type: "tool.call", data: { id: `c-${i}`, name, args: {} } }));
  await seedRun(rt.store, {
    runId: o.id,
    itemId: o.id,
    skill: `${o.agent}/${o.trigger}`,
    agent: o.agent,
    trigger: o.trigger,
    source: o.source,
    subject: `Betreff ${o.id}`,
    mode: "agent",
    status: o.status,
    ...(o.outcome ? { outcome: o.outcome } : {}),
    events,
  });
  await dbOf(rt).collection("runs").updateOne({ run_id: o.id }, { $set: { ts_start: ago(o.hours), ...(o.current ? { current: o.current } : {}) } });
}

/** Two sources, three agents with their triggers, a memory store, a skill bundle, a vault, an MCP server with a pinned tool */
async function seed(rt: Runtime): Promise<void> {
  const reg = rt.agentRegistry;
  assert.ok((await reg.saveSource({ name: "eingang", kind: "fake", params: { folder: "INBOX" } })).ok);
  assert.ok((await reg.saveSource({ name: "taeglich", kind: "cron", params: { schedule: "0 9 * * *", timezone: "Europe/Berlin" } })).ok);
  // The mailbox is older than the window: items before a source was made never count (as in sources.list)
  await dbOf(rt).collection("sources").updateOne({ _id: "eingang" as never }, { $set: { created_at: ago(72) } });
  await rt.triggers.refresh();
  await rt.memory!.createStore({ name: "regeln", description: "Regeln für Rechnungen", by: "Test" });
  await rt.vault!.createVault({ name: "kunde", by: "Test" });
  const md = "---\nname: rechnungen\ndescription: Prüft Rechnungen.\n---\n\n# Rechnungen\n";
  assert.ok((await reg.saveSkill([{ path: "SKILL.md", data: Buffer.from(md) }])).ok);
  const at = new Date().toISOString();
  assert.ok(
    await rt.mcp!.servers.create({
      name: "wiki",
      url: "https://wiki.example.org/mcp",
      auth: { type: "none" },
      enabled: true,
      timeout_s: 30,
      pinned: {
        at,
        by: "Test",
        hash: "h",
        tools: [{ name: "suchen", original: "suchen", description: "Sucht im Wiki.", input_schema: { type: "object" }, class: "none", digest: "d" }],
      },
      created_at: at,
      created_by: "Test",
      updated_at: at,
      updated_by: "Test",
    }),
  );
  const agents = [
    {
      name: "rechnung",
      description: "Leitet Rechnungen weiter",
      tools: ["mail.forward"],
      policy: { forward_recipients: ["buchhaltung@example.de"] },
      triggers: [
        {
          id: "eingang-rechnung",
          source: "eingang",
          match: { subject_contains: ["Rechnung"] },
          fast_path: { action: "forward", params: { to: "buchhaltung@example.de" } },
        },
      ],
    },
    {
      name: "auswertung",
      description: "Fasst den Tag zusammen",
      tools: ["notify.log", "memory.read", "mcp.wiki.suchen"],
      model: { name: "claude-opus-5-5", effort: "high" },
      memory: [{ store: "regeln", access: "read" }],
      skills: ["rechnungen"],
      vaults: ["kunde"],
      triggers: [{ id: "morgens", source: "taeglich", task: "Fasse die Rechnungen des Tages zusammen." }],
    },
    {
      name: "leerlauf",
      description: "Ausgeschaltet",
      enabled: false,
      tools: ["notify.log"],
      memory: [{ store: "regeln", access: "write" }],
      budget: { max_runs_per_day: 5 },
      triggers: [{ id: "alle", source: "eingang" }],
    },
  ];
  for (const a of agents) {
    const saved = await reg.saveAgent(a);
    assert.ok(saved.ok, JSON.stringify(saved));
  }
  // Two mails in the window, one long before it
  const mail = (id: string) =>
    mailToItem("eingang", "INBOX", { id, from: "lieferant@example.de", to: ["eingang@example.de"], subject: `Rechnung ${id}`, date: at, bodyText: "Text", seen: false, attachments: [] });
  const mails = [mail("m-1"), mail("m-2"), mail("m-alt")];
  await rt.inbox.ingest(mails);
  await dbOf(rt).collection("inbox").updateOne({ _id: mails[2]!.id as never }, { $set: { received_at: ago(30) } });

  // Runs in the window, one before it, one at work, one waiting for an approval, one asleep
  await run(rt, { id: "r-1", agent: "rechnung", trigger: "eingang-rechnung", source: "eingang", hours: 1, status: "succeeded", tools: ["mail.forward"] });
  await run(rt, { id: "r-2", agent: "rechnung", trigger: "eingang-rechnung", source: "eingang", hours: 2, status: "succeeded", outcome: "escalated" });
  await run(rt, { id: "r-3", agent: "rechnung", trigger: "eingang-rechnung", source: "eingang", hours: 30, status: "failed", tools: ["mail.forward"] });
  await run(rt, { id: "r-4", agent: "auswertung", trigger: "morgens", source: "taeglich", hours: 3, status: "failed", tools: ["memory.read", "mcp.wiki.suchen", "memory.read", "notify.log"] });
  await run(rt, {
    id: "r-5",
    agent: "auswertung",
    trigger: "morgens",
    source: "taeglich",
    hours: 0.1,
    status: "running",
    tools: ["mcp.wiki.suchen"],
    current: { step: "tool", tool: "mcp.wiki.suchen", since: ago(0.01) },
  });
  await run(rt, { id: "r-6", agent: "rechnung", trigger: "eingang-rechnung", source: "eingang", hours: 0.5, status: "waiting_approval", current: { step: "approval", tool: "mail.forward", call: "c-0", since: ago(0.4) } });
  await run(rt, { id: "r-7", agent: "auswertung", trigger: "morgens", source: "taeglich", hours: 5, status: "waiting", current: { step: "wait", tool: "wait.sleep", call: "c-9", since: ago(4), until: new Date(Date.now() + 3_600_000).toISOString() } });
}

const node = <T extends { id: string }>(list: T[], id: string): T => {
  const found = list.find((n) => n.id === id);
  assert.ok(found, `${id} fehlt: ${list.map((n) => n.id).join(", ")}`);
  return found;
};
const edge = (g: Graph, from: string, to: string) => {
  const found = g.edges.find((e) => e.from === from && e.to === to);
  assert.ok(found, `${from} → ${to} fehlt`);
  return found;
};

test("system.graph aus gesäten Daten: Quellen, Trigger, Agenten und was sie nutzen, mit den Zahlen des Fensters und dem Live-Zustand", () =>
  withServer(async (rt, app) => {
    await seed(rt);
    const res = await get(app, "/api/graph");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const g = res.body as unknown as Graph;
    assert.equal(g.hours, 24);
    assert.equal(g.agent, null);
    assert.equal(g.capped, false);

    // Sources: their kind, ready, the window's items (the old mail stays out)
    assert.deepEqual(
      g.sources.map((s) => [s.id, s.kind, s.state, s.items]),
      [
        ["source:eingang", "fake", "ready", 2],
        ["source:taeglich", "cron", "ready", 0],
      ],
    );
    // Triggers per agent, with the runs as runs.summary counts them, and what is open now
    const rechnung = node(g.triggers, "trigger:rechnung/eingang-rechnung");
    assert.deepEqual(rechnung.runs, { runs: 3, ok: 1, escalated: 1, skipped: 0, failed: 0, cancelled: 0, open: 1 });
    assert.deepEqual(rechnung.now, { running: 0, waiting_approval: 1, waiting: 0, queued: 0 });
    assert.equal(rechnung.path, "fast_path");
    assert.equal(rechnung.fast_path, "forward");
    assert.equal(rechnung.text, "Wenn in „eingang“ eine Mail kommt, nur wenn der Betreff „Rechnung“ enthält → Fast Path: weiterleiten an „buchhaltung@example.de“");
    const morgens = node(g.triggers, "trigger:auswertung/morgens");
    assert.deepEqual(morgens.runs, { runs: 3, ok: 0, escalated: 0, skipped: 0, failed: 1, cancelled: 0, open: 2 });
    assert.deepEqual(morgens.now, { running: 1, waiting_approval: 0, waiting: 1, queued: 0 });
    assert.equal(morgens.path, "model");
    assert.equal(morgens.text, "Zu jedem Termin von „taeglich“ (Cron 0 9 * * *, Europe/Berlin) → Auftrag: „Fasse die Rechnungen des Tages zusammen.“");
    assert.deepEqual(node(g.triggers, "trigger:leerlauf/alle").runs.runs, 0);

    // Agents: state, model and effort, the daily budget of the one that has one, the window's runs
    const auswertung = node(g.agents, "agent:auswertung");
    assert.equal(auswertung.state, "active");
    assert.deepEqual(auswertung.model, { provider: null, name: "claude-opus-5-5", effort: "high" });
    assert.equal(auswertung.runs.runs, 3);
    assert.equal(auswertung.budget, null);
    const leerlauf = node(g.agents, "agent:leerlauf");
    assert.equal(leerlauf.state, "off");
    assert.deepEqual(leerlauf.budget, { runs_today: 0, tokens_today: 0, max_runs_per_day: 5 });

    // What they use, grouped: tool families, the MCP server, the memory store, the bundle, the vault
    assert.deepEqual(
      g.uses.map((u) => [u.id, u.state]),
      [
        ["tools:mail", "ok"],
        ["tools:memory", "ok"],
        ["tools:notify", "ok"],
        ["mcp:wiki", "ok"],
        ["memory:regeln", "ok"],
        ["skill:rechnungen", "ok"],
        ["vault:kunde", "ok"],
      ],
    );
    // Runs that called a tool of a family in the window, each run once (r-4 called memory.read twice); r-3 lies before it
    assert.equal(node(g.uses, "tools:mail").runs, 1);
    assert.equal(node(g.uses, "tools:memory").runs, 1);
    assert.deepEqual([node(g.uses, "mcp:wiki").runs, node(g.uses, "mcp:wiki").running, node(g.uses, "mcp:wiki").tools], [2, 1, ["mcp.wiki.suchen"]]);

    // Edges: source → trigger → agent with the trigger's runs, the one at work lights its way; agent → what it uses
    assert.deepEqual(edge(g, "source:taeglich", "trigger:auswertung/morgens"), { from: "source:taeglich", to: "trigger:auswertung/morgens", runs: 3, live: 1 });
    assert.deepEqual(edge(g, "trigger:auswertung/morgens", "agent:auswertung").live, 1);
    assert.deepEqual(edge(g, "source:eingang", "trigger:rechnung/eingang-rechnung").live, 0);
    assert.deepEqual(edge(g, "agent:auswertung", "mcp:wiki"), { from: "agent:auswertung", to: "mcp:wiki", runs: 2, live: 1, tools: ["mcp.wiki.suchen"] });
    assert.equal(edge(g, "agent:auswertung", "memory:regeln").access, "read");
    assert.equal(edge(g, "agent:leerlauf", "memory:regeln").access, "write");
    edge(g, "agent:auswertung", "skill:rechnungen");
    edge(g, "agent:auswertung", "vault:kunde");

    // The live state: at work, waiting for an approval, asleep, each with its step and tool, the newest first
    assert.deepEqual(
      g.live.map((l) => [l.run_id, l.status, l.step, l.tool]),
      [
        ["r-5", "running", "tool", "mcp.wiki.suchen"],
        ["r-6", "waiting_approval", "approval", "mail.forward"],
        ["r-7", "waiting", "wait", "wait.sleep"],
      ],
    );
    assert.equal(g.live_total, 3);
    assert.ok(g.live[2]?.until);

    // A wider window takes the run of 30 hours ago in
    const wide = (await get(app, "/api/graph?hours=48")).body as unknown as Graph;
    assert.deepEqual(node(wide.triggers, "trigger:rechnung/eingang-rechnung").runs, { runs: 4, ok: 1, escalated: 1, skipped: 0, failed: 1, cancelled: 0, open: 1 });
    assert.equal(node(wide.uses, "tools:mail").runs, 2);
    assert.equal(node(wide.sources, "source:eingang").items, 3);
    // 1 to 168 hours
    for (const hours of ["0", "169", "x"]) assert.equal((await get(app, `/api/graph?hours=${hours}`)).status, 400, hours);

    // In English the sentence is English
    const en = (await get(app, "/api/graph", "en")).body as unknown as Graph;
    assert.equal(node(en.triggers, "trigger:rechnung/eingang-rechnung").text, "When a mail arrives in “eingang”, only if the subject contains “Rechnung” → fast path: forward to “buchhaltung@example.de”");
  }));

test("system.graph mit agent: nur dieser Agent, seine Trigger, ihre Quellen, was er nutzt und seine Läufe; ein unbekannter Agent ist 404", () =>
  withServer(async (rt, app) => {
    await seed(rt);
    const g = (await get(app, "/api/graph?agent=auswertung")).body as unknown as Graph;
    assert.equal(g.agent, "auswertung");
    assert.deepEqual(g.agents.map((a) => a.id), ["agent:auswertung"]);
    assert.deepEqual(g.triggers.map((t) => t.id), ["trigger:auswertung/morgens"]);
    assert.deepEqual(g.sources.map((s) => s.id), ["source:taeglich"]);
    assert.deepEqual(g.uses.map((u) => u.id), ["tools:memory", "tools:notify", "mcp:wiki", "memory:regeln", "skill:rechnungen", "vault:kunde"]);
    assert.ok(g.edges.every((e) => !e.from.includes("rechnung/") && e.from !== "agent:rechnung" && e.from !== "agent:leerlauf"), JSON.stringify(g.edges));
    assert.deepEqual(g.live.map((l) => l.run_id), ["r-5", "r-7"]);
    assert.equal(g.live_total, 2);
    // The memory store has one edge only: the other agent's is not this graph's
    assert.equal(g.edges.filter((e) => e.to === "memory:regeln").length, 1);

    const missing = await get(app, "/api/graph?agent=niemand");
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "not_found");
  }));

test("system.graph über MCP: dasselbe wie über REST, als Werkzeug system_graph", () =>
  withServer(async (rt, app) => {
    await seed(rt);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = new Client({ name: "ergando-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}`, "Accept-Language": "en" } } }));
    try {
      const result = await client.callTool({ name: "system_graph", arguments: { hours: 48, agent: "rechnung" } });
      const content = (result as { content: Array<{ text: string }> }).content;
      const g = JSON.parse(content[0]?.text ?? "{}") as Graph;
      const rest = (await get(app, "/api/graph?hours=48&agent=rechnung", "en")).body as unknown as Graph;
      const shape = (x: Graph) => ({ ...x, since: "", at: "" });
      assert.deepEqual(shape(g), shape(rest));
      assert.deepEqual(node(g.triggers, "trigger:rechnung/eingang-rechnung").runs.runs, 4);
      assert.deepEqual(g.live.map((l) => l.run_id), ["r-6"]);
    } finally {
      await client.close();
    }
  }));

test("system.graph liest begrenzt: viele Läufe, jede Abfrage über einen Index, höchstens so viele Läufe, wie die Grenze sagt", () =>
  withServer(async (rt) => {
    await seed(rt);
    // Sixty more runs in the window, twelve of them at work
    for (let i = 0; i < 60; i++) {
      await run(rt, { id: `v-${String(i).padStart(2, "0")}`, agent: "rechnung", trigger: "eingang-rechnung", source: "eingang", hours: 1 + i / 100, status: i < 12 ? "running" : "succeeded", tools: ["mail.forward"] });
    }
    const db = dbOf(rt);
    const limits = { runs: 25, groups: 10, live: 5 };
    /** One graph under the profiler, and what the profiler wrote down of its reads of the runs */
    const measure = async () => {
      await db.collection("system.profile").drop();
      await db.command({ profile: 2 });
      let graph: Graph;
      try {
        graph = await processGraph(rt, "de", { hours: 24 }, limits);
      } finally {
        await db.command({ profile: 0 });
      }
      // The change stream the server keeps open on the runs for the live streams reads the oplog, not the runs: its
      // getMore, which the profile files under the runs with COLLSCAN when one falls into the window, is not a read of
      // system.graph
      const entries = await db
        .collection<{ ns: string; planSummary?: string; docsExamined?: number; command?: Json; originatingCommand?: Json }>("system.profile")
        .find({ ns: `${db.databaseName}.runs` })
        .toArray();
      return { graph, reads: entries.filter((r) => !JSON.stringify([r.command ?? {}, r.originatingCommand ?? {}]).includes("$changeStream")) };
    };
    // On a busy machine MongoDB's profiler leaves entries out without a word, up to all of them: measured again until
    // every read is there, so that none passes unchecked
    const READS = 5;
    let { graph: g, reads } = await measure();
    for (let again = 1; reads.length < READS && again <= 40; again++) {
      await sleep(25);
      ({ graph: g, reads } = await measure());
    }
    // The newest 25 runs of the window counted, and it says so; five of the open ones listed, all of them counted
    assert.equal(g.capped, true);
    assert.equal(g.agents.reduce((n, a) => n + a.runs.runs, 0), 25);
    assert.equal(g.live.length, 5);
    assert.equal(g.live_total, 12 + 3);
    assert.equal(node(g.agents, "agent:rechnung").now.running, 12);

    // Every read of the runs went over an index, and none read more documents than its bound
    assert.equal(reads.length, READS, `${reads.length} Abfragen`);
    for (const r of reads) {
      assert.ok(r.planSummary && !r.planSummary.includes("COLLSCAN"), `ohne Index: ${JSON.stringify(r.command)} ${r.planSummary}`);
      assert.ok((r.docsExamined ?? 0) <= limits.runs, `${r.docsExamined} Dokumente gelesen: ${JSON.stringify(r.command)}`);
    }
    // The window's grouping read exactly its bound
    const window = reads.find((r) => JSON.stringify(r.command ?? {}).includes("$facet"));
    assert.equal(window?.docsExamined, limits.runs);
  }));

test("Ein Trigger in einem Satz: Zeitplan, Webhook, Notion, Absenderprüfung, Bedingungen, Ablage, Auftrag gekürzt", () => {
  const src = (kind: string, params: Record<string, unknown> = {}) => ({ name: "q", spec: { name: "q", kind, enabled: true, params }, created_at: "", updated_at: "" }) as never;
  const tr = (extra: Record<string, unknown>) => ({ id: "t", source: "q", enabled: true, match: {}, ...extra }) as never;
  assert.equal(triggerText("en", tr({}), src("webhook")), "When “q” reports an event → task: the agent's own task");
  assert.equal(triggerText("de", tr({}), src("manual")), "Wenn jemand „q“ von Hand startet → Auftrag: der Auftrag des Agenten");
  assert.equal(triggerText("en", tr({}), src("notion")), "When a page comes into “q” → task: the agent's own task");
  // Mail over SMTP: a passed DMARC is the default and the sentence says so; `any` drops it
  assert.equal(triggerText("en", tr({ match: { has_attachment: true } }), src("smtp")), "When a mail arrives in “q”, only if it has an attachment and the sender passed DMARC → task: the agent's own task");
  assert.equal(triggerText("en", tr({ match: { sender_auth: "any", from_contains: ["a@x.example", "b@x.example"] } }), src("smtp")), "When a mail arrives in “q”, only if the sender contains “a@x.example” or “b@x.example” → task: the agent's own task");
  assert.equal(
    triggerText("de", tr({ fast_path: { action: "save_attachments", params: { folder: "rechnungen/2026" } } }), src("imap")),
    "Wenn in „q“ eine Mail kommt → Fast Path: Anhänge ablegen in „rechnungen/2026“",
  );
  // A task in one line, headings out, cut after 80 characters
  const long = `# Aufgabe\n${"Prüfe die Rechnung sorgfältig. ".repeat(5)}`;
  const text = triggerText("de", tr({ task: long }), src("fake"));
  assert.match(text, /^Wenn in „q“ eine Mail kommt → Auftrag: „Prüfe die Rechnung sorgfältig\. Prüfe/);
  assert.ok(text.endsWith("…“"), text);
  // A source that is gone
  assert.equal(triggerText("en", tr({}), undefined), "When “q” delivers an item → task: the agent's own task");
});
