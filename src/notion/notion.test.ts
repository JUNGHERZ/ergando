// The Notion client and what Ergando reads and writes, against
// the fake of Notion's API: IDs from links, the pinned Notion-Version, data
// sources from databases, paging, waits on 429 with Retry-After, retries only
// where a call may run twice, errors as codes with the hint to share, never
// the token; property values by type (status or select alike), filters that
// fit the property's real type, Markdown cleaned of signed links.

import { strict as assert } from "node:assert";
import test from "node:test";
import { NotionClient, NotionError, NOTION_VERSION, notionId, sameId } from "./client.js";
import { cleanMarkdown, fitFilter, propertiesInput, propertyInput, propertyLines, propertyText, richText } from "./content.js";
import { withFakeNotion, type FakeNotion } from "../testing/fake-notion.js";
import { say } from "../i18n/said.js";
import type { DataSource, PropertySchema } from "./client.js";

function client(fake: FakeNotion, waits: number[] = [], extra: Partial<ConstructorParameters<typeof NotionClient>[0]> = {}): NotionClient {
  return new NotionClient({ token: fake.token, baseUrl: fake.url, sleep: async (ms) => void waits.push(ms), ...extra });
}

test("Notion-IDs: mit und ohne Bindestriche, aus Links, collection://, ?p= vor dem Pfad; sonst null", () => {
  const id = "9e4b17a0-6c2d-81f4-a2c7-3b5e90d1c6a8";
  assert.equal(notionId("9e4b17a06c2d81f4a2c73b5e90d1c6a8"), id);
  assert.equal(notionId(id.toUpperCase()), id);
  assert.equal(notionId(`https://www.notion.so/acme/Aufgaben-9e4b17a06c2d81f4a2c73b5e90d1c6a8?v=0123456789abcdef0123456789abcdef`), id);
  assert.equal(notionId(`https://www.notion.so/9e4b17a06c2d81f4a2c73b5e90d1c6a8`), id);
  assert.equal(notionId(`collection://${id}`), id);
  assert.equal(notionId(`https://www.notion.so/x/Board-11111111111111111111111111111111?p=9e4b17a06c2d81f4a2c73b5e90d1c6a8&pm=s`), id);
  assert.equal(notionId("keine-id"), null);
  assert.equal(notionId("ftp://example.com/9e4b17a06c2d81f4a2c73b5e90d1c6a8"), null);
  assert.ok(sameId(id, "9E4B17A06C2D81F4A2C73B5E90D1C6A8"));
  assert.ok(!sameId(id, null));
});

test("Client: Version fest, Bearer, Datenbank → Datenquelle, Datenquelle direkt, Link, mehrere Datenquellen, nicht geteilt", () =>
  withFakeNotion(async (fake) => {
    const { tasks } = fake.liveLike();
    const c = client(fake);
    assert.equal((await c.me()).id, fake.botId);
    assert.equal(fake.requests[0]!.version, NOTION_VERSION);
    assert.equal(NOTION_VERSION, "2026-12-01");
    assert.ok(fake.requests[0]!.authorized);
    const byDb = await c.resolveDataSource(tasks.database);
    assert.equal(byDb.id, tasks.dataSource);
    assert.equal(byDb.properties.Status!.type, "status");
    assert.equal((await c.resolveDataSource(tasks.dataSource)).id, tasks.dataSource);
    assert.equal((await c.resolveDataSource(`https://www.notion.so/acme/${tasks.database.replace(/-/g, "")}?v=1`)).id, tasks.dataSource);

    const two = fake.addDatabase({ title: "Zwei", properties: { Name: { type: "title" } } });
    fake.addDataSource(two.database, { title: "Zweite", properties: { Name: { type: "title" } } });
    await assert.rejects(c.resolveDataSource(two.database), (err: NotionError) => err.failure === "invalid" && /2 data sources/.test(say("en", err.said)));

    fake.hidden.add(tasks.database);
    fake.hidden.add(tasks.dataSource);
    await assert.rejects(c.resolveDataSource(tasks.database), (err: NotionError) => {
      assert.equal(err.failure, "not_found");
      assert.match(say("en", err.said), /share the page or database with the integration/);
      assert.match(say("de", err.said), /mit der Integration teilen/);
      return true;
    });
    await assert.rejects(c.resolveDataSource("kein Link"), (err: NotionError) => err.failure === "invalid");
  }));

test("Client: 429 wartet nach Retry-After und versucht es wieder; zu lange Wartezeit endet mit rate_limited; ein falsches Token ist 401", () =>
  withFakeNotion(async (fake) => {
    const waits: number[] = [];
    const c = client(fake, waits);
    fake.fail({ status: 429, retryAfter: 2, times: 2 });
    assert.equal((await c.me()).id, fake.botId);
    assert.equal(waits.length, 2);
    assert.ok(waits.every((w) => w >= 2000 && w < 2200), JSON.stringify(waits));
    fake.fail({ status: 429, retryAfter: 120 });
    await assert.rejects(c.me(), (err: NotionError) => err.failure === "rate_limited" && /120 s/.test(say("en", err.said)));
    const wrong = new NotionClient({ token: "ntn_falsch", baseUrl: fake.url, sleep: async () => {} });
    await assert.rejects(wrong.me(), (err: NotionError) => err.failure === "unauthorized");
  }));

