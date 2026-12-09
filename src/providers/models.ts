// ModelInfo construction helpers shared by defs and the catalog.
import type { CanonicalParam, Modality, ModelCaps, ModelInfo, ProviderConfig, ReasoningCaps } from "../core/types";
import { isFreePrice, normalisePricing } from "./pricing";
import type { ProviderDef } from "./types";

/** OpenRouter-style `supported_parameters` entry → canonical param. */
export const SUPPORTED_PARAM_MAP: Record<string, CanonicalParam> = {
  temperature: "temperature",
  top_p: "topP",
  top_k: "topK",
  min_p: "minP",
  top_a: "topA",
  frequency_penalty: "frequencyPenalty",
  presence_penalty: "presencePenalty",
  repetition_penalty: "repetitionPenalty",
  seed: "seed",
  logit_bias: "logitBias",
  max_tokens: "maxTokens",
  max_completion_tokens: "maxTokens",
  stop: "stop",
  verbosity: "verbosity",
  logprobs: "logprobs",
  top_logprobs: "topLogprobs",
  reasoning: "reasoning",
  include_reasoning: "reasoning",
  reasoning_effort: "reasoning",
  response_format: "responseFormat",
  structured_outputs: "responseFormat",
  tools: "tools",
  tool_choice: "toolChoice",
  parallel_tool_calls: "parallelToolCalls",
  web_search_options: "webSearch",
};

export const DEFAULT_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];

export function paramsFromSupported(sp: readonly string[]): CanonicalParam[] {
  const out = new Set<CanonicalParam>(["maxTokens"]);
  for (const p of sp) {
    const c = SUPPORTED_PARAM_MAP[p];
    if (c) out.add(c);
  }
  return [...out];
}

export function defaultCaps(): ModelCaps {
  return {
    input: ["text"],
    output: ["text"],
    tools: true,
    toolChoice: true,
    parallelTools: true,
    reasoning: null,
    structured: null,
    webSearch: null,
    promptCaching: null,
    params: null,
    source: "default",
  };
}

const MODALITIES: ReadonlySet<string> = new Set([
  "text", "image", "pdf", "audio", "video", "file",
  "speech", "transcription", "embeddings", "rerank", "decisions",
]);

/** Normalises modality names ("file" from OpenRouter also implies PDFs). */
export function toModalities(list: readonly string[] | undefined | null, fallback: Modality[] = ["text"]): Modality[] {
  if (!list || !list.length) return fallback;
  const out = new Set<Modality>();
  for (const raw of list) {
    const m = raw.toLowerCase();
    if (m === "file") {
      out.add("file");
      out.add("pdf");
    } else if (MODALITIES.has(m)) out.add(m as Modality);
  }
  if (!out.size) return fallback;
  return [...out];
}

export function effortReasoning(efforts: string[] = DEFAULT_EFFORTS, canDisable = true, extra: Partial<ReasoningCaps> = {}): ReasoningCaps {
  return { control: "effort", efforts, canDisable, visible: "full", roundTrip: null, ...extra };
}

/** Caps for an OpenRouter-shaped catalog entry (supported_parameters + architecture). */
export function capsFromOpenRouterEntry(m: Partial<ModelInfo>, source: ModelCaps["source"] = "provider"): ModelCaps {
  const sp = m.supported_parameters ?? [];
  const has = (k: string) => sp.includes(k);
  const input = toModalities(m.architecture?.input_modalities);
  const output = toModalities(m.architecture?.output_modalities);
  const params = sp.length ? paramsFromSupported(sp) : null;
  if (params) {
    const addParam = (p: CanonicalParam) => {
      if (!params.includes(p)) params.push(p);
    };
    if (output.includes("image")) {
      addParam("modalities");
      addParam("imageConfig");
    }
    if (output.includes("audio")) {
      addParam("modalities");
      addParam("audio");
    }
    if (output.includes("speech")) addParam("speech");
    if (output.includes("video")) addParam("videoConfig");
    if (output.includes("rerank")) addParam("rerankTopN");
    if (output.includes("embeddings")) addParam("embeddingDimensions");
  }
  return {
    input,
    output,
    tools: has("tools"),
    toolChoice: has("tool_choice"),
    parallelTools: has("parallel_tool_calls") || has("tools"),
    reasoning: has("reasoning") || has("include_reasoning") ? effortReasoning() : null,
    structured: has("structured_outputs") ? "json_schema" : has("response_format") ? "json_object" : null,
    webSearch: null,
    promptCaching: null,
    contextLength: m.context_length ?? m.top_provider?.context_length ?? undefined,
    maxOutput: m.top_provider?.max_completion_tokens ?? undefined,
    params,
    source,
  };
}

/** Builds a ModelInfo for a provider with default (unknown) caps. */
export function makeModel(cfg: ProviderConfig, def: ProviderDef, id: string, extra: Partial<ModelInfo> = {}): ModelInfo {
  const m: ModelInfo = {
    id,
    name: extra.name ?? id,
    ...extra,
    ref: `${cfg.id}:${id}`,
    providerId: cfg.id,
    caps: extra.caps ?? defaultCaps(),
  };
  if (def.local) {
    m.local = true;
    m.free = true;
  } else if (m.free === undefined) {
    m.free = isFreePrice(id, m.price);
  }
  if (m.caps.contextLength === undefined && m.context_length) m.caps.contextLength = m.context_length;
  if (m.context_length === undefined && m.caps.contextLength) m.context_length = m.caps.contextLength;
  return m;
}

/** OpenRouter /models entry → ModelInfo for a given provider instance. */
export function modelFromOpenRouterEntry(cfg: ProviderConfig, def: ProviderDef, raw: Record<string, unknown>): ModelInfo | null {
  const id = typeof raw.id === "string" ? raw.id : null;
  if (!id) return null;
  const e = raw as Partial<ModelInfo>;
  const price = normalisePricing(e.pricing);
  const m = makeModel(cfg, def, id, {
    name: e.name ?? id,
    description: e.description,
    created: e.created,
    context_length: e.context_length,
    pricing: e.pricing,
    architecture: e.architecture,
    top_provider: e.top_provider,
    supported_parameters: e.supported_parameters,
    canonical_slug: e.canonical_slug,
    hugging_face_id: e.hugging_face_id ?? undefined,
    price,
    caps: capsFromOpenRouterEntry(e),
  });
  m.free = isFreePrice(id, price);
  return m;
}

/** Display name from an id: "gpt-4o-mini" → "gpt-4o-mini", "models/gemini-2.5-pro" → "gemini-2.5-pro". */
export function prettyName(id: string): string {
  const tail = id.replace(/^models\//, "").replace(/^accounts\/[^/]+\/models\//, "");
  return tail;
}
