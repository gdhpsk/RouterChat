// Curated onboarding models (SPEC §3.5 item 7). Resolved from the merged catalog by preference lists, with
// capability-based fallbacks. Lists live here so they are easy to update.
import type { ModelInfo, ModelRef } from "../core/types";
import { catalogStore } from "./catalog";
import { getProviderConfig } from "./lookup";
import { settings } from "./runtime";

export interface CuratedModel {
  id: "fast" | "smartest" | "coding" | "vision" | "free" | "local";
  title: string;
  ref: ModelRef | null;
}

/** OpenRouter-style slugs ("vendor/model"), most preferred first. */
export const CURATED_PREFERENCES = {
  smartest: ["anthropic/claude-opus-4.5", "openai/gpt-5", "google/gemini-2.5-pro"],
  coding: ["anthropic/claude-sonnet-4.5", "openai/gpt-5-codex", "openai/gpt-5", "x-ai/grok-code-fast-1", "qwen/qwen3-coder"],
  fast: ["google/gemini-2.5-flash", "openai/gpt-5-mini", "openai/gpt-4o-mini", "anthropic/claude-haiku-4.5"],
  vision: ["google/gemini-2.5-flash", "openai/gpt-4o-mini", "anthropic/claude-haiku-4.5", "openai/gpt-4.1-mini"],
  free: ["openai/gpt-oss-120b:free", "deepseek/deepseek-chat-v3.1:free", "meta-llama/llama-3.3-70b-instruct:free"],
} as const;

const TITLES: Record<CuratedModel["id"], string> = {
  fast: "Fast & cheap",
  smartest: "Smartest",
  coding: "Best for coding/agents",
  vision: "Vision",
  free: "Free",
  local: "Local",
};

function kindOf(m: ModelInfo): string {
  return getProviderConfig(m.providerId)?.kind ?? "";
}

function totalPrice(m: ModelInfo): number {
  return (m.price?.input ?? Infinity) + (m.price?.output ?? Infinity);
}

/** Candidates for a slug across providers: the OpenRouter entry itself and direct models matched to it. */
function candidates(models: readonly ModelInfo[], slug: string): ModelInfo[] {
  return models.filter((m) => m.family === slug || m.orMatch === slug || (kindOf(m) === "openrouter" && m.id === slug));
}

/** Picks one route: direct provider first when settings.preferDirect, else OpenRouter; then the remembered family route. */
function pickRoute(cands: ModelInfo[]): ModelInfo | undefined {
  if (!cands.length) return undefined;
  const s = settings();
  const fam = cands[0].family;
  const remembered = fam ? s.familyRoutes?.[fam] : undefined;
  const hit = remembered ? cands.find((m) => m.ref === remembered) : undefined;
  if (hit) return hit;
  const direct = cands.filter((m) => kindOf(m) !== "openrouter");
  const via = cands.filter((m) => kindOf(m) === "openrouter");
  return (s.preferDirect !== false ? direct[0] ?? via[0] : via[0] ?? direct[0]) ?? cands[0];
}

function byPreference(models: readonly ModelInfo[], prefs: readonly string[]): ModelInfo | undefined {
  for (const slug of prefs) {
    const m = pickRoute(candidates(models, slug));
    if (m) return m;
  }
  return undefined;
}

const hasTools = (m: ModelInfo) => m.caps.tools;
const reasons = (m: ModelInfo) => !!m.caps.reasoning;
const ctx = (m: ModelInfo) => m.caps.contextLength ?? m.context_length ?? 0;
const paid = (m: ModelInfo) => !m.free && !m.local && Number.isFinite(totalPrice(m)) && totalPrice(m) > 0;

/** Resolves the six curated cards from a model list (exported for tests). */
export function resolveCurated(models: readonly ModelInfo[]): CuratedModel[] {
  const cloud = models.filter((m) => !m.local);
  const out: CuratedModel[] = [];
  const push = (id: CuratedModel["id"], m: ModelInfo | undefined) => out.push({ id, title: TITLES[id], ref: m?.ref ?? null });

  const smartest =
    byPreference(cloud, CURATED_PREFERENCES.smartest) ??
    [...cloud.filter((m) => hasTools(m) && reasons(m) && paid(m))].sort((a, b) => totalPrice(b) - totalPrice(a))[0];

  const fast =
    [...cloud.filter((m) => hasTools(m) && paid(m) && ctx(m) >= 128_000)].sort((a, b) => totalPrice(a) - totalPrice(b))[0] ??
    byPreference(cloud, CURATED_PREFERENCES.fast);

  const coding =
    byPreference(cloud, CURATED_PREFERENCES.coding) ??
    [...cloud.filter((m) => hasTools(m) && reasons(m) && paid(m) && m.ref !== smartest?.ref)].sort((a, b) => totalPrice(b) - totalPrice(a))[0];

  const vision =
    byPreference(cloud.filter((m) => m.caps.input.includes("image")), CURATED_PREFERENCES.vision) ??
    [...cloud.filter((m) => m.caps.input.includes("image") && paid(m))].sort((a, b) => totalPrice(a) - totalPrice(b))[0];

  const freeList = cloud.filter((m) => m.free === true);
  const free =
    byPreference(freeList, CURATED_PREFERENCES.free) ??
    [...freeList].sort((a, b) => Number(hasTools(b)) - Number(hasTools(a)) || ctx(b) - ctx(a))[0];

  const localList = models.filter((m) => m.local);
  const local = [...localList].sort((a, b) => Number(!!b.loaded) - Number(!!a.loaded) || Number(hasTools(b)) - Number(hasTools(a)))[0];

  // capability fallbacks pick a model; the family's preferred route (direct vs OpenRouter) decides the ref
  const routed = (m: ModelInfo | undefined, pool: readonly ModelInfo[]) => (m?.family ? pickRoute(candidates(pool, m.family)) ?? m : m);
  push("fast", routed(fast, cloud));
  push("smartest", routed(smartest, cloud));
  push("coding", routed(coding, cloud));
  push("vision", routed(vision, cloud.filter((m) => m.caps.input.includes("image"))));
  push("free", routed(free, freeList));
  if (local) push("local", local);
  return out;
}

/** Curated onboarding cards from the current catalog; the "Local" card is present only when a local model exists. */
export function curatedModels(): CuratedModel[] {
  return resolveCurated(catalogStore.get().models);
}
