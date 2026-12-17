// The runners tab in the real UI bundle against a real server in this process:
// a token limited to group sued sees no agent and no sandbox of group nord on a
// runner's page, and no "New runner" while the list is still loading; the
// English sheet has English placeholders; a runner serves the default tenant
// unless it names tenants, every tenant with the switch "All tenants".
//
// Not part of `npm test`, like src/ui/smoke.uitest.ts: it needs the UI bundle
// (npm run ui:build) and a Chromium from Playwright's cache or the installed
// Chrome.

import { strict as assert } from "node:assert";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { makeRuntime, TOKEN } from "../testing/server.js";
import { buildServer } from "../server/app.js";
import type { Runtime } from "../engine/runtime.js";
import { runnerNode, type RunnerNode } from "../testing/runner-node.js";
import type { SandboxSpec } from "../sandbox/types.js";

const UI_DIR = resolve("ui");
let browser: Browser;

test.before(async () => {
  assert.ok(existsSync(join(UI_DIR, "dist", "app.js")), "UI-Bundle fehlt: erst npm run ui:build");
  try {
    browser = await chromium.launch();
  } catch (err) {
    if (!String(err).includes("Executable doesn't exist")) throw err;
    browser = await chromium.launch({ channel: "chrome" });
  }
});

test.after(async () => {
  await browser?.close();
});

async function withUi(options: BrowserContextOptions, fn: (page: Page, base: string, rt: Runtime) => Promise<void>, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ergando-ui-r26-"));
  const rt = await makeRuntime(dir, { UI_DIR, ...env });
  const app = await buildServer(rt);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  const context = await browser.newContext(options);
  try {
    await fn(await context.newPage(), `http://127.0.0.1:${port}`, rt);
  } finally {
    await context.close();
    await app.close();
    await rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function signIn(page: Page, base: string, token = TOKEN): Promise<void> {
  await page.goto(`${base}/ui/`);
  const field = page.locator("glk-input input");
  await field.fill(token);
  await field.press("Enter");
}

async function api(page: Page, base: string, method: "GET" | "POST" | "PUT", path: string, data?: unknown, token = TOKEN): Promise<Record<string, unknown>> {
  const res = await page.request.fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(data ? { data } : {}) });
  const json = (await res.json()) as Record<string, unknown>;
  assert.ok(res.status() < 300, `${method} ${path}: ${res.status()} ${JSON.stringify(json)}`);
  return json;
}

async function addRunner(rt: Runtime, node: RunnerNode): Promise<void> {
  const now = new Date().toISOString();
  await rt.runners!.store.create({ name: node.name, url: node.url, token: `\${env:RUNNER_TOKEN_${node.name.toUpperCase()}}`, enabled: true, attributes: {}, created_at: now, created_by: "Test", updated_at: now, updated_by: "Test" });
  await rt.runners!.refresh();
}

const spec = (id: string, agent: string): SandboxSpec => ({ id, agent, scope: "agent", cpus: 1, memory_bytes: 256 * 1024 ** 2, pids: 128, network: "none", idle_stop_ms: 600_000 });

test("Die Runner-Seite eines Tokens der Gruppe sued nennt keinen Agenten und keine Sandbox der Gruppe nord, und solange die Liste lädt, gibt es kein „New runner“", async () => {
  const heim = await runnerNode("heim");
  try {
    await withUi(
      { viewport: { width: 1440, height: 900 }, locale: "en-US", colorScheme: "light" },
      async (page, base, rt) => {
        rt.sandboxes = rt.runners!;
        await addRunner(rt, heim);
        await api(page, base, "POST", "/api/groups", { id: "nord", name: "Nord" });
        await api(page, base, "POST", "/api/groups", { id: "sued", name: "Süd" });
        await api(page, base, "POST", "/api/sources", { source: { name: "nord-postfach", kind: "manual" }, group: "nord" });
        await api(page, base, "POST", "/api/agents", {
          agent: { name: "nord-lohnbuchhaltung", description: "Nord", tools: ["sandbox.exec", "notify.log"], sandbox: { runners: ["heim"] }, triggers: [{ id: "lohn", source: "nord-postfach", match: {} }] },
          group: "nord",
        });
        await rt.runners!.ensure(spec("agent-nord-lohnbuchhaltung", "nord-lohnbuchhaltung"));
        const sued = String((await api(page, base, "POST", "/api/tokens", { name: "sued-browser", groups: ["sued"] }))["token"]);
        // The list answers late (runners.list waits up to 3 s for fresh looks): what shows meanwhile
        await page.route("**/api/runners", async (route) => {
          await new Promise((r) => setTimeout(r, 2_500));
          await route.continue();
        });
        await signIn(page, base, sued);
        await page.locator('glk-tab-item[label="Connections"]').click();
        await page.getByRole("button", { name: "Runners", exact: true }).click();
        const view = page.locator("ah-conn-runners");
        await page.waitForTimeout(600);
        assert.equal(await view.getByRole("button", { name: "New runner" }).count(), 0, "a read-only token sees no New runner while the list loads");
        await view.locator("glk-list-item", { hasText: "heim" }).click();
        await view.getByRole("heading", { name: "heim", level: 2 }).waitFor();
        await view.getByRole("region", { name: "Named by" }).waitFor();
        await page.waitForTimeout(500);
        assert.equal(await view.getByRole("button", { name: "New runner" }).count(), 0);
        const text = await view.innerText();
        assert.ok(!text.includes("nord-lohnbuchhaltung"), `the runner page names group nord's agent to group sued: ${text.replace(/\s+/g, " ").slice(0, 600)}`);
      },
      { RUNNER_TOKEN_HEIM: heim.token },
    );
  } finally {
    await heim.app.close();
  }
});

