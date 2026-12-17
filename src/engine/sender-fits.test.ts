// A trigger's `from_contains`: a text with a domain after its "@" has to end
// the address. As a plain substring test, `@bank.example` would also take
// `x@bank.example.evil.example`, whose DMARC passes for the attacker's own
// domain.
import { strict as assert } from "node:assert";
import test from "node:test";
import { matchesCriteria, senderFits } from "./jobs.js";
import type { Match } from "../registry/schema.js";
import type { ItemHead } from "../triggers/types.js";
import type { SenderAuth } from "../triggers/sender-auth.js";

const pass: SenderAuth = { result: "pass", spf: "pass", dkim: "pass", dmarc: "pass", arc: "none", by: "ergando" };

function head(from: string): ItemHead {
  return { id: "smtp:eingang:1", source: "eingang", kind: "email", folder: "INBOX", from, subject: "Rechnung", seen: false, attachments: 0, auth: pass };
}

test("Absender: Ein Text mit Domain nach dem @ muss die Adresse beenden", () => {
  for (const ok of ["billing@bank.example", "BILLING@Bank.Example", "Bank <billing@bank.example>"]) {
    assert.equal(senderFits(ok, "@bank.example"), true, ok);
  }
  for (const no of ["x@bank.example.evil.example", "x@bank.examples.org", "x@bank.example-evil.org", "x@sub.bank.example", ""]) {
    assert.equal(senderFits(no, "@bank.example"), false, no);
  }
  // A whole address: the domain has to be whole too
  assert.equal(senderFits("billing@bank.example", "billing@bank.example"), true);
  assert.equal(senderFits("billing@bank.example.evil.example", "billing@bank.example"), false);
  // Without a domain after the "@" the text is a part of the sender, as before
  assert.equal(senderFits("rechnung@lieferant.example", "rechnung@"), true);
  assert.equal(senderFits("rechnung@lieferant.example", "lieferant"), true);
  assert.equal(senderFits("rechnung@lieferant.example", "LIEFERANT.EXAMPLE"), true);
  assert.equal(senderFits("rechnung@lieferant.example", "papeterie"), false);
});

test("Absender: Ein Trigger mit @Domain nimmt keine Mail einer Domain, die sie nur fortsetzt, auch wenn DMARC besteht", () => {
  const match = { from_contains: ["@bank.example"], sender_auth: "pass" } as Match;
  assert.equal(matchesCriteria(match, head("ceo@bank.example")), true);
  assert.equal(matchesCriteria(match, head("ceo@bank.example.evil.example")), false);
  // One of several texts is enough, each with its own rule
  const either = { from_contains: ["@bank.example", "rechnung"] } as Match;
  assert.equal(matchesCriteria(either, head("rechnung@evil.example")), true);
  assert.equal(matchesCriteria(either, head("x@bank.example.evil.example")), false);
});
