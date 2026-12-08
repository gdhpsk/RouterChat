import type { CanonicalParam, ModelInfo } from "../../core/types";
import { effortReasoning } from "../models";
import { pricePerMillion } from "../pricing";
import { asNumber } from "../util";
import { asList, listOpenAICompat, type ProviderDefImpl } from "./_shared";
import { toModalities } from "../models";

const XAI_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "frequencyPenalty", "presencePenalty", "seed", "logprobs", "topLogprobs", "maxTokens", "stop",
  "reasoning", "responseFormat", "tools", "toolChoice", "parallelToolCalls", "user", "webSearch",
];

export const xaiDef: ProviderDefImpl = {
  kind: "xai",
  label: "xAI",
  defaultBaseUrl: "https://api.x.ai/v1",
  dialects: ["openai-responses", "openai-chat"],
  paths: { "openai-chat": "/chat/completions", "openai-responses": "/responses" },
  auth: { type: "bearer" },
  keyUrl: "https://console.x.ai",
  docsUrl: "https://docs.x.ai",
  quirks: { reasoningFields: ["reasoning_content"], streamUsageOption: true, imageToolResults: true },
  params: { canonical: XAI_PARAMS, groups: [] },
  async listModels(ctx) {
    try {
      // richer listing (modalities, prices in USD cents per 100M tokens)
      return await listOpenAICompat(ctx, {
        path: "/language-models",
        map: (raw) => {
          const inp = asNumber(raw.prompt_text_token_price);
          const out = asNumber(raw.completion_text_token_price);
          // xAI quotes cents per 100M tokens: 1 unit = $0.0001 per 1M tokens
          const price = inp !== undefined || out !== undefined ? pricePerMillion(inp !== undefined ? inp / 10_000 : undefined, out !== undefined ? out / 10_000 : undefined) : undefined;
          const input = asList(raw.input_modalities);
          const output = asList(raw.output_modalities);
          const m: Partial<ModelInfo> = { price };
          if (input.length || output.length) {
            m.architecture = { input_modalities: input, output_modalities: output };
          }
          return m;
        },
      }).then((list) =>
        list.map((m) =>
          m.architecture
            ? { ...m, caps: { ...m.caps, input: toModalities(m.architecture.input_modalities), output: toModalities(m.architecture.output_modalities) } }
            : m,
        ),
      );
    } catch {
      return listOpenAICompat(ctx);
    }
  },
  refine(m) {
    const id = m.id.toLowerCase();
    let out = { ...m, caps: { ...m.caps, webSearch: m.caps.webSearch ?? ("native" as const) } };
    if (/grok-3-mini/.test(id)) out = { ...out, caps: { ...out.caps, reasoning: effortReasoning(["low", "high"], false, { roundTrip: "encrypted" }) } };
    else if (/grok-[4-9]|grok-code/.test(id) && !/non-reasoning/.test(id))
      out = { ...out, caps: { ...out.caps, reasoning: out.caps.reasoning ?? { control: "fixed", canDisable: false, visible: "summary", roundTrip: "encrypted" } } };
    if (/grok-(4|2-vision|vision)/.test(id)) out = { ...out, caps: { ...out.caps, input: [...new Set([...out.caps.input, "image" as const])] } };
    return out;
  },
};