test("Client: 5xx wird bei Lesen und Eigenschaften wiederholt, bei Kommentar, Anhängen und Anlegen nie (unsicher)", () =>
  withFakeNotion(async (fake) => {
    const { tasks } = fake.liveLike();
    const c = client(fake);
    fake.fail({ status: 503, code: "service_unavailable", times: 2 });
    assert.equal((await c.page(tasks.page)).id, tasks.page);
    fake.fail({ status: 502, code: "bad_gateway", when: (r) => r.path === "/v1/comments" });
    const before = fake.requests.length;
    await assert.rejects(c.comment(tasks.page, "Hallo"), (err: NotionError) => err.uncertain && err.failure === "unavailable");
    assert.equal(fake.requests.length - before, 1, "nicht wiederholt");
    assert.equal(fake.comments.length, 0);
    fake.fail({ status: 500, when: (r) => r.method === "PATCH" && r.path.endsWith("/markdown") });
    await assert.rejects(c.appendMarkdown(tasks.page, "x"), (err: NotionError) => err.uncertain);
    fake.fail({ status: 500, when: (r) => r.method === "PATCH" && !r.path.endsWith("/markdown") });
    const updated = await c.updateProperties(tasks.page, { Ergebnis: { rich_text: richText("Zweimal ist gleich") } });
    assert.equal(propertyText(updated.properties.Ergebnis), "Zweimal ist gleich");
  }));

test("Client: kein Token in Fehlertexten, auch wenn Notion es zurückgibt; Netzfehler beim Schreiben ist unsicher", async () => {
  const token = "ntn_geheim_1234567890";
  const echo = new NotionClient({
    token,
    baseUrl: "https://api.notion.test",
    sleep: async () => {},
    fetch: async () => new Response(JSON.stringify({ object: "error", status: 400, code: "validation_error", message: `bad header Bearer ${token}` }), { status: 400 }),
  });
  await assert.rejects(echo.me(), (err: NotionError) => {
    const text = `${say("en", err.said)} ${say("de", err.said)} ${err.message} ${JSON.stringify(err)}`;
    assert.ok(!text.includes(token), text);
    return err.failure === "invalid";
  });
  let calls = 0;
  const down = new NotionClient({
    token,
    baseUrl: "https://api.notion.test",
    sleep: async () => {},
    fetch: async () => {
      calls++;
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    },
  });
  await assert.rejects(down.comment("9e4b17a0-6c2d-81d8-b6e2-7f40c9a5e113", "x"), (err: NotionError) => err.uncertain && /ECONNRESET/.test(say("en", err.said)));
  assert.equal(calls, 1);
  await assert.rejects(down.me(), (err: NotionError) => err.failure === "network");
  assert.equal(calls, 5, "Lesen: vier Versuche");
});

test("Abfrage: Seiten blättern, Grenze, filter_properties wiederholt; ohne sie nur der Titel", () =>
  withFakeNotion(async (fake) => {
    const { tasks } = fake.liveLike();
    for (let i = 0; i < 230; i++) fake.addPage(tasks.dataSource, { Aufgabe: `Seite ${i}`, Status: i % 2 ? "Bereit" : "Offen" });
    const c = client(fake);
    const all = await c.queryAll(tasks.dataSource, { limit: 1000 });
    assert.equal(all.pages.length, 231);
    assert.ok(all.complete);
    assert.deepEqual(Object.keys(all.pages[0]!.properties), ["Aufgabe"]);
    const part = await c.queryAll(tasks.dataSource, { limit: 120, properties: ["Aufgabe", "Status"] });
    assert.equal(part.pages.length, 120);
    assert.ok(!part.complete);
    const last = fake.requests.at(-1)!;
    assert.deepEqual(last.query.getAll("filter_properties"), ["Aufgabe", "Status"]);
    assert.deepEqual(Object.keys(part.pages[0]!.properties).sort(), ["Aufgabe", "Status"]);
    const ready = await c.queryAll(tasks.dataSource, { filter: { property: "Status", status: { equals: "Bereit" } }, limit: 1000 });
    assert.equal(ready.pages.length, 115);
  }));

