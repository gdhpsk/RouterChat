/** Inspector pane registry (§4.6.3). */
import { useCallback, useSyncExternalStore, type ComponentType } from "react";
import type { IconName } from "../icons";

export interface PaneProps {
  convId: string | null;
  active: boolean;
}

export interface PaneDef {
  id: string;
  title: string;
  icon: IconName;
  modes: ("chat" | "workspace")[];
  order: number;
  /** order override per mode (Info is 15 in Chat, 70 in Workspace) */
  orderByMode?: Partial<Record<"chat" | "workspace", number>>;
  /** may be resized up to 60 % of the window and offers Fullscreen (Artifacts) */
  wide?: boolean;
  /** may be React.lazy */
  component: ComponentType<PaneProps>;
  /** called inside a hook-safe subscriber; keep cheap */
  badge?: (convId: string | null) => string | number | null;
  /** subscribe for badge re-render */
  subscribe?: (fn: () => void) => () => void;
}

const panes = new Map<string, PaneDef>();
const listeners = new Set<() => void>();
let version = 0;
const byModeCache = new Map<string, { version: number; list: PaneDef[] }>();

function emit(): void {
  version++;
  for (const l of [...listeners]) l();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function registerPane(def: PaneDef): () => void {
  if (panes.has(def.id)) {
    const msg = `pane "${def.id}" is already registered`;
    if (import.meta.env?.DEV) throw new Error(msg);
    console.error(`[panes] ${msg}`);
    return () => {};
  }
  panes.set(def.id, def);
  emit();
  return () => {
    if (panes.get(def.id) === def) {
      panes.delete(def.id);
      emit();
    }
  };
}

export function paneOrder(def: PaneDef, mode: "chat" | "workspace"): number {
  return def.orderByMode?.[mode] ?? def.order;
}

/** panes available in `mode`, sorted by (per-mode) order; stable reference until the registry changes */
export function getPanes(mode: "chat" | "workspace"): PaneDef[] {
  const c = byModeCache.get(mode);
  if (c && c.version === version) return c.list;
  const list = [...panes.values()].filter((p) => p.modes.includes(mode)).sort((a, b) => paneOrder(a, mode) - paneOrder(b, mode) || a.id.localeCompare(b.id));
  byModeCache.set(mode, { version, list });
  return list;
}

export function getPane(id: string): PaneDef | undefined {
  return panes.get(id);
}

export function usePanes(mode: "chat" | "workspace"): PaneDef[] {
  const get = useCallback(() => getPanes(mode), [mode]);
  return useSyncExternalStore(subscribe, get, get);
}

/** re-renders when the pane's badge source changes */
export function usePaneBadge(def: PaneDef | undefined, convId: string | null): string | number | null {
  const sub = useCallback((fn: () => void) => (def?.subscribe ? def.subscribe(fn) : () => {}), [def]);
  const get = () => (def?.badge ? def.badge(convId) : null);
  return useSyncExternalStore(sub, get, get);
}

let opener: ((id: string) => void) | null = null;

/** P09 installs the opener (which uses setInspector from src/state/ui.ts). */
export function setPaneOpener(fn: (id: string) => void): void {
  opener = fn;
}

export function openPane(id: string): void {
  if (!opener) {
    console.warn(`[panes] openPane("${id}") before setPaneOpener`);
    return;
  }
  opener(id);
}
