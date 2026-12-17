// MCP server from the command catalog: Streamable HTTP at
// /mcp, stateless (a new server and transport per request), behind the same
// bearer check as /api (hook in app.ts). Every catalog operation is one tool,
// named with `_` instead of `.` (agents_list). Answers are the operation's
// JSON, as text and as structuredContent; errors come back as tool results
// with isError, the code and the hint, so the calling model can correct
// itself instead of seeing a transport failure.
//
// What people see in a client: the server's title, website and
// icons, and a title per tool in the caller's language (`?lang=` on the
// address, else Accept-Language, else English). The
// descriptions and the instructions stay English: they are read by models.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { artifactUri, parseArtifactUri } from "../core/artifact-links.js";
import { handbook } from "../core/handbook.js";
import { z } from "zod";
import { UPLOAD_BODY_LIMIT, toolName, type Caller, type Operation } from "../api/catalog.js";
import { VERSION } from "../core/version.js";
import type { Runtime } from "../engine/runtime.js";
import { t, type Locale, type MessageKey } from "../i18n/index.js";
import { MAX_INPUT_VALUES, callerOf, invoke, requestLocale, tooManyValues } from "./rest.js";
import { agentsInReach, reachesAgent } from "../api/group-access.js";
import { doorOf } from "../api/access.js";
import { catalogRuntime } from "./tenancy.js";

const INSTRUCTIONS =
  "Ergando runs agents on incoming mail and webhooks. Agents and sources are data: create a source (sources_create), " +
  "then an agent whose triggers name it (agents_create), check it with agents_get, start a pass with agents_run and " +
  "read the outcome with runs_list and runs_get. Deleting takes two calls: the first returns a preview and a " +
  "confirm_token, the second passes that token. Errors carry a code and a hint; issues name the field and the reason. " +
  "How to use Ergando is in its handbook: look it up with handbook_search and handbook_get, or read the resources " +
  "ergando://handbook/<lang>/<chapter>, instead of guessing.";

/** ergando://handbook/<lang>/<chapter>: a chapter of the handbook */
const HANDBOOK_URI = /^ergando:\/\/handbook\/(en|de)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;

