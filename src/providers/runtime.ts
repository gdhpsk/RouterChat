// Holds the ProvidersDeps injected at init (P99 bootstrap). Before init (and in unit tests that
// don't call setDeps) a minimal in-memory fallback is used so pure helpers keep working.
import type { ProviderConfig, Settings } from "../core/types";
import type { ProvidersDeps } from "./types";

export const DEFAULT_PROVIDERS: ProviderConfig[] = [
  { id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true, headers: { "X-Title": "RouterChat" } },
];

/** Settings fields the provider layer reads. */
export type ProviderSettings = Pick<
  Settings,
  "providers" | "enrichFromOpenRouter" | "hiddenModels" | "preferDirect" | "utilityModel" | "defaultModels" | "familyRoutes"
>;

const FALLBACK: ProviderSettings = {
  providers: DEFAULT_PROVIDERS,
  enrichFromOpenRouter: true,
  hiddenModels: [],
  preferDirect: true,
  utilityModel: null,
  defaultModels: { chat: "openrouter:openai/gpt-4o-mini", workspace: "openrouter:anthropic/claude-sonnet-4.5" },
  familyRoutes: {},
};

let deps: ProvidersDeps | null = null;
let lastOnline: boolean | null = null;

export function setDeps(d: ProvidersDeps | null): void {
  deps = d;
  lastOnline = null;
}

export function getDeps(): ProvidersDeps | null {
  return deps;
}

export function settings(): ProviderSettings {
  if (!deps) return FALLBACK;
  const s = deps.getSettings();
  return s ?? FALLBACK;
}

export function providerConfigs(): ProviderConfig[] {
  const list = settings().providers;
  return Array.isArray(list) ? list : DEFAULT_PROVIDERS;
}

export function updateSettings(fn: (s: Settings) => Settings): void {
  deps?.updateSettings(fn);
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  if (!deps) return undefined;
  try {
    return await deps.kvGet<T>(key);
  } catch {
    return undefined;
  }
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  if (!deps) return;
  try {
    await deps.kvSet(key, value);
  } catch {
    /* cache writes are best effort */
  }
}

/** Reports cloud reachability; only forwards changes. */
export function reportOnline(online: boolean): void {
  if (!deps || lastOnline === online) return;
  lastOnline = online;
  try {
    deps.setOnline(online);
  } catch {
    /* ignore */
  }
}
