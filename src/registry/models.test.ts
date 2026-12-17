// Tests for the model checks: what an agent or trigger asks
// of a model (thinking, effort, display) against what the model can do, the
// rules for OpenAI-compatible providers, fallbacks between providers, and the
// registry store, which runs these checks on every save and keeps a provider
// while something still uses it.

import { strict as assert } from "node:assert";
import test from "node:test";
import { EFFORTS } from "../model/types.js";
import { makeTestRegistry, type TestRegistry } from "../testing/registry.js";
import type { SaveResult } from "./store.js";
import {
  checkModels,
  checkProviderFallback,
  parseAgent,
  parseProvider,
  type Agent,
  type CapabilityLookup,
  type Provider,
  type RegistryIssue,
} from "./index.js";

const NO_PROVIDERS: ReadonlyMap<string, Provider> = new Map();

/** A valid agent with one trigger; `model` is the agent's model, `triggerModel` the trigger's override. */
function agentWith(model?: Record<string, unknown>, triggerModel?: Record<string, unknown>): Agent {
  const parsed = parseAgent({
    name: "pruefling",
    description: "Modellprüfung",
    ...(model ? { model } : {}),
    triggers: [{ id: "eingang", source: "demo-postfach", ...(triggerModel ? { model: triggerModel } : {}) }],
  });
  if (!parsed.ok) assert.fail(`expected a valid agent, got: ${JSON.stringify(parsed.issues)}`);
  return parsed.value;
}

function provider(input: Record<string, unknown>): Provider {
  const parsed = parseProvider(input);
  if (!parsed.ok) assert.fail(`expected a valid provider, got: ${JSON.stringify(parsed.issues)}`);
  return parsed.value;
}

function providerMap(...list: Provider[]): Map<string, Provider> {
  return new Map(list.map((p) => [p.name, p]));
}

/** Issues for an agent whose own model is `model`. */
function modelIssues(
  model: Record<string, unknown>,
  providers: ReadonlyMap<string, Provider> = NO_PROVIDERS,
  live?: CapabilityLookup,
): RegistryIssue[] {
  return checkModels(agentWith(model), providers, live);
}

function has(list: RegistryIssue[], path: string, code: RegistryIssue["code"]): RegistryIssue {
  const found = list.find((i) => i.path === path && i.code === code);
  assert.ok(found, `missing issue ${code} at ${path}; got ${JSON.stringify(list)}`);
  return found;
}

/** The issues of a refused save; fails if the save went through or ran into a conflict. */
function issuesOf<T>(result: SaveResult<T>): RegistryIssue[] {
  assert.ok(!result.ok && "issues" in result, `expected issues, got ${JSON.stringify(result)}`);
  return result.issues;
}

// ---------- Claude models from the table ----------

test("Modell: Denken aus bei claude-opus-5-5 wird abgelehnt", () => {
  const list = modelIssues({ name: "claude-opus-5-5", thinking: "off" });
  assert.equal(list.length, 1);
  const found = has(list, "model.thinking", "not_allowed");
  assert.match(found.message, /cannot turn thinking off/);
  // Thinking on, at any effort and with a display, is what the model does anyway
  assert.deepEqual(modelIssues({ name: "claude-opus-5-5", thinking: "adaptive", effort: "max", display: "omitted" }), []);
});

test("Modell: claude-sonnet-5-5 — Denken aus nur bis Denkstufe high und ohne display", () => {
  const xhigh = modelIssues({ name: "claude-sonnet-5-5", thinking: "off", effort: "xhigh" });
  assert.equal(xhigh.length, 1);
  assert.match(has(xhigh, "model.effort", "not_allowed").message, /up to "high", not "xhigh"/);
  has(modelIssues({ name: "claude-sonnet-5-5", thinking: "off", effort: "max" }), "model.effort", "not_allowed");

  assert.deepEqual(modelIssues({ name: "claude-sonnet-5-5", thinking: "off", effort: "high" }), []);
  assert.deepEqual(modelIssues({ name: "claude-sonnet-5-5", thinking: "off", effort: "low" }), []);
  assert.deepEqual(modelIssues({ name: "claude-sonnet-5-5", thinking: "off" }), []);

  const display = modelIssues({ name: "claude-sonnet-5-5", thinking: "off", display: "summarized" });
  assert.equal(display.length, 1);
  assert.match(has(display, "model.display", "not_allowed").message, /only applies while thinking is on/);

  // With thinking on, every effort and a display are fine
  assert.deepEqual(modelIssues({ name: "claude-sonnet-5-5", effort: "xhigh", display: "omitted" }), []);
});

