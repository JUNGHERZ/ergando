// Tests for the registry model: strict validation on every
// level and the narrowing rule for triggers and skill bundles. They carry over
// what the file-based agent and skill loader tests guaranteed.

import { strict as assert } from "node:assert";
import test from "node:test";
import {
  checkReferences,
  checkSkillManifest,
  effectiveTrigger,
  parseAgent,
  parseProvider,
  parseSkillManifest,
  parseSource,
  type Agent,
  type RegistryIssue,
} from "./index.js";

/** The demo agent from agents/buchhaltung.yaml with two of its old skills as triggers. */
function demoAgent(): Record<string, unknown> {
  return {
    name: "buchhaltung",
    description: "Belegverarbeitung",
    instruction: "Du arbeitest für die Buchhaltung. Im Zweifel eskalierst du.",
    tools: [
      "storage.save_attachments",
      "mail.forward",
      "mail.move",
      "mail.mark_seen",
      "mail.list_attachments",
      "notify.escalate",
      "notify.log",
    ],
    model: { name: "claude-opus-5-5", effort: "medium" },
    policy: { forward_recipients: ["buchhaltung@example.de"], allowed_paths: ["rechnungen", "lieferscheine"] },
    triggers: [
      {
        id: "rechnungen",
        source: "demo-postfach",
        match: { from_contains: ["@papeterie-mueller.example"] },
        task: "Rechnungen ablegen und an die Buchhaltung weiterleiten.",
        tools: ["storage.save_attachments", "mail.forward", "mail.move", "notify.escalate", "notify.log"],
      },
      {
        id: "lieferscheine",
        source: "demo-postfach",
        match: { subject_contains: ["lieferschein"], has_attachment: true },
        fast_path: { action: "save_attachments", params: { folder: "lieferscheine" } },
      },
    ],
    budget: { max_runs_per_day: 200 },
  };
}

/** A copy of the demo agent with one trigger replaced by `change` merged into it. */
function withTrigger(index: number, change: Record<string, unknown>): Record<string, unknown> {
  const agent = demoAgent();
  const triggers = agent.triggers as Record<string, unknown>[];
  triggers[index] = { ...triggers[index], ...change };
  return agent;
}

function valid(input: unknown): Agent {
  const result = parseAgent(input);
  if (!result.ok) assert.fail(`expected a valid agent, got: ${JSON.stringify(result.issues)}`);
  return result.value;
}

function issues(input: unknown): RegistryIssue[] {
  const result = parseAgent(input);
  if (result.ok) assert.fail("expected issues, the agent was accepted");
  return result.issues;
}

function has(list: RegistryIssue[], path: string, code: RegistryIssue["code"]): RegistryIssue {
  const found = list.find((i) => i.path === path && i.code === code);
  assert.ok(found, `missing issue ${code} at ${path}; got ${JSON.stringify(list)}`);
  return found;
}

// ---------- Validation ----------

test("Registry: gültiger Agent mit Triggern läuft durch und bekommt Vorgaben", () => {
  const agent = valid(demoAgent());
  assert.equal(agent.enabled, true);
  assert.deepEqual(agent.skills, []);
  assert.equal(agent.triggers[0]?.enabled, true);
  assert.deepEqual(agent.triggers[1]?.fast_path, { action: "save_attachments", params: { folder: "lieferscheine" } });
  const minimal = valid({ name: "minimal", description: "Nur das Nötigste" });
  assert.deepEqual(minimal.tools, []);
  assert.deepEqual(minimal.policy, {});
  assert.equal(minimal.instruction, "");
});

test("Registry: unbekannte Felder sind auf jeder Ebene ein Fehler", () => {
  const input = demoAgent();
  input.quatsch = 1;
  (input.policy as Record<string, unknown>).unbekannt = [];
  const triggers = input.triggers as Record<string, unknown>[];
  (triggers[0] as Record<string, unknown>).zusatz = true;
  (triggers[1] as Record<string, unknown>).fast_path = {
    action: "save_attachments",
    params: { folder: "lieferscheine", extra: "x" },
  };
  const list = issues(input);
  has(list, "quatsch", "unknown_field");
  has(list, "policy.unbekannt", "unknown_field");
  has(list, "triggers[0].zusatz", "unknown_field");
  has(list, "triggers[1].fast_path.params.extra", "unknown_field");
});

test("Registry: Name, Beschreibung und Werkzeugnamen werden geprüft", () => {
  has(issues({ name: "A B", description: "x" }), "name", "invalid");
  has(issues({ name: "a--b", description: "x" }), "name", "invalid");
  has(issues({ name: "a" }), "description", "missing");
  has(issues({ name: "a", description: "   " }), "description", "invalid");
  has(issues({ name: "a", description: "x", tools: ["Mail Forward"] }), "tools[0]", "invalid");
});

