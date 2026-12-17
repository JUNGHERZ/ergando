// What the remote CLI reads from and writes to, handed in instead of taken from
// `process`: arguments, environment, the three streams, the
// folders, and the questions it asks on a terminal. The entry point passes the
// real ones; tests run the whole CLI in their own process against a test server.

import { confirm, isCancel, password, text } from "@clack/prompts";
import { t } from "./i18n/index.js";

export interface OutStream {
  write(chunk: string): unknown;
  isTTY?: boolean;
  columns?: number;
}

export interface InStream extends AsyncIterable<Buffer | string> {
  isTTY?: boolean;
}

/** The questions the CLI asks on a terminal: yes or no, a hidden answer, a visible one. */
export interface Prompts {
  /** A cancel (Esc, Ctrl+C) counts as no */
  confirm(message: string): Promise<boolean>;
  /** Null when cancelled */
  secret(message: string): Promise<string | null>;
  /** Null when cancelled */
  text(message: string, opts?: { placeholder?: string; validate?: (value: string) => string | undefined }): Promise<string | null>;
}

export interface CliIO {
  /** The arguments after the program's name */
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  stdout: OutStream;
  stderr: OutStream;
  stdin: InStream;
  /** Where relative paths of @file values start */
  cwd: string;
  /** Holds .ergando/ with the login and the cached catalogs */
  home: string;
  /** Default: the prompts of @clack/prompts on the terminal */
  prompts?: Prompts;
  /** Ends watch and run; default: Ctrl+C */
  signal?: AbortSignal;
  /** Aborts when the reader of stdout has gone (EPIPE): watch ends with it, nothing more is written */
  closed?: AbortSignal;
}

export const terminalPrompts: Prompts = {
  async confirm(message) {
    const answer = await confirm({ message, initialValue: false, active: t("prompt.yes"), inactive: t("prompt.no") });
    return !isCancel(answer) && answer === true;
  },
  async secret(message) {
    const answer = await password({ message });
    return isCancel(answer) ? null : String(answer);
  },
  async text(message, opts = {}) {
    const answer = await text({
      message,
      ...(opts.placeholder !== undefined ? { placeholder: opts.placeholder } : {}),
      ...(opts.validate ? { validate: (value: string | undefined) => opts.validate?.(value ?? "") } : {}),
    });
    return isCancel(answer) ? null : String(answer);
  },
};
