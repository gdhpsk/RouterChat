// Application bootstrap (SPEC §3.12, §4.7, §5 P99).
// Applies appearance synchronously, runs state bootstrap + migration, initializes providers & dialects,
// constructs the engine, registers all wave-2 modules, installs the keymap, and starts desktop & remote bridges.
// Intentionally registers NO JS onCloseRequested listener (§3.12).
import { registerChat } from "./chat";
import { registerComposer } from "./composer";
import { setEngine } from "./core/engine";
import { providers } from "./providers";
import { registerShell, shellEscape } from "./shell";
import {
  bootstrapState,
  clearLegacyApiKey,
  kvGet,
  kvSet,
  legacyApiKey,
  setOnline,
  updateSettings,
} from "./state/actions";
import { settingsStore } from "./state/stores";
import { loadSettings } from "./storage/settings";
import { applyAppearance, type AppearanceSettings } from "./ui/appearance";
import { installKeymap } from "./ui/registry/keymap";

export type BootProgress = { done: number; total: number };

let appearanceInit = false;
let stopAppearanceMedia: (() => void) | null = null;
let stopAppearanceSub: (() => void) | null = null;

function appearanceKey(s: AppearanceSettings): string {
  return `${s.theme}|${s.accent}|${s.density}|${s.fontScale}|${s.codeFont}|${s.reduceMotion}`;
}

/** Synchronously applies theme/accent/density/motion/fonts before first paint and keeps them live with settingsStore. */
export function initAppearance(): void {
  if (appearanceInit) return;
  appearanceInit = true;
  const initial = loadSettings();
  let lastKey = appearanceKey(initial);
  stopAppearanceMedia = applyAppearance(initial);
  stopAppearanceSub = settingsStore.subscribe(() => {
    const next = settingsStore.get();
    const k = appearanceKey(next);
    if (k === lastKey) return;
    lastKey = k;
    stopAppearanceMedia?.();
    stopAppearanceMedia = applyAppearance(next);
  });
}

let booted = false;
let inflight: Promise<void> | null = null;
let disposers: (() => void)[] = [];
const progressListeners = new Set<(p: BootProgress) => void>();

/** Runs storage bootstrap & migration, then wires providers, engine, registries, keymap, desktop and remote. */
export function bootstrapApp(onProgress?: (p: BootProgress) => void): Promise<void> {
  initAppearance();
  if (booted) return Promise.resolve();
  if (onProgress) progressListeners.add(onProgress);
  if (inflight) {
    return inflight.finally(() => {
      if (onProgress) progressListeners.delete(onProgress);
    });
  }
  inflight = (async () => {
    // Load non-first-paint runtime services in parallel with IndexedDB bootstrap so they stay out of the entry chunk.
    const servicesPromise = Promise.all([
      import("./engine"),
      import("./settings"),
      import("./workspace"),
      import("./library"),
      import("./tune"),
      import("./desktop"),
      import("./remote/bridge"),
    ]);

    await bootstrapState((p) => {
      for (const fn of progressListeners) fn(p);
    });

    const [
      { createEngine },
      { registerSettings },
      { registerWorkspacePanes },
      { registerLibrary },
      { registerTune },
      { startDesktopIntegration },
      { startRemoteBridge },
    ] = await servicesPromise;

    if (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean") {
      setOnline(navigator.onLine);
    }
    if (typeof window !== "undefined") {
      const onOnline = () => setOnline(true);
      const onOffline = () => setOnline(false);
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      disposers.push(() => {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      });
    }

    // Register P17 dialects lazily so they stay out of the entry bundle (§0.1 rule 12).
    providers.registerDialect("anthropic", () => import("./providers/dialects/anthropic").then((m) => m.anthropicAdapter));
    providers.registerDialect("openai-responses", () => import("./providers/dialects/openai-responses").then((m) => m.responsesAdapter));
    providers.registerDialect("gemini", () => import("./providers/dialects/gemini").then((m) => m.geminiAdapter));

    // providers.init sets deps synchronously on tick 0; catalog/key checks run without blocking first paint.
    void providers
      .init({
        getSettings: () => settingsStore.get(),
        updateSettings: (fn) => updateSettings(fn),
        subscribeSettings: (fn) => settingsStore.subscribe(fn),
        kvGet,
        kvSet,
        legacyApiKey,
        clearLegacyApiKey,
        setOnline,
      })
      .catch((e) => console.error("RouterChat: provider init failed", e));

    const eng = createEngine({ providers });
    setEngine(eng);
    disposers.push(() => eng.dispose());

    disposers.push(
      registerShell(),
      registerChat(),
      registerComposer(),
      registerSettings(),
      registerWorkspacePanes(),
      registerLibrary(),
      registerTune(),
      installKeymap({
        getBindings: () => settingsStore.get().keybindings,
        onEscape: shellEscape,
      }),
      startDesktopIntegration(),
      startRemoteBridge(),
    );

    booted = true;
  })()
    .catch((e) => {
      inflight = null;
      throw e;
    })
    .finally(() => {
      if (onProgress) progressListeners.delete(onProgress);
    });
  return inflight;
}

/** Disposes registered listeners/services (HMR / tests). */
export function disposeApp(): void {
  for (const off of disposers.splice(0).reverse()) {
    try {
      off();
    } catch {
      /* ignore */
    }
  }
  stopAppearanceMedia?.();
  stopAppearanceMedia = null;
  stopAppearanceSub?.();
  stopAppearanceSub = null;
  appearanceInit = false;
  booted = false;
  inflight = null;
}