test("Registry: Budget und Grenzen sind positive ganze Zahlen", () => {
  has(issues({ name: "a", description: "x", budget: { max_runs_per_day: -1 } }), "budget.max_runs_per_day", "invalid");
  has(issues({ name: "a", description: "x", policy: { max_turns: 0 } }), "policy.max_turns", "invalid");
  has(issues({ name: "a", description: "x", policy: { max_turns: 2.5 } }), "policy.max_turns", "invalid");
});

test("Registry: Fast Path — unbekannte Aktion und fehlender Empfänger", () => {
  has(issues(withTrigger(1, { fast_path: { action: "delete", params: {} } })), "triggers[1].fast_path.action", "invalid");
  has(issues(withTrigger(1, { fast_path: { action: "forward", params: {} } })), "triggers[1].fast_path.params.to", "missing");
  has(issues(withTrigger(1, { fast_path: { action: "move" } })), "triggers[1].fast_path.params", "missing");
});

test("Registry: Match prüft Regex und Kriterien, leer heißt jedes Item der Quelle", () => {
  has(issues(withTrigger(0, { match: { subject_regex: ["(kaputt"] } })), "triggers[0].match.subject_regex[0]", "invalid");
  has(issues(withTrigger(0, { match: { to_contains: ["x"] } })), "triggers[0].match.to_contains", "unknown_field");
  has(issues(withTrigger(0, { match: { has_attachment: "ja" } })), "triggers[0].match.has_attachment", "invalid");
  const agent = valid(withTrigger(0, { match: {} }));
  assert.deepEqual(agent.triggers[0]?.match, {});
});

test("Registry: Ablagepfade sind relativ und ohne ..", () => {
  has(issues({ name: "a", description: "x", policy: { allowed_paths: ["../etc"] } }), "policy.allowed_paths[0]", "invalid");
  has(issues({ name: "a", description: "x", policy: { allowed_paths: ["/data/ablage"] } }), "policy.allowed_paths[0]", "invalid");
  has(issues({ name: "a", description: "x", policy: { allowed_paths: ["rechnungen/"] } }), "policy.allowed_paths[0]", "invalid");
  valid({ name: "a", description: "x", policy: { allowed_paths: ["rechnungen/2026", "Belege Ausland"] } });
});

test("Registry: Trigger-IDs, Skills und Werkzeuge dürfen nicht doppelt vorkommen", () => {
  const input = withTrigger(1, { id: "rechnungen" });
  input.skills = ["protokoll", "protokoll"];
  input.tools = [...(input.tools as string[]), "notify.log"];
  const list = issues(input);
  has(list, "triggers", "duplicate");
  has(list, "skills", "duplicate");
  has(list, "tools", "duplicate");
});

// ---------- Narrowing ----------

test("Verengung: Trigger erbt Werkzeuge, Policy, Modell und Anweisung des Agenten", () => {
  const agent = valid(withTrigger(0, { tools: undefined }));
  const { effective, issues: list } = effectiveTrigger(agent, agent.triggers[0]!);
  assert.deepEqual(list, []);
  assert.deepEqual(effective.tools, agent.tools);
  assert.deepEqual(effective.policy.forward_recipients, ["buchhaltung@example.de"]);
  assert.equal(effective.policy.max_turns, 8);
  assert.equal(effective.policy.network, "none");
  assert.equal(effective.policy.max_parallel, 1);
  assert.equal(effective.model?.name, "claude-opus-5-5");
  assert.match(effective.instruction, /Buchhaltung/);
  assert.equal(effective.task, "Rechnungen ablegen und an die Buchhaltung weiterleiten.");
});

test("Verengung: Trigger darf verengen", () => {
  const agent = valid(withTrigger(0, { tools: ["notify.log"], policy: { allowed_paths: ["rechnungen/2026"], max_turns: 4 } }));
  const { effective, issues: list } = effectiveTrigger(agent, agent.triggers[0]!);
  assert.deepEqual(list, []);
  assert.deepEqual(effective.tools, ["notify.log"]);
  assert.deepEqual(effective.policy.allowed_paths, ["rechnungen/2026"]);
  assert.equal(effective.policy.max_turns, 4);
});

test("Verengung: Trigger darf NICHT erweitern — Werkzeuge", () => {
  const list = issues(withTrigger(0, { tools: ["notify.log", "storage.save_text_file"] }));
  const found = has(list, "triggers[0].tools", "widens");
  assert.match(found.message, /storage\.save_text_file/);
  assert.match(found.message, /only narrow/);
});

