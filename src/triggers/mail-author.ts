// The author of a mail as the sender check needs it: the one
// mailbox of the mail's one From field, read with RFC 5322's grammar and no
// guessing. DMARC passes for the domain of the From; a trigger that matches
// the sender must match exactly the address whose domain DMARC evaluated, and
// never the header's text, or a From like `"ceo@bank.example":
// attacker@evil.example;` (a group whose only mailbox is the attacker's, for
// which DMARC passes) reads as bank.example to from_contains. So a From in
// group syntax, with several mailboxes or none, with a source route, a quoted
// local part or a domain literal, and a mail with no or several From fields,
// has no author here: its sender is empty for matching, and a DMARC pass does
// not count for it. The head is also counted for the sender check's caps
// (DKIM signatures and ARC sets it looks at).

import { domainToASCII } from "node:url";

export interface MailAuthor {
  /** The address as written (its domain in lower case): what a trigger's from_contains and from_regex read */
  address: string;
  /** Its domain as a lower-case A-label: what DMARC's domain is compared with */
  domain: string;
}

/** What the sender check reads from a mail's header block before it looks anything up */
export interface MailHead {
  /** The one author; null when there is not exactly one mailbox in exactly one From field */
  author: MailAuthor | null;
  /** DKIM-Signature fields */
  dkimSignatures: number;
  /** ARC sets: the most fields of one ARC kind (Seal, Message-Signature, Authentication-Results) */
  arcSets: number;
}

const ARC_FIELDS = ["arc-seal", "arc-message-signature", "arc-authentication-results"];

/**
 * How many bytes the header block has: up to the first empty line, whichever line breaks the mail uses, without the
 * break before it. A mail that starts with an empty line has no header.
 */
export function headerSize(raw: Buffer): number {
  if (raw[0] === 0x0a || (raw[0] === 0x0d && raw[1] === 0x0a)) return 0;
  const ends = [raw.indexOf("\n\r\n"), raw.indexOf("\n\n")].filter((at) => at >= 0);
  if (ends.length === 0) return raw.length;
  const end = Math.min(...ends);
  return raw[end - 1] === 0x0d ? end - 1 : end;
}

/** The header block's fields, unfolded: name in lower case, value as written */
function headerFields(raw: Buffer): Array<{ name: string; value: string }> {
  const end = headerSize(raw);
  if (end === 0) return [];
  const fields: Array<{ name: string; value: string }> = [];
  let current: { name: string; value: string } | null = null;
  for (const line of raw.toString("utf8", 0, end).split(/\r?\n/)) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      // A folded line goes on with the field before it
      if (current) current.value += line;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon < 1) {
      // No field: neither it nor what is folded onto it counts
      current = null;
      continue;
    }
    current = { name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1) };
    fields.push(current);
  }
  return fields;
}

type Token = { kind: "atom" | "quoted" | "literal" | "special"; text: string };

/** atext of RFC 5322, and everything beyond ASCII (RFC 6532) except the C1 controls */
function isAtext(code: number): boolean {
  if (code >= 0xa0) return true;
  if (code >= 0x80) return false;
  if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) return true;
  return "!#$%&'*+-/=?^_`{|}~".includes(String.fromCharCode(code));
}

/** A From value as RFC 5322's lexical tokens, comments dropped; null when it is no such sequence */
function tokenize(value: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < value.length) {
    const c = value[i]!;
    if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      i++;
    } else if (c === "(") {
      // A comment, comments inside it too
      let depth = 0;
      for (; i < value.length; i++) {
        const d = value[i];
        if (d === "\\") i++;
        else if (d === "(") depth++;
        else if (d === ")" && --depth === 0) break;
      }
      if (depth !== 0) return null;
      i++;
    } else if (c === '"') {
      let text = "";
      let closed = false;
      for (i++; i < value.length; i++) {
        const d = value[i]!;
        if (d === "\\") text += value[++i] ?? "";
        else if (d === '"') {
          closed = true;
          break;
        } else text += d;
      }
      if (!closed) return null;
      i++;
      tokens.push({ kind: "quoted", text });
    } else if (c === "[") {
      const close = value.indexOf("]", i);
      if (close < 0) return null;
      tokens.push({ kind: "literal", text: value.slice(i, close + 1) });
      i = close + 1;
    } else if ("<>@,;:.".includes(c)) {
      tokens.push({ kind: "special", text: c });
      i++;
    } else {
      let j = i;
      while (j < value.length && isAtext(value.charCodeAt(j))) j++;
      // A control character, a backslash or a parenthesis out of place
      if (j === i) return null;
      tokens.push({ kind: "atom", text: value.slice(i, j) });
      i = j;
    }
  }
  return tokens;
}

