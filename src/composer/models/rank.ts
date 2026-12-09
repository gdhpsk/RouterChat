// Model popover ranking and picker data shaping (pure): scoped queries, favorites → recent → fuzzy ranking,
// family rows with "via" routes, facets, sorting.
import type { Modality, ModelInfo, ModelRef } from "../../core/types";
import { fuzzyScore } from "../../ui/fuzzy";
import type { IconName } from "../../ui/icons";

/* ───────────────────────── queries */

export interface ScopedQuery {
  /** "anthropic:" prefix scoping to a provider id */
  provider: string | null;
  text: string;
}

/** "anthropic: sonnet" → { provider: "anthropic", text: "sonnet" } when `anthropic` is a known provider id. */
export function parseScopedQuery(q: string, providerIds: ReadonlySet<string> | readonly string[]): ScopedQuery {
  const m = /^\s*([a-z0-9][a-z0-9-]{0,31}):\s*(.*)$/i.exec(q);
  if (m) {
    const id = m[1].toLowerCase();
    const has = Array.isArray(providerIds) ? (providerIds as readonly string[]).includes(id) : (providerIds as ReadonlySet<string>).has(id);
    if (has) return { provider: id, text: m[2].trim() };
  }
  return { provider: null, text: q.trim() };
}

export function modelSearchText(m: ModelInfo): string {
  return `${m.name} ${m.id} ${m.providerId}`;
}

/** Fuzzy score of a model for a query (name first, then id). null = no match. */
export function scoreModel(query: string, m: ModelInfo): number | null {
  if (!query) return 0;
  const a = fuzzyScore(query, m.name);
  const b = fuzzyScore(query, m.id);
  const c = a === null && b === null ? fuzzyScore(query, modelSearchText(m)) : null;
  const best = Math.max(a ?? -Infinity, b === null ? -Infinity : b - 1, c === null ? -Infinity : c - 2);
  return best === -Infinity ? null : best;
}

/**
 * Popover ranking with a query: favorites first, then recent, then everything else; inside each tier by fuzzy score
 * (then catalog order). Non-matching models are dropped.
 */
export function rankModels(query: string, models: readonly ModelInfo[], favorites: readonly ModelRef[], recent: readonly ModelRef[]): ModelInfo[] {
  const fav = new Map(favorites.map((r, i) => [r, i]));
  const rec = new Map(recent.map((r, i) => [r, i]));
  const scored: { m: ModelInfo; tier: number; s: number; i: number }[] = [];
  models.forEach((m, i) => {
    const s = scoreModel(query, m);
    if (s === null) return;
    const tier = fav.has(m.ref) ? 0 : rec.has(m.ref) ? 1 : 2;
    scored.push({ m, tier, s, i });
  });
  scored.sort((a, b) => a.tier - b.tier || b.s - a.s || a.i - b.i);
  return scored.map((x) => x.m);
}

export interface PopoverSection {
  id: "favorites" | "recent" | "suggested" | "results" | "all";
  title: string;
  models: ModelInfo[];
}

/**
 * Popover sections.
 * - No query: Favorites (in favorite order), Recent (≤ 5, not favorites), Suggested (tool-capable when the harness is on,
 *   ≤ 4, from `suggested` refs then the catalog), or the first models of the catalog when everything else is empty.
 * - Query: one "results" section ranked by rankModels (≤ limit).
 */
