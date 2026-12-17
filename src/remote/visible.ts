// What the remote CLI shows people stays text: a mail's
// subject, a trigger's task or an error of the server may carry characters a
// terminal acts on instead of showing them, such as ESC ] 52 (writes the
// clipboard), ESC [ 2K ESC [ 1A (clears and climbs lines) or a right-to-left
// override that turns words around. In every rendering for people they appear
// as escapes (\x1b, ‮); --json stays byte for byte what the server said.

/** C0 controls except newline and tab, DEL, C1 controls, and the bidi embeddings, overrides and isolates */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;
/** The same, and a colour of our own (SGR: ESC [ digits m), which passes */
const UNSAFE_OR_COLOR = /\u001b\[[0-9;]*m|[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

function escape(ch: string): string {
  const code = ch.charCodeAt(0);
  return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * A text as a terminal shows it without acting on it: the characters it would
 * act on as escapes. A line end CR LF is a line end (a CR alone could write
 * over the start of a line, and shows).
 */
export function visible(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(UNSAFE, escape);
}

/** An answer with every text in it (keys too) made visible, for the renderings for people */
export function visibleDeep<T>(value: T): T {
  if (typeof value === "string") return visible(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => visibleDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [visible(k), visibleDeep(v)])) as T;
  }
  return value;
}

/**
 * The last guard before a line reaches the terminal: the CLI's own colours pass,
 * any other control character shows as an escape. The values in a line are
 * made visible before (visible, visibleDeep), so a colour in them shows too.
 */
export function terminalLine(line: string): string {
  return line.replace(/\r\n/g, "\n").replace(UNSAFE_OR_COLOR, (m) => (m.length > 1 ? m : escape(m)));
}
