// Host patterns of the network allowlist: what a pattern is, what
// it covers (a wildcard every subdomain, never the apex), how a trigger's
// hosts narrow the agent's, and what a run keeps of both (snapshot ∩ now).

import { strict as assert } from "node:assert";
import test from "node:test";
import { hostAllowed, intersectPatterns, isHostPattern, normalizeHost, patternCovered, uncovered } from "./hosts.js";
import { narrowNetwork } from "../registry/narrow.js";
import { effectiveTrigger, parseAgent, type Agent } from "../registry/index.js";
import { localizeIssue } from "../registry/issues.js";

test("Ein Hostmuster ist ein Hostname oder *. mit einem Hostnamen: keine IP, kein Port, kein nacktes *", () => {
  for (const ok of ["api.example.com", "a.b.c.example.org", "*.example.com", "*.api.example.com", "x-1.example.io", "xn--mnchen-3ya.de"]) {
    assert.ok(isHostPattern(ok), ok);
  }
  for (const bad of [
    "*",
    "*.com",
    "localhost",
    "10.0.0.1",
    "127.0.0.1",
    "[::1]",
    "::1",
    "api.example.com:443",
    "https://api.example.com",
    "api.example.com/v1",
    "*example.com",
    "a.*.example.com",
    "**.example.com",
    "-api.example.com",
    "api..example.com",
    "API.EXAMPLE.COM",
    "example.123",
    "",
  ]) {
    assert.equal(isHostPattern(bad), false, bad);
  }
  assert.equal(normalizeHost(" API.Example.COM. "), "api.example.com");
  assert.equal(normalizeHost("[::1]"), "::1");
});

test("Ein Platzhalter deckt jede Subdomain, nie die Domain selbst; ein Name nur sich selbst", () => {
  assert.ok(hostAllowed("api.example.com", ["*.example.com"]));
  assert.ok(hostAllowed("a.b.example.com", ["*.example.com"]));
  assert.equal(hostAllowed("example.com", ["*.example.com"]), false);
  assert.equal(hostAllowed("badexample.com", ["*.example.com"]), false);
  assert.equal(hostAllowed("example.com.evil.io", ["*.example.com", "example.com"]), false);
  assert.ok(hostAllowed("example.com", ["example.com"]));
  assert.equal(hostAllowed("api.example.com", ["example.com"]), false);
  assert.equal(hostAllowed("api.example.com", []), false);
  // Patterns within patterns: a wildcard only by a wildcard at or above it
  assert.ok(patternCovered("api.example.com", ["*.example.com"]));
  assert.ok(patternCovered("*.api.example.com", ["*.example.com"]));
  assert.ok(patternCovered("*.example.com", ["*.example.com"]));
  assert.equal(patternCovered("*.example.com", ["example.com"]), false);
  assert.equal(patternCovered("*.example.com", ["*.api.example.com"]), false);
  assert.equal(patternCovered("example.com", ["*.example.com"]), false);
  assert.deepEqual(uncovered(["api.example.com", "example.com", "*.cdn.example.com", "other.io"], ["*.example.com"]), ["example.com", "other.io"]);
});

test("Was zwei Listen beide erlauben: von jedem verschachtelten Paar das engere", () => {
  assert.deepEqual(intersectPatterns(["*.example.com", "api.other.io"], ["api.example.com", "*.cdn.example.com", "x.io"]), ["api.example.com", "*.cdn.example.com"]);
  assert.deepEqual(intersectPatterns(["api.example.com"], ["api.example.com", "*.example.com"]), ["api.example.com"]);
  assert.deepEqual(intersectPatterns(["*.example.com"], ["example.com"]), []);
  assert.deepEqual(intersectPatterns([], ["api.example.com"]), []);
});

