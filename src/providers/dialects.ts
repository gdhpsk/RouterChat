// Dialect adapter registry (SPEC §3.5 item 2). Adapters register a loader; loaded adapters are cached so
// synchronous callers (previewWire) can use them.
import type { Dialect } from "../core/types";
import type { DialectAdapter } from "./types";

const loaders = new Map<Dialect, () => Promise<DialectAdapter>>();
const loaded = new Map<Dialect, DialectAdapter>();
const loadingMap = new Map<Dialect, Promise<DialectAdapter>>();
const listeners = new Set<() => void>();

export function registerDialect(dialect: Dialect, loader: () => Promise<DialectAdapter>): void {
  loaders.set(dialect, loader);
  loaded.delete(dialect);
  loadingMap.delete(dialect);
  for (const l of [...listeners]) l();
}

/** Registers an adapter that is already loaded (built-in openai-chat). */
export function registerLoadedDialect(adapter: DialectAdapter): void {
  loaders.set(adapter.dialect, async () => adapter);
  loaded.set(adapter.dialect, adapter);
  loadingMap.delete(adapter.dialect);
}

export function isDialectRegistered(dialect: Dialect): boolean {
  return loaders.has(dialect);
}

export function registeredDialects(): Dialect[] {
  return [...loaders.keys()];
}

export function getLoadedAdapter(dialect: Dialect): DialectAdapter | undefined {
  return loaded.get(dialect);
}

export function loadAdapter(dialect: Dialect): Promise<DialectAdapter> {
  const hit = loaded.get(dialect);
  if (hit) return Promise.resolve(hit);
  const inflight = loadingMap.get(dialect);
  if (inflight) return inflight;
  const loader = loaders.get(dialect);
  if (!loader) return Promise.reject(new Error(`Dialect "${dialect}" is not registered`));
  const p = loader().then(
    (a) => {
      loaded.set(dialect, a);
      loadingMap.delete(dialect);
      return a;
    },
    (e) => {
      loadingMap.delete(dialect);
      throw e;
    },
  );
  loadingMap.set(dialect, p);
  return p;
}

/** Loads every registered adapter in the background (idle after startup). */
export function preloadAdapters(): void {
  for (const d of loaders.keys()) loadAdapter(d).catch(() => undefined);
}

export function onDialectsChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
