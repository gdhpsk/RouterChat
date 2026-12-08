import type { CanonicalParam, ModelInfo, ReasoningCaps } from "../../core/types";
import { makeModel } from "../models";
import type { ProviderContext } from "../types";
import { asNumber, asRecord, asString } from "../util";
import { listFrom, listOrManual, withManual, type ProviderDefImpl } from "./_shared";

export const ANTHROPIC_PARAMS: CanonicalParam[] = [
  "temperature", "topP", "topK", "maxTokens", "stop", "reasoning", "responseFormat", "tools", "toolChoice", "parallelToolCalls",
  "serviceTier", "user", "webSearch", "promptCache",
];

/**
 * Thinking control per Claude generation (override table; source of truth: Anthropic's model table).
 * Claude 3.7 and the Claude 4 / 4.1 / 4.5 families take `budget_tokens`; unknown newer ids default to adaptive.
 */
export function claudeReasoning(id: string): ReasoningCaps | null {
  const s = id.toLowerCase();
  if (!s.includes("claude")) return null;
  const budget: ReasoningCaps = { control: "budget", budget: { min: 1024, max: 64000 }, canDisable: true, visible: "full", roundTrip: "signature" };
  const adaptive: ReasoningCaps = { control: "adaptive", efforts: ["low", "medium", "high", "max"], canDisable: true, visible: "summary", roundTrip: "signature" };
  if (/claude-3[-.]7/.test(s)) return budget;
  if (/claude-(instant|2)|claude-3[-.]/.test(s)) return null;
  const m = /claude-(?:opus|sonnet|haiku)-(\d+)(?:[-.](\d+))?/.exec(s);
  if (!m) return adaptive;
  const major = Number(m[1]);
  // "claude-sonnet-4-20250514": the second number is a date, not a minor version
  const minor = m[2] && m[2].length < 6 ? Number(m[2]) : 0;
  if (major < 4) return null;
  if (major === 4 && minor <= 5) return budget;
  return adaptive;
}

export function refineClaude(m: ModelInfo): ModelInfo {
  if (!/claude/i.test(m.id)) return m;
  const reasoning = m.caps.reasoning && m.caps.source !== "default" ? { ...claudeReasoning(m.id), ...m.caps.reasoning, roundTrip: "signature" as const } : claudeReasoning(m.id);
  const legacy3 = /claude-3-(?!7)|claude-3\.(?!7)/i.test(m.id);
  return {
    ...m,
    caps: {
      ...m.caps,
      input: [...new Set([...m.caps.input, "text", "image", "pdf"] as const)],
      tools: true,
      toolChoice: true,
      parallelTools: true,
      reasoning: reasoning ?? null,
      structured: legacy3 ? m.caps.structured : "json_schema",
      webSearch: legacy3 && !/3-5|3\.5/.test(m.id) ? m.caps.webSearch : "native",
      promptCaching: "explicit",
      params: m.caps.params ? [...new Set([...m.caps.params, "promptCache", "webSearch", "topK"] as const)].filter((p) => ANTHROPIC_PARAMS.includes(p)) : null,
    },
  };
}

/** GET /v1/models with has_more/last_id pagination (Anthropic and Anthropic-compatible servers). */
export async function listAnthropicModels(ctx: ProviderContext): Promise<ModelInfo[]> {
  const out: ModelInfo[] = [];
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    const q = `/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`;
    const json = await ctx.fetchJson<Record<string, unknown>>(q);
    for (const raw of listFrom(json)) {
      const id = asString(raw.id);
      if (!id) continue;
      const created = asString(raw.created_at);
      const maxIn = asNumber(raw.max_input_tokens);
      const maxOut = asNumber(raw.max_tokens);
      const caps = asRecord(raw.capabilities);
      const m = makeModel(ctx.cfg, ctx.def, id, {
        name: asString(raw.display_name) ?? id,
        created: created ? Math.floor(Date.parse(created) / 1000) || undefined : undefined,
        context_length: maxIn,
      });
      if (maxIn) m.caps.contextLength = maxIn;
      if (maxOut) m.caps.maxOutput = maxOut;
      if (caps) {
        // newer API versions describe capabilities; use them when present
        if (caps.thinking === false) m.caps.reasoning = null;
        if (caps.vision === true || caps.image_input === true) m.caps.input = ["text", "image", "pdf"];
      }
      out.push(m);
    }
    const r = asRecord(json);
    if (!r || r.has_more !== true) break;
    after = asString(r.last_id);
    if (!after) break;
  }
  return withManual(ctx, out);
}

export const anthropicDef: ProviderDefImpl = {
  kind: "anthropic",
  label: "Anthropic",
  defaultBaseUrl: "https://api.anthropic.com/v1",
  dialects: ["anthropic"],
  paths: { anthropic: "/messages" },
  auth: { type: "header", name: "x-api-key" },
  staticHeaders: { "anthropic-version": "2023-06-01" },
  keyUrl: "https://console.anthropic.com/settings/keys",
  docsUrl: "https://docs.claude.com",
  quirks: { imageToolResults: true },
  params: { canonical: ANTHROPIC_PARAMS, groups: ["Anthropic"] },
  listModels: listAnthropicModels,
  refine: refineClaude,
};

export const customAnthropicDef: ProviderDefImpl = {
  kind: "anthropic-compatible",
  label: "Anthropic-compatible",
  defaultBaseUrl: "",
  dialects: ["anthropic"],
  paths: { anthropic: "/messages" },
  auth: { type: "header", name: "x-api-key" },
  keyOptional: true,
  staticHeaders: { "anthropic-version": "2023-06-01" },
  quirks: { imageToolResults: true },
  params: { canonical: ANTHROPIC_PARAMS, groups: ["Anthropic"] },
  listModels: (ctx) => listOrManual(ctx, () => listAnthropicModels(ctx)),
  refine: refineClaude,
};
