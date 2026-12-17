// Renders the picture that links to the website show (Open Graph and X, 1200 × 630) into site/assets/og-image.png:
// the template below with the site's own fonts and the hexagons of the landing page's header; nothing is fetched.
// The PNG is committed; render it again when the claim or the brand changes:
//
//   npm run build && npm run site:og

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright";
import { LOGO } from "../site/layout.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SITE = join(ROOT, "site");
const OUT = join(SITE, "assets", "og-image.png");

const font = (file: string): string => `data:font/woff2;base64,${readFileSync(join(SITE, "assets", "fonts", file)).toString("base64")}`;
const landing = readFileSync(join(SITE, "index.html"), "utf8");
const deco = /<svg class="deco"[\s\S]*?<\/svg>/.exec(landing)?.[0] ?? "";

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
@font-face { font-family: "Inter"; font-weight: 400; src: url("${font("inter-latin-400-normal.woff2")}") format("woff2"); }
@font-face { font-family: "Inter"; font-weight: 500; src: url("${font("inter-latin-500-normal.woff2")}") format("woff2"); }
@font-face { font-family: "Sora"; font-weight: 600; src: url("${font("sora-latin-600-normal.woff2")}") format("woff2"); }
@font-face { font-family: "JetBrains Mono"; font-weight: 500; src: url("${font("jetbrains-mono-latin-500-normal.woff2")}") format("woff2"); }
html, body { margin: 0; width: 1200px; height: 630px; overflow: hidden; }
body { position: relative; background: radial-gradient(900px 600px at 85% 20%, #143645 0%, #0E2530 60%); color: #FFFFFF; font-family: "Inter", sans-serif; }
.deco { position: absolute; right: -120px; top: 40px; width: 720px; height: 600px; }
.card { position: absolute; left: 80px; top: 72px; width: 760px; }
.brand { display: flex; align-items: center; gap: 18px; }
.brand svg { width: 64px; height: 64px; }
.wordmark { font-family: "Sora", sans-serif; font-weight: 600; font-size: 40px; letter-spacing: -0.02em; }
h1 { margin: 64px 0 0; font-family: "Sora", sans-serif; font-weight: 600; font-size: 72px; line-height: 1.04; letter-spacing: -0.03em; }
p { margin: 28px 0 0; font-size: 27px; line-height: 1.45; color: #C9D6DE; }
.foot { position: absolute; left: 80px; right: 80px; bottom: 56px; display: flex; align-items: center; gap: 18px; font-size: 22px; color: #A9BCC7; }
.url { font-family: "JetBrains Mono", monospace; font-weight: 500; color: #F5A623; }
.pill { padding: 6px 16px; border: 1px solid rgba(255, 255, 255, 0.22); border-radius: 999px; font-size: 19px; font-weight: 500; letter-spacing: 0.04em; color: #D5E1E8; }
</style></head><body>
${deco}
<div class="card">
<div class="brand">${LOGO(64)}<span class="wordmark">ergando</span></div>
<h1>Every agent in its own cell.</h1>
<p>AI agents on your own server: mail, webhooks and Notion come in, agents file, forward, ask or escalate. Sandboxed, bound by policy, audited.</p>
</div>
<div class="foot"><span class="url">ergando.dev</span><span class="pill">Self-hosted</span><span class="pill">MCP-first</span><span class="pill">Fair Source</span></div>
</body></html>`;

async function launch(): Promise<Browser> {
  // The Chrome of this machine first, so no browser has to be downloaded
  try {
    return await chromium.launch({ channel: "chrome" });
  } catch {
    return await chromium.launch();
  }
}

const browser = await launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate("document.fonts.ready.then(() => true)");
  await page.screenshot({ path: OUT, clip: { x: 0, y: 0, width: 1200, height: 630 } });
  console.log(`Wrote ${OUT}`);
} finally {
  await browser.close();
}
