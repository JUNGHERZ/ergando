// What a provider offers: its models and, through the
// Anthropic Models API, what each model can do. `models <provider>` and
// `providers:test` in the CLI use it (and the operations models.list
// and providers.test); the router keeps what it learned, so that agent saves
// check models against the live answers instead of the table alone.

import type Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { anthropicClient, type AnthropicConnection } from "./anthropic.js";
import type { LiveCapabilities, ThinkingOff } from "./capabilities.js";
import type { OpenAIConnection } from "./openai.js";
import { EFFORTS, type Effort } from "./types.js";

export interface ModelInfo {
  id: string;
  name?: string;
  /** Highest max_tokens the model takes */
  maxTokens?: number;
  capabilities?: LiveCapabilities;
}

/** The thinking and effort part of the Models API's capability tree. */
export function parseCapabilities(caps: Anthropic.Models.ModelCapabilities | null | undefined): LiveCapabilities | undefined {
  if (!caps) return undefined;
  const types = caps.thinking?.types;
  const effortLevels: Effort[] = caps.effort?.supported
    ? EFFORTS.filter((level) => (caps.effort as unknown as Record<string, { supported?: boolean } | null>)[level]?.supported === true)
    : [];
  let thinkingOff: ThinkingOff;
  if (!caps.thinking?.supported) thinkingOff = "omit";
  else if (types?.disabled?.supported) thinkingOff = "disabled";
  else if (types?.between_tools?.supported) thinkingOff = "between_tools";
  else thinkingOff = null;
  return {
    adaptiveThinking: caps.thinking?.supported === true && types?.adaptive?.supported === true,
    effortLevels,
    thinkingOff,
  };
}

export async function listAnthropicModels(conn: AnthropicConnection): Promise<ModelInfo[]> {
  const client = anthropicClient(conn);
  const out: ModelInfo[] = [];
  for await (const m of client.models.list({ limit: 100 })) {
    const capabilities = parseCapabilities(m.capabilities);
    out.push({
      id: m.id,
      name: m.display_name,
      ...(typeof m.max_tokens === "number" ? { maxTokens: m.max_tokens } : {}),
      ...(capabilities ? { capabilities } : {}),
    });
  }
  return out;
}

export async function listOpenAIModels(conn: OpenAIConnection): Promise<ModelInfo[]> {
  const client = new OpenAI({
    apiKey: conn.apiKey || "unused",
    baseURL: conn.baseURL,
    ...(conn.fetch ? { fetch: conn.fetch } : {}),
  });
  const out: ModelInfo[] = [];
  for await (const m of client.models.list()) out.push({ id: m.id });
  return out;
}