const isSpecial = (token: Token | undefined, text: string): boolean => token?.kind === "special" && token.text === text;

/** atom *("." atom): the local part and the domain of an address; null for anything else (a quoted string, a literal) */
function dotAtom(tokens: Token[]): string | null {
  if (tokens.length % 2 === 0) return null;
  for (let k = 0; k < tokens.length; k++) {
    if (k % 2 === 0 ? tokens[k]!.kind !== "atom" : !isSpecial(tokens[k], ".")) return null;
  }
  return tokens.map((t) => t.text).join("");
}

function addrSpec(tokens: Token[]): { local: string; domain: string } | null {
  const ats = tokens.flatMap((t, k) => (isSpecial(t, "@") ? [k] : []));
  if (ats.length !== 1) return null;
  const local = dotAtom(tokens.slice(0, ats[0]));
  const domain = dotAtom(tokens.slice(ats[0]! + 1));
  return local !== null && domain !== null ? { local, domain } : null;
}

/** The one mailbox of a From value: `addr-spec` or `[display-name] <addr-spec>`; null for anything else */
function mailbox(tokens: Token[]): { local: string; domain: string } | null {
  // A group (":" … ";"), a source route ("@relay:"), several mailboxes (","): no single author
  if (tokens.some((t) => isSpecial(t, ":") || isSpecial(t, ";") || isSpecial(t, ","))) return null;
  const opens = tokens.flatMap((t, k) => (isSpecial(t, "<") ? [k] : []));
  const closes = tokens.flatMap((t, k) => (isSpecial(t, ">") ? [k] : []));
  if (opens.length === 0 && closes.length === 0) return addrSpec(tokens);
  if (opens.length !== 1 || closes.length !== 1 || closes[0] !== tokens.length - 1) return null;
  const spec = addrSpec(tokens.slice(opens[0]! + 1, -1));
  if (!spec) return null;
  // The display name: words and dots; an unquoted "@" only when it spells the same address again
  const phrase = tokens.slice(0, opens[0]);
  if (phrase.some((t) => t.kind === "literal")) return null;
  if (phrase.some((t) => isSpecial(t, "@"))) {
    const again = addrSpec(phrase);
    if (!again || again.local.toLowerCase() !== spec.local.toLowerCase() || again.domain.toLowerCase() !== spec.domain.toLowerCase()) return null;
  }
  return spec;
}

/** A domain as DMARC compares it: a lower-case A-label of host name labels; null when it is none */
export function aLabelOf(domain: string): string | null {
  const ascii = domainToASCII(domain.toLowerCase());
  if (!ascii || ascii.length > 253 || ascii.endsWith(".")) return null;
  return ascii.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? ascii : null;
}

/** The domain of an address (the text after its last "@") as an A-label; null when there is none */
export function domainOfAddress(address: string): string | null {
  const at = address.lastIndexOf("@");
  return at > 0 ? aLabelOf(address.slice(at + 1)) : null;
}

/** The author of one From field's value; null when it is not exactly one plain mailbox */
export function authorOfFrom(value: string): MailAuthor | null {
  const tokens = tokenize(value);
  const spec = tokens ? mailbox(tokens) : null;
  if (!spec) return null;
  const domain = aLabelOf(spec.domain);
  return domain ? { address: `${spec.local}@${spec.domain.toLowerCase()}`, domain } : null;
}

/** The author and the counts the sender check needs, from the mail's header block */
export function readMailHead(raw: Buffer): MailHead {
  const froms: string[] = [];
  let dkimSignatures = 0;
  const arc = new Map<string, number>();
  for (const { name, value } of headerFields(raw)) {
    if (name === "from") froms.push(value);
    else if (name === "dkim-signature") dkimSignatures++;
    else if (ARC_FIELDS.includes(name)) arc.set(name, (arc.get(name) ?? 0) + 1);
  }
  return {
    author: froms.length === 1 ? authorOfFrom(froms[0]!) : null,
    dkimSignatures,
    arcSets: Math.max(0, ...arc.values()),
  };
}
