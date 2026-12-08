/** applyAppearance (§2.20): theme, accent, density, motion, font scale and code font on <html>. */
import type { Settings } from "../core/types";

export type AppearanceSettings = Pick<Settings, "theme" | "accent" | "density" | "fontScale" | "codeFont" | "reduceMotion">;

const DARK_Q = "(prefers-color-scheme: dark)";
const MOTION_Q = "(prefers-reduced-motion: reduce)";
const DEFAULT_MONO = '"Cascadia Code", "JetBrains Mono", Consolas, ui-monospace, monospace';
const ACCENTS = new Set(["indigo", "blue", "teal", "orange", "pink"]);

function mql(q: string): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(q) : null;
}

/** pure resolution of the attributes (exported for tests and the quick window) */
export function resolveAppearance(s: AppearanceSettings, systemDark: boolean, systemReduce: boolean): { theme: "light" | "dark"; accent: string; density: "comfortable" | "compact"; motion: "reduce" | "full"; fontScale: number; mono: string | null } {
  const theme = s.theme === "system" ? (systemDark ? "dark" : "light") : s.theme;
  const motion = s.reduceMotion === "on" || (s.reduceMotion === "system" && systemReduce) ? "reduce" : "full";
  const fs = Number.isFinite(s.fontScale) ? Math.min(1.25, Math.max(0.875, s.fontScale)) : 1;
  return { theme, accent: ACCENTS.has(s.accent) ? s.accent : "indigo", density: s.density === "compact" ? "compact" : "comfortable", motion, fontScale: fs, mono: sanitizeFont(s.codeFont) };
}

/** user font name → CSS font-family list with the default mono stack as fallback; null = default */
export function sanitizeFont(name: string | null | undefined): string | null {
  const clean = (name ?? "").replace(/["'\\;{}<>]/g, "").trim();
  if (!clean) return null;
  return `"${clean}", ${DEFAULT_MONO}`;
}

/** Sets data-theme/accent/density/motion, --font-scale and --font-mono. Returns unsubscribe for system listeners. */
export function applyAppearance(s: AppearanceSettings): () => void {
  if (typeof document === "undefined") return () => {};
  const root = document.documentElement;
  const dark = mql(DARK_Q);
  const reduce = mql(MOTION_Q);
  const apply = () => {
    const r = resolveAppearance(s, dark?.matches ?? false, reduce?.matches ?? false);
    root.dataset.theme = r.theme;
    root.dataset.accent = r.accent;
    root.dataset.density = r.density;
    root.dataset.motion = r.motion;
    root.style.setProperty("--font-scale", String(r.fontScale));
    if (r.mono) root.style.setProperty("--font-mono", r.mono);
    else root.style.removeProperty("--font-mono");
  };
  apply();
  const subs: (() => void)[] = [];
  if (s.theme === "system" && dark) {
    dark.addEventListener("change", apply);
    subs.push(() => dark.removeEventListener("change", apply));
  }
  if (s.reduceMotion === "system" && reduce) {
    reduce.addEventListener("change", apply);
    subs.push(() => reduce.removeEventListener("change", apply));
  }
  return () => {
    for (const u of subs) u();
  };
}
