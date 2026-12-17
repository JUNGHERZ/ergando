// Takes the screenshots of the READMEs (docs/assets/screenshots/): per language a throwaway daemon in a scratch folder
// with the demo in that language (fake mode with ERGANDO_DEMO_LANG, no model key, so the demo heuristic answers; no
// sandboxes, but a stand-in for the runner that says it has its image ready, as an installation with its runner would),
// a few runs of which one waits for an approval and one was approved, and the web UI in Chrome through
// Playwright: overview, process, a run, what waits and an agent at 1440 px in light and dark, and the overview on a
// phone, the English pictures with the English demo in a browser set to en-US and the German ones with the German demo
// in one set to de-DE, as WebP (<lang>-<view>-<theme>.webp; --png for PNG). The agent's picture is as tall as its
// cards, so that the last of them, the sandbox, is whole.
//
// The daemon runs from an empty folder with nothing but the variables named here, so no .env and no key of this
// machine reaches it; its MongoDB is a replica set from mongodb-memory-server's cache, as in the tests.
//
//   npm run screenshots                                      all, into docs/assets/screenshots/
//   node dist/scripts/screenshots.js --lang en --out <folder>  after npm run build and npm run ui:build

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { startTestReplSet } from "../testing/mongo-server.js";
import { FakeMailAdapter } from "../tools/mail-fake.js";
import { dockerArch } from "../sandbox/types.js";
import type { MailMessage } from "../core/types.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const SHOTS_DIR = "docs/assets/screenshots";

type Lang = "en" | "de";
type Theme = "light" | "dark";

/** The words of the web UI the walk clicks, by language */
const WORDS: Record<Lang, { overview: string; agents: string; runs: string; process: string; waiting: string; openAgent: (name: string) => string; openRun: (agent: string, subject: string) => string }> = {
  en: {
    overview: "Overview",
    agents: "Agents",
    runs: "Runs",
    process: "Process",
    waiting: "Waiting for you",
    openAgent: (name) => `Open ${name}`,
    openRun: (agent, subject) => `Open the run of ${agent}: ${subject}`,
  },
  de: {
    overview: "Übersicht",
    agents: "Agenten",
    runs: "Läufe",
    process: "Prozess",
    waiting: "Wartet auf dich",
    openAgent: (name) => `${name} öffnen`,
    openRun: (agent, subject) => `Lauf von ${agent} öffnen: ${subject}`,
  },
};

/** Each language's demo as the pictures need it: its accounting agent and mailbox, two more invoices for the agent (one gets approved, one keeps waiting) and the note of the approval */
const DEMOS: Record<Lang, { agent: string; source: string; approved: MailMessage; waiting: MailMessage; note: string }> = {
  en: {
    agent: "accounting",
    source: "demo-inbox",
    approved: invoice(
      "m-101",
      "invoices@stationery-miller.example",
      "Invoice INV-2026-0915 for EUR 86.40",
      "Dear Sir or Madam,\n\nplease find attached our invoice INV-2026-0915 for EUR 86.40.\n\nKind regards\nMiller Stationery Ltd",
      "INV-2026-0915.pdf",
      "inbox@example.com",
    ),
    waiting: invoice(
      "m-102",
      "orders@print-shop.example",
      "Invoice 2026-1187 – business cards and letterhead",
      "Hello,\n\nplease find attached invoice 2026-1187 for business cards and letterhead, EUR 412.00.\n\nBest regards\nMarket Print Shop",
      "Invoice-2026-1187.pdf",
      "inbox@example.com",
    ),
    note: "Checked against the order",
  },
  de: {
    agent: "buchhaltung",
    source: "demo-postfach",
    approved: invoice(
      "m-101",
      "rechnungen@papeterie-mueller.example",
      "Rechnung RE-2026-0915 über 86,40 EUR",
      "Sehr geehrte Damen und Herren,\n\nim Anhang unsere Rechnung RE-2026-0915 über 86,40 EUR.\n\nMit freundlichen Grüßen\nPapeterie Müller GmbH",
      "RE-2026-0915.pdf",
      "postfach@example.de",
    ),
    waiting: invoice(
      "m-102",
      "auftrag@druckerei.example",
      "Rechnung 2026-1187 – Visitenkarten und Briefpapier",
      "Guten Tag,\n\nanbei die Rechnung 2026-1187 für Visitenkarten und Briefpapier über 412,00 EUR.\n\nBeste Grüße\nDruckerei am Markt",
      "Rechnung-2026-1187.pdf",
      "postfach@example.de",
    ),
    note: "Mit der Bestellung abgeglichen",
  },
};