test("Netz eines Laufs: das engere aus Schnappschuss und jetzt; mit allowlist nur Hosts, die beide erlauben", () => {
  assert.deepEqual(narrowNetwork({ network: "public" }, { network: "none" }), { network: "none", allow_hosts: [] });
  assert.deepEqual(narrowNetwork({ network: "none" }, { network: "allowlist", allow_hosts: ["api.example.com"] }), { network: "none", allow_hosts: [] });
  // public allows every host: the other side's hosts hold
  assert.deepEqual(narrowNetwork({ network: "public" }, { network: "allowlist", allow_hosts: ["api.example.com"] }), { network: "allowlist", allow_hosts: ["api.example.com"] });
  assert.deepEqual(narrowNetwork({ network: "allowlist", allow_hosts: ["*.example.com"] }, { network: "public" }), { network: "allowlist", allow_hosts: ["*.example.com"] });
  // A host taken away holds at once; a new one the run did not begin with is not added
  assert.deepEqual(
    narrowNetwork({ network: "allowlist", allow_hosts: ["api.example.com", "files.example.com"] }, { network: "allowlist", allow_hosts: ["api.example.com", "new.example.com"] }),
    { network: "allowlist", allow_hosts: ["api.example.com"] },
  );
  assert.deepEqual(narrowNetwork({ network: "allowlist", allow_hosts: ["*.example.com"] }, { network: "allowlist", allow_hosts: ["api.example.com"] }), {
    network: "allowlist",
    allow_hosts: ["api.example.com"],
  });
});

function agent(policy: Record<string, unknown>, trigger: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "abrufer",
    description: "Holt Daten",
    tools: ["sandbox.exec", "notify.log"],
    policy,
    triggers: [{ id: "abruf", source: "demo-postfach", match: {}, ...trigger }],
    ...over,
  };
}

const messages = (issues: Array<{ key?: string; path: string }>): string[] => issues.map((i) => `${i.path}: ${i.key ?? ""}`);

test("Ein Trigger nennt weniger Hosts als sein Agent, nie andere; beim öffentlichen Agenten engt jede Liste ein", () => {
  // Within the agent's patterns: a subdomain of its wildcard, a wildcard below it
  const narrow = parseAgent(agent({ network: "allowlist", allow_hosts: ["*.example.com", "api.other.io"] }, { policy: { allow_hosts: ["api.example.com", "*.cdn.example.com"] } }));
  assert.ok(narrow.ok, JSON.stringify(narrow));
  const eff = effectiveTrigger(narrow.value, narrow.value.triggers[0]!).effective;
  assert.equal(eff.policy.network, "allowlist");
  assert.deepEqual(eff.policy.allow_hosts, ["api.example.com", "*.cdn.example.com"]);
  // The apex of a wildcard, another host: wider than the agent
  const wide = parseAgent(agent({ network: "allowlist", allow_hosts: ["*.example.com"] }, { policy: { allow_hosts: ["example.com", "api.example.com", "evil.io"] } }));
  assert.equal(wide.ok, false);
  if (!wide.ok) {
    assert.deepEqual(messages(wide.issues), ["triggers[0].policy.allow_hosts: issue.widens_allow_hosts"]);
    assert.match(localizeIssue(wide.issues[0]!, "de").message, /"example\.com", "evil\.io"/);
  }
  // The agent with the public network: any hosts a trigger with allowlist names narrow it
  const pub = parseAgent(agent({ network: "public" }, { policy: { network: "allowlist", allow_hosts: ["api.example.com"] } }));
  assert.ok(pub.ok, JSON.stringify(pub));
  const effPub = effectiveTrigger(pub.value, pub.value.triggers[0]!).effective;
  assert.deepEqual([effPub.policy.network, effPub.policy.allow_hosts], ["allowlist", ["api.example.com"]]);
  // A trigger cannot widen allowlist to public
  const up = parseAgent(agent({ network: "allowlist", allow_hosts: ["api.example.com"] }, { policy: { network: "public" } }));
  assert.equal(up.ok, false);
  if (!up.ok) assert.deepEqual(messages(up.issues), ["triggers[0].policy.network: issue.widens_network"]);
  // none stays below allowlist
  const down = parseAgent(agent({ network: "allowlist", allow_hosts: ["api.example.com"] }, { policy: { network: "none" } }));
  assert.ok(down.ok);
  assert.equal(effectiveTrigger(down.value, down.value.triggers[0]!).effective.policy.network, "none");
  // Without a list of its own, a trigger has the agent's hosts
  const same = parseAgent(agent({ network: "allowlist", allow_hosts: ["api.example.com"] }));
  assert.ok(same.ok);
  assert.deepEqual(effectiveTrigger(same.value, same.value.triggers[0]!).effective.policy.allow_hosts, ["api.example.com"]);
});

