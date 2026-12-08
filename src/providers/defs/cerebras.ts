import type { CanonicalParam } from "../../core/types";
import { effortReasoning } from "../models";
import { isChatId, listOpenAICompat, type ProviderDefImpl } from "./_shared";

const CEREBRAS_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "seed", "maxTokens", "stop", "logprobs", "topLogprobs", "reasoning", "responseFormat", "tools",
  "toolChoice", "parallelToolCalls", "user",
];

export const cerebrasDef: ProviderDefImpl = {
  kind: "cerebras",
  label: "Cerebras",
  defaultBaseUrl: "https://api.cerebras.ai/v1",
  dialects: ["openai-chat"],
  paths: { "openai-chat": "/chat/completions" },
  auth: { type: "bearer" },
  keyUrl: "https://cloud.cerebras.ai",
  docsUrl: "https://inference-docs.cerebras.ai",
  quirks: { reasoningFields: ["reasoning"], thinkTags: true, streamUsageOption: true },
  params: { canonical: CEREBRAS_PARAMS, groups: [] },
  listModels: (ctx) => listOpenAICompat(ctx, { filter: (id) => isChatId(id) }),
  refine(m) {
    if (/gpt-oss/i.test(m.id)) return { ...m, caps: { ...m.caps, reasoning: effortReasoning(["low", "medium", "high"], false) } };
    if (/qwen-3|qwen3/i.test(m.id) && /thinking/i.test(m.id)) return { ...m, caps: { ...m.caps, reasoning: { control: "fixed", canDisable: false, visible: "full" } } };
    return m;
  },
};
