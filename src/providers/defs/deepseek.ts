import type { CanonicalParam } from "../../core/types";
import { asArray, asNumber, asRecord, asString } from "../util";
import { listOpenAICompat, type ProviderDefImpl } from "./_shared";

const DEEPSEEK_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "frequencyPenalty", "presencePenalty", "maxTokens", "stop", "logprobs", "topLogprobs", "reasoning",
  "responseFormat", "tools", "toolChoice",
];

export const deepseekDef: ProviderDefImpl = {
  kind: "deepseek",
  label: "DeepSeek",
  defaultBaseUrl: "https://api.deepseek.com",
  dialects: ["openai-chat", "anthropic"],
  paths: { "openai-chat": "/chat/completions", anthropic: "/anthropic/v1/messages" },
  auth: { type: "bearer" },
  keyUrl: "https://platform.deepseek.com/api_keys",
  docsUrl: "https://api-docs.deepseek.com",
  quirks: { reasoningFields: ["reasoning_content"], echoReasoningContent: true, streamUsageOption: true },
  params: { canonical: DEEPSEEK_PARAMS, groups: [] },
  listModels: (ctx) => listOpenAICompat(ctx),
  refine(m) {
    const id = m.id.toLowerCase();
    const base = { ...m, caps: { ...m.caps, structured: "json_object" as const, promptCaching: "auto" as const } };
    if (id.includes("reasoner")) return { ...base, caps: { ...base.caps, reasoning: { control: "fixed", canDisable: false, visible: "full", roundTrip: "reasoning_content" } } };
    if (id.includes("deepseek-chat") || id.includes("deepseek-v")) {
      return { ...base, caps: { ...base.caps, reasoning: { control: "effort", efforts: ["low", "high", "max"], canDisable: true, visible: "full", roundTrip: "reasoning_content" } } };
    }
    return base;
  },
  async account(ctx) {
    const j = await ctx.fetchJson<Record<string, unknown>>("/user/balance");
    const infos = asArray(j?.balance_infos).map((x) => asRecord(x)).filter((x): x is Record<string, unknown> => !!x);
    const usd = infos.find((i) => asString(i.currency) === "USD");
    const first = usd ?? infos[0];
    const total = first ? asNumber(first.total_balance) : undefined;
    return {
      label: first ? `${asString(first.currency) ?? ""} ${asString(first.total_balance) ?? ""}`.trim() : undefined,
      balanceUsd: usd ? total ?? null : null,
      raw: j,
    };
  },
};
