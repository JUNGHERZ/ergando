// Delivery of the remote CLI: anyone who can reach the server should be able to
// fetch the CLI from there — without a repo checkout, without npm install.
//
//   GET /cli              → short usage guide (text/plain)
//   GET /cli/install.sh   → installer (curl … | sh); knows its own base URL
//   GET /cli/ergando.mjs → the bundled command (esbuild, a single file)
//
// Deliberately without auth: the bundle is pure client code without secrets — the
// token is only entered at `ergando login`. Just like /ui/*. Page and installer speak
// the language of `?lang=`, else of Accept-Language (curl sends none: English).

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { BASE_LOCALE, t, type Locale, type MessageKey } from "../i18n/index.js";
import { requestLocale } from "./rest.js";

// dist/server/routes-cli.js → dist/ergando-cli.mjs
const BUNDLE_PATH = fileURLToPath(new URL("../ergando-cli.mjs", import.meta.url));

/**
 * Base URL from the request — behind a proxy, X-Forwarded-* applies. Both parts
 * end up in a shell script, so only a plain scheme and a plain host[:port] pass;
 * anything else (quotes, spaces, $(…)) falls back to localhost.
 */
function baseUrl(req: FastifyRequest): string {
  const first = (header: string | string[] | undefined) => (typeof header === "string" ? header.split(",")[0]?.trim() || undefined : undefined);
  const rawProto = first(req.headers["x-forwarded-proto"]) ?? req.protocol;
  const rawHost = first(req.headers["x-forwarded-host"]) ?? req.headers.host ?? "localhost";
  const proto = rawProto === "https" ? "https" : "http";
  const host = /^[A-Za-z0-9.-]+(?::\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/.test(rawHost) ? rawHost : "localhost";
  return `${proto}://${host}`;
}

/** Text for a double-quoted string in sh: backslash, quote, dollar and backtick keep their letter */
function shText(text: string): string {
  return text.replace(/[\\"$`]/g, (c) => `\\${c}`);
}

/** A catalog text inside `echo "…"`, its {base} and {dest} as the script's own variables */
function shSay(locale: Locale, key: MessageKey): string {
  const text = shText(t(locale, key, { base: "\u0001BASE\u0001", dest: "\u0001DEST\u0001" }));
  return text.replaceAll("\u0001BASE\u0001", "$BASE").replaceAll("\u0001DEST\u0001", "$DEST");
}

/** `?lang=` for an address that should answer in this language; nothing for the base language */
function langQuery(locale: Locale): string {
  return locale === BASE_LOCALE ? "" : `?lang=${locale}`;
}

function installScript(base: string, locale: Locale): string {
  return `#!/bin/sh
# ${t(locale, "cli.install.title")}
#   curl -fsSL "${base}/cli/install.sh${langQuery(locale)}" | sh
# ${t(locale, "cli.install.target")}
set -eu

BASE="${base}"
DEST="\${ERGANDO_BIN_DIR:-$HOME/.local/bin}"

if ! command -v node >/dev/null 2>&1; then
  echo "${shSay(locale, "cli.install.needs_node")}" >&2
  exit 1
fi

mkdir -p "$DEST"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

echo "${shSay(locale, "cli.install.loading")}"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$BASE/cli/ergando.mjs" -o "$TMP"
else
  wget -qO "$TMP" "$BASE/cli/ergando.mjs"
fi

mv "$TMP" "$DEST/ergando"
trap - EXIT
chmod +x "$DEST/ergando"

echo "${shSay(locale, "cli.install.done")}"
case ":$PATH:" in
  *":$DEST:"*) ;;
  *) echo "${shSay(locale, "cli.install.not_in_path")}"
     echo "    export PATH=\\"$DEST:\\$PATH\\"" ;;
esac
echo
echo "${shSay(locale, "cli.install.next")}"
echo "  ergando login --url $BASE"
`;
}

/** The page /cli: how to install and start, in the caller's language */
function usage(base: string, locale: Locale): string {
  return `${t(locale, "cli.usage.title")}

${t(locale, "cli.usage.install")}
  curl -fsSL "${base}/cli/install.sh${langQuery(locale)}" | sh
  ergando login --url ${base}

${t(locale, "cli.usage.without_installer")}
  curl -fsSL ${base}/cli/ergando.mjs -o ergando && chmod +x ergando && ./ergando login --url ${base}

${t(locale, "cli.usage.then")}
  ergando            # ${t(locale, "cli.usage.menu")}
  ergando help       # ${t(locale, "cli.usage.help")}
  ergando events 20  # ${t(locale, "cli.usage.events")}
`;
}

export function registerCliRoutes(app: FastifyInstance): void {
  app.get("/cli", async (req, reply) =>
    reply.type("text/plain; charset=utf-8").header("cache-control", "no-store").send(usage(baseUrl(req), requestLocale(req))),
  );

  // The script names the host it was asked for: no shared cache may keep it for others
  app.get("/cli/install.sh", async (req, reply) =>
    reply.type("text/plain; charset=utf-8").header("cache-control", "no-store").send(installScript(baseUrl(req), requestLocale(req))),
  );

  app.get("/cli/ergando.mjs", async (req, reply) => {
    try {
      const bundle = await readFile(BUNDLE_PATH, "utf8");
      return reply
        .type("text/javascript; charset=utf-8")
        .header("content-disposition", 'attachment; filename="ergando"')
        .send(bundle);
    } catch {
      return reply
        .code(503)
        .type("text/plain; charset=utf-8")
        .send(`${t(requestLocale(req), "cli.bundle_missing")}\n`);
    }
  });
}