test("Modell: claude-sonnet-5 — Denken aus bei jeder Denkstufe, anders als Opus 5 und Haiku 5.5", () => {
  for (const effort of EFFORTS) {
    assert.deepEqual(modelIssues({ name: "claude-sonnet-5", thinking: "off", effort }), [], effort);
  }
  has(modelIssues({ name: "claude-opus-5", thinking: "off", effort: "xhigh" }), "model.effort", "not_allowed");
  has(modelIssues({ name: "claude-haiku-5-5", thinking: "off", effort: "max" }), "model.effort", "not_allowed");
});

test("Modell: ohne Namen gilt das Standardmodell (LLM_MODEL), auch auf einer genannten Anthropic-Anbindung", () => {
  const requesty = provider({
    name: "requesty",
    kind: "anthropic",
    base_url: "https://router.eu.requesty.ai",
    api_key: "${env:REQUESTY_API_KEY}",
  });
  const known = providerMap(requesty);
  const opus55 = { model: "claude-opus-5-5" };
  // The agent's own model needs a name; a trigger's override on an agent without a model does not
  const triggerOnly = (override: Record<string, unknown>): Agent => agentWith(undefined, override);

  // The run would use claude-opus-5-5 on requesty, which cannot turn thinking off
  const unnamed = checkModels(triggerOnly({ provider: "requesty", thinking: "off" }), known, undefined, opus55);
  assert.equal(unnamed.length, 1);
  assert.match(
    has(unnamed, "triggers[0].model.thinking", "not_allowed").message,
    /^model "claude-opus-5-5" \(LLM_MODEL\) cannot turn thinking off/,
  );
  // Refused like the explicit name and like the default connection
  const explicit = checkModels(triggerOnly({ provider: "requesty", name: "claude-opus-5-5", thinking: "off" }), known, undefined, opus55);
  assert.match(has(explicit, "triggers[0].model.thinking", "not_allowed").message, /^model "claude-opus-5-5" cannot turn thinking off/);
  has(checkModels(triggerOnly({ thinking: "off" }), known, undefined, opus55), "triggers[0].model.thinking", "not_allowed");

  // The other rules as well: Sonnet 5.5 takes thinking off only up to high
  const sonnet55 = { model: "claude-sonnet-5-5" };
  has(checkModels(triggerOnly({ provider: "requesty", thinking: "off", effort: "xhigh" }), known, undefined, sonnet55), "triggers[0].model.effort", "not_allowed");
  assert.deepEqual(checkModels(triggerOnly({ provider: "requesty", thinking: "off", effort: "high" }), known, undefined, sonnet55), []);

  // The provider's Models API is asked about the default model
  const asked: Array<[string | undefined, string]> = [];
  const live: CapabilityLookup = (p, m) => {
    asked.push([p, m]);
    return undefined;
  };
  assert.deepEqual(checkModels(triggerOnly({ provider: "requesty", effort: "low" }), known, live, opus55), []);
  assert.deepEqual(asked, [["requesty", "claude-opus-5-5"]]);

  // Without a known default model there is nothing to check against
  assert.deepEqual(checkModels(triggerOnly({ provider: "requesty", thinking: "off" }), known), []);
});

