// Ergando remote CLI: logs in to the running server (Fastify API), runs every
// operation of its command catalog, and offers menu-driven operation
// (Claude Code-style) plus hand-written commands for scripting.
//
//   ergando                         → menu (on first start: login prompt)
//   ergando login | logout          → log in (URL + token) or out
//   ergando help [area | area.verb] → commands and the server's operations
//   ergando <area>.<verb> …         → one operation, e.g. ergando runs.list --status failed
//   ergando <area> <verb> …         → the same, e.g. ergando runs get <id>
//   ergando stats|sources|agents|triggers|trigger <agent/trigger>|escalations|resolve <id>|events [n]|runs [n]|run [agent]|watch [run]|reload
//   ergando --version | -v          → the CLI's own version, without a login or a server
//   --json (raw answer), --yes (confirm deleting), --lang de|en, --url … --token … (before the command)
//
// The work happens in remote/dispatch.ts, which takes its IO as an argument,
// so the tests run the CLI in-process against a test server.

import { homedir } from "node:os";
import { dispatch } from "./remote/dispatch.js";
import type { OutStream } from "./remote/io.js";

// A reader that stops early (`ergando runs | head -3`) closes the pipe: from then on nothing more is
// written and `watch` ends, without an unhandled EPIPE; the call ends with its own exit code, such as
// 3 for a deletion not confirmed, not with 0 regardless.
const readerGone = new AbortController();
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE" || readerGone.signal.aborted) {
    readerGone.abort();
    return;
  }
  throw err;
});
const stdout: OutStream = {
  write: (chunk) => (readerGone.signal.aborted ? true : process.stdout.write(chunk)),
  isTTY: process.stdout.isTTY,
  get columns() {
    return process.stdout.columns;
  },
};

dispatch({
  argv: process.argv.slice(2),
  env: process.env,
  stdout,
  stderr: process.stderr,
  stdin: process.stdin,
  cwd: process.cwd(),
  home: homedir(),
  closed: readerGone.signal,
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error("FATAL:", err);
    process.exitCode = 1;
  },
);
