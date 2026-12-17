// One call of the remote CLI: its IO, its global options, whether it may ask,
// and how it writes. Built once in dispatch.ts and handed to every command.
// Lines for people pass terminalLine on their way out: only the CLI's own
// colours reach the terminal as control sequences.

import type { Globals } from "./args.js";
import { configDir } from "./client.js";
import { terminalPrompts, type CliIO, type Prompts } from "./io.js";
import { terminalLine } from "./visible.js";

export interface Ctx {
  io: CliIO;
  globals: Globals;
  /** stdin and stdout are a terminal: the CLI may ask and show a menu */
  interactive: boolean;
  prompts: Prompts;
  /** Characters per line for renderings */
  width: number;
  /** ~/.ergando of this call */
  dir: string;
  /** A line for people on stdout */
  out(line?: string): void;
  /** A line for people on stderr */
  err(line?: string): void;
  /** A value as indented JSON on stdout */
  json(value: unknown): void;
  /** A line as it is on stdout (an event as NDJSON) */
  raw(line: string): void;
  /** Whether stdin went to a value already (@- of an input or of --token): only one may have it */
  stdinUsed: { done: boolean };
  /** Aborts on Ctrl+C (or with the signal handed in), and when the reader of stdout has gone */
  signal(): AbortSignal;
}

export function makeContext(io: CliIO, globals: Globals): Ctx {
  const columns = Number(io.env.COLUMNS);
  const width = io.stdout.isTTY && io.stdout.columns ? io.stdout.columns : Number.isInteger(columns) && columns > 20 ? columns : 120;
  let signal: AbortSignal | undefined;
  return {
    io,
    globals,
    interactive: Boolean(io.stdin.isTTY && io.stdout.isTTY),
    prompts: io.prompts ?? terminalPrompts,
    width,
    dir: configDir(io.home),
    out: (line = "") => void io.stdout.write(`${terminalLine(line)}\n`),
    err: (line = "") => void io.stderr.write(`${terminalLine(line)}\n`),
    json: (value) => void io.stdout.write(`${JSON.stringify(value, null, 2)}\n`),
    raw: (line) => void io.stdout.write(`${line}\n`),
    stdinUsed: { done: false },
    signal: () => {
      if (!signal) {
        let base = io.signal;
        if (!base) {
          const ac = new AbortController();
          process.once("SIGINT", () => ac.abort());
          base = ac.signal;
        }
        signal = io.closed ? AbortSignal.any([base, io.closed]) : base;
      }
      return signal;
    },
  };
}