test("Modell: claude-haiku-4-5 kennt keine Denkstufe", () => {
  for (const effort of EFFORTS) {
    const list = modelIssues({ name: "claude-haiku-4-5", effort });
    assert.equal(list.length, 1, `effort ${effort}`);
    assert.match(has(list, "model.effort", "not_allowed").message, /has no effort setting/);
  }
  // The dated ID follows the same rule
  has(modelIssues({ name: "claude-haiku-4-5-20251001", effort: "low" }), "model.effort", "not_allowed");
  // No adaptive thinking: nothing to switch on and nothing to display; off is how it works anyway
  has(modelIssues({ name: "claude-haiku-4-5", thinking: "adaptive" }), "model.thinking", "not_allowed");
  has(modelIssues({ name: "claude-haiku-4-5", display: "summarized" }), "model.display", "not_allowed");
  assert.deepEqual(modelIssues({ name: "claude-haiku-4-5", thinking: "off" }), []);
  assert.deepEqual(modelIssues({ name: "claude-haiku-4-5", max_tokens: 4000 }), []);
});

test("Modell: unbekanntes Modell — Einstellungen nur, wenn eine Models-API es beschreibt", () => {
  for (const setting of [{ effort: "high" }, { thinking: "adaptive" }, { thinking: "off" }, { display: "summarized" }]) {
    const list = modelIssues({ name: "claude-zukunft-6", ...setting });
    assert.equal(list.length, 1, JSON.stringify(setting));
    assert.match(has(list, "model.name", "not_allowed").message, /not in Ergando's table/);
  }
  assert.deepEqual(modelIssues({ name: "claude-zukunft-6" }), []);
  assert.deepEqual(modelIssues({ name: "claude-zukunft-6", max_tokens: 4000 }), []);

  const asked: Array<[string | undefined, string]> = [];
  const live: CapabilityLookup = (p, m) => {
    asked.push([p, m]);
    return m === "claude-zukunft-6"
      ? { adaptiveThinking: true, effortLevels: ["low", "medium", "high"], thinkingOff: "disabled" }
      : undefined;
  };
  assert.deepEqual(
    modelIssues({ name: "claude-zukunft-6", effort: "high", thinking: "adaptive", display: "omitted" }, NO_PROVIDERS, live),
    [],
  );
  assert.deepEqual(modelIssues({ name: "claude-zukunft-6", thinking: "off", effort: "low" }, NO_PROVIDERS, live), []);
  assert.deepEqual(asked[0], [undefined, "claude-zukunft-6"], "without a provider the default connection is asked");
  // The live levels are the rule now: max is not among them
  has(modelIssues({ name: "claude-zukunft-6", effort: "max" }, NO_PROVIDERS, live), "model.effort", "not_allowed");

  // With a provider of the Anthropic kind, its Models API is asked
  const requesty = provider({
    name: "requesty",
    kind: "anthropic",
    base_url: "https://router.eu.requesty.ai",
    api_key: "${env:REQUESTY_API_KEY}",
  });
  assert.deepEqual(
    modelIssues({ provider: "requesty", name: "claude-zukunft-6", effort: "medium" }, providerMap(requesty), live),
    [],
  );
  assert.deepEqual(asked.at(-1), ["requesty", "claude-zukunft-6"]);
});

// ---------- Providers ----------

test("Modell: OpenAI-kompatible Anbindung — kein thinking und display, effort nur wie deklariert", () => {
  const lokal = provider({
    name: "lokal",
    kind: "openai",
    base_url: "http://localhost:11434/v1",
    models: { "gpt-denker": { effort: ["low", "medium", "high"] } },
  });
  const known = providerMap(lokal);

  has(modelIssues({ provider: "lokal", name: "gpt-test", thinking: "off" }, known), "model.thinking", "not_allowed");
  has(modelIssues({ provider: "lokal", name: "gpt-test", thinking: "adaptive" }, known), "model.thinking", "not_allowed");
  has(modelIssues({ provider: "lokal", name: "gpt-test", display: "summarized" }, known), "model.display", "not_allowed");

  // Effort without a declaration for the model
  const undeclared = modelIssues({ provider: "lokal", name: "gpt-test", effort: "low" }, known);
  assert.equal(undeclared.length, 1);
  assert.match(has(undeclared, "model.effort", "not_allowed").message, /models\.gpt-test\.effort/);
  // Declared, but not this level
  const level = modelIssues({ provider: "lokal", name: "gpt-denker", effort: "xhigh" }, known);
  assert.equal(level.length, 1);
  assert.match(has(level, "model.effort", "not_allowed").message, /low, medium, high, not "xhigh"/);
  // Declared and in the list
  assert.deepEqual(modelIssues({ provider: "lokal", name: "gpt-denker", effort: "medium" }, known), []);
  // Without settings any model name goes: the provider knows its models
  assert.deepEqual(modelIssues({ provider: "lokal", name: "gpt-test", max_tokens: 1000 }, known), []);
  // The Claude table does not apply here: a level the table allows is still undeclared
  has(modelIssues({ provider: "lokal", name: "claude-opus-5-5", effort: "max" }, known), "model.effort", "not_allowed");
});

test("Modell: unbekannte Anbindung ist ein unknown_reference bei model.provider", () => {
  // Nothing else is checked for a provider that does not exist
  const list = modelIssues({ provider: "fehlt", name: "claude-opus-5-5", thinking: "off" });
  assert.equal(list.length, 1);
  assert.match(has(list, "model.provider", "unknown_reference").message, /"fehlt" does not exist/);
  // The same for a trigger's override
  const trigger = checkModels(agentWith({ name: "claude-opus-5-5" }, { provider: "fehlt" }), NO_PROVIDERS);
  assert.equal(trigger.length, 1);
  has(trigger, "triggers[0].model.provider", "unknown_reference");
});

test("Modell: Trigger-Überschreibung wird mit dem Modell des Agenten zusammengeführt", () => {
  const agentModel = { name: "claude-opus-5", effort: "xhigh" };
  // The agent's model alone is fine
  assert.deepEqual(checkModels(agentWith(agentModel), NO_PROVIDERS), []);
  // Thinking off from the trigger meets the agent's xhigh
  const list = checkModels(agentWith(agentModel, { thinking: "off" }), NO_PROVIDERS);
  assert.equal(list.length, 1);
  assert.match(has(list, "triggers[0].model.effort", "not_allowed").message, /with thinking off, model "claude-opus-5" takes effort up to "high"/);
  // Lowering the effort in the same override makes it valid
  assert.deepEqual(checkModels(agentWith(agentModel, { thinking: "off", effort: "high" }), NO_PROVIDERS), []);
  // A trigger that only changes the model inherits the agent's effort, which claude-haiku-4-5 does not take
  has(checkModels(agentWith(agentModel, { name: "claude-haiku-4-5" }), NO_PROVIDERS), "triggers[0].model.effort", "not_allowed");
  // An agent without a model: the trigger's override stands alone
  has(checkModels(agentWith(undefined, { name: "claude-opus-5-5", thinking: "off" }), NO_PROVIDERS), "triggers[0].model.thinking", "not_allowed");
});

test("Rückfall-Prüfung: sich selbst, fehlend, andere Art und ein Kreis aus zwei Anbindungen", () => {
  const primaer = provider({ name: "primaer", kind: "anthropic", base_url: "https://router.eu.requesty.ai" });
  const reserve = provider({ name: "reserve", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:ANTHROPIC_API_KEY}" });
  const lokal = provider({ name: "lokal", kind: "openai", base_url: "http://localhost:11434/v1" });

  assert.deepEqual(checkProviderFallback(primaer, providerMap(primaer, reserve)), [], "no fallback, nothing to check");
  assert.deepEqual(checkProviderFallback({ ...primaer, fallback: "reserve" }, providerMap(reserve)), []);

  // parseProvider already refuses this one, so it is built by hand
  const self: Provider = { ...primaer, fallback: "primaer" };
  assert.match(has(checkProviderFallback(self, providerMap(self)), "fallback", "invalid").message, /own fallback/);

  const missing = checkProviderFallback({ ...primaer, fallback: "fehlt" }, providerMap(reserve));
  assert.match(has(missing, "fallback", "unknown_reference").message, /"fehlt" does not exist/);

  const otherKind = checkProviderFallback({ ...primaer, fallback: "lokal" }, providerMap(lokal));
  assert.match(has(otherKind, "fallback", "not_allowed").message, /speaks openai, this provider anthropic/);

  const cycle = checkProviderFallback({ ...primaer, fallback: "reserve" }, providerMap({ ...reserve, fallback: "primaer" }));
  assert.match(has(cycle, "fallback", "invalid").message, /cycle/);
});

// ---------- The registry store ----------

const SOURCE = { name: "demo-postfach", kind: "fake" };

const LOKAL = {
  name: "lokal",
  kind: "openai",
  base_url: "http://localhost:11434/v1",
  prices: { "gpt-test": { input: 2.5, output: 10 } },
};
const PRIMAER = { name: "primaer", kind: "anthropic", base_url: "https://router.eu.requesty.ai", api_key: "${env:REQUESTY_API_KEY}" };
const RESERVE = { name: "reserve", kind: "anthropic", base_url: "https://api.anthropic.com", api_key: "${env:ANTHROPIC_API_KEY}" };

/** An agent with one trigger on the demo mailbox. */
function agentSpec(name: string, model?: Record<string, unknown>, triggerModel?: Record<string, unknown>): Record<string, unknown> {
  return {
    name,
    description: "Modellprüfung",
    tools: ["notify.log"],
    ...(model ? { model } : {}),
    triggers: [
      { id: "eingang", source: "demo-postfach", task: "Loggen.", ...(triggerModel ? { model: triggerModel } : {}) },
    ],
  };
}

async function withRegistry(fn: (t: TestRegistry) => Promise<void>, opts: { source?: boolean } = {}): Promise<void> {
  const t = await makeTestRegistry();
  try {
    if (opts.source ?? true) assert.ok((await t.registry.saveSource(SOURCE)).ok);
    await fn(t);
  } finally {
    await t.cleanup();
  }
}

test("Anbindung speichern: neu, gleicher Inhalt unverändert, Änderung geändert", () =>
  withRegistry(async ({ registry }) => {
    const first = await registry.saveProvider(LOKAL);
    assert.ok(first.ok);
    assert.equal(first.created, true);
    assert.equal(first.changed, true);

    // Same content in another key order
    const same = await registry.saveProvider({ prices: LOKAL.prices, base_url: LOKAL.base_url, kind: "openai", name: "lokal" });
    assert.ok(same.ok);
    assert.equal(same.created, false);
    assert.equal(same.changed, false);
    assert.equal(same.record.updated_at, first.record.updated_at);

    const changed = await registry.saveProvider({ ...LOKAL, prices: { "gpt-test": { input: 2, output: 8, cache_read: 0.5 } } });
    assert.ok(changed.ok);
    assert.equal(changed.created, false);
    assert.equal(changed.changed, true);
    assert.equal(changed.record.created_at, first.record.created_at);
    assert.deepEqual((await registry.getProvider("lokal"))?.spec.prices, { "gpt-test": { input: 2, output: 8, cache_read: 0.5 } });
    assert.deepEqual((await registry.listProviders()).map((p) => p.name), ["lokal"]);

    // Invalid input is refused and changes nothing
    has(issuesOf(await registry.saveProvider({ ...LOKAL, base_url: "http://api.example.com/v1" })), "base_url", "invalid");
    assert.equal((await registry.getProvider("lokal"))?.spec.base_url, LOKAL.base_url);
  }));

test("Anbindung speichern: die Rückfall-Regeln gelten beim Speichern", () =>
  withRegistry(
    async ({ registry }) => {
      has(issuesOf(await registry.saveProvider({ ...PRIMAER, fallback: "reserve" })), "fallback", "unknown_reference");
      assert.equal(await registry.getProvider("primaer"), null);
      has(issuesOf(await registry.saveProvider({ ...PRIMAER, fallback: "primaer" })), "fallback", "invalid");

      assert.ok((await registry.saveProvider(LOKAL)).ok);
      has(issuesOf(await registry.saveProvider({ ...PRIMAER, fallback: "lokal" })), "fallback", "not_allowed");

      assert.ok((await registry.saveProvider(RESERVE)).ok);
      assert.ok((await registry.saveProvider({ ...PRIMAER, fallback: "reserve" })).ok);
      // reserve falling back to primaer would close the circle
      has(issuesOf(await registry.saveProvider({ ...RESERVE, fallback: "primaer" })), "fallback", "invalid");
      assert.equal((await registry.getProvider("reserve"))?.spec.fallback, undefined);
    },
    { source: false },
  ));

test("Anbindung löschen: abgelehnt, solange Agent, Trigger oder eine andere Anbindung sie nutzen", () =>
  withRegistry(async ({ registry }) => {
    const zweit = { name: "zweit", kind: "openai", base_url: "http://127.0.0.1:8000/v1" };
    assert.ok((await registry.saveProvider(LOKAL)).ok);
    assert.ok((await registry.saveProvider({ ...zweit, fallback: "lokal" })).ok);
    assert.ok((await registry.saveAgent(agentSpec("agent-modell", { provider: "lokal", name: "gpt-test" }))).ok);
    assert.ok(
      (await registry.saveAgent(agentSpec("agent-trigger", { name: "claude-opus-5-5" }, { provider: "lokal", name: "gpt-test" }))).ok,
    );
    assert.ok((await registry.saveAgent(agentSpec("ohne-anbindung", { name: "claude-opus-5-5" }))).ok);

    assert.deepEqual(await registry.deleteProvider("lokal"), {
      ok: false,
      usedBy: ["agent-modell", "agent-trigger", "provider:zweit"],
    });
    assert.ok(await registry.getProvider("lokal"));

    // The users let go one by one: an agent in the trash no longer counts
    assert.equal(await registry.archiveAgent("agent-modell"), true);
    assert.deepEqual(await registry.deleteProvider("lokal"), { ok: false, usedBy: ["agent-trigger", "provider:zweit"] });
    assert.ok((await registry.saveAgent(agentSpec("agent-trigger", { name: "claude-opus-5-5" }))).ok);
    assert.ok((await registry.saveProvider(zweit)).ok);

    assert.deepEqual(await registry.deleteProvider("lokal"), { ok: true, deleted: true });
    assert.equal(await registry.getProvider("lokal"), null);
    assert.deepEqual(await registry.deleteProvider("lokal"), { ok: true, deleted: false });

    // The archived agent cannot come back while its provider is gone
    const restore = issuesOf(await registry.saveAgent(agentSpec("agent-modell", { provider: "lokal", name: "gpt-test" })));
    has(restore, "model.provider", "unknown_reference");
  }));

test("Agent speichern: Modell wird gegen die Anbindung geprüft, unbekannte Anbindung abgelehnt", () =>
  withRegistry(async ({ registry }) => {
    const onLokal = agentSpec("buchhaltung", { provider: "lokal", name: "gpt-test" });
    const unknown = issuesOf(await registry.saveAgent(onLokal));
    assert.deepEqual(unknown.map((i) => `${i.path}:${i.code}`), ["model.provider:unknown_reference"]);
    has(
      issuesOf(await registry.saveAgent(agentSpec("buchhaltung", { name: "claude-opus-5-5" }, { provider: "lokal" }))),
      "triggers[0].model.provider",
      "unknown_reference",
    );
    assert.equal(await registry.getAgent("buchhaltung"), null);

    assert.ok((await registry.saveProvider(LOKAL)).ok);
    const saved = await registry.saveAgent(onLokal);
    assert.ok(saved.ok);
    assert.equal(saved.record.version, 1);

    // The store runs the model checks: thinking off for claude-opus-5-5 and an effort the provider does not declare
    has(
      issuesOf(await registry.saveAgent(agentSpec("buchhaltung", { name: "claude-opus-5-5", thinking: "off" }))),
      "model.thinking",
      "not_allowed",
    );
    has(
      issuesOf(await registry.saveAgent(agentSpec("buchhaltung", { provider: "lokal", name: "gpt-test", effort: "high" }))),
      "model.effort",
      "not_allowed",
    );
    assert.equal((await registry.getAgent("buchhaltung"))?.version, 1, "nothing was written");

    // Live capabilities, once the runtime hands them over, describe models the table does not know
    const future = agentSpec("zukunft", { name: "claude-zukunft-6", effort: "high" });
    has(issuesOf(await registry.saveAgent(future)), "model.name", "not_allowed");
    registry.useCapabilities((_p, m) => (m === "claude-zukunft-6" ? { effortLevels: ["low", "medium", "high"] } : undefined));
    assert.ok((await registry.saveAgent(future)).ok);
  }));

test("Agent speichern: ohne Modellnamen prüft die Registry das Standardmodell, auch auf einer genannten Anbindung", () =>
  withRegistry(async ({ registry }) => {
    assert.ok((await registry.saveProvider(PRIMAER)).ok);
    // No model on the agent; the trigger names the provider but no model
    const spec = agentSpec("standardmodell", undefined, { provider: "primaer", thinking: "off" });

    // The runtime hands over LLM_MODEL; claude-opus-5-5 cannot turn thinking off
    registry.useDefaults({ model: "claude-opus-5-5" });
    has(issuesOf(await registry.saveAgent(spec)), "triggers[0].model.thinking", "not_allowed");
    assert.equal(await registry.getAgent("standardmodell"), null);

    // On the agent itself a model needs a name anyway
    has(issuesOf(await registry.saveAgent(agentSpec("standardmodell", { provider: "primaer", thinking: "off" }))), "model.name", "missing");

    // With a default model that can, the same agent is saved
    registry.useDefaults({ model: "claude-opus-5" });
    assert.ok((await registry.saveAgent(spec)).ok);
  }));

test("Agent speichern: die Quelle des Triggers muss weiterhin existieren", () =>
  withRegistry(
    async ({ registry }) => {
      assert.ok((await registry.saveProvider(LOKAL)).ok);
      const spec = agentSpec("buchhaltung", { provider: "lokal", name: "gpt-test" });
      const noSource = issuesOf(await registry.saveAgent(spec));
      assert.deepEqual(noSource.map((i) => `${i.path}:${i.code}`), ["triggers[0].source:unknown_reference"]);
      // Source and provider missing: both are reported at once
      const both = issuesOf(await registry.saveAgent(agentSpec("buchhaltung", { provider: "fehlt", name: "gpt-test" })));
      assert.deepEqual(both.map((i) => `${i.path}:${i.code}`).sort(), [
        "model.provider:unknown_reference",
        "triggers[0].source:unknown_reference",
      ]);
      assert.equal(await registry.getAgent("buchhaltung"), null);

      assert.ok((await registry.saveSource(SOURCE)).ok);
      assert.ok((await registry.saveAgent(spec)).ok);
    },
    { source: false },
  ));

test(
  "Anbindung speichern: Art ändern, während eine andere auf sie zurückfällt",
  () =>
    withRegistry(
      async ({ registry }) => {
        assert.ok((await registry.saveProvider(RESERVE)).ok);
        assert.ok((await registry.saveProvider({ ...PRIMAER, fallback: "reserve" })).ok);
        const switched = await registry.saveProvider({
          name: "reserve",
          kind: "openai",
          base_url: "https://api.openai.com/v1",
          api_key: "${env:OPENAI_API_KEY}",
        });
        assert.ok(!switched.ok, "primaer falls back to reserve, which would no longer speak its API");
      },
      { source: false },
    ),
);