function invoice(id: string, from: string, subject: string, body: string, file: string, to: string): MailMessage {
  return {
    id,
    folder: "INBOX",
    from,
    to: [to],
    subject,
    date: new Date().toISOString(),
    bodyText: body,
    seen: false,
    attachments: [{ filename: file, contentType: "application/pdf", size: 61_204, content: Buffer.from(`%PDF-1.4 ${subject}`).toString("base64") }],
  };
}

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => ok(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A stand-in for the sandbox runner (ERGANDO_MODE=split): it answers the core's look at its health, its sandboxes and
 * its load as a runner with its image ready and no sandbox yet does, so that an agent's sandbox card shows what it
 * shows on an installation with its runner, not that the runner is missing. It makes no sandbox; the demo's agents
 * use no sandbox tool.
 */
async function runnerStandIn(): Promise<{ url: string; close: () => Promise<void> }> {
  const version = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
  const GiB = 1024 ** 3;
  const answers: Record<string, unknown> = {
    "/health": { health: { ready: true, docker: "ok", image: "ready", public: true }, version },
    "/v1/sandboxes": { sandboxes: [] },
    "/v1/load": { load: { sandboxes: 0, running: 0, commands: 0, cpus: 4, load1: 0, memory_total_bytes: 8 * GiB, memory_free_bytes: 6 * GiB, arch: dockerArch() } },
  };
  const server = createHttpServer((req, res) => {
    const answer = req.method === "GET" ? answers[(req.url ?? "/").split("?")[0]!] : undefined;
    res.writeHead(answer ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(answer ?? { error: "not_found" }));
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => ok());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((ok) => server.close(() => ok())) };
}

/** Waits until `check` returns something, at most `seconds` */
async function until<T>(what: string, check: () => Promise<T | null | undefined | false>, seconds = 60): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

class Demo {
  private constructor(
    readonly lang: Lang,
    readonly base: string,
    readonly token: string,
    private readonly daemon: ChildProcess,
    private readonly stopMongo: () => Promise<void>,
    private readonly stopRunner: () => Promise<void>,
    private readonly scratch: string,
  ) {}

  /** A daemon on a free port, in an empty scratch folder, with the demo of a language seeded and its first pass done */
  static async start(lang: Lang, log: (line: string) => void): Promise<Demo> {
    for (const file of ["dist/main.js", "ui/dist/app.js"]) {
      if (!existsSync(join(ROOT, file))) throw new Error(`${file} is missing: run npm run build and npm run ui:build first`);
    }
    const scratch = mkdtempSync(join(tmpdir(), "ergando-shots-"));
    const rs = await startTestReplSet();
    const runner = await runnerStandIn();
    const port = await freePort();
    const token = randomBytes(24).toString("base64url");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: scratch,
      MODE: "fake",
      FAKE_SEED_ON_START: "true",
      ERGANDO_DEMO_LANG: lang,
      DATA_DIR: join(scratch, "data"),
      DEMO_DIR: join(ROOT, "demo"),
      UI_DIR: join(ROOT, "ui"),
      HANDBOOK_DIR: join(ROOT, "docs", "handbook"),
      HTTP_PORT: String(port),
      API_TOKEN: token,
      ERGANDO_MASTER_KEY: randomBytes(32).toString("base64"),
      MONGO_URI: rs.getUri(),
      MONGO_DB: "ergando",
      // One pass at the start, then only the ones this script asks for
      POLL_INTERVAL_MS: "3600000",
      // Split mode with the runner's stand-in: no Docker, no sandbox image to build
      ERGANDO_MODE: "split",
      RUNNER_URL: runner.url,
      RUNNER_TOKEN: randomBytes(24).toString("base64url"),
      TZ: "Europe/Berlin",
    };
    const out = createWriteStream(join(scratch, "daemon.log"));
    const daemon = spawn(process.execPath, [join(ROOT, "dist", "main.js"), "core"], { cwd: scratch, env, stdio: ["ignore", "pipe", "pipe"] });
    daemon.stdout?.pipe(out);
    daemon.stderr?.pipe(out);
    const demo = new Demo(lang, `http://127.0.0.1:${port}`, token, daemon, async () => void (await rs.stop()), runner.close, scratch);
    try {
      await until("the daemon", async () => (await fetch(`${demo.base}/health`)).ok);
      // The first pass takes the five demo mails
      await until("the demo's first pass", async () => {
        const runs = await demo.runs();
        return runs.length >= 3 && runs.every((r) => !["queued", "running"].includes(r.status));
      });
      log(`daemon (${lang}) ready at ${demo.base} with ${(await demo.runs()).length} runs`);
    } catch (err) {
      log(readFileSync(join(scratch, "daemon.log"), "utf8"));
      await demo.stop();
      throw err;
    }
    return demo;
  }

  async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.base}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  async runs(status?: string): Promise<Array<{ run_id: string; status: string; subject?: string; agent?: string }>> {
    const res = await this.api<{ runs: Array<{ run_id: string; status: string; subject?: string; agent?: string }> }>("GET", `/runs${status ? `?status=${status}` : ""}`);
    return res.runs;
  }

  /** The accounting agent asks before every forward; two invoices come in, one is approved, one keeps waiting */
  async stage(log: (line: string) => void): Promise<void> {
    const { agent: name, source, approved, waiting: open, note } = DEMOS[this.lang];
    const agent = await this.api<{ spec: Record<string, unknown> & { policy?: Record<string, unknown> } }>("GET", `/agents/${name}`);
    const spec = { ...agent.spec, policy: { ...agent.spec.policy, approval: ["mail.forward"] } };
    await this.api("PUT", `/agents/${name}`, { agent: spec });
    const mailbox = new FakeMailAdapter(join(this.scratch, "data", "mailbox", source));
    await mailbox.seed(approved);
    await mailbox.seed(open);
    await this.api("POST", `/agents/${name}/run`, {});
    const waiting = await until("two runs waiting for an approval", async () => {
      const runs = await this.runs("waiting_approval");
      return runs.length >= 2 ? runs : null;
    });
    const approve = waiting.find((r) => r.subject === approved.subject);
    if (!approve) throw new Error(`no waiting run for ${approved.subject}`);
    await this.api("POST", `/runs/${approve.run_id}/approve`, { note });
    await until("the approved run to end", async () => (await this.runs("succeeded")).some((r) => r.run_id === approve.run_id));
    log(`staged: ${(await this.runs()).length} runs, one approved, one waiting`);
  }

  async stop(): Promise<void> {
    if (this.daemon.exitCode === null) {
      const exited = new Promise((r) => this.daemon.once("exit", r));
      this.daemon.kill("SIGTERM");
      await Promise.race([exited, sleep(10_000)]);
      if (this.daemon.exitCode === null) this.daemon.kill("SIGKILL");
    }
    await this.stopMongo().catch(() => undefined);
    await this.stopRunner().catch(() => undefined);
    rmSync(this.scratch, { recursive: true, force: true });
  }
}

