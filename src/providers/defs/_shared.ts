// Helpers shared by provider definitions.
import type { CanonicalParam, ModelInfo, ReasoningCaps } from "../../core/types";
import { makeModel, prettyName } from "../models";
import type { ProviderContext, ProviderDef } from "../types";
import { asArray, asNumber, asRecord, asString } from "../util";

/** Internal extension of ProviderDef: per-model capability refinement applied after catalog enrichment. */
export interface ProviderDefImpl extends ProviderDef {
  /** fix known capability facts (reasoning control style, param restrictions); must return a new object when changing */
  refine?(m: ModelInfo): ModelInfo;
  /** catalog TTL override (ms) */
  catalogTtlMs?: number;
  /** URL probed at startup for local servers (relative to the default base URL) */
  probePath?: string;
}

export const ALL_CANONICAL: CanonicalParam[] = [
  "temperature", "topP", "topK", "minP", "topA", "frequencyPenalty", "presencePenalty", "repetitionPenalty", "seed", "logitBias",
  "maxTokens", "stop", "verbosity", "logprobs", "topLogprobs", "modalities", "imageConfig", "audio", "speech", "videoConfig",
  "rerankTopN", "embeddingDimensions", "reasoning", "responseFormat", "tools",
  "toolChoice", "parallelToolCalls", "serviceTier", "user", "webSearch", "promptCache",
];

/** Core OpenAI-compatible set (most hosted Chat Completions servers). */
export const OPENAI_COMPAT_CORE: CanonicalParam[] = [
  "temperature", "topP", "frequencyPenalty", "presencePenalty", "seed", "maxTokens", "stop", "reasoning", "responseFormat",
  "tools", "toolChoice", "parallelToolCalls", "user",
];

/** Extracts the model array from `{data:[…]}`, `{models:[…]}` or a bare array. */
export function listFrom(json: unknown): Record<string, unknown>[] {
  if (Array.isArray(json)) return json.filter((x): x is Record<string, unknown> => !!asRecord(x));
  const r = asRecord(json);
  if (!r) return [];
  const arr = Array.isArray(r.data) ? r.data : Array.isArray(r.models) ? r.models : [];
  return arr.filter((x): x is Record<string, unknown> => !!asRecord(x));
}

export interface CompatListOptions {
  path?: string;
  /** drop non-chat models */
  filter?: (id: string, raw: Record<string, unknown>) => boolean;
  /** extra fields from the raw entry */
  map?: (raw: Record<string, unknown>, id: string) => Partial<ModelInfo>;
  /** strip a prefix from returned ids ("models/") */
  stripPrefix?: string;
}

/** GET {base}/models of an OpenAI-compatible server → ModelInfo[] (+ the instance's manual models). */
export async function listOpenAICompat(ctx: ProviderContext, opts: CompatListOptions = {}): Promise<ModelInfo[]> {
  const json = await ctx.fetchJson<unknown>(opts.path ?? "/models");
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const raw of listFrom(json)) {
    let id = asString(raw.id) ?? asString(raw.name);
    if (!id) continue;
    if (opts.stripPrefix && id.startsWith(opts.stripPrefix)) id = id.slice(opts.stripPrefix.length);
    if (seen.has(id)) continue;
    if (opts.filter && !opts.filter(id, raw)) continue;
    seen.add(id);
    const extra = opts.map?.(raw, id) ?? {};
    const created = asNumber(raw.created);
    out.push(makeModel(ctx.cfg, ctx.def, id, { name: prettyName(id), created, ...extra }));
  }
  return withManual(ctx, out);
}

/** Adds `cfg.manualModels` that the server did not list. */
export function withManual(ctx: ProviderContext, models: ModelInfo[]): ModelInfo[] {
  const manual = ctx.cfg.manualModels ?? [];
  if (!manual.length) return models;
  const have = new Set(models.map((m) => m.id));
  const extra = manual.map((s) => s.trim()).filter((id) => id && !have.has(id)).map((id) => makeModel(ctx.cfg, ctx.def, id, { name: prettyName(id) }));
  return [...models, ...extra];
}

/** Lists models; when listing fails and manual models exist, returns just those (custom servers without /models). */
export async function listOrManual(ctx: ProviderContext, list: () => Promise<ModelInfo[]>): Promise<ModelInfo[]> {
  try {
    return await list();
  } catch (e) {
    if (ctx.cfg.manualModels?.length) return withManual(ctx, []);
    throw e;
  }
}

/** Non-chat model ids shared by many OpenAI-compatible hosts. */
export const NON_CHAT_RE =
  /(^|[/-])(embed|embedding|embeddings|whisper|tts|transcribe|moderation|rerank|reranker|guard|dall-e|davinci|babbage|text-similarity|clip|stable-diffusion|sdxl|flux|audio-preview-tts|realtime)([-/:.]|$)/i;

export function isChatId(id: string): boolean {
  return !NON_CHAT_RE.test(id);
}

export function withReasoning(m: ModelInfo, reasoning: ReasoningCaps | null, patch: Partial<ModelInfo["caps"]> = {}): ModelInfo {
  return { ...m, caps: { ...m.caps, reasoning, ...patch } };
}

export function removeParams(m: ModelInfo, remove: CanonicalParam[], base: CanonicalParam[]): ModelInfo {
  const params = (m.caps.params ?? base).filter((p) => !remove.includes(p));
  return { ...m, caps: { ...m.caps, params } };
}

/** Merges input modalities into caps (keeps existing ones). */
export function withInputs(m: ModelInfo, inputs: ModelInfo["caps"]["input"]): ModelInfo {
  const set = new Set([...m.caps.input, ...inputs]);
  return { ...m, caps: { ...m.caps, input: [...set] } };
}

export function asList(v: unknown): string[] {
  return asArray(v).filter((x): x is string => typeof x === "string");
}