test("Hosts eines Triggers engen ein öffentliches Netz auf genau sie ein, auch wenn der Trigger das Netz des Agenten behält oder öffentlich sagt", () => {
  const eff = (policy: Record<string, unknown>, trigger: Record<string, unknown>) => {
    const parsed = parseAgent(agent(policy, { policy: trigger }));
    assert.ok(parsed.ok, JSON.stringify(parsed));
    const e = effectiveTrigger(parsed.value, parsed.value.triggers[0]!);
    assert.deepEqual(e.issues, []);
    return [e.effective.policy.network, e.effective.policy.allow_hosts];
  };
  // The trigger keeps the agent's (public) network, or says public: its hosts still hold, not any host
  assert.deepEqual(eff({ network: "public" }, { allow_hosts: ["api.example.com"] }), ["allowlist", ["api.example.com"]]);
  assert.deepEqual(eff({ network: "public" }, { network: "public", allow_hosts: ["api.example.com"] }), ["allowlist", ["api.example.com"]]);
  // An agent switched from allowlist to public keeps the narrowing of a trigger that inherits its network
  assert.deepEqual(eff({ network: "allowlist", allow_hosts: ["*.example.com"] }, { allow_hosts: ["api.example.com"] }), ["allowlist", ["api.example.com"]]);
  assert.deepEqual(eff({ network: "public", allow_hosts: ["*.example.com"] }, { allow_hosts: ["api.example.com"] }), ["allowlist", ["api.example.com"]]);
  // none stays none, and a trigger without hosts keeps the public network
  assert.deepEqual(eff({ network: "public" }, { network: "none", allow_hosts: ["api.example.com"] }), ["none", ["api.example.com"]]);
  assert.deepEqual(eff({ network: "public" }, {}), ["public", []]);
  // The run's rights: the frozen trigger and the agent as it is now agree on the allowlist
  assert.deepEqual(narrowNetwork({ network: "allowlist", allow_hosts: ["api.example.com"] }, { network: "allowlist", allow_hosts: ["api.example.com"] }), { network: "allowlist", allow_hosts: ["api.example.com"] });
});

test("allow_hosts und vaults im Schema: Muster werden klein geschrieben, IPs und Ports abgewiesen, höchstens 50 und 10", () => {
  const ok = parseAgent(agent({ network: "allowlist", allow_hosts: [" API.Example.com "] }, {}, { vaults: ["notion", "github"] }));
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.deepEqual((ok.value as Agent).policy?.allow_hosts, ["api.example.com"]);
  assert.deepEqual((ok.value as Agent).vaults, ["notion", "github"]);
  const ip = parseAgent(agent({ network: "allowlist", allow_hosts: ["10.0.0.1", "api.example.com:8443"] }));
  assert.equal(ip.ok, false);
  if (!ip.ok) {
    assert.deepEqual(messages(ip.issues), ["policy.allow_hosts[0]: issue.host_pattern", "policy.allow_hosts[1]: issue.host_pattern"]);
    assert.match(localizeIssue(ip.issues[0]!, "de").message, /Hostname/);
  }
  const many = parseAgent(agent({ network: "allowlist", allow_hosts: Array.from({ length: 51 }, (_, i) => `h${i}.example.com`) }));
  assert.equal(many.ok, false);
  const vaults = parseAgent(agent({}, {}, { vaults: Array.from({ length: 11 }, (_, i) => `v${i}`) }));
  assert.equal(vaults.ok, false);
  const twice = parseAgent(agent({}, {}, { vaults: ["notion", "notion"] }));
  assert.equal(twice.ok, false);
  if (!twice.ok) assert.equal(twice.issues[0]?.code, "duplicate");
  // A trigger cannot bind vaults: they are the agent's
  const trig = parseAgent(agent({}, { vaults: ["notion"] }));
  assert.equal(trig.ok, false);
  if (!trig.ok) assert.equal(trig.issues[0]?.code, "unknown_field");
});
