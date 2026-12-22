// Every place and tab of the web UI fills the window below its head and no further. With the rail (from 1100 px)
// the page itself never scrolls and a view ends inside the window; what does not fit scrolls inside its panes. A
// view that the shell places without the class e-view grows with its content instead, past the window's lower edge,
// where nothing scrolls it. Measured here for every place and tab at a short window, at two widths with the rail.
// A pane's body that scrolls takes along what is positioned in it: the input laid over a toggle's track moves with
// the track instead of staying behind, where it would catch the clicks meant for whatever lies there then. A hint in a
// card keeps its distance from the rows above it.
//
// Not part of `npm test`, like src/ui/smoke.uitest.ts: it needs the UI bundle (npm run ui:build) and a Chromium from
// Playwright's cache or the installed Chrome.

import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { testBrowser, UI_DIR } from "../testing/browser.js";
import { makeRuntime, TOKEN } from "../testing/server.js";
import { buildServer } from "../server/app.js";
import type { Runtime } from "../engine/runtime.js";

/** The places of the rail and the tabs in each place's head, as the German UI names them */
const PLACES: ReadonlyArray<{ place: string; tabs: ReadonlyArray<string | RegExp> }> = [
  { place: "Übersicht", tabs: ["Übersicht", "Prozess"] },
  { place: "Agenten", tabs: [] },
  { place: "Läufe", tabs: ["Läufe", "Live", /^Wartet auf dich/] },
  { place: "Bausteine", tabs: ["Quellen", "Skills", "Tresor", "Gedächtnis"] },
  { place: "Anbindungen", tabs: ["Modelle", "MCP und Tokens", "Webhooks", "Externe MCP-Server", "Runner"] },
];

/** The browser's globals as far as this test reads them (the project's TypeScript has no DOM library) */
interface Box {
  tagName: string;
  className: unknown;
  children: ArrayLike<Box>;
  getBoundingClientRect(): { bottom: number };
}
interface Win {
  innerHeight: number;
  document: { scrollingElement: { scrollHeight: number } | null; querySelector(s: string): Box | null; querySelectorAll(s: string): ArrayLike<Box> };
}

/** How the page and the view stand: the page must not scroll, the view must end inside the window */
async function measure(page: Page): Promise<{ view: string; page: number; window: number; bottom: number; below: string[] }> {
  return page.evaluate(() => {
    const w = globalThis as unknown as Win;
    const main = w.document.querySelector(".e-main");
    const view = Array.from(main?.children ?? []).find((e) => /^AH-(VIEW|BLOCKS|CONN|HANDBOOK)-/.test(e.tagName));
    // What reaches below the window, for the message
    const out = (e: Box | null): boolean => !!e && e.getBoundingClientRect().bottom > w.innerHeight + 1;
    const below = Array.from(w.document.querySelectorAll("body *"))
      .filter((e) => out(e) && !out((e as unknown as { parentElement: Box | null }).parentElement))
      .slice(0, 8)
      .map((e) => `${e.tagName.toLowerCase()}${typeof e.className === "string" && e.className ? "." + e.className.split(/\s+/).join(".") : ""}@${Math.round(e.getBoundingClientRect().bottom)}`);
    return {
      view: view?.tagName.toLowerCase() ?? "",
      page: w.document.scrollingElement?.scrollHeight ?? 0,
      window: w.innerHeight,
      bottom: Math.round(view?.getBoundingClientRect().bottom ?? 0),
      below,
    };
  });
}

async function fits(page: Page, where: string): Promise<void> {
  // The view loads its data itself and draws then: give it the moment it needs, as long as it keeps growing
  let last = -1;
  let m = await measure(page);
  for (let i = 0; i < 20 && (m.view === "" || m.page !== last); i++) {
    last = m.page;
    await page.waitForTimeout(150);
    m = await measure(page);
  }
  assert.notEqual(m.view, "", `${where}: keine Ansicht in .e-main`);
  assert.ok(m.page <= m.window + 1, `${where} (${m.view}): die Seite ist ${m.page} px hoch bei ${m.window} px Fenster und scrollt als Ganzes; unter dem Fenster: ${m.below.join(", ")}`);
  assert.ok(m.bottom <= m.window + 1, `${where} (${m.view}): die Ansicht endet bei ${m.bottom} px, unter dem Fenster (${m.window} px)`);
}