async function launch(): Promise<Browser> {
  try {
    return await chromium.launch({ channel: "chrome" });
  } catch (err) {
    // Without an installed Chrome, Playwright's own Chromium will do
    if (!String(err).includes("chrome")) throw err;
    return chromium.launch();
  }
}

async function signIn(page: Page, base: string, token: string, lang: Lang): Promise<void> {
  await page.goto(`${base}/ui/`);
  const field = page.locator("glk-input input");
  await field.fill(token);
  await field.press("Enter");
  await heading(page, WORDS[lang].overview).waitFor();
}

const heading = (page: Page, name: string) => page.getByRole("heading", { name, level: 1, exact: true });

/** The browser's language for the pictures of a language: dates, numbers and the calendar as a reader there sees them */
const BROWSER_LOCALE: Record<Lang, string> = { en: "en-US", de: "de-DE" };

/**
 * Makes the window taller until nothing on the page scrolls any more, at most `max` px: a place whose cards run past
 * the window's bottom is then whole in its picture. Looks into shadow roots too, where GlassKit's elements scroll.
 */
async function growToFit(page: Page, max = 1600): Promise<void> {
  for (let i = 0; i < 4; i++) {
    const hidden = await page.evaluate(() => {
      type El = { scrollHeight: number; clientHeight: number; children: ArrayLike<El>; shadowRoot: { children: ArrayLike<El> } | null };
      const g = globalThis as unknown as { document: { body: El }; getComputedStyle(el: El): { overflowY: string } };
      let most = 0;
      const visit = (el: El): void => {
        const { overflowY } = g.getComputedStyle(el);
        if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight + 1) most = Math.max(most, el.scrollHeight - el.clientHeight);
        for (const child of Array.from(el.children)) visit(child);
        if (el.shadowRoot) for (const child of Array.from(el.shadowRoot.children)) visit(child);
      };
      visit(g.document.body);
      return most;
    });
    const size = page.viewportSize();
    if (!size || hidden === 0 || size.height >= max) return;
    await page.setViewportSize({ width: size.width, height: Math.min(max, size.height + hidden) });
    await page.waitForTimeout(400);
  }
}

