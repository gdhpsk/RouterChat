import type { CanonicalParam, ModelInfo, Modality } from "../../core/types";
import { effortReasoning, makeModel } from "../models";
import type { ProviderContext } from "../types";
import { asArray, asNumber, asRecord, asString } from "../util";
import { listFrom, withManual, type ProviderDefImpl } from "./_shared";

export const LOCAL_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "topK", "minP", "repetitionPenalty", "frequencyPenalty", "presencePenalty", "seed", "maxTokens", "stop",
  "reasoning", "responseFormat", "tools", "toolChoice", "parallelToolCalls",
];

interface ShowInfo {
  capabilities: string[];
  contextLength?: number;
}

/** /api/show results per base URL + model digest (they never change for a digest). */
const showCache = new Map<string, ShowInfo>();

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function showModel(ctx: ProviderContext, name: string, digest: string): Promise<ShowInfo | null> {
  const key = `${ctx.baseUrl}|${name}|${digest}`;
  const hit = showCache.get(key);
  if (hit) return hit;
  try {
    const j = await ctx.fetchJson<Record<string, unknown>>("/api/show", { method: "POST", body: { model: name }, timeoutMs: 5000 });
    const info = asRecord(j?.model_info) ?? {};
    let contextLength: number | undefined;
    for (const [k, v] of Object.entries(info)) if (k.endsWith(".context_length")) contextLength = asNumber(v);
    const res: ShowInfo = { capabilities: asArray(j?.capabilities).filter((x): x is string => typeof x === "string"), contextLength };
    showCache.set(key, res);
    return res;
  } catch {
    return null;
  }
}

export async function listOllamaModels(ctx: ProviderContext): Promise<ModelInfo[]> {
  const tags = await ctx.fetchJson<unknown>("/api/tags", { timeoutMs: 5000 });
  const raws = listFrom(tags);
  let loaded = new Set<string>();
  try {
    const ps = await ctx.fetchJson<unknown>("/api/ps", { timeoutMs: 3000 });
    loaded = new Set(listFrom(ps).map((r) => asString(r.name) ?? asString(r.model) ?? "").filter(Boolean));
  } catch {
    /* older servers */
  }
  const models = await mapLimit(raws.slice(0, 200), 4, async (raw) => {
    const name = asString(raw.name) ?? asString(raw.model);
    if (!name) return null;
    const details = asRecord(raw.details) ?? {};
    const show = await showModel(ctx, name, asString(raw.digest) ?? "");
    const capsList = show?.capabilities ?? [];
    if (capsList.length && !capsList.includes("completion")) return null; // embedding-only models
    const input: Modality[] = capsList.includes("vision") ? ["text", "image"] : ["text"];
    const params = [asString(details.parameter_size), asString(details.quantization_level)].filter(Boolean).join(" · ");
    const m = makeModel(ctx.cfg, ctx.def, name, {
      name,
      description: params ? `${asString(details.family) ?? ""} ${params}`.trim() : undefined,
      context_length: show?.contextLength,
      loaded: loaded.has(name),
    });
    if (show) {
      m.caps = {
        ...m.caps,
        input,
        tools: capsList.includes("tools"),
        toolChoice: capsList.includes("tools"),
        parallelTools: capsList.includes("tools"),
        reasoning: capsList.includes("thinking")
          ? /gpt-oss/i.test(name)
            ? effortReasoning(["low", "medium", "high"], false)
            : { control: "toggle", canDisable: true, visible: "full" }
          : null,
        contextLength: show.contextLength,
        source: "provider",
      };
    }
    return m;
  });
  return withManual(ctx, models.filter((m): m is ModelInfo => !!m));
}

export const ollamaDef: ProviderDefImpl = {
  kind: "ollama",
  label: "Ollama",
  defaultBaseUrl: "http://127.0.0.1:11434",
  dialects: ["openai-chat", "anthropic"],
  paths: { "openai-chat": "/v1/chat/completions", anthropic: "/v1/messages" },
  auth: { type: "bearer" },
  keyOptional: true,
  local: true,
  docsUrl: "https://docs.ollama.com",
  quirks: { reasoningFields: ["reasoning", "reasoning_content"], thinkTags: true, streamUsageOption: true },
  params: { canonical: LOCAL_PARAMS, groups: ["Local"] },
  listModels: listOllamaModels,
  catalogTtlMs: 20_000,
  probePath: "/api/version",
};
