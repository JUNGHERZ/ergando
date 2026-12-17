// The browser's side of signing in at an external MCP server,
// at the origin of ERGANDO_PUBLIC_URL:
//
//   GET /oauth/mcp-login/<key>   the one-time link mcp_servers.login hands out: on to the authorization server
//   GET /oauth/mcp-callback      the authorization server's answer: state and iss checked, the code exchanged
//   GET /oauth/mcp-client.json   Ergando's client metadata document (CIMD), where the public address is https
//
// The pages are plain HTML without a script, in the browser's language, in the
// frame of the approval page. Neither the link's key nor the code nor the
// state ever goes into a log: errors are answered here, with the path alone.
//
// One callback address and one client document for the installation:
// a tenant other than the default one names itself in the link's key and
// in the state, so its login is found again in its own data.

import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Runtime } from "../engine/runtime.js";
import type { TenantHost } from "../engine/host.js";
import { tenantOfSecret } from "../core/tenant.js";
import { t, type MessageKey } from "../i18n/index.js";
import type { Locale } from "../i18n/locales.js";
import { esc } from "../tools/notify-mail.js";
import { frame } from "./approve-page.js";
import { localeOf } from "./rest.js";
import { CALLBACK_PATH, CLIENT_DOCUMENT_PATH } from "../mcp-client/oauth.js";
import type { CallbackProblem } from "../mcp-client/login.js";
import { hideKeys } from "./public-paths.js";

const STYLE = `  .detail { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
`;

function page(reply: FastifyReply, status: number, html: string): FastifyReply {
  return reply
    .code(status)
    .header("cache-control", "no-store")
    // The callback's address holds the code: it goes nowhere as a referrer
    .header("referrer-policy", "no-referrer")
    .type("text/html; charset=utf-8")
    .send(html);
}

function notice(reply: FastifyReply, locale: Locale, status: number, title: string, text: string, detail?: string): FastifyReply {
  const more = detail ? `<p class="detail">${esc(detail)}</p>` : "";
  return page(reply, status, frame(locale, title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>${more}`, STYLE));
}

const PROBLEMS: Record<CallbackProblem, MessageKey> = {
  state: "mcp_login.state",
  unknown: "mcp_login.state",
  denied: "mcp_login.denied",
  iss: "mcp_login.iss",
  code: "mcp_login.code",
  changed: "mcp_login.changed",
  exchange: "mcp_login.exchange",
  entry: "mcp_login.entry",
};

/** The runtime of the tenant a key or a state names, when it serves now; null for any other (an unknown link) */
async function runtimeNamed(host: TenantHost, secret: unknown): Promise<Runtime | null> {
  const named = typeof secret === "string" ? tenantOfSecret(secret) : null;
  if (!named) return null;
  const rt = await host.runtime(named.tenant);
  return "refused" in rt ? null : rt;
}

export function registerMcpClientRoutes(app: FastifyInstance, host: TenantHost): void {
  void app.register(async (scope) => {
    // Errors without the address: it holds the link's key or the code and state
    scope.setErrorHandler((err: FastifyError, req, reply) => {
      const path = hideKeys(req.url).split("?")[0]!;
      console.error(`[mcp-client] Fehler bei ${req.method} ${path}: ${err.message}`);
      const locale = localeOf(req);
      return notice(reply, locale, 500, t(locale, "mcp_login.title_problem"), t(locale, "error.internal"));
    });

    scope.get("/oauth/mcp-login/:key", async (req: FastifyRequest<{ Params: { key: string } }>, reply) => {
      const locale = localeOf(req);
      const rt = await runtimeNamed(host, req.params.key);
      if (!rt) return notice(reply, locale, 404, t(locale, "mcp_login.title_problem"), t(locale, "mcp_login.unknown"));
      if (!rt.mcp) return notice(reply, locale, 404, t(locale, "mcp_login.title_problem"), t(locale, "mcp_login.off"));
      const opened = await rt.mcp.logins.open(req.params.key);
      if ("problem" in opened) {
        return notice(reply, locale, opened.problem === "unknown" ? 404 : 410, t(locale, "mcp_login.title_problem"), t(locale, `mcp_login.${opened.problem}`));
      }
      return reply.code(302).header("cache-control", "no-store").header("referrer-policy", "no-referrer").header("location", opened.redirect).send();
    });

    scope.get(CALLBACK_PATH, async (req, reply) => {
      const locale = localeOf(req);
      const query = (req.query ?? {}) as Record<string, unknown>;
      // The state names the tenant whose login it is; one that names none that serves belongs to no login here
      const rt = await runtimeNamed(host, query["state"]);
      if (!rt) return notice(reply, locale, 400, t(locale, "mcp_login.title_problem"), t(locale, PROBLEMS.state, { server: "" }));
      if (!rt.mcp) return notice(reply, locale, 404, t(locale, "mcp_login.title_problem"), t(locale, "mcp_login.off"));
      const result = await rt.mcp.logins.callback(query);
      // The outcome goes onto the server, for the web UI's page of it (fix 24); an answer that belongs to no login
      // of a server names none and is not noted
      if (result.server) {
        const outcome = result.ok
          ? { at: new Date().toISOString(), ok: true }
          : { at: new Date().toISOString(), ok: false, problem: result.problem, ...(result.detail ? { detail: result.detail } : {}) };
        await rt.mcp.servers.noteLogin(result.server, outcome).catch((err: unknown) => {
          console.error(`[mcp-client] Ausgang der Anmeldung bei ${result.server} nicht vermerkt: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      if (result.ok) {
        return notice(reply, locale, 200, t(locale, "mcp_login.title_ok"), t(locale, "mcp_login.ok", { server: result.server }));
      }
      if (result.server) rt.bus.emit("log", { line: `⚠ MCP-Server ${result.server}: Anmeldung fehlgeschlagen (${result.problem})` });
      return notice(
        reply,
        locale,
        result.problem === "state" || result.problem === "unknown" ? 400 : 502,
        t(locale, "mcp_login.title_problem"),
        t(locale, PROBLEMS[result.problem], { server: result.server ?? "" }),
        result.detail,
      );
    });

    scope.get(CLIENT_DOCUMENT_PATH, async (_req, reply) => {
      // Ergando's client document is the installation's: the default tenant's runtime holds it
      const doc = host.main.mcp?.logins.clientDocument();
      if (!doc) return reply.code(404).send({ error: "not found", code: "not_found" });
      return reply.code(200).header("cache-control", "public, max-age=3600").type("application/json; charset=utf-8").send(doc);
    });
  });
}
