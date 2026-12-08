// Provider definitions, instances (Settings.providers) and model references.
import type { ModelRef, ProviderConfig, ProviderId, ProviderKind } from "../core/types";
import { DEF_BY_KIND, PROVIDER_DEFS, type ProviderDefImpl } from "./defs";
import { providerConfigs } from "./runtime";
import { trimSlash } from "./util";

export function getProviderDef(kind: ProviderKind): ProviderDefImpl | undefined {
  return DEF_BY_KIND[kind];
}

export function listProviderDefs(): ProviderDefImpl[] {
  return [...PROVIDER_DEFS];
}

/**
 * The configured instance for a provider id. Built-in kinds that are not configured resolve to a default,
 * disabled instance (so refs like "anthropic:…" still resolve their definition).
 */
export function getProviderConfig(id: ProviderId): ProviderConfig | undefined {
  const cfg = providerConfigs().find((p) => p.id === id);
  if (cfg) return cfg;
  const def = DEF_BY_KIND[id as ProviderKind];
  if (def && id !== "openai-compatible" && id !== "anthropic-compatible") return { id, kind: def.kind, label: def.label, enabled: false };
  return undefined;
}

export interface ResolvedProvider {
  cfg: ProviderConfig;
  def: ProviderDefImpl;
  baseUrl: string;
}

export function baseUrlOf(cfg: ProviderConfig, def: ProviderDefImpl): string {
  const b = cfg.baseUrl?.trim() || def.defaultBaseUrl;
  return trimSlash(b);
}

export function resolveProvider(id: ProviderId): ResolvedProvider | undefined {
  const cfg = getProviderConfig(id);
  if (!cfg) return undefined;
  const def = DEF_BY_KIND[cfg.kind];
  if (!def) return undefined;
  return { cfg, def, baseUrl: baseUrlOf(cfg, def) };
}

export function isKnownProviderId(id: string): boolean {
  return providerConfigs().some((p) => p.id === id) || id in DEF_BY_KIND;
}

const REF_RE = /^([a-z0-9][a-z0-9-]{0,31}):(.+)$/;

/**
 * "<providerId>:<modelId>", split on the FIRST colon. A prefix that isn't a known provider id (and bare legacy
 * ids such as "openai/gpt-4o" or "openai/gpt-oss-120b:free") resolve to OpenRouter.
 */
export function parseModelRef(ref: string, known: (id: string) => boolean = isKnownProviderId): { providerId: ProviderId; modelId: string } {
  const m = REF_RE.exec(ref ?? "");
  if (m && known(m[1])) return { providerId: m[1], modelId: m[2] };
  return { providerId: "openrouter", modelId: ref ?? "" };
}

export function formatModelRef(providerId: ProviderId, modelId: string): ModelRef {
  return `${providerId}:${modelId}`;
}

/** Normalises legacy bare ids to "openrouter:<id>". */
export function normalizeRef(ref: string): ModelRef {
  const { providerId, modelId } = parseModelRef(ref);
  return formatModelRef(providerId, modelId);
}

/** Provider id slug from a label: "My vLLM" → "my-vllm" (unique among configured ids). */
export function suggestProviderId(label: string): ProviderId {
  const base = (label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "provider").slice(0, 28);
  const taken = new Set([...providerConfigs().map((p) => p.id), ...Object.keys(DEF_BY_KIND)]);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const id = `${base}-${i}`;
    if (!taken.has(id)) return id;
  }
  return `${base}-${Date.now() % 1000}`;
}