export function popoverSections(
  models: readonly ModelInfo[],
  byRef: Record<ModelRef, ModelInfo>,
  opts: { query: string; favorites: readonly ModelRef[]; recent: readonly ModelRef[]; needsTools: boolean; suggested?: readonly (ModelRef | null)[]; providerIds?: readonly string[]; limit?: number },
): PopoverSection[] {
  const limit = opts.limit ?? 40;
  const sq = parseScopedQuery(opts.query, opts.providerIds ?? []);
  const pool = sq.provider ? models.filter((m) => m.providerId === sq.provider) : models;
  if (sq.text || sq.provider) {
    return [{ id: "results", title: sq.provider ? `${sq.provider}` : "Results", models: rankModels(sq.text, pool, opts.favorites, opts.recent).slice(0, limit) }];
  }
  const out: PopoverSection[] = [];
  const seen = new Set<ModelRef>();
  const favs: ModelInfo[] = [];
  for (const r of opts.favorites) {
    const m = byRef[r];
    if (m && !seen.has(m.ref)) {
      favs.push(m);
      seen.add(m.ref);
    }
  }
  if (favs.length) out.push({ id: "favorites", title: "Favorites", models: favs });
  const recent: ModelInfo[] = [];
  for (const r of opts.recent) {
    if (recent.length >= 5) break;
    const m = byRef[r];
    if (m && !seen.has(m.ref)) {
      recent.push(m);
      seen.add(m.ref);
    }
  }
  if (recent.length) out.push({ id: "recent", title: "Recent", models: recent });
  if (opts.needsTools) {
    const sug: ModelInfo[] = [];
    const add = (m: ModelInfo | undefined) => {
      if (m && m.caps.tools && !seen.has(m.ref) && sug.length < 4) {
        sug.push(m);
        seen.add(m.ref);
      }
    };
    for (const r of opts.suggested ?? []) if (r) add(byRef[r]);
    for (const m of models) {
      if (sug.length >= 4) break;
      if (m.caps.source !== "default" && m.caps.reasoning) add(m);
    }
    if (sug.length) out.push({ id: "suggested", title: "Suggested", models: sug });
  }
  if (!out.length) out.push({ id: "all", title: "Models", models: models.slice(0, 8) });
  return out;
}

/* ───────────────────────── families and routes */

export interface FamilyRow {
  key: string;
  /** the route shown by default (remembered route, else preferDirect rule) */
  primary: ModelInfo;
  /** every provider serving this family (incl. primary), in catalog order */
  routes: ModelInfo[];
}

export function familyOf(m: ModelInfo): string {
  return m.family ?? m.ref;
}

/** Remembered route (familyRoutes) → preferDirect: first non-OpenRouter route, else the OpenRouter one → first. */
export function preferredRoute(key: string, routes: readonly ModelInfo[], opts: { familyRoutes: Record<string, ModelRef>; preferDirect: boolean }): ModelInfo {
  const remembered = opts.familyRoutes[key];
  if (remembered) {
    const r = routes.find((m) => m.ref === remembered);
    if (r) return r;
  }
  if (opts.preferDirect) {
    const direct = routes.find((m) => m.providerId !== "openrouter");
    if (direct) return direct;
  } else {
    const or = routes.find((m) => m.providerId === "openrouter");
    if (or) return or;
  }
  return routes[0];
}

/** One row per family, in first-appearance order. */
export function buildFamilyRows(models: readonly ModelInfo[], opts: { familyRoutes: Record<string, ModelRef>; preferDirect: boolean }): FamilyRow[] {
  const groups = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const k = familyOf(m);
    const g = groups.get(k);
    if (g) g.push(m);
    else groups.set(k, [m]);
  }
  const rows: FamilyRow[] = [];
  for (const [key, routes] of groups) rows.push({ key, routes, primary: preferredRoute(key, routes, opts) });
  return rows;
}

/* ───────────────────────── modality tabs & badges */

export type ModalityFacet =
  | "all"
  | "text"
  | "image"
  | "video"
  | "speech"
  | "decisions"
  | "embeddings"
  | "rerank"
  | "transcription"
  | "audio";

export const MODALITY_TABS: readonly { id: ModalityFacet; label: string; icon: IconName }[] = [
  { id: "all", label: "All", icon: "sparkles" },
  { id: "text", label: "Text", icon: "message" },
  { id: "image", label: "Image", icon: "image" },
  { id: "video", label: "Video", icon: "video" },
  { id: "speech", label: "Speech", icon: "volume" },
  { id: "decisions", label: "Decisions", icon: "list-check" },
  { id: "embeddings", label: "Embeddings", icon: "database" },
  { id: "rerank", label: "Rerank", icon: "sort" },
  { id: "transcription", label: "Transcription", icon: "mic" },
  { id: "audio", label: "Audio", icon: "waveform" },
];

const NON_TEXT_MODALITY_BADGES: readonly { id: Modality; label: string }[] = [
  { id: "image", label: "Image" },
  { id: "video", label: "Video" },
  { id: "speech", label: "Speech" },
  { id: "decisions", label: "Decisions" },
  { id: "embeddings", label: "Embed" },
  { id: "rerank", label: "Rerank" },
  { id: "transcription", label: "STT" },
  { id: "audio", label: "Audio" },
];

