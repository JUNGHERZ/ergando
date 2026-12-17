// Tests for the trigger registry: the sources come from the registry only (no
// fallback from the .env), several mailboxes at once, reload on every pass
// (fingerprint), disabled sources and unresolvable ${env:…} references, webhook
// sources, mail routing via resolveMail.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTriggerRegistry, type TriggerRegistry } from "./index.js";
import { resolveEnvRefs } from "./specs.js";
import { say } from "../i18n/said.js";
import { loadConfig } from "../core/config.js";
import type { MailMessage } from "../core/types.js";
import type { SaveResult } from "../registry/store.js";
import { makeTestRegistry, type TestRegistry } from "../testing/registry.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";

interface Env {
  /** DATA_DIR of the config: the fake mailboxes live below it */
  dir: string;
  t: TestRegistry;
  reg: TriggerRegistry;
}

/** A trigger registry on a fresh registry and data directory; cleaned up afterwards. */
async function withTriggers(fn: (env: Env) => Promise<void>, settings: NodeJS.ProcessEnv = {}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-reg-"));
  const t = await makeTestRegistry();
  const reg = buildTriggerRegistry(loadConfig({ MODE: "fake", DATA_DIR: dir, ...settings }), t.store, t.registry);
  try {
    await fn({ dir, t, reg });
  } finally {
    await reg.disposeAll();
    await t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Saving must work here; a rejected save would only show up later as a confusing failure. */
function saved(result: SaveResult<unknown>): void {
  if (!result.ok) assert.fail(`Speichern abgelehnt: ${JSON.stringify(result)}`);
}

function mail(id: string): MailMessage {
  return {
    id,
    folder: "INBOX",
    from: "absender@example.de",
    to: ["eingang@example.de"],
    subject: `Mail ${id}`,
    date: "2026-12-08T08:00:00.000Z",
    bodyText: "Text",
    seen: false,
    attachments: [],
  };
}

test("Registry: Quellen kommen nur aus dem Registry — ohne Eintrag gibt es keine, auch nicht aus der .env", async () => {
  // Settings that describe a fake mailbox, an IMAP mailbox and a webhook: none of them makes a source
  const settings: NodeJS.ProcessEnv[] = [
    { MODE: "fake" },
    {
      MODE: "imap",
      IMAP_HOST: "imap.example.de",
      IMAP_USER: "postfach@example.de",
      IMAP_PASSWORD: "geheim",
      TRIGGER_WEBHOOK_ENABLED: "true",
    },
  ];
  for (const env of settings) {
    await withTriggers(async ({ t, reg }) => {
      assert.deepEqual(await reg.refresh(), { added: [], removed: [], errors: [] });
      assert.deepEqual(reg.describe(), []);
      assert.equal(reg.primaryMail(), undefined);
      assert.equal(reg.webhook, undefined);
      assert.deepEqual(await reg.collectAll(), []);

      // What the registry holds is what runs — nothing besides it
      saved(await t.registry.saveSource({ name: "eingang", kind: "fake" }));
      assert.deepEqual(await reg.refresh(), { added: ["eingang"], removed: [], errors: [] });
      const desc = reg.describe();
      assert.equal(desc.length, 1);
      assert.equal(desc[0]?.name, "eingang");
      assert.equal(desc[0]?.kind, "fake");
    }, env);
  }
});

test("Registry: mehrere fake-Quellen parallel + resolveMail pro Quelle", () =>
  withTriggers(async ({ t, reg }) => {
    saved(await t.registry.saveSource({ name: "eingang-a", kind: "fake", enabled: true }));
    saved(await t.registry.saveSource({ name: "eingang-b", kind: "fake", enabled: true }));
    const ref = await reg.refresh();
    assert.equal(ref.errors.length, 0);
    assert.equal(reg.describe().length, 2);
    const mailA = reg.resolveMail("eingang-a");
    const mailB = reg.resolveMail("eingang-b");
    assert.notEqual(mailA, mailB);
    // Unknown source: no fallback to another mailbox, but a placeholder whose
    // actions fail clearly.
    const unknown = reg.resolveMail("unbekannt");
    assert.equal(unknown.mode, "none");
    assert.notEqual(unknown, mailA);
    await assert.rejects(() => unknown.markSeen({ id: "x" } as never), /kein Postfach/);
  }));

test("Registry: Fake-Postfächer liegen unter DATA_DIR/mailbox/<Name>, die alten Namen unter DATA_DIR/mailbox", () =>
  withTriggers(async ({ dir, t, reg }) => {
    const names = ["eingang-a", "fake-mailbox", "fake-demo"];
    for (const name of names) saved(await t.registry.saveSource({ name, kind: "fake" }));
    await reg.refresh();
    const base: Record<string, string> = {
      "eingang-a": join(dir, "mailbox", "eingang-a"),
      "fake-mailbox": join(dir, "mailbox"),
      "fake-demo": join(dir, "mailbox"),
    };
    for (const name of names) {
      await (reg.resolveMail(name) as FakeMailAdapter).seed(mail(`m-${name}`));
      assert.ok(existsSync(join(base[name]!, "INBOX", `m-${name}.json`)), `${name}: Postfach unter ${base[name]}`);
    }
  }));

test("Registry: Hot-Reload — unveränderte Spec bleibt, geänderte wird getauscht", () =>
  withTriggers(async ({ t, reg }) => {
    saved(await t.registry.saveSource({ name: "eingang-a", kind: "fake", enabled: true }));
    await reg.refresh();
    const before = reg.resolveMail("eingang-a");

    // unchanged → same instance
    let ref = await reg.refresh();
    assert.equal(ref.added.length, 0);
    assert.equal(reg.resolveMail("eingang-a"), before);

    // changed (folder) → new instance
    saved(await t.registry.saveSource({ name: "eingang-a", kind: "fake", enabled: true, params: { folder: "SPAM" } }));
    ref = await reg.refresh();
    assert.equal(ref.added.length, 1);
    assert.notEqual(reg.resolveMail("eingang-a"), before);
    assert.equal(reg.describe()[0]?.params?.folder, "SPAM");

    // removed → gone from describe, and nothing takes its place (no fallback source)
    assert.deepEqual(await t.registry.deleteSource("eingang-a"), { ok: true, deleted: true });
    ref = await reg.refresh();
    assert.equal(ref.removed.length, 1);
    assert.deepEqual(reg.describe(), []);
    assert.equal(reg.resolveMail("eingang-a").mode, "none");
  }));

test("Registry: deaktivierte Quelle liefert keine Items", () =>
  withTriggers(async ({ dir, t, reg }) => {
    saved(await t.registry.saveSource({ name: "eingang-a", kind: "fake", enabled: false }));
    // The mailbox holds a mail, but the source is off
    await new FakeMailAdapter(join(dir, "mailbox", "eingang-a")).seed(mail("m-1"));
    await reg.refresh();
    const items = await reg.collectAll();
    assert.equal(items.length, 0);
    assert.equal(reg.describe()[0]?.enabled, false);

    // Switched on in the registry, the next reload delivers the mail
    saved(await t.registry.saveSource({ name: "eingang-a", kind: "fake", enabled: true }));
    await reg.refresh();
    const onItems = await reg.collectAll();
    assert.deepEqual(onItems.map((i) => [i.source, i.mailId]), [["eingang-a", "m-1"]]);
    assert.equal(reg.describe()[0]?.enabled, true);
  }));

test("Registry: fehlende Umgebungsvariable — die Quelle bleibt sichtbar, ist aber aus und meldet den Fehler", () =>
  withTriggers(async ({ t, reg }) => {
    const variable = "ERGANDO_TEST_IMAP_PASSWORD";
    saved(
      await t.registry.saveSource({
        name: "eingang-imap",
        kind: "imap",
        params: { host: "imap.example.de", user: "postfach@example.de", password: `\${env:${variable}}` },
      }),
    );
    try {
      delete process.env[variable];
      const ref = await reg.refresh();
      assert.equal(ref.errors.length, 1);
      assert.match(say("de", ref.errors[0] ?? ""), new RegExp(`eingang-imap.*${variable}`));
      const [off] = reg.describe();
      assert.equal(off?.name, "eingang-imap");
      assert.equal(off?.enabled, false);
      assert.match(say("de", off?.error ?? ""), new RegExp(variable));
      assert.deepEqual(await reg.collectAll(), []);
      assert.equal(reg.resolveMail("eingang-imap").mode, "none", "kein Adapter ohne aufgelöstes Geheimnis");

      // Once the variable is set, the next reload builds the source
      process.env[variable] = "geheim";
      const fixed = await reg.refresh();
      assert.deepEqual(fixed, { added: ["eingang-imap"], removed: [], errors: [] });
      const [on] = reg.describe();
      assert.equal(on?.enabled, true);
      assert.equal(on?.error, undefined);
      assert.equal(reg.resolveMail("eingang-imap").mode, "imap");

      // The resolved secret never shows up in the overview
      assert.equal(on?.params?.password, "***");
      assert.equal(on?.params?.host, "imap.example.de");
      assert.ok(!JSON.stringify(reg.describe()).includes("geheim"));
    } finally {
      delete process.env[variable];
    }
  }));

test("Registry: Webhook-Quellen — nur aktivierte Hooks nehmen Posts an, Items tragen den Hook als Quelle", () =>
  withTriggers(async ({ t, reg }) => {
    saved(await t.registry.saveSource({ name: "crm", kind: "webhook" }));
    saved(await t.registry.saveSource({ name: "abrechnung", kind: "webhook" }));
    // Sorts after an enabled hook on purpose; the other order is the next test
    saved(await t.registry.saveSource({ name: "alt", kind: "webhook", enabled: false }));
    saved(await t.registry.saveSource({ name: "eingang", kind: "fake" }));
    await reg.refresh();

    assert.equal(reg.hasWebhook("crm"), true);
    assert.equal(reg.hasWebhook("abrechnung"), true);
    assert.equal(reg.hasWebhook("alt"), false, "deaktivierter Hook");
    assert.equal(reg.hasWebhook("eingang"), false, "keine Webhook-Quelle");
    assert.equal(reg.hasWebhook("unbekannt"), false);

    // One shared queue: every post arrives exactly once, with its hook as the source
    const hook = reg.webhook;
    assert.ok(hook, "mit einer Webhook-Quelle gibt es den Webhook-Trigger");
    await hook.enqueue("crm", { event: "deal.won" }, {});
    await hook.enqueue("abrechnung", { event: "invoice.paid" }, {});
    const items = await reg.collectAll();
    assert.deepEqual(items.map((i) => [i.source, i.kind]).sort(), [
      ["abrechnung", "webhook"],
      ["crm", "webhook"],
    ]);
    assert.equal((await reg.collectAll()).length, 2, "ansehen nimmt nichts aus der Queue");
    // A pass takes the posts into the inbox first and only then out of the queue
    const ingested: string[] = [];
    await reg.pollAll(async (got) => {
      ingested.push(...got.map((i) => i.source));
    });
    assert.deepEqual(ingested.sort(), ["abrechnung", "crm"]);
    assert.deepEqual(await reg.collectAll(), [], "danach ist die Queue leer");
  }));

// A post in the older queue (from before 0.3.1) leaves it only once the inbox has it.
test("Registry: ein Post aus der älteren Queue bleibt dort, bis die Inbox ihn hat", () =>
  withTriggers(async ({ t, reg }) => {
    saved(await t.registry.saveSource({ name: "crm", kind: "webhook" }));
    await reg.refresh();
    await t.store.pushWebhookItem({ id: "webhook:crm:alt-1", name: "crm", event: "deal.won", text: "{}", headers: "{}", ts: "2026-12-07T10:00:00.000Z" });
    const failed = await reg.pollAll(async () => {
      throw new Error("Datenbank weg");
    });
    assert.equal(failed.errors.length, 1);
    assert.equal(await t.store.countWebhookItems(), 1, "nichts verloren");
    const got: string[] = [];
    await reg.pollAll(async (items) => {
      got.push(...items.map((i) => i.id));
    });
    assert.deepEqual(got, ["webhook:crm:alt-1"]);
    assert.equal(await t.store.countWebhookItems(), 0);
  }));

test(
  "Registry: ein deaktivierter Hook vor einem aktiven blockiert dessen Queue nicht",
  () =>
    withTriggers(async ({ t, reg }) => {
      // "aaa-alt" is built first and is off: the shared queue must still be drained for "crm"
      saved(await t.registry.saveSource({ name: "aaa-alt", kind: "webhook", enabled: false }));
      saved(await t.registry.saveSource({ name: "crm", kind: "webhook" }));
      await reg.refresh();
      await reg.webhook?.enqueue("crm", { event: "deal.won" }, {});
      assert.deepEqual((await reg.collectAll()).map((i) => i.source), ["crm"]);
    }),
);

test(
  "Registry: eine andere Geheimnis-Referenz baut die Quelle neu auf",
  () =>
    withTriggers(async ({ t, reg }) => {
      const [alt, neu] = ["ERGANDO_TEST_PASSWORD_ALT", "ERGANDO_TEST_PASSWORD_NEU"];
      const source = (variable: string): Record<string, unknown> => ({
        name: "eingang-imap",
        kind: "imap",
        params: { host: "imap.example.de", user: "postfach@example.de", password: `\${env:${variable}}` },
      });
      try {
        process.env[alt!] = "alt";
        process.env[neu!] = "neu";
        saved(await t.registry.saveSource(source(alt!)));
        await reg.refresh();
        const before = reg.resolveMail("eingang-imap");
        // Rotating the credential means pointing the source at another variable
        saved(await t.registry.saveSource(source(neu!)));
        assert.deepEqual((await reg.refresh()).added, ["eingang-imap"]);
        assert.notEqual(reg.resolveMail("eingang-imap"), before);
      } finally {
        delete process.env[alt!];
        delete process.env[neu!];
      }
    }),
);

// A reference resolves only where its value stays hidden, and
// never to Ergando's own secrets (reading them back would bypass every token rule).
test("Verweise: nur in Geheimnis-Feldern, nie auf Ergandos eigene Schlüssel", () => {
  const env = { IMAP_PW: "geheim", API_TOKEN: "start-token" };
  const free = resolveEnvRefs({ folder: "${env:IMAP_PW}", text: "Hallo ${env:IMAP_PW}" }, env);
  assert.equal(free.params.folder, "${env:IMAP_PW}", "Freitext bleibt wörtlich");
  assert.equal(free.params.text, "Hallo ${env:IMAP_PW}");
  assert.equal(free.errors.length, 2);
  assert.match(say("de", free.errors[0] ?? ""), /nur in Geheimnis-Feldern/);
  assert.match(say("en", free.errors[0] ?? ""), /only in secret fields/);
  const own = resolveEnvRefs({ password: "${env:API_TOKEN}", api_key: "${env:MONGO_URI}" }, { ...env, MONGO_URI: "mongodb://x" });
  assert.equal(own.params.password, "");
  assert.equal(own.params.api_key, "");
  assert.ok(own.errors.every((e) => /gehört Ergando selbst/.test(say("de", e))), JSON.stringify(own.errors));
  const ok = resolveEnvRefs({ password: "${env:IMAP_PW}" }, env);
  assert.deepEqual(ok, { params: { password: "geheim" }, errors: [] });
});
