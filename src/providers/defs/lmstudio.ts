import type { ModelInfo, Modality } from "../../core/types";
import { makeModel } from "../models";
import type { ProviderContext } from "../types";
import { asNumber, asString } from "../util";
import { isChatId, listFrom, listOpenAICompat, withManual, type ProviderDefImpl } from "./_shared";
import { LOCAL_PARAMS } from "./ollama";

async function listLmStudioModels(ctx: ProviderContext): Promise<ModelInfo[]> {
  try {
    // native REST API: type (llm / vlm / embeddings), loaded state, context length
    const j = await ctx.fetchJson<unknown>("/api/v0/models", { timeoutMs: 5000 });
    const out: ModelInfo[] = [];
    for (const raw of listFrom(j)) {
      const id = asString(raw.id);
      const type = asString(raw.type) ?? "llm";
      if (!id || type === "embeddings" || type === "embedding") continue;
      const input: Modality[] = type === "vlm" ? ["text", "image"] : ["text"];
      const ctxLen = asNumber(raw.max_context_length) ?? asNumber(raw.loaded_context_length);
      const desc = [asString(raw.arch), asString(raw.quantization)].filter(Boolean).join(" · ");
      const m = makeModel(ctx.cfg, ctx.def, id, { name: id, description: desc || undefined, context_length: ctxLen, loaded: asString(raw.state) === "loaded" });
      const caps = Array.isArray(raw.capabilities) ? (raw.capabilities as unknown[]).filter((c): c is string => typeof c === "string") : null;
      m.caps = { ...m.caps, input, contextLength: ctxLen, tools: caps ? caps.includes("tool_use") : true, source: "provider" };
      m.caps.toolChoice = m.caps.tools;
      m.caps.parallelTools = m.caps.tools;
      out.push(m);
    }
    return withManual(ctx, out);
  } catch {
    return listOpenAICompat(ctx, { path: "/v1/models", filter: (id) => isChatId(id) });
  }
}

export const lmstudioDef: ProviderDefImpl = {
  kind: "lmstudio",
  label: "LM Studio",
  defaultBaseUrl: "http://127.0.0.1:1234",
  dialects: ["openai-chat", "openai-responses", "anthropic"],
  paths: { "openai-chat": "/v1/chat/completions", "openai-responses": "/v1/responses", anthropic: "/v1/messages" },
  auth: { type: "bearer" },
  keyOptional: true,
  local: true,
  docsUrl: "https://lmstudio.ai/docs",
  quirks: { reasoningFields: ["reasoning_content", "reasoning"], thinkTags: true, streamUsageOption: true },
  params: { canonical: LOCAL_PARAMS, groups: [] },
  listModels: listLmStudioModels,
  catalogTtlMs: 20_000,
  probePath: "/v1/models",
};
