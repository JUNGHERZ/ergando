// The browser of the web UI's tests, one per process: Playwright's own Chromium, else the installed Chrome with a
// throwaway profile. It starts with the first test that asks for it, not in a before(): where no test of a file runs
// (--test-name-pattern, a part without a match), Node calls after() without waiting for a before() that takes its time,
// and a browser that comes up after that keeps the process from ending.

import { strict as assert } from "node:assert";
import { after } from "node:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright";

/** The web UI these tests serve: the repo's, with the bundle of `npm run ui:build` */
export const UI_DIR = resolve("ui");

let starting: Promise<Browser> | undefined;

after(async () => {
  // One that did not start has failed the test that asked for it
  await starting?.then(
    (browser) => browser.close(),
    () => undefined,
  );
});

export function testBrowser(): Promise<Browser> {
  starting ??= start();
  return starting;
}

async function start(): Promise<Browser> {
  assert.ok(existsSync(join(UI_DIR, "dist", "app.js")), "UI-Bundle fehlt: erst npm run ui:build");
  try {
    return await chromium.launch();
  } catch (err) {
    // Without Playwright's own build (npx playwright install) the installed Chrome will do
    if (!String(err).includes("Executable doesn't exist")) throw err;
    return chromium.launch({ channel: "chrome" });
  }
}
