import type { Endpoint, ModelInfo } from "../../core/types";
import { modelFromOpenRouterEntry } from "../models";
import type { AccountInfo, ProviderContext } from "../types";
import { asNumber, asRecord, asString } from "../util";
import { ALL_CANONICAL, listFrom, withManual, type ProviderDefImpl } from "./_shared";

export const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

export async function listOpenRouterModels(ctx: ProviderContext): Promise<ModelInfo[]> {
  const json = await ctx.fetchJson<unknown>("/models");
  const out: ModelInfo[] = [];
  for (const raw of listFrom(json)) {
    const m = modelFromOpenRouterEntry(ctx.cfg, ctx.def, raw);
    if (!m) continue;
    // OpenRouter's web plugin works with any model; Anthropic models take cache_control breakpoints
    m.caps.webSearch = "plugin";
    if (m.id.startsWith("anthropic/")) m.caps.promptCaching = "explicit";
    else if (m.id.startsWith("google/gemini")) m.caps.promptCaching = "explicit";
    else if (/^(openai|deepseek|x-ai|moonshotai|z-ai)\//.test(m.id)) m.caps.promptCaching = "auto";
    if (m.caps.reasoning && m.id.startsWith("anthropic/")) m.caps.reasoning = { ...m.caps.reasoning, roundTrip: "signature" };
    out.push(m);
  }
  return withManual(ctx, out);
}

export const openrouterDef: ProviderDefImpl = {
  kind: "openrouter",
  label: "OpenRouter",
  defaultBaseUrl: OPENROUTER_BASE,
  dialects: ["openai-chat"],
  paths: { "openai-chat": "/chat/completions", "openai-responses": "/responses", anthropic: "/messages" },
  auth: { type: "bearer" },
  keyUrl: "https://openrouter.ai/settings/keys",
  docsUrl: "https://openrouter.ai/docs",
  quirks: { reasoningFields: ["reasoning"], returnsCost: true, sse: "lines" },
  params: { canonical: ALL_CANONICAL, groups: ["Provider Routing", "Max Price", "Plugins & Web", "OpenRouter", "Anthropic"] },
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
