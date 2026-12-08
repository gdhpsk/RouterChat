// P03 public surface: `providers: ProvidersApi`, `catalogStore`, hooks, curated models and fetchBinary (SPEC §4.4).
import type { AuthStyle, Dialect, ModelInfo, ProviderId } from "../core/types";
import "./registry"; // registers the built-in openai-chat adapter
import { buildChatRequest } from "./canonical";
import {
  catalogStore, fetchAccount, fetchProvider, getModel, loadAccounts, loadCaches, loadEndpoints, loadOrProviders, markReady,
  onKeysChanged, onSettingsChanged, probeLocal, rebuildNow, refreshStale, reloadCatalog, resetCatalog, snapshotConfigs, track, whenIdle,
} from "./catalog";
import { baseHeaders, makeContext } from "./context";
import { curatedModels } from "./curated";
import { loadAdapter, preloadAdapters, registerDialect as registerDialectLoader } from "./dialects";
import { toProviderError } from "./errors";
import {
  applyAuth, keyBackend, keyStore, migrateLegacyKey, providerHasKey, rebindStoredKey, refreshKeyStatus, removeKey, resetKeyState, storeKey,
} from "./keys";
import { DEF_BY_KIND, formatModelRef, getProviderDef, listProviderDefs, parseModelRef, resolveProvider } from "./registry";
import { estimateCost } from "./pricing";
import { previewWire, runModel, runUtility } from "./run";
import { getDeps, providerConfigs, setDeps, updateSettings } from "./runtime";
import { fetchRaw } from "./transport";
import type { AccountInfo, DialectAdapter, ProvidersApi, ProvidersDeps, WireRequest } from "./types";

let initPromise: Promise<void> | null = null;
let initDone = false;
const unsubscribers: (() => void)[] = [];

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Adds a built-in provider to settings.providers (enabled) when a key is set for an unconfigured one. */
function ensureConfigured(id: ProviderId): void {
  if (providerConfigs().some((p) => p.id === id)) return;
  const def = DEF_BY_KIND[id as keyof typeof DEF_BY_KIND];
  if (!def) return;
  updateSettings((s) => (s.providers.some((p) => p.id === id) ? s : { ...s, providers: [...s.providers, { id, kind: def.kind, label: def.label, enabled: true }] }));
}

async function init(deps: ProvidersDeps): Promise<void> {
  if (initPromise && getDeps() === deps) return initPromise;
  for (const u of unsubscribers.splice(0)) u();
  setDeps(deps);
  initDone = false;
  initPromise = (async () => {
    snapshotConfigs();
    unsubscribers.push(
      deps.subscribeSettings(() => {
        onSettingsChanged((added) => {
          void refreshKeyStatus(added).then(onKeysChanged);
        });
      }),
    );
    unsubscribers.push(keyStore.subscribe(onKeysChanged));
    const keysTask = (async () => {
      await migrateLegacyKey();
      await refreshKeyStatus();
    })();
    const probeTask = probeLocal().catch(() => undefined);
    // the openai-chat adapter is a lazy chunk; have it ready (previewWire is synchronous) by the time we're ready
    await Promise.allSettled([keysTask, loadCaches(), loadAdapter("openai-chat")]);
    markReady();
    initDone = true;
    // background: refresh stale catalogs (SWR), balances, OpenRouter routing data, lazy adapters
    void track(
      (async () => {
        await probeTask;
        await refreshStale();
        await loadAccounts();
        await loadOrProviders();
        preloadAdapters();
      })(),
    );
  })();
  return initPromise;
}

async function setKey(providerId: ProviderId, key: string): Promise<{ ok: boolean; error?: string; account?: AccountInfo | null }> {
  const r = resolveProvider(providerId);
  if (!r) return { ok: false, error: `Unknown provider "${providerId}"` };
  if (!key.trim()) return { ok: false, error: "Enter a key first." };
  try {
    await storeKey(providerId, key);
  } catch (e) {
    return { ok: false, error: `Couldn't store the key: ${errText(e)}` };
  }
  ensureConfigured(providerId);
  try {
    let account: AccountInfo | null = null;
    if (r.def.account) account = await fetchAccount(providerId);
    else await r.def.listModels(makeContext(r.cfg, r.def));
    void fetchProvider(providerId, true);
    return { ok: true, account };
  } catch (e) {
    const pe = toProviderError(e);
    if (pe.code === "auth") {
      await removeKey(providerId).catch(() => undefined);
      return { ok: false, error: `${r.cfg.label} rejected the key. ${pe.message}`.trim() };
    }
    void fetchProvider(providerId, true);
    return { ok: true, error: `Saved, but couldn't verify the key: ${pe.message}` };
  }
}

