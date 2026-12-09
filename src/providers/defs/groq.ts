import type { CanonicalParam } from "../../core/types";
import { effortReasoning } from "../models";
import type { WireRequest } from "../types";
import { asNumber } from "../util";
import { isChatId, listOpenAICompat, type ProviderDefImpl } from "./_shared";

const GROQ_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "frequencyPenalty", "presencePenalty", "seed", "maxTokens", "stop", "speech", "reasoning", "responseFormat",
  "tools", "toolChoice", "parallelToolCalls", "serviceTier", "user",
];

const GPT_OSS = /gpt-oss/i;
/** Models that return reasoning and accept `reasoning_format` (gpt-oss uses include_reasoning instead). */
const FORMAT_MODELS = /qwen3|qwq|deepseek-r1|magistral/i;

export const groqDef: ProviderDefImpl = {
  kind: "groq",
  label: "Groq",
  defaultBaseUrl: "https://api.groq.com/openai/v1",
  dialects: ["openai-chat", "speech", "transcription", "embeddings", "image"],
  paths: {
    "openai-chat": "/chat/completions",
    speech: "/audio/speech",
    transcription: "/audio/transcriptions",
    embeddings: "/embeddings",
    image: "/images/generations",
  },
  auth: { type: "bearer" },
  keyUrl: "https://console.groq.com/keys",
  docsUrl: "https://console.groq.com/docs",
  quirks: { reasoningFields: ["reasoning"], streamUsageOption: true },
  params: { canonical: GROQ_PARAMS, groups: ["Groq"] },
  chooseDialect(model, cfg) {
    const out = model?.caps.output;
    if (out) {
      if (out.includes("transcription")) return "transcription";
      if (out.includes("speech")) return "speech";
      if (out.includes("embeddings")) return "embeddings";
      if (out.includes("image") && !out.includes("text")) return "image";
    }
    return cfg.dialect ?? "openai-chat";
  },
  listModels: (ctx) =>
    listOpenAICompat(ctx, {
      filter: (id, raw) => isChatId(id) && raw.active !== false && !/playai|orpheus|distil-whisper|prompt-guard|safeguard/i.test(id),
      map: (raw) => {
        const ctxLen = asNumber(raw.context_window);
        const maxOut = asNumber(raw.max_completion_tokens);
        return { context_length: ctxLen, top_provider: { context_length: ctxLen ?? null, max_completion_tokens: maxOut ?? null } };
      },
    }).then((list) => list.map((m) => ({ ...m, caps: { ...m.caps, maxOutput: m.top_provider?.max_completion_tokens ?? m.caps.maxOutput } }))),
  refine(m) {
    if (/whisper/i.test(m.id)) return { ...m, caps: { ...m.caps, input: ["audio"], output: ["transcription"] } };
    if (/playai|orpheus|-tts/i.test(m.id)) return { ...m, caps: { ...m.caps, output: ["speech"] } };
    if (GPT_OSS.test(m.id)) return { ...m, caps: { ...m.caps, reasoning: effortReasoning(["low", "medium", "high"], false) } };
    if (/qwen3|qwq/i.test(m.id)) return { ...m, caps: { ...m.caps, reasoning: m.caps.reasoning ?? { control: "toggle", canDisable: true, visible: "full" } } };
    if (/deepseek-r1|magistral/i.test(m.id)) return { ...m, caps: { ...m.caps, reasoning: m.caps.reasoning ?? { control: "fixed", canDisable: false, visible: "full" } } };
    return m;
  },
  finalize(wire: WireRequest): WireRequest {
    // reasoning models: return reasoning in a separate field ("raw" <think> content is rejected with tools / JSON mode)
    if (!wire.body) return wire;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(wire.body) as Record<string, unknown>;
    } catch {
      return wire;
    }
    const model = String(body.model ?? "");
    let changed = false;
    if (FORMAT_MODELS.test(model) && body.reasoning_format === undefined && body.include_reasoning === undefined) {
      body.reasoning_format = "parsed";
      changed = true;
    }
    if (GPT_OSS.test(model) && body.reasoning_format !== undefined) {
      // gpt-oss rejects reasoning_format; map "hidden" to include_reasoning:false
      if (body.reasoning_format === "hidden") body.include_reasoning = false;
      delete body.reasoning_format;
      changed = true;
    }
    if (!changed) return wire;
    return { ...wire, body: JSON.stringify(body), debugBody: { ...(wire.debugBody as Record<string, unknown>), reasoning_format: body.reasoning_format, include_reasoning: body.include_reasoning } };
  },
};