/** A signed-in page of a server of its own, with the rail and a short window */
async function withPage(width: number, fn: (page: Page, base: string) => Promise<void>, seed: (rt: Runtime) => Promise<void> = () => Promise.resolve()): Promise<void> {
  const browser = await testBrowser();
  const dir = mkdtempSync(join(tmpdir(), "ergando-ui-views-"));
  const rt = await makeRuntime(dir, { UI_DIR });
  await seed(rt);
  const app = await buildServer(rt);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const context = await browser.newContext({ viewport: { width, height: 560 }, locale: "de-DE", colorScheme: "light" });
  try {
    const page = await context.newPage();
    await page.goto(`${base}/ui/`);
    const field = page.locator("glk-input input");
    await field.fill(TOKEN);
    await field.press("Enter");
    await page.locator('glk-tab-item[label="Übersicht"]').waitFor();
    await fn(page, base);
  } finally {
    await context.close();
    await app.close();
    await rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** An agent without a sandbox tool, opened from the list */
const seedAgent = async (rt: Runtime): Promise<void> => {
  assert.ok((await rt.agentRegistry.saveAgent({ name: "pruefer", description: "Prüft Rechnungen", tools: ["notify.log"] })).ok);
};
async function openAgent(page: Page): Promise<void> {
  await page.locator('glk-tab-item[label="Agenten"]').click();
  await page.getByRole("button", { name: "pruefer öffnen" }).first().click();
}

for (const width of [1440, 1180]) {
  test(`Ansichten bei ${width} × 560 px mit der Leiste: jeder Ort und jeder Reiter endet im Fenster, die Seite scrollt nie als Ganzes`, () =>
    withPage(width, async (page, base) => {
      let seen = 0;
      for (const { place, tabs } of PLACES) {
        await page.locator(`glk-tab-item[label="${place}"]`).click();
        if (tabs.length === 0) {
          await fits(page, place);
          seen++;
          continue;
        }
        for (const tab of tabs) {
          await page.getByRole("button", { name: tab, exact: typeof tab === "string" }).first().click();
          await fits(page, `${place} · ${String(tab)}`);
          seen++;
        }
      }
      // The handbook's page, opened from its address
      await page.goto(`${base}/ui/?place=handbook`);
      await fits(page, "Handbuch");
      assert.equal(seen + 1, 16);
    }));
}

/** The toggles and checkboxes in a scrolled body: how far each one's input stands from its box (0 while it moves along) */
interface Control {
  getAttribute(name: string): string | null;
  shadowRoot: { querySelector(s: string): { getBoundingClientRect(): { top: number; left: number } } | null } | null;
}
interface Scroller {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  querySelectorAll(s: string): ArrayLike<Control>;
}

test("Flächen bei 1440 × 560 px: ein Körper, der scrollt, nimmt das Eingabefeld eines Schalters mit, keines bleibt zurück und fängt die Klicks auf das, was dann dort liegt", () =>
  withPage(
    1440,
    async (page) => {
      await openAgent(page);
      await page.locator("ah-view-agent .e-pane-actions").getByRole("button", { name: "Bearbeiten", exact: true }).click();
      // The form: long enough to scroll in its pane, the switch "Thinking" far down in it
      await page.getByRole("switch", { name: "Thinking" }).waitFor();
      const body = page.locator("ah-agent-form .e-pane--main .glass-split__body");
      const range = await body.evaluate((el) => {
        const b = el as unknown as Scroller;
        b.scrollTop = b.scrollHeight;
        return b.scrollHeight - b.clientHeight;
      });
      assert.ok(range > 100, `der Körper des Formulars scrollt (${range} px)`);
      await page.waitForTimeout(200);
      const apart = await body.evaluate((el) =>
        Array.from((el as unknown as Scroller).querySelectorAll("glk-toggle, glk-checkbox")).map((c) => {
          const input = c.shadowRoot?.querySelector("input")?.getBoundingClientRect();
          const box = c.shadowRoot?.querySelector(".glass-toggle__track, .glass-checkbox__box")?.getBoundingClientRect();
          return { label: c.getAttribute("label"), dy: input && box ? Math.round(input.top - box.top) : null, dx: input && box ? Math.round(input.left - box.left) : null };
        }),
      );
      assert.ok(apart.some((c) => c.label === "Thinking"), JSON.stringify(apart));
      assert.deepEqual(
        apart.filter((c) => c.dy !== 0 || c.dx !== 0),
        [],
        `nach ${range} px gescrollt steht ein Eingabefeld neben seinem Kasten`,
      );
    },
    seedAgent,
  ));

test("Karte „Sandbox“ eines Agenten: Ihre Hinweise halten Abstand zu den Zeilen darüber und voneinander", () =>
  withPage(
    1440,
    async (page) => {
      await openAgent(page);
      const card = page.locator("ah-agent-sandbox");
      await card.getByText("Der Agent hat noch kein Sandbox-Werkzeug", { exact: false }).waitFor();
      const gaps = await card.evaluate((el) => {
        type Part = { textContent: string | null; previousElementSibling: Part | null; getBoundingClientRect(): { top: number; bottom: number } };
        const hints = Array.from((el as unknown as { querySelectorAll(s: string): ArrayLike<Part> }).querySelectorAll("glk-status"));
        return hints.map((h) => ({ hint: (h.textContent ?? "").trim().slice(0, 40), gap: Math.round(h.getBoundingClientRect().top - (h.previousElementSibling?.getBoundingClientRect().bottom ?? -99)) }));
      });
      assert.ok(gaps.length > 0);
      assert.deepEqual(gaps.filter((g) => g.gap < 8 || g.gap > 20), [], JSON.stringify(gaps));
    },
    seedAgent,
  ));