test("Verengung: Empfänger-Pinning — fremde Adresse ist ein Fehler und nie wirksam", () => {
  const input = withTrigger(0, { policy: { forward_recipients: ["fremd@evil.example"] } });
  has(issues(input), "triggers[0].policy.forward_recipients", "widens");
  // Even if someone ignores the error: the address is not in the effective policy.
  const agent = valid(demoAgent());
  const trigger = { ...agent.triggers[0]!, policy: { forward_recipients: ["fremd@evil.example"] } };
  assert.deepEqual(effectiveTrigger(agent, trigger).effective.policy.forward_recipients, []);
});

test("Verengung: Ablagepfade nur innerhalb der Ordner des Agenten", () => {
  has(issues(withTrigger(0, { policy: { allowed_paths: ["privat"] } })), "triggers[0].policy.allowed_paths", "widens");
  has(issues(withTrigger(0, { policy: { allowed_paths: ["rechnungen-alt"] } })), "triggers[0].policy.allowed_paths", "widens");
});

test("Verengung: max_turns, max_tokens und network nie über dem Agenten", () => {
  has(issues(withTrigger(0, { policy: { max_turns: 12 } })), "triggers[0].policy.max_turns", "widens");
  has(issues(withTrigger(0, { policy: { network: "public" } })), "triggers[0].policy.network", "widens");
  const input = withTrigger(0, { policy: { max_tokens: 50_000 } });
  (input.policy as Record<string, unknown>).max_tokens = 20_000;
  has(issues(input), "triggers[0].policy.max_tokens", "widens");
  // Without a limit on the agent, the trigger may set one.
  valid(withTrigger(0, { policy: { max_tokens: 50_000 } }));
});

test("Verengung: Fast Path braucht Werkzeug, Empfänger und Ordner des Triggers", () => {
  has(
    issues(withTrigger(1, { fast_path: { action: "forward", params: { to: "fremd@evil.example" } } })),
    "triggers[1].fast_path.params.to",
    "not_allowed",
  );
  has(
    issues(withTrigger(1, { fast_path: { action: "save_attachments", params: { folder: "privat" } } })),
    "triggers[1].fast_path.params.folder",
    "not_allowed",
  );
  has(
    issues(withTrigger(1, { tools: ["notify.log"], fast_path: { action: "mark_seen" } })),
    "triggers[1].fast_path.action",
    "not_allowed",
  );
  const agent = valid(withTrigger(1, { fast_path: { action: "forward", params: { to: "buchhaltung@example.de" } } }));
  assert.deepEqual(agent.triggers[1]?.fast_path, {
    action: "forward",
    params: { to: "buchhaltung@example.de", then_mark_seen: true },
  });
});

test("Verengung: Trigger-Modell überschreibt einzelne Werte des Agenten", () => {
  const agent = valid(withTrigger(0, { model: { effort: "high" } }));
  const { effective } = effectiveTrigger(agent, agent.triggers[0]!);
  assert.deepEqual(effective.model, { name: "claude-opus-5-5", effort: "high" });
});

test("Verengung: pausierter Agent und abgeschalteter Trigger blockieren mit Grund", () => {
  const paused = valid({ ...demoAgent(), paused_reason: "SMTP-Zugang abgelaufen" });
  assert.match(effectiveTrigger(paused, paused.triggers[0]!).effective.blocked ?? "", /SMTP-Zugang abgelaufen/);
  const off = valid(withTrigger(0, { enabled: false }));
  assert.match(effectiveTrigger(off, off.triggers[0]!).effective.blocked ?? "", /rechnungen/);
  assert.equal(effectiveTrigger(off, off.triggers[1]!).effective.blocked, undefined);
});

test("Sperrkennzeichen: gilt vom Agenten für alle Trigger, ein Trigger kann es selbst setzen", () => {
  const restricted = valid({ ...demoAgent(), restricted: { reason: "VS-NfD" } });
  for (const trigger of restricted.triggers) {
    assert.equal(effectiveTrigger(restricted, trigger).effective.restricted?.reason, "VS-NfD");
  }
  const one = valid(withTrigger(0, { restricted: { reason: "KI-Verbot im Vertrag" } }));
  assert.equal(effectiveTrigger(one, one.triggers[0]!).effective.restricted?.reason, "KI-Verbot im Vertrag");
  assert.equal(effectiveTrigger(one, one.triggers[1]!).effective.restricted, undefined);
});

test("Sperrkennzeichen: Begründung ist Pflicht", () => {
  has(issues({ name: "a", description: "x", restricted: {} }), "restricted.reason", "missing");
  has(issues({ name: "a", description: "x", restricted: { reason: "  " } }), "restricted.reason", "invalid");
});

// ---------- Skill bundles and references ----------

test("Skill-Bündel: Agent-Skills-Frontmatter, allowed-tools als Liste oder Text", () => {
  const asText = parseSkillManifest({ name: "protokoll", description: "Protokolle", "allowed-tools": "mail.forward, notify.log" });
  assert.ok(asText.ok);
  assert.deepEqual(asText.value["allowed-tools"], ["mail.forward", "notify.log"]);
  const asList = parseSkillManifest({ name: "protokoll", description: "Protokolle", "allowed-tools": ["notify.log"], license: "MIT" });
  assert.ok(asList.ok);
  const bad = parseSkillManifest({ name: "protokoll", description: "x", "allowed-tools": "Bash(git:*)" });
  assert.ok(!bad.ok);
});

