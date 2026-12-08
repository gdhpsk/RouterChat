import type { CanonicalParam } from "../../core/types";
import { pricePerMillion } from "../pricing";
import { asNumber, asRecord, asString } from "../util";
import { isChatId, listOpenAICompat, type ProviderDefImpl } from "./_shared";

export const OPEN_WEIGHT_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "topK", "minP", "repetitionPenalty", "frequencyPenalty", "presencePenalty", "seed", "logitBias",
  "maxTokens", "stop", "logprobs", "topLogprobs", "reasoning", "responseFormat", "tools", "toolChoice", "parallelToolCalls", "user",
];

export const togetherDef: ProviderDefImpl = {
  kind: "together",
  label: "Together AI",
  defaultBaseUrl: "https://api.together.xyz/v1",
  dialects: ["openai-chat"],
  paths: { "openai-chat": "/chat/completions" },
  auth: { type: "bearer" },
  keyUrl: "https://api.together.ai/settings/api-keys",
  docsUrl: "https://docs.together.ai",
  quirks: { reasoningFields: ["reasoning"], thinkTags: true, streamUsageOption: true },
  params: { canonical: OPEN_WEIGHT_PARAMS, groups: [] },
  listModels: (ctx) =>
    listOpenAICompat(ctx, {
      filter: (id, raw) => {
        const type = asString(raw.type);
        return (!type || type === "chat" || type === "language") && isChatId(id);
      },
      map: (raw) => {
        const pricing = asRecord(raw.pricing);
        return {
          name: asString(raw.display_name) ?? undefined,
          context_length: asNumber(raw.context_length),
          price: pricing ? pricePerMillion(pricing.input, pricing.output) : undefined,
          hugging_face_id: asString(raw.link)?.match(/huggingface\.co\/([^/?#]+\/[^/?#]+)/)?.[1],
        };
      },
    }),
};
