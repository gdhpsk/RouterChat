// Pricing normalisation and cost estimation (providers.md §8).
import type { MessageStats, ModelInfo } from "../core/types";

export type Price = NonNullable<ModelInfo["price"]>;

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * OpenRouter-style pricing (strings, USD per token; request/image USD per unit) → USD per 1M tokens.
 * Negative values (OpenRouter uses -1 for "variable" on routers) are treated as unknown.
 */
export function normalisePricing(p: ModelInfo["pricing"] | Record<string, unknown> | undefined | null): Price | undefined {
  if (!p || typeof p !== "object") return undefined;
  const r = p as Record<string, unknown>;
  const perTok = (k: string): number | undefined => {
    const n = num(r[k]);
    return n === undefined || n < 0 ? undefined : round(n * 1_000_000);
  };
  const perUnit = (k: string): number | undefined => {
    const n = num(r[k]);
    return n === undefined || n < 0 ? undefined : n;
  };
  const out: Price = {};
  const input = perTok("prompt");
  const output = perTok("completion");
  const cacheRead = perTok("input_cache_read");
  const cacheWrite = perTok("input_cache_write");
  const reasoning = perTok("internal_reasoning");
  const request = perUnit("request");
  const image = perUnit("image");
  if (input !== undefined) out.input = input;
  if (output !== undefined) out.output = output;
  if (cacheRead !== undefined) out.cacheRead = cacheRead;
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
  if (reasoning !== undefined && reasoning > 0) out.reasoning = reasoning;
  if (request !== undefined && request > 0) out.request = request;
  if (image !== undefined && image > 0) out.image = image;
  return Object.keys(out).length ? out : undefined;
}

/** Prices already in USD per 1M tokens (Together, xAI …) with arbitrary field names. */
export function pricePerMillion(input: unknown, output: unknown, extra: Partial<Price> = {}): Price | undefined {
  const i = num(input);
  const o = num(output);
  if (i === undefined && o === undefined) return undefined;
  const out: Price = { ...extra };
  if (i !== undefined && i >= 0) out.input = round(i);
  if (o !== undefined && o >= 0) out.output = round(o);
  return out;
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** True when the model costs nothing (":free" variant, local, or 0/0 pricing). */
export function isFreePrice(id: string, price: Price | undefined): boolean {
  if (id.endsWith(":free")) return true;
  if (!price) return false;
  return price.input === 0 && price.output === 0 && !price.request;
}

/**
 * Cost of one request from token stats and catalog prices:
 * (prompt − cached − cacheWrite)·in + cached·cacheRead + cacheWrite·cacheWritePrice + completion·out (+ per-request fee).
 * Local models cost $0. Returns undefined when prices or token counts are unknown.
 */
export function estimateCost(stats: MessageStats, model: ModelInfo | undefined): number | undefined {
  if (!model) return undefined;
  if (model.local) return 0;
  const price = model.price;
  if (!price || (price.input === undefined && price.output === undefined)) return undefined;
  const prompt = stats.promptTokens;
  const completion = stats.completionTokens;
  if (prompt === undefined && completion === undefined) return undefined;
  const p = prompt ?? 0;
  const cached = Math.min(stats.cachedTokens ?? 0, p);
  const written = Math.min(stats.cacheWriteTokens ?? 0, Math.max(0, p - cached));
  const fresh = Math.max(0, p - cached - written);
  const inP = price.input ?? 0;
  const cost =
    (fresh * inP + cached * (price.cacheRead ?? inP) + written * (price.cacheWrite ?? inP) + (completion ?? 0) * (price.output ?? 0)) / 1_000_000 +
    (price.request ?? 0);
  return Math.round(cost * 1e10) / 1e10;
}
