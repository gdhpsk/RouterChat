// "Model fit" (§1.2): does the chosen model fit the mode (tools) and the attachments (vision)? Pure.
import type { ModelInfo, ModelRef } from "../../core/types";

export interface FitNeeds {
  /** harness active (Workspace mode, or Chat with an acting tool) */
  tools: boolean;
  /** an image is attached */
  images: boolean;
}

export interface FitResult {
  /** the model can't use tools although the harness is on */
  noTools: boolean;
  /** an image is attached but the model takes no image input */
  noVision: boolean;
}

const NONE: FitResult = { noTools: false, noVision: false };

/** Capabilities are known when the model is in the catalog and its caps don't come from generic defaults. */
export function capsKnown(model: ModelInfo | undefined): model is ModelInfo {
  return !!model && model.caps.source !== "default";
}

/** Unknown model or unknown caps → no warning. */
export function modelFit(model: ModelInfo | undefined, needs: FitNeeds): FitResult {
  if (!capsKnown(model)) return NONE;
  const noTools = needs.tools && !model.caps.tools;
  const noVision = needs.images && !model.caps.input.includes("image");
  return noTools || noVision ? { noTools, noVision } : NONE;
}

/** Muted per-row tags for the popover/picker ("no tools", "no vision"). */
export function fitTags(model: ModelInfo, needs: FitNeeds): string[] {
  const f = modelFit(model, needs);
  const out: string[] = [];
  if (f.noTools) out.push("no tools");
  if (f.noVision) out.push("no vision");
  return out;
}

function fits(m: ModelInfo, needs: FitNeeds): boolean {
  if (needs.tools && !m.caps.tools) return false;
  if (needs.images && !m.caps.input.includes("image")) return false;
  return true;
}

/**
 * A model to suggest instead ("Switch to …"): first fitting favorite, then recent, then the curated pick, then the
 * first fitting catalog model. Only models with known caps are suggested.
 */
export function suggestFit(
  byRef: Record<ModelRef, ModelInfo>,
  models: readonly ModelInfo[],
  opts: { favorites: readonly ModelRef[]; recent: readonly ModelRef[]; curated?: readonly (ModelRef | null)[]; needs: FitNeeds; exclude?: ModelRef },
): ModelInfo | undefined {
  const ok = (m: ModelInfo | undefined): m is ModelInfo => capsKnown(m) && m.ref !== opts.exclude && fits(m, opts.needs);
  for (const list of [opts.favorites, opts.recent, opts.curated ?? []]) {
    for (const ref of list) {
      if (!ref) continue;
      const m = byRef[ref];
      if (ok(m)) return m;
    }
  }
  return models.find(ok);
}

/** Composer hint text, or null. */
export function fitHint(fit: FitResult, suggestion: ModelInfo | undefined, shortName: (m: ModelInfo) => string): string | null {
  if (fit.noTools) return `This model can't use tools${suggestion ? ` · Switch to ${shortName(suggestion)}` : ""}`;
  if (fit.noVision) return `This model can't see images${suggestion ? ` · Switch to ${shortName(suggestion)}` : ""}`;
  return null;
}
