// Inspector frame model (§2.1, §2.7): breakpoints, widths, tab selection and stable per-pane shortcuts. Pure.

export type Breakpoint = "wide" | "mid" | "narrow";

/** ≥1280 all docked · 1024–1279 inspector overlays as a sheet · <1024 icon rail + full-height inspector overlay */
export function breakpointFor(width: number): Breakpoint {
  if (width >= 1280) return "wide";
  if (width >= 1024) return "mid";
  return "narrow";
}

export const INSPECTOR_MIN = 320;
export const INSPECTOR_MAX = 560;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 360;
/** icons-only tabs below this inspector width (§2.7) */
export const TABS_COLLAPSE_AT = 420;

/** resizer bounds: 320–560, or up to 60 % of the window for `wide` panes (Artifacts) */
export function inspectorBounds(windowWidth: number, wide: boolean): { min: number; max: number } {
  const max = wide ? Math.max(INSPECTOR_MAX, Math.floor(windowWidth * 0.6)) : INSPECTOR_MAX;
  return { min: INSPECTOR_MIN, max };
}

/** the main column's minimum width (--content-min) */
export const CONTENT_MIN = 520;

/** limit the max width to the room left for a docked inspector, never below the minimum */
export function dockedBounds(b: { min: number; max: number }, available: number): { min: number; max: number } {
  return { min: b.min, max: Math.max(b.min, Math.min(b.max, Math.floor(available))) };
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(v)));
}

/**
 * Stable shortcut per pane id (§2.7), independent of the pane's visible position and of the mode.
 * The registered `pane.<id>` command's effective binding wins when one exists (the user may rebind it).
 */
export const PANE_SHORTCUTS: Readonly<Record<string, string>> = {
  files: "Alt+1",
  changes: "Alt+2",
  plan: "Alt+3",
  terminal: "Alt+4",
  tune: "Alt+5",
  artifacts: "Alt+6",
  info: "Alt+7",
};

/** `effective` returns the command's current keys, or null when no `pane.<id>` command is registered */
export function paneShortcut(id: string, effective?: (commandId: string) => string[] | null): string | undefined {
  const keys = effective ? effective(`pane.${id}`) : null;
  if (keys === null) return PANE_SHORTCUTS[id];
  if (!keys.length) return undefined; // the user unbound it
  // prefer the Alt+n binding when the pane has several (terminal: Ctrl+` and Alt+4)
  return keys.find((k) => /^Alt\+\d$/.test(k)) ?? keys[0];
}

/** selected tab for a mode: the remembered one when available in this mode, else the first pane */
export function selectedPane(panes: readonly { id: string }[], remembered: string | undefined): string | null {
  if (!panes.length) return null;
  if (remembered && panes.some((p) => p.id === remembered)) return remembered;
  return panes[0].id;
}

/** whether `id` can be shown in the given mode's pane list */
export function paneAvailable(panes: readonly { id: string }[], id: string): boolean {
  return panes.some((p) => p.id === id);
}