/** Compact non-text output modality badges for a model row. */
export function modelModalityBadges(m: ModelInfo): { id: Modality; label: string }[] {
  const out: { id: Modality; label: string }[] = [];
  for (const b of NON_TEXT_MODALITY_BADGES) {
    if (m.caps.output.includes(b.id)) out.push(b);
  }
  return out;
}

/** Whether a model matches the selected output modality facet. */
export function matchesModality(m: ModelInfo, modality: ModalityFacet | undefined): boolean {
  if (!modality || modality === "all") return true;
  return m.caps.output.includes(modality);
}

/** Live model counts for each modality tab (all + all 9 OpenRouter output modalities). */
export function modalityCounts(models: readonly ModelInfo[]): Record<ModalityFacet, number> {
  const counts: Record<ModalityFacet, number> = {
    all: models.length,
    text: 0,
    image: 0,
    video: 0,
    speech: 0,
    decisions: 0,
    embeddings: 0,
    rerank: 0,
    transcription: 0,
    audio: 0,
  };
  for (const m of models) {
    for (const mod of m.caps.output) {
      if (mod in counts) {
        counts[mod as ModalityFacet]++;
      }
    }
  }
  return counts;
}

/* ───────────────────────── facets */

export type CapFacet = "tools" | "vision" | "reasoning" | "imageOut" | "structured" | "free" | "local";

export const CAP_FACETS: { id: CapFacet; label: string }[] = [
  { id: "tools", label: "Tools" },
  { id: "vision", label: "Vision" },
  { id: "reasoning", label: "Reasoning" },
  { id: "imageOut", label: "Image output" },
  { id: "structured", label: "Structured output" },
  { id: "free", label: "Free" },
  { id: "local", label: "Local" },
];

export function hasCap(m: ModelInfo, c: CapFacet): boolean {
  switch (c) {
    case "tools":
      return m.caps.tools;
    case "vision":
      return m.caps.input.includes("image");
    case "reasoning":
      return m.caps.reasoning !== null;
    case "imageOut":
      return m.caps.output.includes("image");
    case "structured":
      return m.caps.structured !== null;
    case "free":
      return m.free === true;
    case "local":
      return m.local === true;
  }
}

export interface PickerFilter {
  query: string;
  /** empty = all providers */
  providers: readonly string[];
  caps: readonly CapFacet[];
  /** output modality facet; omitted or "all" = all modalities */
  modality?: ModalityFacet;
  /** max input price, USD per 1M tokens; null = any */
  maxPrice: number | null;
  /** min context length; null = any */
  minContext: number | null;
  favoritesOnly?: boolean;
}

export const EMPTY_FILTER: PickerFilter = { query: "", providers: [], caps: [], maxPrice: null, minContext: null };

/** Filters models (not rows) so family routes only include matching providers. Returns matches with their score. */
export function filterModels(
  models: readonly ModelInfo[],
  f: PickerFilter,
  opts: { providerIds: readonly string[]; favorites?: readonly ModelRef[] },
): { models: ModelInfo[]; scores: Map<ModelRef, number> } {
  const sq = parseScopedQuery(f.query, opts.providerIds);
  const providers = sq.provider ? [sq.provider] : f.providers;
  const fav = f.favoritesOnly ? new Set(opts.favorites ?? []) : null;
  const out: ModelInfo[] = [];
  const scores = new Map<ModelRef, number>();
  for (const m of models) {
    if (providers.length && !providers.includes(m.providerId)) continue;
    if (fav && !fav.has(m.ref)) continue;
    if (!matchesModality(m, f.modality)) continue;
    let ok = true;
    for (const c of f.caps) if (!hasCap(m, c)) ok = false;
    if (!ok) continue;
    if (f.maxPrice !== null) {
      const p = m.free ? 0 : m.price?.input;
      if (p === undefined || p < 0 || p > f.maxPrice) continue;
    }
    if (f.minContext !== null && (m.context_length ?? m.caps.contextLength ?? 0) < f.minContext) continue;
    if (sq.text) {
      const s = scoreModel(sq.text, m);
      if (s === null) continue;
      scores.set(m.ref, s);
    }
    out.push(m);
  }
  return { models: out, scores };
}