async function deleteKey(providerId: ProviderId): Promise<void> {
  await removeKey(providerId);
  catalogStore.set((s) => ({ ...s, accounts: { ...s.accounts, [providerId]: null } }));
  rebuildNow();
}

async function rebindKey(providerId: ProviderId, origin: string): Promise<{ ok: boolean; error?: string }> {
  const res = await rebindStoredKey(providerId, origin);
  if (res.ok) void fetchProvider(providerId, true);
  rebuildNow();
  return res;
}

function registerDialect(dialect: Dialect, loader: () => Promise<DialectAdapter>): void {
  registerDialectLoader(dialect, loader);
  if (initDone) setTimeout(preloadAdapters, 0);
  rebuildNow();
}

export const providers: ProvidersApi = {
  init,
  runModel,
  runUtility,
  buildChatRequest,
  previewWire,
  parseModelRef: (ref) => parseModelRef(ref),
  formatModelRef,
  getModel,
  getProviderDef,
  listProviderDefs,
  providerHasKey,
  reloadCatalog,
  loadEndpoints,
  account: fetchAccount,
  setKey,
  deleteKey,
  rebindKey,
  keyBackend,
  estimateCost: (stats, model: ModelInfo | undefined) => estimateCost(stats, model),
  registerDialect,
};

/** Binary request through net_fetch (`responseType:"base64"`): click-to-load images, https image ingest, voice upload. */
export async function fetchBinary(
  url: string,
  opts: { providerId?: ProviderId; method?: "GET" | "POST"; headers?: Record<string, string>; bodyBase64?: string } = {},
): Promise<{ status: number; mime: string; base64: string }> {
  const r = opts.providerId ? resolveProvider(opts.providerId) : undefined;
  let auth: { providerId: ProviderId; style: AuthStyle } | null = null;
  let headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (r) {
    auth = { providerId: r.cfg.id, style: r.def.auth };
    headers = { ...baseHeaders(r.cfg, r.def), ...headers };
  }
  let wire: WireRequest = { url, method: opts.method ?? (opts.bodyBase64 ? "POST" : "GET"), headers, framing: "none", auth, debugBody: null };
  if (opts.bodyBase64 !== undefined) wire.bodyBase64 = opts.bodyBase64;
  if (r) wire = applyAuth(wire, r.cfg, r.def);
  const res = await fetchRaw(wire, { responseType: "base64", timeoutMs: 120_000 });
  const mime = (res.headers["content-type"] ?? "application/octet-stream").split(";")[0].trim().toLowerCase();
  return { status: res.status, mime, base64: res.bodyBase64 ?? "" };
}

/** Test helper: drops all provider-layer state (subscriptions, caches, key status). */
export function resetProviders(): void {
  for (const u of unsubscribers.splice(0)) u();
  initPromise = null;
  initDone = false;
  setDeps(null);
  resetCatalog();
  resetKeyState();
}

export { catalogStore, curatedModels, whenIdle, refreshStale, loadEndpoints };
export { refreshLocal } from "./catalog";
export { useCatalog, useModel, useEndpoints, useProviderStatus, useProviderHasKey } from "./hooks";
export type { EndpointsState } from "./hooks";
export type { CuratedModel } from "./curated";
export { keyStore } from "./keys";
export type { KeyState, SecretStatus } from "./keys";
export { ProviderError } from "./types";
export type {
  AccountInfo, CanonicalParams, CatalogState, ChatRequest, DialectAdapter, ParamSupport, ParserOut, ProviderContext, ProviderDef,
  ProviderErrorCode, ProviderQuirks, ProviderStatus, ProvidersApi, ProvidersDeps, RunModelArgs, RunModelResult, StreamParser, ToolDef,
  WireRequest,
} from "./types";
export { isUnencryptedUrl, isLoopbackUrl, originOf } from "./util";
export { normalizeRef, suggestProviderId, isKnownProviderId } from "./lookup";
export { normaliseSlug, familyKey } from "./catalog";
export { normalisePricing } from "./pricing";