/** The input schema as MCP wants it: a JSON Schema object without the $schema key (the assistant's tools take the same). */
export function inputSchema(operation: Operation): { type: "object"; [key: string]: unknown } {
  const { $schema: _schema, ...schema } = z.toJSONSchema(operation.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  return { ...schema, type: "object" };
}

/** The title of an operation's tool in a language (keys `tool.<operation>`, every operation has one: tested). */
export function toolTitle(locale: Locale, operation: Operation): string {
  return t(locale, `tool.${operation.name}` as MessageKey);
}

/** The language of an MCP request: `?lang=` on the address (for clients that send no Accept-Language), else Accept-Language. */
export function mcpLocale(req: FastifyRequest): Locale {
  return requestLocale(req);
}

/** Host header forms used to build a fallback address: a name or an IPv4 address with a port, or an IPv6 literal. */
const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;

/**
 * Where people reach Ergando, for the server's website and icons: ERGANDO_PUBLIC_URL, else the address the
 * request came to (behind a proxy with its X-Forwarded-Proto); without a usable host none.
 */
export function publicBase(req: FastifyRequest, publicUrl: string): string | undefined {
  if (publicUrl) return publicUrl;
  const host = req.headers.host;
  if (typeof host !== "string" || !HOST.test(host)) return undefined;
  const forwarded = req.headers["x-forwarded-proto"];
  const proto = forwarded === "https" || forwarded === "http" ? forwarded : req.protocol === "https" ? "https" : "http";
  return `${proto}://${host}`;
}

/** The server as a client shows it: name, title, version, website and icons (PNG for clients without SVG, and the SVG). */
function implementation(base: string | undefined) {
  const info = { name: "ergando", title: "Ergando", version: VERSION };
  if (!base) return info;
  return {
    ...info,
    websiteUrl: `${base}/ui/`,
    icons: [
      { src: `${base}/ui/assets/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] },
      { src: `${base}/ui/assets/icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
      { src: `${base}/ui/assets/ergando-favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    ],
  };
}

export function mcpServer(
  rt: Runtime,
  operations: readonly Operation[],
  locale: Locale,
  caller: Caller = { kind: "start" },
  base?: string,
): Server {
  const server = new Server(implementation(base), { capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS });
  // The tools this caller may call at all: the admin token the tenants' operations, every other token its
  // tenant's; a call of one it does not see is refused by invoke() all the same
  const offered = operations.filter((o) => doorOf(o, caller) === "ok");
  const byTool = new Map(offered.map((o) => [toolName(o), o]));

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: offered.map((o) => ({
      name: toolName(o),
      title: toolTitle(locale, o),
      description: o.description,
      inputSchema: inputSchema(o),
      annotations: {
        title: toolTitle(locale, o),
        readOnlyHint: o.effect === "read",
        // Deleting, and what replaces something for good (credentials_set): a client that lets other tools run
        // on their own asks first
        destructiveHint: o.effect === "delete" || Boolean(o.destructive),
        idempotentHint: o.effect === "read" && !o.costs,
        openWorldHint: Boolean(o.costs || o.external),
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const operation = byTool.get(request.params.name);
    if (!operation) {
      const body = { error: t(locale, "error.not_found", { what: "Tool", name: request.params.name }), code: "not_found" };
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(body) }] };
    }
    const res = await invoke(operation, rt, locale, request.params.arguments ?? {}, caller, "mcp");
    const text = JSON.stringify(res.body);
    return res.status >= 400
      ? { isError: true, content: [{ type: "text" as const, text }] }
      : { content: [{ type: "text" as const, text }], structuredContent: res.body };
  });

  // The runs' artifacts as resources: ergando://runs/<run>/artifacts/<path>
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
    resourceTemplates: [
      {
        uriTemplate: "ergando://handbook/{lang}/{chapter}",
        name: "handbook",
        title: t(locale, "what.chapter"),
        description: "A chapter of Ergando's handbook as Markdown, lang en or de; handbook_list names the chapters.",
        mimeType: "text/markdown",
      },
      {
        uriTemplate: "ergando://runs/{run}/artifacts/{path}",
        name: "artifact",
        title: t(locale, "mcp.template_artifact"),
        description: "A file a run left in its sandbox's output folder; runs_artifacts lists a run's artifacts with their URIs.",
      },
    ],
  }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    // The admin token reads nothing of a tenant: the handbook only
    const newest = rt.artifacts && caller.kind !== "admin" ? await rt.artifacts.recent(MCP_RESOURCES_LISTED) : [];
    // A token limited to groups: the artifacts of the runs of the agents it reaches
    const reach = await agentsInReach({ rt, caller });
    const runs = reach ? await Promise.all([...new Set(newest.map((a) => a.run_id))].map((id) => rt.store.getRun(id).catch(() => null))) : [];
    const shown = reach ? new Set(runs.flatMap((r) => (r && reach.includes(r.agent ?? "") ? [r.run_id] : []))) : null;
    const recent = shown ? newest.filter((a) => shown.has(a.run_id)) : newest;
    // The handbook in the caller's language first (a chapter written only in the other comes in that one)
    const chapters = handbook()
      .chapters(locale)
      .map((c) => ({
        uri: `ergando://handbook/${c.lang}/${c.id}`,
        name: `handbook/${c.id}`,
        title: `${t(locale, "what.chapter")}: ${c.title}`,
        description: c.summary,
        mimeType: "text/markdown",
      }));
    return {
      resources: [
        ...chapters,
        ...recent.map((a) => ({
          uri: artifactUri(a.run_id, a.path),
          name: a.path,
          title: t(locale, "mcp.artifact", { path: a.path, run: a.run_id }),
          mimeType: a.content_type,
          size: a.size,
        })),
      ],
    };
  });
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const page = HANDBOOK_URI.exec(request.params.uri);
    if (page) {
      const chapter = handbook().chapter(page[1] as Locale, page[2]!);
      if (!chapter) throw new McpError(ErrorCode.InvalidParams, `No such resource: ${request.params.uri}`);
      return { contents: [{ uri: request.params.uri, mimeType: "text/markdown", text: chapter.markdown }] };
    }
    const parsed = caller.kind === "admin" ? null : parseArtifactUri(request.params.uri);
    // A run of an agent out of reach of a token limited to groups is unknown to it
    const target = parsed && (await reachesAgent({ rt, caller }, (await rt.store.getRun(parsed.runId).catch(() => null))?.agent)) ? parsed : null;
    const info = target && rt.artifacts ? await rt.artifacts.info(target.runId, target.path) : null;
    if (!target || !info) throw new McpError(ErrorCode.InvalidParams, `No such resource: ${request.params.uri}`);
    if (info.size > MCP_RESOURCE_MAX) {
      throw new McpError(ErrorCode.InvalidParams, `The artifact has ${info.size} bytes, more than ${MCP_RESOURCE_MAX}; download it over REST (runs_artifacts names the address).`);
    }
    const file = await rt.artifacts!.read(target.runId, target.path);
    if (!file) throw new McpError(ErrorCode.InvalidParams, `No such resource: ${request.params.uri}`);
    const type = info.content_type.split(";")[0]!.trim();
    const textual = (/^text\//.test(type) || /^application\/(json|xml)$/.test(type) || /\+(json|xml)$/.test(type)) && !file.content.includes(0);
    // Text only when it is UTF-8: a CSV from Excel (cp1252) comes as its bytes, never with replacement characters
    let text: string | null = null;
    if (textual) {
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(file.content);
      } catch {
        text = null;
      }
    }
    return {
      contents: [
        text !== null
          ? { uri: request.params.uri, mimeType: info.content_type, text }
          : { uri: request.params.uri, mimeType: info.content_type, blob: file.content.toString("base64") },
      ],
    };
  });
  return server;
}

/** resources/list names the newest artifacts; resources/read gives one up to this size */
const MCP_RESOURCES_LISTED = 50;
const MCP_RESOURCE_MAX = 10 * 1024 * 1024;

export function registerMcpRoute(app: FastifyInstance, operations: readonly Operation[]): void {
  // Tool calls may carry a bundle upload of up to 10 MB as Base64
  app.post("/mcp", { bodyLimit: UPLOAD_BODY_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    // One message per request: batches (gone since protocol 2025-06-18) would
    // multiply the bound on a tool call's input, and the envelope is bounded too
    if (Array.isArray(req.body)) {
      return reply.code(400).send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batches are not supported; send one message per request." } });
    }
    if (tooManyValues(req.body, MAX_INPUT_VALUES + 50)) {
      return reply.code(400).send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `The request holds more than ${MAX_INPUT_VALUES} values.` } });
    }
    // The runtime of the caller's tenant; the website and icons at the installation's address
    const rt = catalogRuntime(req);
    const server = mcpServer(rt, operations, mcpLocale(req), callerOf(req), publicBase(req, rt.host?.config.publicUrl ?? rt.config.publicUrl));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    // The transport writes the response itself
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  // Stateless: there is no session to stream to or to end
  const notHere = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.code(405).header("allow", "POST").send({ error: "Only POST: this MCP server keeps no sessions.", code: "method_not_allowed" });
  app.get("/mcp", notHere);
  app.delete("/mcp", notHere);
}
