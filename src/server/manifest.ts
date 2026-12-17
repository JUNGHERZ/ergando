// The web app manifest of the interface: with it and the
// service worker (ui/sw.js), browsers offer to install Ergando as an app, on the
// desktop as a window of its own and on the phone on the home screen. Name,
// colours and icons follow the brand (MARKE.md: night blue #0E2530, the icon in
// 192 and 512 px and a maskable one). Description and shortcuts come in the
// browser's language (Accept-Language), because the installed app shows them in
// the system's menus; the service worker therefore never keeps the manifest.
//
// The shortcuts open a place of the interface: /ui/?place=runs and so on, read
// once by the interface at its start (ui/src/app.ts).

import type { FastifyInstance } from "fastify";
import { t } from "../i18n/index.js";
import type { Locale } from "../i18n/locales.js";
import { localeOf } from "./rest.js";

/** Night blue of the brand: the window's title bar and the splash screen */
export const BRAND_COLOR = "#0E2530";

export const MANIFEST_PATH = "/ui/manifest.webmanifest";

/** The places a shortcut opens, by their address */
export const SHORTCUTS = {
  runs: "/ui/?place=runs",
  waiting: "/ui/?place=runs&tab=waiting",
  newAgent: "/ui/?place=agents&new=agent",
} as const;

export function webManifest(locale: Locale): Record<string, unknown> {
  const icon192 = { src: "/ui/assets/icon-192.png", sizes: "192x192", type: "image/png" };
  const shortcut = (name: string, url: string) => ({ name, short_name: name, url, icons: [icon192] });
  return {
    id: "/ui/",
    name: "Ergando",
    short_name: "Ergando",
    description: t(locale, "manifest.description"),
    lang: locale,
    dir: "ltr",
    start_url: "/ui/",
    scope: "/ui/",
    display: "standalone",
    orientation: "any",
    background_color: BRAND_COLOR,
    theme_color: BRAND_COLOR,
    categories: ["productivity", "business"],
    icons: [
      { ...icon192, purpose: "any" },
      { src: "/ui/assets/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/ui/assets/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [
      shortcut(t(locale, "manifest.runs"), SHORTCUTS.runs),
      shortcut(t(locale, "manifest.waiting"), SHORTCUTS.waiting),
      shortcut(t(locale, "manifest.new_agent"), SHORTCUTS.newAgent),
    ],
  };
}

/** GET /ui/manifest.webmanifest: the manifest in the browser's language, never from a cache. */
export function registerManifestRoute(app: FastifyInstance): void {
  // A fixed route wins over the static mount's wildcard under /ui/
  app.get(MANIFEST_PATH, async (req, reply) =>
    reply
      .header("cache-control", "no-cache")
      .header("vary", "accept-language")
      .type("application/manifest+json; charset=utf-8")
      .send(JSON.stringify(webManifest(localeOf(req)))),
  );
}
