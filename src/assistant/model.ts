// The assistant's model: ERGANDO_ASSISTANT names it as
// `<provider>/<model>` (a provider of the registry; the model may hold more
// slashes), a model alone (or `/<model>`) runs on the default provider, and
// empty means the default provider with LLM_MODEL. When no model can run,
// assistant.status says why and the web UI hides the assistant and the fields
// "Filter with a sentence".

import type { ModelCaller } from "../model/types.js";
import type { Resolution } from "../model/router.js";
import type { ModelOverride } from "../registry/schema.js";
import { said, type Text } from "../i18n/said.js";

/** What ERGANDO_ASSISTANT asks for: a provider (absent: the default one) and a model */
export interface AssistantChoice {
  provider?: string;
  model: string;
}

export function parseAssistantSetting(setting: string, defaultModel: string): AssistantChoice {
  const value = setting.trim();
  if (!value) return { model: defaultModel };
  const at = value.indexOf("/");
  if (at < 0) return { model: value };
  const provider = value.slice(0, at).trim();
  const model = value.slice(at + 1).trim() || defaultModel;
  return provider ? { provider, model } : { model };
}

/** A model that can run, or why none can */
export type AssistantModel =
  | { ok: true; provider: string; model: string; call: ModelCaller }
  | { ok: false; code: "no_model" | "model_not_ready"; reason: Text };

/** The assistant's model through the router, as an agent's would be resolved */
export function resolveAssistantModel(
  setting: string,
  defaultModel: string,
  router: { resolve(model: ModelOverride | undefined, defaultModel: string): Resolution },
): AssistantModel {
  const choice = parseAssistantSetting(setting, defaultModel);
  const resolved = router.resolve(choice.provider !== undefined ? { provider: choice.provider, name: choice.model } : { name: choice.model }, defaultModel);
  if (resolved === null) return { ok: false, code: "no_model", reason: said("assistant.no_model") };
  if ("error" in resolved) return { ok: false, code: "model_not_ready", reason: resolved.error };
  return { ok: true, provider: resolved.provider, model: resolved.model, call: resolved.call };
}
