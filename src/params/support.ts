// Support level of a parameter for the current provider + model.
// Precedence (providers.md §9.3): OpenRouter endpoints → model.caps.params → provider ParamSupport → unknown.
import type { CanonicalParam, Endpoint, ModelInfo, ProviderKind } from "../core/types";
import { getProviderDef } from "../providers/lookup";
import type { ParamSpec } from "./schema";

export interface SupportInfo {
  level: "yes" | "partial" | "no" | "unknown";
  /** endpoints supporting it (OpenRouter endpoint data only) */
  supported?: number;
  total?: number;
}

/**
 * Canonical params that are never gated by `model.caps.params` (catalogs rarely list them,
 * or they are gated by other capability fields: webSearch → caps.webSearch, promptCache → caps.promptCaching,
 * modalities/imageConfig → output modalities).
 */
export const UNGATED_PARAMS: ReadonlySet<CanonicalParam> = new Set<CanonicalParam>([
  "maxTokens", "user", "serviceTier", "webSearch", "promptCache", "modalities", "imageConfig",
  "audio", "speech", "videoConfig", "rerankTopN", "embeddingDimensions",
]);

const asArray = (k?: string | string[]): string[] => (k === undefined ? [] : Array.isArray(k) ? k : [k]);

function outputModalities(model: ModelInfo | undefined): string[] | undefined {
  if (!model) return undefined;
  const fromArch = model.architecture?.output_modalities;
  if (fromArch?.length) return fromArch;
  if (model.caps && model.caps.source !== "default") return model.caps.output;
  return undefined;
}

export function supportFor(spec: ParamSpec, model: ModelInfo | undefined, endpoints: Endpoint[] | null | undefined, kind: ProviderKind): SupportInfo {
  if (spec.scope && !spec.scope.includes(kind)) return { level: "no" };

  const outs = outputModalities(model);
  if (spec.requiresOutput && outs) {
    const ok = spec.requiresOutput.split("|").some((m) => outs.includes(m));
    if (!ok) return { level: "no" };
  }

  const keys = asArray(spec.supportKey);

  // 1. OpenRouter endpoints (per upstream provider)
  if (kind === "openrouter" && endpoints && endpoints.length && keys.length) {
    const yes = endpoints.filter((e) => keys.some((k) => e.supported_parameters?.includes(k))).length;
    if (yes === endpoints.length) return { level: "yes", supported: yes, total: endpoints.length };
    if (yes === 0) return { level: "no", supported: 0, total: endpoints.length };
    return { level: "partial", supported: yes, total: endpoints.length };
  }

  // passthrough specs (no canonical field)
  if (!spec.canonical) {
    if (spec.scope) return { level: "yes" };
    if (keys.length && model?.supported_parameters) return { level: keys.some((k) => model.supported_parameters!.includes(k)) ? "yes" : "no" };
    return { level: "yes" };
  }

  // 3. provider ParamSupport (a provider that can't take the canonical param at all)
  const def = getProviderDef(kind);
  if (def && !def.params.canonical.includes(spec.canonical)) return { level: "no" };

  if (!model) return { level: "unknown" };
  const caps = model.caps;
  const known = !!caps && caps.source !== "default";

  // capability fields that gate specific canonicals
  if (spec.canonical === "reasoning" && known && caps.reasoning === null) return { level: "no" };
  if (spec.canonical === "webSearch") {
    if (caps?.webSearch) return { level: "yes" };
    return known ? { level: "no" } : { level: "unknown" };
  }
  if (spec.canonical === "promptCache") {
    if (caps?.promptCaching) return { level: "yes" };
    return known ? { level: "no" } : { level: "unknown" };
  }
  if ((spec.canonical === "tools" || spec.canonical === "toolChoice" || spec.canonical === "parallelToolCalls") && known && !caps.tools) return { level: "no" };

  // 2. model.caps.params
  if (caps?.params && !UNGATED_PARAMS.has(spec.canonical)) return { level: caps.params.includes(spec.canonical) ? "yes" : "no" };
  // OpenRouter-shaped model without caps.params
  if (!caps?.params && keys.length && model.supported_parameters) return { level: keys.some((k) => model.supported_parameters!.includes(k)) ? "yes" : "no" };

  return known ? { level: "yes" } : { level: "unknown" };
}
