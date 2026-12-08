// Model catalogs: per-provider loading (SWR cache in kv), OpenRouter enrichment, families, endpoints, accounts
// and local server detection (providers.md §8, SPEC §3.5).
import type { Endpoint, ModelInfo, ModelRef, ProviderConfig, ProviderId, ProviderInfo, ProviderKind } from "../core/types";
import { createStore } from "../state/createStore";
import { makeContext } from "./context";
import { DEF_BY_KIND, type ProviderDefImpl } from "./defs";
import { OPENROUTER_BASE, listOpenRouterModels } from "./defs/openrouter";
import { keyHint, keyStore, providerHasKey } from "./keys";
import { baseUrlOf, normalizeRef, parseModelRef, resolveProvider } from "./lookup";
import { kvGet, kvSet, providerConfigs, settings, updateSettings } from "./runtime";
import { probeUrls } from "./transport";
import type { AccountInfo, CatalogState, ProviderStatus } from "./types";
import { joinUrl } from "./util";

export const CLOUD_TTL_MS = 6 * 3600_000;
export const LOCAL_TTL_MS = 20_000;
const ENDPOINTS_TTL_MS = 10 * 60_000;
const OR_PROVIDERS_TTL_MS = 24 * 3600_000;
const CACHE_VERSION = 1;
/** kv key for the OpenRouter catalog used for enrichment when no OpenRouter instance provides it */
const OR_INDEX_KEY = "catalog:@or-index";
const OR_PROVIDERS_KEY = "catalog:@or-providers";

export function emptyCatalog(): CatalogState {
  return { models: [], byRef: {}, families: {}, status: {}, accounts: {}, endpoints: {}, orProviders: [], ready: false };
}

export const catalogStore = createStore<CatalogState>(emptyCatalog());

interface CacheRecord {
  v: number;
  sig: string;
  fetchedAt: number;
  models: ModelInfo[];
}

interface RawEntry {
  models: ModelInfo[];
  fetchedAt: number;
  /** data signature the list was fetched for */
  sig: string;
}

const raw = new Map<ProviderId, RawEntry>();
const errors = new Map<ProviderId, string>();
const loading = new Map<ProviderId, Promise<void>>();
const online = new Map<ProviderId, boolean>();
const generation = new Map<ProviderId, number>();
const endpointsFetchedAt = new Map<ModelRef, number>();
let orRaw: RawEntry | null = null;
let orIndex: OrIndex | null = null;
let orLoading: Promise<void> | null = null;
let cachesLoaded = false;
let rebuildQueued = false;
const pending = new Set<Promise<unknown>>();

/* ───────────── signatures */

/** Inputs that determine a provider's model list (cache validity). */
function dataSig(cfg: ProviderConfig, def: ProviderDefImpl): string {
  return JSON.stringify([cfg.kind, baseUrlOf(cfg, def), cfg.manualModels ?? [], cfg.headers ?? {}]);
}

/** Inputs whose change triggers a reload of that provider. */
export function configSig(cfg: ProviderConfig): string {
  return JSON.stringify([cfg.kind, cfg.enabled, cfg.baseUrl ?? "", cfg.dialect ?? "", cfg.headers ?? {}, cfg.manualModels ?? []]);
}

/** Inputs that only change the merged view. */
function viewSig(cfg: ProviderConfig): string {
  return JSON.stringify([cfg.label, cfg.hiddenModels ?? []]);
}

export function track<T>(p: Promise<T>): Promise<T> {
  pending.add(p);
  p.then(
    () => pending.delete(p),
    () => pending.delete(p),
  );
  return p;
}

