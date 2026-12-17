// The OpenAPI description of the REST routes, built from the command catalog
// (served at /api/openapi.json). Path parameters come from `:name` in the
// path, the rest of a GET or DELETE input goes into the query, the rest of a
// POST or PUT input into the JSON body.

import { z } from "zod";
import type { Operation } from "./catalog.js";

type JsonSchema = { type?: string; properties?: Record<string, unknown>; required?: string[]; [key: string]: unknown };

function inputSchema(operation: Operation): JsonSchema {
  return z.toJSONSchema(operation.input, { io: "input", unrepresentable: "any" }) as JsonSchema;
}

/** `/api/agents/:name` → `/api/agents/{name}` and the parameter names. */
function openPath(path: string): { path: string; params: string[] } {
  const params: string[] = [];
  const out = path.replace(/:(\w+)/g, (_all, name: string) => {
    params.push(name);
    return `{${name}}`;
  });
  return { path: out, params };
}

export function openApiDocument(operations: readonly Operation[], version: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const operation of operations) {
    const schema = inputSchema(operation);
    const { path, params } = openPath(operation.path);
    const props = schema.properties ?? {};
    const required = new Set(schema.required ?? []);
    const rest = Object.keys(props).filter((k) => !params.includes(k));
    const inQuery = operation.method === "GET" || operation.method === "DELETE";
    const parameters = [
      ...params.map((name) => ({ name, in: "path", required: true, schema: props[name] ?? { type: "string" } })),
      ...(inQuery ? rest.map((name) => ({ name, in: "query", required: required.has(name), schema: props[name] })) : []),
    ];
    const body =
      !inQuery && rest.length > 0
        ? {
            requestBody: {
              required: rest.some((k) => required.has(k)),
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: Object.fromEntries(rest.map((k) => [k, props[k]])),
                    required: rest.filter((k) => required.has(k)),
                  },
                },
              },
            },
          }
        : {};
    paths[path] = {
      ...paths[path],
      [operation.method.toLowerCase()]: {
        operationId: operation.name,
        summary: operation.description,
        tags: [operation.name.split(".")[0]],
        ...(parameters.length > 0 ? { parameters } : {}),
        ...body,
        responses: {
          "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "Invalid input; `issues` names field, code and reason" },
          "401": { description: "Missing or wrong bearer token" },
          "404": { description: "Not found" },
          "409": { description: "Conflict: changed in the meantime, exists already, or still in use" },
        },
        "x-effect": operation.effect,
        // Replaces something for good without being a delete (MCP: destructiveHint)
        ...(operation.destructive ? { "x-destructive": true } : {}),
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Ergando API",
      version,
      description: "Every operation is also an MCP tool at /mcp (name with _ instead of .). Deleting takes two calls: a preview with confirm_token, then the call with it.",
    },
    servers: [{ url: "/" }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    security: [{ bearer: [] }],
    paths,
  };
}