export type SortKey = "relevance" | "name" | "context" | "input" | "output" | "released";
export type SortDir = "asc" | "desc";

export function contextOf(m: ModelInfo): number | undefined {
  return m.context_length ?? m.caps.contextLength;
}

/**
 * Sorts family rows. "relevance": fuzzy score when searching, else favorites first then catalog order.
 * Missing values always sort last.
 */
export function sortRows(rows: readonly FamilyRow[], key: SortKey, dir: SortDir, opts: { scores?: Map<ModelRef, number>; favorites?: readonly ModelRef[] } = {}): FamilyRow[] {
  const idx = new Map(rows.map((r, i) => [r, i]));
  const sign = dir === "asc" ? 1 : -1;
  const fav = new Set(opts.favorites ?? []);
  const num = (r: FamilyRow): number | undefined => {
    const m = r.primary;
    switch (key) {
      case "context":
        return contextOf(m);
      case "input":
        return m.free ? 0 : m.price?.input;
      case "output":
        return m.free ? 0 : m.price?.output;
      case "released":
        return m.created;
      default:
        return undefined;
    }
  };
  const best = (r: FamilyRow) => Math.max(...r.routes.map((m) => opts.scores?.get(m.ref) ?? -Infinity));
  const isFav = (r: FamilyRow) => r.routes.some((m) => fav.has(m.ref));
  return [...rows].sort((a, b) => {
    if (key === "relevance") {
      if (opts.scores && opts.scores.size) {
        const d = best(b) - best(a);
        if (d) return d;
      }
      const f = Number(isFav(b)) - Number(isFav(a));
      if (f) return f;
      return (idx.get(a) ?? 0) - (idx.get(b) ?? 0);
    }
    if (key === "name") return sign * a.primary.name.localeCompare(b.primary.name) || (idx.get(a) ?? 0) - (idx.get(b) ?? 0);
    const va = num(a);
    const vb = num(b);
    if (va === undefined && vb === undefined) return (idx.get(a) ?? 0) - (idx.get(b) ?? 0);
    if (va === undefined) return 1;
    if (vb === undefined) return -1;
    return sign * (va - vb) || (idx.get(a) ?? 0) - (idx.get(b) ?? 0);
  });
}

/** Model count per provider id (for the facet list). */
export function providerCounts(models: readonly ModelInfo[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of models) out[m.providerId] = (out[m.providerId] ?? 0) + 1;
  return out;
}

/** "openrouter:x/y", "x/y" (→ OpenRouter) typed into a search box, when it isn't an existing model. */
export function customRefFromQuery(q: string, byRef: Record<ModelRef, ModelInfo>, providerIds: readonly string[]): ModelRef | null {
  const t = q.trim();
  if (!t || /\s/.test(t)) return null;
  const m = /^([a-z0-9][a-z0-9-]{0,31}):(.+)$/.exec(t);
  let ref: string | null = null;
  if (m && providerIds.includes(m[1])) ref = t;
  else if (t.includes("/")) ref = `openrouter:${t}`;
  if (!ref || byRef[ref]) return null;
  return ref;
}

/** Best model for "/model <name>": exact ref, then exact id, then the top ranked match. */
export function findModelByQuery(q: string, models: readonly ModelInfo[], byRef: Record<ModelRef, ModelInfo>, favorites: readonly ModelRef[], recent: readonly ModelRef[]): ModelInfo | undefined {
  const t = q.trim();
  if (!t) return undefined;
  if (byRef[t]) return byRef[t];
  const exact = models.find((m) => m.id === t || m.name.toLowerCase() === t.toLowerCase());
  if (exact) return exact;
  // best fuzzy match; favorites / recent only break ties
  const ranked = rankModels(t, models, [], []);
  const top = ranked[0] ? scoreModel(t, ranked[0]) : null;
  if (top === null) return undefined;
  const ties = ranked.filter((m) => scoreModel(t, m) === top);
  return ties.find((m) => favorites.includes(m.ref)) ?? ties.find((m) => recent.includes(m.ref)) ?? ties[0];
}
