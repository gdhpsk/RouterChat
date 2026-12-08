import type { CanonicalParam, Modality } from "../../core/types";
import { asNumber, asRecord, asString } from "../util";
import { asList, listOpenAICompat, type ProviderDefImpl } from "./_shared";

const MISTRAL_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "frequencyPenalty", "presencePenalty", "seed", "maxTokens", "stop", "reasoning", "responseFormat",
  "tools", "toolChoice", "parallelToolCalls",
];

export const mistralDef: ProviderDefImpl = {
  kind: "mistral",
  label: "Mistral",
  defaultBaseUrl: "https://api.mistral.ai/v1",
  dialects: ["openai-chat"],
  paths: { "openai-chat": "/chat/completions" },
  auth: { type: "bearer" },
  keyUrl: "https://console.mistral.ai/api-keys",
  docsUrl: "https://docs.mistral.ai",
  quirks: { contentChunks: true, toolIdFormat: "mistral9", seedField: "random_seed", reasoningFields: ["reasoning_content", "reasoning"] },
  params: { canonical: MISTRAL_PARAMS, groups: [] },
  async listModels(ctx) {
    const list = await listOpenAICompat(ctx, {
      filter: (_id, raw) => {
        const caps = asRecord(raw.capabilities);
        return !caps || caps.completion_chat !== false;
      },
      map: (raw) => {
        const caps = asRecord(raw.capabilities);
        const ctxLen = asNumber(raw.max_context_length);
        const input: Modality[] = ["text"];
        if (caps?.vision === true) input.push("image");
        if (caps?.audio === true || caps?.audio_transcription === true) input.push("audio");
        return {
          name: asString(raw.name) ?? undefined,
          description: asString(raw.description) ?? undefined,
          context_length: ctxLen,
          architecture: { input_modalities: input, output_modalities: ["text"] },
          supported_parameters: caps?.function_calling === true ? ["tools", "tool_choice"] : undefined,
          // aliases point to the same model; keep the canonical id only
          canonical_slug: asList(raw.aliases)[0],
        };
      },
    });
    // drop alias duplicates ("mistral-large-latest" + "mistral-large-2411")
    const seenNames = new Map<string, string>();
    return list.filter((m) => {
      const key = `${m.name}|${m.context_length ?? ""}|${m.description ?? ""}`;
      if (!m.description) return true;
      if (seenNames.has(key)) return false;
      seenNames.set(key, m.id);
      return true;
    }).map((m) => {
      const caps = { ...m.caps, source: "provider" as const, contextLength: m.context_length, input: (m.architecture?.input_modalities ?? ["text"]) as Modality[] };
      caps.tools = !!m.supported_parameters?.includes("tools");
      caps.toolChoice = caps.tools;
      caps.parallelTools = caps.tools;
      caps.structured = "json_schema";
      return { ...m, caps };
    });
  },
  refine(m) {
    if (/magistral/i.test(m.id)) return { ...m, caps: { ...m.caps, reasoning: { control: "fixed", canDisable: false, visible: "full" } } };
    return m;
  },
};