test("Filter: Status oder Auswahl passt zum echten Typ, auch in and/or; ohne das lehnt Notion ab", () =>
  withFakeNotion(async (fake) => {
    const { tasks } = fake.liveLike();
    fake.addPage(tasks.dataSource, { Aufgabe: "A", Status: "Bereit", "Priorität": "hoch" });
    const c = client(fake);
    const ds = await c.resolveDataSource(tasks.database);
    const wrong = { and: [{ property: "Status", select: { equals: "Bereit" } }, { property: "Priorität", status: { equals: "hoch" } }] };
    await assert.rejects(c.queryAll(ds.id, { filter: wrong, limit: 10 }), (err: NotionError) => err.failure === "invalid");
    const fitted = fitFilter(wrong, ds) as { and: Array<Record<string, unknown>> };
    assert.deepEqual(fitted.and[0], { property: "Status", status: { equals: "Bereit" } });
    assert.deepEqual(fitted.and[1], { property: "Priorität", select: { equals: "hoch" } });
    assert.equal((await c.queryAll(ds.id, { filter: fitted, limit: 10 })).pages.length, 1);
  }));

const schema = (type: string, options: string[] = []): PropertySchema => ({ id: "x", name: "x", type, [type]: { options: options.map((name) => ({ name })) } }) as PropertySchema;

test("Eigenschaften setzen: je Typ, Status und Auswahl ohne Rücksicht auf Groß- und Kleinschreibung, unbekannte Werte mit der Liste", () => {
  assert.deepEqual(propertyInput("Status", schema("status", ["Offen", "Erledigt"]), "erledigt"), { value: { status: { name: "Erledigt" } } });
  assert.deepEqual(propertyInput("Status", schema("select", ["Offen", "Erledigt"]), "Erledigt"), { value: { select: { name: "Erledigt" } } });
  const unknown = propertyInput("Status", schema("status", ["Offen", "Erledigt"]), "Fertig");
  assert.ok("error" in unknown && /Offen, Erledigt/.test(unknown.error));
  assert.deepEqual(propertyInput("Tags", schema("multi_select", ["a", "b"]), "a, B"), { value: { multi_select: [{ name: "a" }, { name: "b" }] } });
  assert.deepEqual(propertyInput("N", schema("number"), "3,5"), { value: { number: 3.5 } });
  assert.deepEqual(propertyInput("D", schema("date"), "2026-12-24"), { value: { date: { start: "2026-12-24" } } });
  assert.ok("error" in propertyInput("D", schema("date"), "morgen"));
  assert.deepEqual(propertyInput("C", schema("checkbox"), "ja"), { value: { checkbox: true } });
  assert.ok("error" in propertyInput("U", schema("url"), "javascript:alert(1)"));
  assert.ok("error" in propertyInput("P", schema("people"), "x"));
  const long = propertyInput("T", schema("rich_text"), "x".repeat(4500));
  assert.ok("value" in long && (long.value.rich_text as unknown[]).length === 3);
  const ds = { properties: { Aufgabe: schema("title"), Status: schema("status", ["Offen"]) } } as unknown as DataSource;
  assert.deepEqual(Object.keys((propertiesInput(ds, { title: "Neu", status: "offen" }) as { properties: object }).properties), ["Aufgabe", "Status"]);
  assert.ok("error" in propertiesInput(ds, { Gibtsnicht: 1 }));
});

test("Lesen: Eigenschaften als Zeilen, Markdown ohne signierte Links", () => {
  const page = {
    properties: {
      Aufgabe: { type: "title", title: [{ plain_text: "Titel" }] },
      Status: { type: "status", status: { name: "Bereit" } },
      Tags: { type: "multi_select", multi_select: [{ name: "a" }, { name: "b" }] },
      Erledigt: { type: "checkbox", checkbox: false },
      Leer: { type: "rich_text", rich_text: [] },
    },
  };
  assert.deepEqual(propertyLines(page), ["Status: Bereit", "Tags: a, b", "Erledigt: nein", "Leer: –"]);
  const md = [
    "![Diagramm](https://prod-files-secure.s3.amazonaws.com/abc/diagramm.png?X-Amz-Signature=geheim)",
    '<file source="https://prod-files-secure.s3.amazonaws.com/abc/vertrag.pdf?X-Amz-Signature=geheim">Vertrag</file>',
    '<pdf source="https://prod-files-secure.s3.amazonaws.com/abc/plan.pdf?sig=1"/>',
    '<page url="https://www.notion.so/abc">Unterseite A</page>',
    '<database url="https://www.notion.so/def">Tabelle</database>',
    '<unknown url="https://www.notion.so/x#b" alt="bookmark"/>',
  ].join("\n");
  const clean = cleanMarkdown(md);
  assert.ok(!clean.includes("Signature") && !clean.includes("sig="), clean);
  assert.match(clean, /\[Bild: Diagramm\]/);
  assert.match(clean, /\[Datei: Vertrag\]/);
  assert.match(clean, /\[PDF: plan\.pdf\]/);
  assert.match(clean, /\[Unterseite: Unterseite A\]/);
  assert.match(clean, /\[Datenbank: Tabelle\]/);
  assert.match(clean, /\[nicht lesbar: bookmark\]/);
});
