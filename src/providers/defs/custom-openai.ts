import type { CanonicalParam } from "../../core/types";
import { isChatId, listOpenAICompat, listOrManual, type ProviderDefImpl } from "./_shared";

const CUSTOM_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "topK", "minP", "topA", "frequencyPenalty", "presencePenalty", "repetitionPenalty", "seed", "logitBias",
  "maxTokens", "stop", "verbosity", "logprobs", "topLogprobs", "modalities", "imageConfig", "reasoning", "responseFormat", "tools",
  "toolChoice", "parallelToolCalls", "serviceTier", "user",
];

/** Any OpenAI-compatible server: vLLM, llama.cpp server, Jan, LocalAI, LiteLLM, Azure-style gateways. */
export const customOpenAIDef: ProviderDefImpl = {
  kind: "openai-compatible",
  label: "OpenAI-compatible",
  defaultBaseUrl: "",
  dialects: ["openai-chat", "openai-responses"],
  paths: { "openai-chat": "/chat/completions", "openai-responses": "/responses" },
  auth: { type: "bearer" },
  keyOptional: true,
  quirks: { reasoningFields: ["reasoning", "reasoning_content"], thinkTags: true, streamUsageOption: true },
  params: { canonical: CUSTOM_PARAMS, groups: [] },
  listModels: (ctx) => listOrManual(ctx, () => listOpenAICompat(ctx, { filter: (id) => isChatId(id) })),
};
