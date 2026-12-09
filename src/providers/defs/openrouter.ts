import type { CanonicalParam, Dialect, Endpoint, Modality, ModelInfo, ProviderConfig } from "../../core/types";
import { modelFromOpenRouterEntry } from "../models";
import type { AccountInfo, ProviderContext } from "../types";
import { asNumber, asRecord, asString } from "../util";
import { ALL_CANONICAL, listFrom, withManual, type ProviderDefImpl } from "./_shared";

export const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

interface SubCatalogSpec {
  path: string;
  output: Modality;
  input?: Modality[];
  param?: CanonicalParam;
}

const SUB_CATALOGS: readonly SubCatalogSpec[] = [
  { path: "/embeddings/models", output: "embeddings", param: "embeddingDimensions" },
  { path: "/rerank/models", output: "rerank", param: "rerankTopN" },
  { path: "/audio/speech/models", output: "speech", param: "speech" },
  { path: "/audio/transcriptions/models", output: "transcription", input: ["audio"] },
  { path: "/videos/models", output: "video", param: "videoConfig" },
  { path: "/images/models", output: "image", param: "imageConfig" },
];

function decorateOpenRouterModel(m: ModelInfo): ModelInfo {
  // OpenRouter's web plugin works with any chat model; Anthropic & Gemini models take cache_control breakpoints
  m.caps.webSearch = "plugin";
  if (m.id.startsWith("anthropic/")) m.caps.promptCaching = "explicit";
  else if (m.id.startsWith("google/gemini")) m.caps.promptCaching = "explicit";
  else if (/^(openai|deepseek|x-ai|moonshotai|z-ai)\//.test(m.id)) m.caps.promptCaching = "auto";
  if (m.caps.reasoning && m.id.startsWith("anthropic/")) m.caps.reasoning = { ...m.caps.reasoning, roundTrip: "signature" };
  return m;
}

export async function listOpenRouterModels(ctx: ProviderContext): Promise<ModelInfo[]> {
  let rawEntries: Record<string, unknown>[] = [];
  try {
    const json = await ctx.fetchJson<unknown>("/models?output_modalities=all");
    rawEntries = listFrom(json);
  } catch {
    rawEntries = [];
  }
  if (!rawEntries.length) {
    const json = await ctx.fetchJson<unknown>("/models");
    rawEntries = listFrom(json);
  }

  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  const presentOutputs = new Set<Modality>();

  for (const raw of rawEntries) {
    const m = modelFromOpenRouterEntry(ctx.cfg, ctx.def, raw);
    if (!m || seen.has(m.id)) continue;
    seen.add(m.id);
    decorateOpenRouterModel(m);
    for (const mod of m.caps.output) presentOutputs.add(mod);
    out.push(m);
  }

  // Opportunistically fetch dedicated sub-catalogs for modalities not already returned by /models?output_modalities=all.
  const missing = SUB_CATALOGS.filter((s) => !presentOutputs.has(s.output));
  if (missing.length) {
    const settled = await Promise.allSettled(
      missing.map(async (sub) => {
        const json = await ctx.fetchJson<unknown>(sub.path, { timeoutMs: 10_000 });
        return { sub, entries: listFrom(json) };
      }),
    );
    for (const r of settled) {
      if (r.status !== "fulfilled") continue;
      const { sub, entries } = r.value;
      for (const raw of entries) {
        const m = modelFromOpenRouterEntry(ctx.cfg, ctx.def, raw);
        if (!m || seen.has(m.id)) continue;
        seen.add(m.id);
        m.caps.output = [sub.output];
        if (sub.input) m.caps.input = [...sub.input];
        if (m.caps.params && sub.param && !m.caps.params.includes(sub.param)) m.caps.params.push(sub.param);
        decorateOpenRouterModel(m);
        out.push(m);
      }
    }
  }

  return withManual(ctx, out);
}

export function chooseOpenRouterDialect(model: ModelInfo | undefined, cfg: ProviderConfig): Dialect {
  const out = model?.caps.output;
  if (out) {
    if (out.includes("decisions")) return "decisions";
    if (out.includes("rerank")) return "rerank";
    if (out.includes("embeddings")) return "embeddings";
    if (out.includes("transcription")) return "transcription";
    if (out.includes("speech")) return "speech";
    if (out.includes("video") && !out.includes("text")) return "video";
    if (out.includes("image") && !out.includes("text")) return "image";
  }
  return cfg.dialect ?? "openai-chat";
}

export const openrouterDef: ProviderDefImpl = {
  kind: "openrouter",
  label: "OpenRouter",
  defaultBaseUrl: OPENROUTER_BASE,
  dialects: ["openai-chat", "decisions", "speech", "transcription", "embeddings", "rerank", "video", "image"],
  paths: {
    "openai-chat": "/chat/completions",
    "openai-responses": "/responses",
    anthropic: "/messages",
    decisions: "/../alpha/decisions",
    speech: "/audio/speech",
    transcription: "/audio/transcriptions",
    embeddings: "/embeddings",
    rerank: "/rerank",
    video: "/videos",
    image: "/images",
  },
  auth: { type: "bearer" },
  keyUrl: "https://openrouter.ai/settings/keys",
  docsUrl: "https://openrouter.ai/docs",
  quirks: { reasoningFields: ["reasoning"], returnsCost: true, sse: "lines" },
  params: { canonical: ALL_CANONICAL, groups: ["Provider Routing", "Max Price", "Plugins & Web", "OpenRouter", "Anthropic"] },
  chooseDialect: chooseOpenRouterDialect,
  listModels: listOpenRouterModels,
  async account(ctx): Promise<AccountInfo | null> {
    const keyJson = await ctx.fetchJson<{ data?: Record<string, unknown> }>("/key");
    const key = asRecord(keyJson?.data) ?? {};
    let credits: Record<string, unknown> | null = null;
    try {
      const c = await ctx.fetchJson<{ data?: Record<string, unknown> }>("/credits", { timeoutMs: 10_000 });
      credits = asRecord(c?.data) ?? null;
    } catch {
      credits = null; // needs a provisioning-capable key on some accounts
    }
    const total = asNumber(credits?.total_credits);
    const used = asNumber(credits?.total_usage);
    const limit = key.limit === null ? null : asNumber(key.limit) ?? null;
    const remaining = key.limit_remaining === null ? null : asNumber(key.limit_remaining) ?? null;
    return {
      label: asString(key.label),
      balanceUsd: total !== undefined && used !== undefined ? Math.round((total - used) * 1e6) / 1e6 : remaining,
      usageUsd: asNumber(key.usage) ?? used ?? null,
      limitUsd: limit,
      freeTier: key.is_free_tier === true,
      raw: { key, credits },
    };
  },
  async endpoints(ctx, modelId): Promise<Endpoint[]> {
    const tryId = async (id: string) => {
      const path = id.split("/").map(encodeURIComponent).join("/");
      const j = await ctx.fetchJson<{ data?: { endpoints?: Endpoint[] } }>(`/models/${path}/endpoints`);
      return j?.data?.endpoints ?? [];
    };
    try {
      return await tryId(modelId);
    } catch (e) {
      // ":variant" ids (":free", ":nitro") may have no own listing
      if (modelId.includes(":")) return tryId(modelId.split(":")[0]);
      throw e;
    }
  },
};