/** Resolves when every background catalog task started so far has settled (tests, onboarding). */
export async function whenIdle(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/* ───────────── OpenRouter enrichment */

export interface OrIndex {
  byId: Map<string, ModelInfo>;
  /** "vendor/normalised-model" */
  byVendorNorm: Map<string, ModelInfo>;
  /** "normalised-model" → entries from any vendor */
  byNorm: Map<string, ModelInfo[]>;
  /** lowercase hugging_face_id */
  byHf: Map<string, ModelInfo>;
}

/** Vendor prefix used by OpenRouter for each direct provider. */
export const VENDOR_PREFIX: Partial<Record<ProviderKind, string>> = {
  openai: "openai",
  anthropic: "anthropic",
  "anthropic-compatible": "anthropic",
  google: "google",
  xai: "x-ai",
  deepseek: "deepseek",
  mistral: "mistralai",
};

const OPEN_WEIGHT_HOSTS: ReadonlySet<ProviderKind> = new Set(["together", "fireworks", "groq", "cerebras", "ollama", "lmstudio", "openai-compatible"]);

/**
 * Normalises a model id for cross-provider matching: lowercase; strips "models/", "accounts/x/models/",
 * ":latest", "-latest" and date suffixes (-20250514, -2024-08-06, -2506); ":" and "." → "-".
 */
export function normaliseSlug(id: string): string {
  let x = id.toLowerCase().trim();
  x = x.replace(/^models\//, "").replace(/^accounts\/[^/]+\/models\//, "");
  x = x.replace(/:latest$/, "");
  x = x.replace(/[:.]/g, "-");
  x = x.replace(/-latest$/, "");
  x = x.replace(/-(\d{4}-\d{2}-\d{2}|20\d{6}|\d{4})$/, "");
  return x;
}

function modelPart(id: string): string {
  const i = id.lastIndexOf("/");
  return i >= 0 ? id.slice(i + 1) : id;
}

export function buildOrIndex(models: readonly ModelInfo[]): OrIndex {
  const idx: OrIndex = { byId: new Map(), byVendorNorm: new Map(), byNorm: new Map(), byHf: new Map() };
  for (const m of models) {
    const id = m.id.toLowerCase();
    idx.byId.set(id, m);
    if (id.includes(":")) continue; // variants (":free", ":thinking") are not match targets
    const slash = id.indexOf("/");
    const vendor = slash >= 0 ? id.slice(0, slash) : "";
    const norm = normaliseSlug(modelPart(id));
    const vk = `${vendor}/${norm}`;
    // prefer the undated alias ("mistral-large") over dated snapshots ("mistral-large-2411")
    const undated = norm === modelPart(id).replace(/\./g, "-");
    if (!idx.byVendorNorm.has(vk) || undated) idx.byVendorNorm.set(vk, m);
    const list = idx.byNorm.get(norm);
    if (list) {
      if (!list.includes(m)) list.push(m);
    } else idx.byNorm.set(norm, [m]);
    if (m.hugging_face_id) idx.byHf.set(m.hugging_face_id.toLowerCase(), m);
  }
  return idx;
}

/** Finds the OpenRouter entry describing a direct provider's model. */
export function findOrMatch(m: Pick<ModelInfo, "id" | "hugging_face_id">, kind: ProviderKind, or: OrIndex): ModelInfo | undefined {
  const idLower = m.id.toLowerCase();
  const direct = or.byId.get(idLower);
  if (direct && !idLower.includes(":")) return direct;
  const prefix = VENDOR_PREFIX[kind];
  if (prefix) {
    const hit = or.byVendorNorm.get(`${prefix}/${normaliseSlug(modelPart(m.id))}`);
    if (hit) return hit;
  }
  if (OPEN_WEIGHT_HOSTS.has(kind)) {
    const hf = or.byHf.get((m.hugging_face_id ?? m.id).toLowerCase()) ?? or.byHf.get(idLower.replace(/-turbo$|-fp8$|-awq$/, ""));
    if (hf) return hf;
  }
  if (prefix) return undefined; // vendor known: never fall back to another vendor's model
  const cands = or.byNorm.get(normaliseSlug(modelPart(m.id)));
  if (cands && cands.length === 1) return cands[0];
  return undefined;
}

/** Copies context length, prices, modalities and supported params from the matched OpenRouter entry. */
export function enrichFromOpenRouter(m: ModelInfo, kind: ProviderKind, or: OrIndex): ModelInfo {
  if (kind === "openrouter") return { ...m, family: m.family ?? m.id };
  const match = findOrMatch(m, kind, or);
  if (!match) return { ...m, family: m.family ?? familyKey(kind, m.id) };
  const def = DEF_BY_KIND[kind];
  const out: ModelInfo = { ...m, orMatch: match.id, family: match.id };
  if (out.context_length === undefined && match.context_length) out.context_length = match.context_length;
  if (!out.price && match.price && !def?.local) out.price = { ...match.price };
  if (!out.architecture && match.architecture) out.architecture = match.architecture;
  if (!out.description && match.description) out.description = match.description;
  if (!out.created && match.created) out.created = match.created;
  if (!out.hugging_face_id && match.hugging_face_id) out.hugging_face_id = match.hugging_face_id;
  if ((out.name === out.id || !out.name) && match.name) out.name = match.name.replace(/^[^:]{1,40}:\s*/, "");
  const supported = def?.params.canonical ?? [];
  if (m.caps.source === "default") {
    const oc = match.caps;
    out.caps = {
      ...oc,
      webSearch: null,
      promptCaching: null,
      params: oc.params ? oc.params.filter((p) => supported.includes(p)) : null,
      contextLength: m.caps.contextLength ?? oc.contextLength ?? out.context_length,
      maxOutput: m.caps.maxOutput ?? oc.maxOutput,
      reasoning: oc.reasoning,
      source: "openrouter-match",
    };
  } else {
    out.caps = {
      ...m.caps,
      contextLength: m.caps.contextLength ?? match.caps.contextLength,
      maxOutput: m.caps.maxOutput ?? match.caps.maxOutput,
      reasoning: m.caps.source === "provider" ? m.caps.reasoning : m.caps.reasoning ?? match.caps.reasoning,
    };
  }
  if (out.context_length === undefined && out.caps.contextLength) out.context_length = out.caps.contextLength;
  return out;
}

/** Cross-provider grouping key when no OpenRouter match exists. */
export function familyKey(kind: ProviderKind, modelId: string): string {
  return `${kind}/${normaliseSlug(modelPart(modelId))}`;
}

/* ───────────── merged view */

function enabledConfigs(): ProviderConfig[] {
  return providerConfigs().filter((c) => c.enabled && DEF_BY_KIND[c.kind]);
}

function statusFor(cfg: ProviderConfig): ProviderStatus {
  const r = raw.get(cfg.id);
  const def = DEF_BY_KIND[cfg.kind];
  const st: ProviderStatus = {
    loading: loading.has(cfg.id),
    count: r?.models.length ?? 0,
    hasKey: providerHasKey(cfg.id) === true,
  };
  const err = errors.get(cfg.id);
  if (err) st.error = err;
  if (r) st.fetchedAt = r.fetchedAt;
  const hint = keyHint(cfg.id) ?? cfg.keyHint;
  if (hint && !def?.local) st.keyHint = hint;
  if (def?.local) st.online = online.get(cfg.id) ?? undefined;
  return st;
}

function rebuild(): void {
  const s = settings();
  const hiddenRefs = new Set(s.hiddenModels ?? []);
  const keysKnown = keyStore.get().known;
  const models: ModelInfo[] = [];
  const byRef: Record<ModelRef, ModelInfo> = {};
  const families: Record<string, ModelRef[]> = {};
  const status: Record<ProviderId, ProviderStatus> = {};
  const enrich = s.enrichFromOpenRouter !== false ? orIndex : null;
  for (const cfg of providerConfigs()) {
    const def = DEF_BY_KIND[cfg.kind];
    if (!def) continue;
    status[cfg.id] = statusFor(cfg);
    if (!cfg.enabled) continue;
    const entry = raw.get(cfg.id);
    if (!entry) continue;
    const hidden = new Set(cfg.hiddenModels ?? []);
    const listed = providerHasKey(cfg.id) !== false || !keysKnown;
    for (const base of entry.models) {
      let m = enrich ? enrichFromOpenRouter(base, cfg.kind, enrich) : { ...base, family: base.family ?? (cfg.kind === "openrouter" ? base.id : familyKey(cfg.kind, base.id)) };
      if (def.refine) m = def.refine(m);
      // the stored list may predate a provider id change
      if (m.providerId !== cfg.id) m = { ...m, providerId: cfg.id, ref: `${cfg.id}:${m.id}` };
      byRef[m.ref] = m;
      if (!listed || hidden.has(m.id) || hiddenRefs.has(m.ref)) continue;
      models.push(m);
      const fam = m.family ?? m.ref;
      (families[fam] ??= []).push(m.ref);
    }
  }
  catalogStore.set((prev) => ({ ...prev, models, byRef, families, status, ready: prev.ready || (cachesLoaded && keysKnown) }));
}

/** Coalesces rebuilds triggered in the same tick. */
function scheduleRebuild(): void {
  if (rebuildQueued) return;
  rebuildQueued = true;
  queueMicrotask(() => {
    rebuildQueued = false;
    rebuild();
  });
}

export function rebuildNow(): void {
  rebuildQueued = false;
  rebuild();
}

export function getModel(ref: ModelRef): ModelInfo | undefined {
  const byRef = catalogStore.get().byRef;
  return byRef[ref] ?? byRef[normalizeRef(ref)];
}

/* ───────────── loading */

function ttlFor(def: ProviderDefImpl): number {
  return def.catalogTtlMs ?? (def.local ? LOCAL_TTL_MS : CLOUD_TTL_MS);
}

async function readCache(cfg: ProviderConfig, def: ProviderDefImpl): Promise<void> {
  if (raw.has(cfg.id)) return;
  const rec = await kvGet<CacheRecord>(`catalog:${cfg.id}`);
  if (!rec || rec.v !== CACHE_VERSION || !Array.isArray(rec.models)) return;
  if (rec.sig !== dataSig(cfg, def)) return;
  if (!raw.has(cfg.id)) raw.set(cfg.id, { models: rec.models, fetchedAt: rec.fetchedAt, sig: rec.sig });
}

async function readOrIndexCache(): Promise<void> {
  if (orRaw) return;
  const rec = await kvGet<CacheRecord>(OR_INDEX_KEY);
  if (rec && rec.v === CACHE_VERSION && Array.isArray(rec.models)) {
    orRaw = { models: rec.models, fetchedAt: rec.fetchedAt, sig: rec.sig };
    if (!orIndex) orIndex = buildOrIndex(rec.models);
  }
}

/** Reads every enabled provider's cached catalog (instant first paint). */
export async function loadCaches(): Promise<void> {
  const tasks = enabledConfigs().map((cfg) => readCache(cfg, DEF_BY_KIND[cfg.kind]));
  tasks.push(readOrIndexCache());
  await Promise.allSettled(tasks);
  refreshOrIndexFromProviders();
  cachesLoaded = true;
  rebuild();
}

/** The OpenRouter catalog for enrichment: an enabled OpenRouter instance on the default URL, else the separate index. */
function refreshOrIndexFromProviders(): void {
  const orCfg = enabledConfigs().find((c) => c.kind === "openrouter" && baseUrlOf(c, DEF_BY_KIND.openrouter) === OPENROUTER_BASE);
  const entry = orCfg ? raw.get(orCfg.id) : undefined;
  if (entry) orIndex = buildOrIndex(entry.models);
  else if (orRaw) orIndex = buildOrIndex(orRaw.models);
}

function isFresh(entry: RawEntry | undefined, cfg: ProviderConfig, def: ProviderDefImpl, now = Date.now()): boolean {
  return !!entry && entry.sig === dataSig(cfg, def) && now - entry.fetchedAt < ttlFor(def);
}

/** Fetches one provider's model list. Errors are recorded on its status (previous models are kept). */
export function fetchProvider(id: ProviderId, force = false): Promise<void> {
  const r = resolveProvider(id);
  if (!r || !r.cfg.enabled) return Promise.resolve();
  const { cfg, def } = r;
  if (!force && isFresh(raw.get(id), cfg, def)) return Promise.resolve();
  const inflight = loading.get(id);
  if (inflight && !force) return inflight;
  if (!r.baseUrl) {
    errors.set(id, "Set a base URL in the provider's advanced settings.");
    scheduleRebuild();
    return Promise.resolve();
  }
  if (def.local && online.get(id) === false && !force) return Promise.resolve();
  const myGen = (generation.get(id) ?? 0) + 1;
  generation.set(id, myGen);
  const sig = dataSig(cfg, def);
  const task = (async () => {
    try {
      const models = await def.listModels(makeContext(cfg, def));
      if (generation.get(id) !== myGen) return;
      const entry: RawEntry = { models, fetchedAt: Date.now(), sig };
      raw.set(id, entry);
      errors.delete(id);
      if (def.local) online.set(id, true);
      if (cfg.kind === "openrouter" && r.baseUrl === OPENROUTER_BASE) orIndex = buildOrIndex(models);
      void kvSet(`catalog:${id}`, { v: CACHE_VERSION, sig, fetchedAt: entry.fetchedAt, models } satisfies CacheRecord);
    } catch (e) {
      if (generation.get(id) !== myGen) return;
      errors.set(id, errText(e));
      if (def.local) online.set(id, false);
    } finally {
      if (generation.get(id) === myGen) loading.delete(id);
      scheduleRebuild();
    }
  })();
  loading.set(id, task);
  scheduleRebuild();
  return track(task);
}

/** Loads the public OpenRouter catalog for enrichment when no OpenRouter instance supplies it. */
export function refreshOrIndex(force = false): Promise<void> {
  if (settings().enrichFromOpenRouter === false) return Promise.resolve();
  const orCfg = enabledConfigs().find((c) => c.kind === "openrouter" && baseUrlOf(c, DEF_BY_KIND.openrouter) === OPENROUTER_BASE);
  if (orCfg) return fetchProvider(orCfg.id, force);
  if (!force && orRaw && Date.now() - orRaw.fetchedAt < CLOUD_TTL_MS) return Promise.resolve();
  if (orLoading) return orLoading;
  const def = DEF_BY_KIND.openrouter;
  const cfg: ProviderConfig = { id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true };
  orLoading = track(
    (async () => {
      try {
        const models = await listOpenRouterModels(makeContext(cfg, def, { noAuth: true }));
        orRaw = { models, fetchedAt: Date.now(), sig: "or" };
        orIndex = buildOrIndex(models);
        void kvSet(OR_INDEX_KEY, { v: CACHE_VERSION, sig: "or", fetchedAt: orRaw.fetchedAt, models } satisfies CacheRecord);
        scheduleRebuild();
      } catch {
        /* enrichment is optional */
      } finally {
        orLoading = null;
      }
    })(),
  );
  return orLoading;
}

/** Background refresh of stale catalogs (all enabled providers, or one). */
export async function refreshStale(id?: ProviderId): Promise<void> {
  if (id) return fetchProvider(id, false);
  const tasks: Promise<void>[] = [refreshOrIndex(false)];
  for (const cfg of enabledConfigs()) tasks.push(fetchProvider(cfg.id, false));
  await Promise.allSettled(tasks);
}

/** Forced reload of one provider (or all enabled providers). */
export async function reloadCatalog(id?: ProviderId): Promise<void> {
  if (id) {
    const r = resolveProvider(id);
    if (r?.def.local) await probeLocal([r.cfg]);
    await fetchProvider(id, true);
    return;
  }
  const tasks: Promise<void>[] = [];
  for (const cfg of enabledConfigs()) tasks.push(fetchProvider(cfg.id, true));
  await Promise.allSettled(tasks);
}

/** Refreshes local providers (called when the model picker opens). */
export function refreshLocal(): Promise<void> {
  const locals = enabledConfigs().filter((c) => DEF_BY_KIND[c.kind].local);
  return Promise.allSettled(locals.map((c) => fetchProvider(c.id, false))).then(() => undefined);
}

/* ───────────── local server detection */

/**
 * Probes Ollama / LM Studio. Configured local providers get their online flag; detected servers that are
 * not configured yet are added to settings.providers (enabled, keyless).
 */
export async function probeLocal(only?: ProviderConfig[]): Promise<void> {
  const cfgs = providerConfigs();
  const targets: { cfg: ProviderConfig; def: ProviderDefImpl; url: string; add: boolean }[] = [];
  const localDefs = Object.values(DEF_BY_KIND).filter((d) => d.local);
  for (const def of localDefs) {
    const existing = (only ?? cfgs).filter((c) => c.kind === def.kind);
    if (existing.length) {
      for (const cfg of existing) {
        if (!cfg.enabled && !only) continue;
        targets.push({ cfg, def, url: joinUrl(baseUrlOf(cfg, def), def.probePath ?? "/"), add: false });
      }
    } else if (!only && !cfgs.some((c) => c.id === def.kind)) {
      const cfg: ProviderConfig = { id: def.kind, kind: def.kind, label: def.label, enabled: true };
      targets.push({ cfg, def, url: joinUrl(def.defaultBaseUrl, def.probePath ?? "/"), add: true });
    }
  }
  if (!targets.length) return;
  const res = await probeUrls(targets.map((t) => t.url));
  const added: ProviderConfig[] = [];
  targets.forEach((t, i) => {
    online.set(t.cfg.id, res[i]);
    if (res[i] && t.add) added.push(t.cfg);
  });
  if (added.length) {
    updateSettings((s) => {
      const have = new Set(s.providers.map((p) => p.id));
      const extra = added.filter((a) => !have.has(a.id));
      return extra.length ? { ...s, providers: [...s.providers, ...extra] } : s;
    });
  }
  scheduleRebuild();
}

/* ───────────── accounts, endpoints, OpenRouter providers */

function setAccount(id: ProviderId, info: AccountInfo | null): void {
  catalogStore.set((s) => ({ ...s, accounts: { ...s.accounts, [id]: info } }));
}

/** def.account() for a provider; stores the result in catalogStore.accounts. Throws on request errors. */
export async function fetchAccount(id: ProviderId): Promise<AccountInfo | null> {
  const r = resolveProvider(id);
  if (!r || !r.def.account) return null;
  try {
    const info = await r.def.account(makeContext(r.cfg, r.def));
    setAccount(id, info);
    return info;
  } catch (e) {
    setAccount(id, null);
    throw e;
  }
}

/** Loads balances for every enabled provider with a key and an account endpoint. */
export async function loadAccounts(): Promise<void> {
  const tasks = enabledConfigs()
    .filter((c) => DEF_BY_KIND[c.kind].account && providerHasKey(c.id) === true)
    .map((c) => track(fetchAccount(c.id).catch(() => null)));
  await Promise.allSettled(tasks);
}

export async function loadEndpoints(ref: ModelRef, force = false): Promise<void> {
  const { providerId, modelId } = parseModelRef(ref);
  const r = resolveProvider(providerId);
  if (!r || !r.def.endpoints) return;
  const cur = catalogStore.get().endpoints[ref];
  const fetchedAt = endpointsFetchedAt.get(ref) ?? 0;
  if (!force && cur && (cur.status === "loading" || (cur.status === "ready" && Date.now() - fetchedAt < ENDPOINTS_TTL_MS))) return;
  const set = (v: CatalogState["endpoints"][string]) => catalogStore.set((s) => ({ ...s, endpoints: { ...s.endpoints, [ref]: v } }));
  set({ status: "loading", data: cur?.data });
  try {
    const data: Endpoint[] = await r.def.endpoints(makeContext(r.cfg, r.def), modelId);
    endpointsFetchedAt.set(ref, Date.now());
    set({ status: "ready", data });
  } catch (e) {
    set({ status: "error", data: cur?.data, error: errText(e) });
  }
}

interface OrProvidersCache {
  fetchedAt: number;
  list: ProviderInfo[];
}

/** OpenRouter /providers (routing UI). */
export async function loadOrProviders(force = false): Promise<void> {
  const orCfg = enabledConfigs().find((c) => c.kind === "openrouter");
  if (!orCfg) return;
  const cached = await kvGet<OrProvidersCache>(OR_PROVIDERS_KEY);
  if (cached?.list?.length && !catalogStore.get().orProviders.length) catalogStore.set((s) => ({ ...s, orProviders: cached.list }));
  if (!force && cached && Date.now() - cached.fetchedAt < OR_PROVIDERS_TTL_MS) return;
  const def = DEF_BY_KIND.openrouter;
  try {
    const j = await makeContext(orCfg, def).fetchJson<{ data?: ProviderInfo[] }>("/providers");
    const list = [...(j?.data ?? [])].filter((p) => p && typeof p.slug === "string").sort((a, b) => a.name.localeCompare(b.name));
    catalogStore.set((s) => ({ ...s, orProviders: list }));
    void kvSet(OR_PROVIDERS_KEY, { fetchedAt: Date.now(), list } satisfies OrProvidersCache);
  } catch {
    /* routing UI falls back to endpoint names */
  }
}

/* ───────────── settings reactivity */

const sigs = new Map<ProviderId, { load: string; view: string }>();
let lastEnrich: boolean | null = null;
let lastHidden: unknown = null;

/** Records the current provider configs as the baseline for change detection. */
export function snapshotConfigs(): void {
  sigs.clear();
  for (const cfg of providerConfigs()) sigs.set(cfg.id, { load: configSig(cfg), view: viewSig(cfg) });
  const s = settings();
  lastEnrich = s.enrichFromOpenRouter !== false;
  lastHidden = s.hiddenModels;
}

/**
 * Called on every settings change: reloads exactly the providers whose config changed (added, enabled, base URL,
 * dialect, headers, manual models), drops removed ones, and re-merges for view-only changes.
 * Returns the ids that were reloaded.
 */
export function onSettingsChanged(onAdded?: (ids: ProviderId[]) => void): ProviderId[] {
  const cfgs = providerConfigs();
  const seen = new Set<ProviderId>();
  const reload: ProviderId[] = [];
  const added: ProviderId[] = [];
  let needRebuild = false;
  for (const cfg of cfgs) {
    seen.add(cfg.id);
    const prev = sigs.get(cfg.id);
    const load = configSig(cfg);
    const view = viewSig(cfg);
    if (!prev) {
      added.push(cfg.id);
      if (cfg.enabled) reload.push(cfg.id);
      needRebuild = true;
    } else if (prev.load !== load) {
      if (cfg.enabled) reload.push(cfg.id);
      generation.set(cfg.id, (generation.get(cfg.id) ?? 0) + 1); // discard in-flight results for the old config
      loading.delete(cfg.id);
      if (!cfg.enabled) errors.delete(cfg.id);
      needRebuild = true;
    } else if (prev.view !== view) needRebuild = true;
    sigs.set(cfg.id, { load, view });
  }
  for (const id of [...sigs.keys()]) {
    if (seen.has(id)) continue;
    sigs.delete(id);
    raw.delete(id);
    errors.delete(id);
    loading.delete(id);
    online.delete(id);
    generation.set(id, (generation.get(id) ?? 0) + 1);
    void kvSet(`catalog:${id}`, undefined);
    needRebuild = true;
  }
  const s = settings();
  const enrich = s.enrichFromOpenRouter !== false;
  if (enrich !== lastEnrich || s.hiddenModels !== lastHidden) {
    needRebuild = true;
    if (enrich && !lastEnrich) void refreshOrIndex(false);
    lastEnrich = enrich;
    lastHidden = s.hiddenModels;
  }
  if (added.length) onAdded?.(added);
  for (const id of reload) {
    const r = resolveProvider(id);
    if (r?.def.local && online.get(id) === false) online.delete(id);
    void fetchProvider(id, true);
  }
  if (reload.some((id) => resolveProvider(id)?.cfg.kind === "openrouter")) refreshOrIndexFromProviders();
  if (needRebuild) scheduleRebuild();
  return reload;
}

/** Re-merges after key status changes (models of providers without keys are not listed). */
export function onKeysChanged(): void {
  scheduleRebuild();
}

export function markReady(): void {
  cachesLoaded = true;
  rebuild();
}

/** Test helper: clears all module state. */
export function resetCatalog(): void {
  raw.clear();
  errors.clear();
  loading.clear();
  online.clear();
  generation.clear();
  endpointsFetchedAt.clear();
  sigs.clear();
  pending.clear();
  orRaw = null;
  orIndex = null;
  orLoading = null;
  cachesLoaded = false;
  rebuildQueued = false;
  lastEnrich = null;
  lastHidden = null;
  catalogStore.set(emptyCatalog());
}

/** Test/inspection helper. */
export function setOrIndexModels(models: ModelInfo[]): void {
  orRaw = { models, fetchedAt: Date.now(), sig: "or" };
  orIndex = buildOrIndex(models);
}
