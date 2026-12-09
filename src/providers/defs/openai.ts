import type { CanonicalParam, ModelInfo } from "../../core/types";
import { effortReasoning } from "../models";
import { isChatId, listOpenAICompat, removeParams, withInputs, withReasoning, type ProviderDefImpl } from "./_shared";

const OPENAI_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "frequencyPenalty", "presencePenalty", "seed", "logitBias", "maxTokens", "stop", "verbosity",
  "logprobs", "topLogprobs", "modalities", "imageConfig", "audio", "speech", "embeddingDimensions", "reasoning",
  "responseFormat", "tools", "toolChoice", "parallelToolCalls", "serviceTier", "user", "webSearch", "promptCache",
];

/** OpenAI ids that are not usable for chat (image, audio-only, legacy completions, realtime, search tools). */
const NON_CHAT = /^(gpt-image|dall-e|tts|whisper|text-|omni-moderation|computer-use|codex-mini-latest$|babbage|davinci|sora)|realtime|transcribe|-tts|embedding/i;

/** Reasoning (o-series, gpt-5 family) models reject sampling params. */
export function openaiReasoningFor(id: string): ModelInfo["caps"]["reasoning"] {
  const s = id.toLowerCase();
  if (/^gpt-5(\.\d+)?-chat/.test(s)) return null;
  if (/^gpt-5\.\d/.test(s)) return effortReasoning(["none", "low", "medium", "high"], true, { visible: "summary", roundTrip: "encrypted" });
  if (/^gpt-5/.test(s)) return effortReasoning(["minimal", "low", "medium", "high"], false, { visible: "summary", roundTrip: "encrypted" });
  if (/^o\d/.test(s)) return effortReasoning(["low", "medium", "high"], false, { visible: "summary", roundTrip: "encrypted" });
  return null;
}

export const openaiDef: ProviderDefImpl = {
  kind: "openai",
  label: "OpenAI",
  defaultBaseUrl: "https://api.openai.com/v1",
  dialects: ["openai-responses", "openai-chat", "speech", "transcription", "embeddings", "image"],
  paths: {
    "openai-chat": "/chat/completions",
    "openai-responses": "/responses",
    speech: "/audio/speech",
    transcription: "/audio/transcriptions",
    embeddings: "/embeddings",
    image: "/images/generations",
  },
  auth: { type: "bearer" },
  keyUrl: "https://platform.openai.com/api-keys",
  docsUrl: "https://platform.openai.com/docs",
  quirks: { maxTokensField: "max_completion_tokens", streamUsageOption: true, reasoningFields: [], imageToolResults: true },
  params: { canonical: OPENAI_PARAMS, groups: [] },
  chooseDialect(model, cfg) {
    const out = model?.caps.output;
    if (out) {
      if (out.includes("embeddings")) return "embeddings";
      if (out.includes("transcription")) return "transcription";
      if (out.includes("speech")) return "speech";
      if (out.includes("image") && !out.includes("text")) return "image";
      if (out.includes("audio")) return "openai-chat";
    }
    return cfg.dialect ?? "openai-responses";
  },
  listModels: (ctx) => listOpenAICompat(ctx, { filter: (id) => isChatId(id) && !NON_CHAT.test(id) }),
  refine(m) {
    let out = m;
    const reasoning = openaiReasoningFor(m.id);
    if (reasoning) {
      out = withReasoning(out, reasoning);
      out = removeParams(out, ["temperature", "topP", "frequencyPenalty", "presencePenalty", "logprobs", "topLogprobs", "logitBias", "stop"], OPENAI_PARAMS);
    }
    if (/^(gpt-4o|gpt-4\.1|gpt-5|o[134]|chatgpt-4o)/i.test(m.id)) out = withInputs(out, ["image"]);
    if (/^(gpt-4\.1|gpt-5|o[34])/i.test(m.id)) out = withInputs(out, ["pdf"]);
    if (/^(gpt-4o-audio|gpt-audio)/i.test(m.id) && !/-tts|realtime/i.test(m.id)) {
      out = withInputs(out, ["audio"]);
      out = { ...out, caps: { ...out.caps, output: [...new Set([...out.caps.output, "audio" as const])] } };
    }
    if (/^(tts-|gpt-4o-mini-tts)|-tts$/i.test(m.id)) out = { ...out, caps: { ...out.caps, output: ["speech"] } };
    else if (/^whisper-|transcribe/i.test(m.id)) out = { ...out, caps: { ...out.caps, input: ["audio"], output: ["transcription"] } };
    else if (/embedding/i.test(m.id)) out = { ...out, caps: { ...out.caps, output: ["embeddings"] } };
    else if (/^(gpt-image|dall-e)/i.test(m.id)) out = { ...out, caps: { ...out.caps, output: ["image"] } };
    if (!/^gpt-5/i.test(m.id)) out = removeParams(out, ["verbosity"], out.caps.params ?? OPENAI_PARAMS);
    if (out.caps.webSearch === null && /^(gpt-4o|gpt-4\.1|gpt-5|o3|o4)/i.test(m.id)) out = { ...out, caps: { ...out.caps, webSearch: "native" } };
    if (out.caps.promptCaching === null) out = { ...out, caps: { ...out.caps, promptCaching: "auto" } };
    if (out.caps.structured === null && /^(gpt-4o|gpt-4\.1|gpt-5|o[134])/i.test(m.id)) out = { ...out, caps: { ...out.caps, structured: "json_schema" } };
    return out;
  },
};
