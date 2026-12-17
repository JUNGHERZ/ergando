// The run's token for the egress proxy stands in the proxy URL of
// every command with the network allowlist, so a command can print it (`env`,
// a client's error), and in Base64 in the Proxy-Authorization header that a
// verbose client prints (`curl -v`: Basic base64("run-<id>:<token>")). It
// never reaches the run's log or the model: output and answers of sandbox
// tools are cleaned of it in both forms, also when it is split over two pieces
// of output or cut at the start of a kept tail. Best effort, and the token is
// worthless once the run leaves its worker.

export const TOKEN_MARK = "[Proxy-Token]";

/** The shortest end of a token taken for one at the start of a text that was cut */
const MIN_TAIL = 8;

let lastForms: { token: string; forms: string[] } | null = null;

/**
 * The token as output can hold it: plain, and in Base64 within any text that holds it. Base64 encodes three bytes
 * as four characters; where the token's first byte falls in its group of three (0, 1 or 2, by what precedes it:
 * "run-<id>:") decides which characters encode the token's bytes alone. For each of the three cases those
 * characters are the Base64 of the token from its first whole group to its last, whatever stands around it.
 * A few characters at either end, which mix in the bytes around, stay: a few bits of the token, never it.
 */
function formsOf(token: string): string[] {
  if (lastForms?.token === token) return lastForms.forms;
  const forms = [token];
  for (let skip = 0; skip < 3; skip++) {
    const whole = Math.floor((token.length - skip) / 3) * 3;
    if (whole >= 12) forms.push(Buffer.from(token.slice(skip, skip + whole), "utf8").toString("base64"));
  }
  lastForms = { token, forms };
  return forms;
}

/** A text without the token in either form (and without an end of one at its start, where a tail was cut) */
export function scrubToken(text: string, token: string | null): string {
  if (!token || !text) return text;
  const forms = formsOf(token);
  let out = text;
  for (const form of forms) out = out.split(form).join(TOKEN_MARK);
  for (const form of forms) {
    for (let k = form.length - 1; k >= MIN_TAIL; k--) {
      if (out.startsWith(form.slice(-k))) return TOKEN_MARK + out.slice(k);
    }
  }
  return out;
}

/** The longest end of `text` that begins one of the forms: held back until the next piece shows what it is */
function heldBack(text: string, forms: readonly string[]): number {
  let most = 0;
  for (const form of forms) {
    for (let k = Math.min(form.length - 1, text.length); k > most; k--) {
      if (text.endsWith(form.slice(0, k))) {
        most = k;
        break;
      }
    }
  }
  return most;
}

/** One stream's pieces, cleaned of the token as they come */
export class TokenScrubber {
  private carry = "";

  /** What may go on now; the token is asked each time (a command's first piece may open the run's lease) */
  push(text: string, token: string | null): string {
    if (!token) {
      const out = this.carry + text;
      this.carry = "";
      return out;
    }
    const forms = formsOf(token);
    let all = this.carry + text;
    for (const form of forms) all = all.split(form).join(TOKEN_MARK);
    const hold = heldBack(all, forms);
    this.carry = all.slice(all.length - hold);
    return all.slice(0, all.length - hold);
  }

  /** The rest at the end: what was held back is the beginning of the token once it is long enough to be one */
  end(): string {
    const out = this.carry;
    this.carry = "";
    return out.length >= MIN_TAIL ? TOKEN_MARK : out;
  }
}