/** Takes the pictures and writes them as WebP (Chrome's own encoder on a blank page), or as PNG */
class Camera {
  private constructor(
    readonly browser: Browser,
    private readonly encoder: Page,
    private readonly out: string,
    private readonly format: "webp" | "png",
    private readonly log: (line: string) => void,
  ) {}

  static async open(out: string, format: "webp" | "png", log: (line: string) => void): Promise<Camera> {
    const browser = await launch();
    return new Camera(browser, await browser.newPage(), out, format, log);
  }

  async shoot(page: Page, name: string): Promise<void> {
    // Lets the glass settle (fonts, blur, a sheet sliding in) before the picture
    await page.evaluate(async () => {
      await (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready;
    });
    await page.waitForTimeout(900);
    // The first capture after a place opened can repeat the window's top in its last rows (headless Chrome with the
    // glass's backdrop filters); the second is clean
    await page.screenshot({ animations: "disabled", caret: "hide" });
    const png = await page.screenshot({ animations: "disabled", caret: "hide" });
    const file = `${name}.${this.format}`;
    writeFileSync(join(this.out, file), this.format === "png" ? png : await this.webp(png));
    this.log(`  ${file}`);
  }

  /** PNG to WebP at quality 0.9: a tenth of the size, the text still sharp */
  private async webp(png: Buffer): Promise<Buffer> {
    const url = await this.encoder.evaluate(async (src) => {
      type Canvas = { width: number; height: number; getContext(kind: "2d"): { drawImage(img: unknown, x: number, y: number): void }; toDataURL(type: string, quality: number): string };
      type Img = { src: string; naturalWidth: number; naturalHeight: number; decode(): Promise<void> };
      const doc = (globalThis as unknown as { document: { createElement(tag: "img"): Img; createElement(tag: "canvas"): Canvas } }).document;
      const img = doc.createElement("img");
      img.src = src;
      await img.decode();
      const canvas = doc.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      return canvas.toDataURL("image/webp", 0.9);
    }, `data:image/png;base64,${png.toString("base64")}`);
    if (!url.startsWith("data:image/webp;base64,")) throw new Error("this browser cannot encode WebP: use --png");
    return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  }

  async close(): Promise<void> {
    await this.browser.close();
  }
}

async function desktop(camera: Camera, demo: Demo, theme: Theme): Promise<void> {
  const lang = demo.lang;
  const w = WORDS[lang];
  const { agent, approved, waiting } = DEMOS[lang];
  const options: BrowserContextOptions = {
    viewport: { width: 1440, height: 900 },
    locale: BROWSER_LOCALE[lang],
    colorScheme: theme,
    timezoneId: "Europe/Berlin",
    serviceWorkers: "block",
  };
  const context = await camera.browser.newContext(options);
  try {
    const page = await context.newPage();
    await signIn(page, demo.base, demo.token, lang);
    await page.locator(".e-overview-waiting").first().waitFor();
    await camera.shoot(page, `${lang}-overview-${theme}`);

    await page.locator("glk-segmented").filter({ hasText: w.process }).getByRole("button", { name: w.process }).click();
    await page.locator('ah-view-process [data-node^="agent:"]').first().waitFor();
    await camera.shoot(page, `${lang}-process-${theme}`);

    await page.locator(`glk-tab-item[label="${w.runs}"]`).click();
    await heading(page, w.runs).waitFor();
    await page.getByRole("button", { name: w.openRun(agent, approved.subject) }).first().click();
    await page.locator(".e-pane--run").getByText(approved.subject, { exact: true }).first().waitFor();
    await camera.shoot(page, `${lang}-run-${theme}`);

    await page.getByRole("button", { name: new RegExp(`^${w.waiting}`) }).first().click();
    await page.getByText(waiting.subject).first().waitFor();
    await camera.shoot(page, `${lang}-waiting-${theme}`);

    await page.locator(`glk-tab-item[label="${w.agents}"]`).click();
    await heading(page, w.agents).waitFor();
    await page.getByRole("button", { name: w.openAgent(agent) }).first().click();
    await page.locator("ah-view-agent").getByRole("heading", { name: agent, level: 2 }).waitFor();
    // The agent's cards end below 900 px with the sandbox: once its card knows its state, the window grows until it is whole
    await page.locator("ah-view-agent ah-agent-sandbox glk-badge").first().waitFor();
    await growToFit(page);
    await camera.shoot(page, `${lang}-agent-${theme}`);
  } finally {
    await context.close();
  }
}

async function phone(camera: Camera, demo: Demo, theme: Theme): Promise<void> {
  const lang = demo.lang;
  const context = await camera.browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: BROWSER_LOCALE[lang],
    colorScheme: theme,
    timezoneId: "Europe/Berlin",
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    await signIn(page, demo.base, demo.token, lang);
    await page.locator(".e-overview-waiting").first().waitFor();
    await camera.shoot(page, `${lang}-phone-${theme}`);
  } finally {
    await context.close();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { lang: { type: "string", default: "en,de" }, out: { type: "string", default: join(ROOT, SHOTS_DIR) }, png: { type: "boolean", default: false } },
  });
  const langs = values.lang.split(",").filter((l): l is Lang => l === "en" || l === "de");
  if (langs.length === 0) throw new Error("--lang takes en, de or en,de");
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const log = (line: string) => console.log(line);
  const camera = await Camera.open(out, values.png ? "png" : "webp", log);
  try {
    // Each language with its own demo, in a daemon of its own
    for (const lang of langs) {
      const demo = await Demo.start(lang, log);
      try {
        await demo.stage(log);
        for (const theme of ["light", "dark"] as const) {
          log(`${lang} ${theme}:`);
          await desktop(camera, demo, theme);
          await phone(camera, demo, theme);
        }
      } finally {
        await demo.stop();
      }
    }
    log(`screenshots in ${out}`);
  } finally {
    await camera.close();
  }
}

if (process.argv[1]?.endsWith("screenshots.js")) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