test("Platzhalter und Mandanten: das englische Formular hat englische Platzhalter; „All tenants“ legt * fest, ausgeschaltet und leer bedient der Runner nur den Standard-Mandanten", async () => {
  const wolke = await runnerNode("wolke");
  try {
    await withUi(
      { viewport: { width: 1440, height: 900 }, locale: "en-US", colorScheme: "dark" },
      async (page, base, rt) => {
        rt.sandboxes = rt.runners!;
        await signIn(page, base);
        await page.locator('glk-tab-item[label="Connections"]').click();
        await page.getByRole("button", { name: "Runners", exact: true }).click();
        const view = page.locator("ah-conn-runners");
        await view.getByRole("heading", { name: "default", level: 2 }).waitFor();
        await view.getByRole("button", { name: "New runner" }).first().click();
        const sheet = page.locator("ah-conn-runners glk-sheet[open]");
        // English placeholders, no German word in them
        assert.equal(await sheet.locator('glk-input[label="Name"]').getAttribute("placeholder"), "home");
        assert.equal(await sheet.locator('glk-input[label="Location"]').getAttribute("placeholder"), "home");
        assert.ok(!(await sheet.innerText()).includes("heim"), await sheet.innerText());
        await sheet.locator('glk-input[label="Name"] input').fill("wolke");
        await sheet.locator('glk-input[label="Address"] input').fill(wolke.url);
        await sheet.locator('glk-input[label="Token"] input').fill(wolke.token);
        // Without a tenant named it serves the default tenant only; the switch gives it every tenant
        await sheet.getByText("empty: only the default tenant", { exact: false }).waitFor();
        await sheet.getByRole("switch", { name: "All tenants" }).click();
        assert.equal(await sheet.locator('glk-chip-field[label="Tenants"]').count(), 0, "no tenants to name while it serves all");
        await sheet.getByText("A runner sees the data and run tokens of the tenants it serves.", { exact: false }).waitFor();
        await sheet.getByRole("button", { name: "Add runner", exact: true }).click();
        await page.getByText("Runner “wolke” added.", { exact: false }).waitFor();
        assert.deepEqual((await rt.runners!.store.get("wolke"))?.tenants, ["*"]);
        await view.getByRole("heading", { name: "wolke", level: 2 }).waitFor();
        await view.getByText("all tenants", { exact: true }).waitFor();
        // Switched off again and left empty: the default tenant only
        await view.getByRole("button", { name: "Edit runner" }).click();
        const edit = page.locator("ah-conn-runners glk-sheet[open]");
        const toggle = edit.getByRole("switch", { name: "All tenants" });
        assert.equal(await toggle.isChecked(), true);
        await toggle.click();
        await edit.locator('glk-chip-field[label="Tenants"]').waitFor();
        await edit.getByRole("button", { name: "Save", exact: true }).click();
        await page.getByText("Runner “wolke” saved.", { exact: false }).waitFor();
        assert.equal((await rt.runners!.store.get("wolke"))?.tenants, undefined);
        const row = ((await api(page, base, "GET", "/api/runners/wolke"))["runner"] as { tenants?: string[] }).tenants;
        assert.deepEqual(row, ["default"]);
      },
      { ERGANDO_MASTER_KEY: randomBytes(32).toString("base64") },
    );
  } finally {
    await wolke.app.close();
  }
});
