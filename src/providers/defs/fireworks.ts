import { asNumber } from "../util";
import { isChatId, listOpenAICompat, type ProviderDefImpl } from "./_shared";
import { OPEN_WEIGHT_PARAMS } from "./together";

export const fireworksDef: ProviderDefImpl = {
  kind: "fireworks",
  label: "Fireworks",
  defaultBaseUrl: "https://api.fireworks.ai/inference/v1",
  dialects: ["openai-chat"],
  paths: { "openai-chat": "/chat/completions" },
  auth: { type: "bearer" },
  keyUrl: "https://fireworks.ai/account/api-keys",
  docsUrl: "https://docs.fireworks.ai",
  quirks: { reasoningFields: ["reasoning_content"], thinkTags: true, streamUsageOption: true },
  params: { canonical: OPEN_WEIGHT_PARAMS, groups: [] },
  listModels: (ctx) =>
    listOpenAICompat(ctx, {
      filter: (id, raw) => isChatId(id) && raw.supports_chat !== false,
      map: (raw) => ({ context_length: asNumber(raw.context_length) }),
    }),
  refine(m) {
    if (/deepseek-r1|qwq|qwen3.*thinking|kimi-k2-thinking/i.test(m.id)) return { ...m, caps: { ...m.caps, reasoning: m.caps.reasoning ?? { control: "fixed", canDisable: false, visible: "full" } } };
    return m;
  },
};
