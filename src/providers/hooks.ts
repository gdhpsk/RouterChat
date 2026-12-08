// React hooks over the provider layer (the only provider file that uses React, SPEC §0.1 rule 10).
import { useEffect } from "react";
import type { Endpoint, ModelInfo, ModelRef, ProviderId } from "../core/types";
import { useStore } from "../state/createStore";
import { catalogStore, loadEndpoints } from "./catalog";
import { keyStore, providerHasKey } from "./keys";
import type { CatalogState, ProviderStatus } from "./types";

/** Selects a slice of the catalog; re-renders only when `equal(prev, next)` is false. */
export function useCatalog<S>(selector: (s: CatalogState) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(catalogStore, selector, equal);
}

export function useModel(ref: ModelRef | null | undefined): ModelInfo | undefined {
  return useStore(catalogStore, (s) => (ref ? s.byRef[ref] : undefined));
}

export interface EndpointsState {
  status: "idle" | "loading" | "ready" | "error";
  data: Endpoint[] | null;
  error?: string;
}

const IDLE: EndpointsState = { status: "idle", data: null };
const cache = new WeakMap<object, EndpointsState>();

/** OpenRouter endpoints for a ref (loads on mount / ref change; non-OpenRouter refs stay idle). */
export function useEndpoints(ref: ModelRef | null | undefined): EndpointsState {
  const entry = useStore(catalogStore, (s) => (ref ? s.endpoints[ref] : undefined));
  useEffect(() => {
    if (ref) void loadEndpoints(ref);
  }, [ref]);
  if (!entry) return IDLE;
  let v = cache.get(entry);
  if (!v) {
    v = { status: entry.status, data: entry.data ?? null, error: entry.error };
    cache.set(entry, v);
  }
  return v;
}

export function useProviderStatus(id: ProviderId | null | undefined): ProviderStatus | undefined {
  return useStore(catalogStore, (s) => (id ? s.status[id] : undefined));
}

/** null until key status is known (avoids flashing the "no key" card). */
export function useProviderHasKey(id: ProviderId | null | undefined): boolean | null {
  // subscribe to key status and to settings-driven catalog rebuilds (provider config changes)
  useStore(keyStore, (s) => s);
  useStore(catalogStore, (s) => (id ? s.status[id] : undefined));
  return id ? providerHasKey(id) : null;
}