test("Skill-Bündel: altes SKILL.md-Feld trigger ist ein Fehler mit Hinweis", () => {
  const result = parseSkillManifest({ name: "alt", description: "x", trigger: { kind: "email" } });
  assert.ok(!result.ok);
  const found = has(result.issues, "trigger", "unknown_field");
  assert.match(found.message, /triggers belong to the agent/);
});

test("Skill-Bündel: allowed-tools muss in den Werkzeugen des Agenten liegen", () => {
  const agent = valid(demoAgent());
  const manifest = parseSkillManifest({ name: "breit", description: "x", "allowed-tools": ["notify.log", "sandbox.exec"] });
  assert.ok(manifest.ok);
  const list = checkSkillManifest(agent, manifest.value);
  has(list, "allowed-tools", "widens");
  assert.match(list[0]?.message ?? "", /sandbox\.exec/);
});

test("Verweise: unbekannte Quelle und unbekanntes Skill-Bündel", () => {
  const agent = valid({ ...demoAgent(), skills: ["protokoll", "fehlt"] });
  const protokoll = parseSkillManifest({ name: "protokoll", description: "x", "allowed-tools": ["notify.log"] });
  assert.ok(protokoll.ok);
  const list = checkReferences(agent, {
    sources: new Set(["anderes-postfach"]),
    skills: new Map([["protokoll", protokoll.value]]),
  });
  has(list, "triggers[0].source", "unknown_reference");
  has(list, "triggers[1].source", "unknown_reference");
  has(list, "skills[1]", "unknown_reference");
  assert.equal(list.filter((i) => i.path === "skills[0]").length, 0);
});

// ---------- Sources and providers ----------

test("Quelle: IMAP braucht Host, Nutzer und Passwort als ${env:…}-Verweis", () => {
  const ok = parseSource({
    name: "eingang",
    kind: "imap",
    params: { host: "imap.example.de", user: "postfach@example.de", password: "${env:IMAP_PASSWORD}" },
  });
  assert.ok(ok.ok);
  assert.equal(ok.value.kind, "imap");
  if (ok.value.kind === "imap") {
    assert.equal(ok.value.params.port, 993);
    assert.equal(ok.value.params.tls, true);
    assert.deepEqual(ok.value.params.folders, ["INBOX"]);
  }
  const plain = parseSource({
    name: "eingang",
    kind: "imap",
    params: { host: "imap.example.de", user: "postfach@example.de", password: "geheim123" },
  });
  assert.ok(!plain.ok);
  has(plain.issues, "params.password", "invalid");
});

test("Quelle: unbekannte Art und unbekannte Parameter", () => {
  const kind = parseSource({ name: "x", kind: "pop3", params: {} });
  assert.ok(!kind.ok);
  has(kind.issues, "kind", "invalid");
  const extra = parseSource({ name: "x", kind: "fake", params: { folder: "INBOX", host: "y" } });
  assert.ok(!extra.ok);
  has(extra.issues, "params.host", "unknown_field");
  const webhook = parseSource({ name: "hooks", kind: "webhook" });
  assert.ok(webhook.ok);
});

test("Anbindung: https Pflicht, http nur lokal, Schlüssel nur als Verweis", () => {
  const requesty = parseProvider({
    name: "requesty",
    kind: "anthropic",
    base_url: "https://router.eu.requesty.ai",
    api_key: "${env:REQUESTY_API_KEY}",
    model_prefix: "anthropic/",
    prices: { "claude-opus-5-5": { input: 5, output: 25, cache_write: 6.25, cache_read: 0.5 } },
  });
  assert.ok(requesty.ok);
  assert.ok(parseProvider({ name: "ollama", kind: "openai", base_url: "http://localhost:11434/v1" }).ok);
  const remoteHttp = parseProvider({ name: "x", kind: "openai", base_url: "http://api.example.com/v1" });
  assert.ok(!remoteHttp.ok);
  const plainKey = parseProvider({ name: "x", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "sk-ant-123" });
  assert.ok(!plainKey.ok);
  has(plainKey.issues, "api_key", "invalid");
  const self = parseProvider({ name: "x", kind: "anthropic", base_url: "https://api.anthropic.com", fallback: "x" });
  assert.ok(!self.ok);
  const negative = parseProvider({
    name: "x",
    kind: "anthropic",
    base_url: "https://api.anthropic.com",
    prices: { m: { input: -1, output: 1 } },
  });
  assert.ok(!negative.ok);
});
