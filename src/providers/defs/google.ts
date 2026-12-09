import type { CanonicalParam, ModelInfo } from "../../core/types";
import { effortReasoning } from "../models";
import { listOpenAICompat, withInputs, type ProviderDefImpl } from "./_shared";

const GOOGLE_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "topK", "frequencyPenalty", "presencePenalty", "seed", "maxTokens", "stop", "logprobs", "topLogprobs",
  "modalities", "imageConfig", "audio", "reasoning", "responseFormat", "tools", "toolChoice", "webSearch", "promptCache",
];

export function refineGemini(m: ModelInfo): ModelInfo {
  const id = m.id.toLowerCase();
  if (!id.includes("gemini") && !id.includes("gemma")) return m;
  let out = withInputs(m, id.includes("gemma") ? ["image"] : ["image", "pdf", "audio", "video"]);
  if (/gemini-(2\.5|[3-9])/.test(id) && !/image|tts|embedding/.test(id)) {
    // Gemini 3+ and 2.5 Pro can't turn thinking off; 2.5 Flash / Flash-Lite can
    const canDisable = /2\.5-flash/.test(id);
    const efforts = /gemini-[3-9]/.test(id) ? ["low", "high"] : ["low", "medium", "high"];
    out = { ...out, caps: { ...out.caps, reasoning: out.caps.reasoning ?? effortReasoning(canDisable ? ["none", ...efforts] : efforts, canDisable, { visible: "summary", roundTrip: "signature" }) } };
  }
  if (id.includes("gemini")) out = { ...out, caps: { ...out.caps, webSearch: out.caps.webSearch ?? "native", structured: out.caps.structured ?? "json_schema" } };
  if (/image/.test(id)) out = { ...out, caps: { ...out.caps, output: [...new Set([...out.caps.output, "image" as const])] } };
  if (/audio|tts/.test(id)) out = { ...out, caps: { ...out.caps, output: [...new Set([...out.caps.output, "audio" as const])] } };
  return out;
}

export const googleDef: ProviderDefImpl = {
  kind: "google",
  label: "Google Gemini",
  defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
  dialects: ["openai-chat", "gemini"],
  // OpenAI-compatibility endpoint lives under /openai; the native dialect builds /models/{id}:streamGenerateContent itself
  paths: { "openai-chat": "/openai/chat/completions", gemini: "/models" },
  auth: { type: "bearer" },
  keyUrl: "https://aistudio.google.com/apikey",
  docsUrl: "https://ai.google.dev/gemini-api/docs",
  quirks: { streamUsageOption: true, reasoningFields: ["reasoning", "reasoning_content"], thinkTags: true },
  params: { canonical: GOOGLE_PARAMS, groups: ["Google"] },
  listModels: (ctx) =>
    listOpenAICompat(ctx, {
      path: "/openai/models",
      stripPrefix: "models/",
      filter: (id) => /gemini|gemma|learnlm/i.test(id) && !/embedding|aqa|imagen|veo|tts|native-audio|live/i.test(id),
    }),
  refine: refineGemini,
};
