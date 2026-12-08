// Shell-local UI state (transient chrome state that is not part of uiStore). Written only through the functions below.
import { createStore, useStore } from "../state/createStore";
import type { GitSummary } from "./model/breadcrumb";

export interface ShellState {
  /** Agents sheet (Ctrl+Shift+A) */
  agentsOpen: boolean;
  /** title-bar inline rename of the active conversation */
  renaming: boolean;
  /** title-bar Tags… popover */
  tagsOpen: boolean;
  /** title-bar usage popover */
  usageOpen: boolean;
  /** "Move to project" dialog for these conversation ids */
  moveToProject: string[] | null;
  /** project editor slot (null projectId = new project) */
  projectEditor: { projectId: string | null } | null;
  /** workspace settings slot for this folder */
  workspaceSettings: string | null;
  /** wsKey(path) → exists (absent = unknown) */
  folders: Record<string, boolean>;
  /** wsKey(path) → git summary (null = not a repo / git missing) */
  git: Record<string, GitSummary | null>;
  /** background commands stopped by the last exit (shown once) */
  interrupted: string[];
  /** time of the first Esc of a double-Esc stop, or null */
  escArmedAt: number | null;
  /** narrow window: the full sidebar is shown over the icon rail */
  railOpen: boolean;
  /** last opened conversations, most recent first (palette "Recent") */
  recent: string[];
  /** collapsed sidebar groups */
  collapsed: Record<string, boolean>;
  showArchived: boolean;
  /** bumped on every sidebar re-order trigger (§2.3) */
  orderEpoch: number;
  /** epoch value that must be applied even while the sidebar is hovered (view switch / create) */
  forceEpoch: number;
  /** dismissed attention items (key → true) for this session */
  dismissed: Record<string, true>;
  /** today's / this month's spend when a budget is configured */
  spend: { day: number; month: number; estimated: boolean } | null;
  /** sidebar row being renamed inline */
  sidebarRename: string | null;
  /** inspector overlay (window < 1280): open state is uiStore.inspector.open; this hides it transiently */
  updateDismissed: string | null;
}

export const shellStore = createStore<ShellState>({
  agentsOpen: false,
  renaming: false,
  tagsOpen: false,
  usageOpen: false,
  moveToProject: null,
  projectEditor: null,
  workspaceSettings: null,
  folders: {},
  git: {},
  interrupted: [],
  escArmedAt: null,
  railOpen: false,
  recent: [],
  collapsed: {},
  showArchived: false,
  orderEpoch: 0,
  forceEpoch: 0,
  dismissed: {},
  spend: null,
  sidebarRename: null,
  updateDismissed: null,
});

export function useShell<S>(selector: (s: ShellState) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(shellStore, selector, equal);
}

export function patchShell(patch: Partial<ShellState> | ((s: ShellState) => Partial<ShellState>)): void {
  shellStore.set((s) => {
    const p = typeof patch === "function" ? patch(s) : patch;
    let changed = false;
    for (const k in p) {
      if (!Object.is((p as Record<string, unknown>)[k], (s as unknown as Record<string, unknown>)[k])) {
        changed = true;
        break;
      }
    }
    return changed ? { ...s, ...p } : s;
  });
}

/** request a sidebar re-order (§2.3 triggers). `force` applies even while hovered (view switch, creating a conversation). */
export function bumpOrder(force = false): void {
  shellStore.set((s) => {
    const orderEpoch = s.orderEpoch + 1;
    return { ...s, orderEpoch, forceEpoch: force ? orderEpoch : s.forceEpoch };
  });
}

export function dismissAttention(key: string): void {
  shellStore.set((s) => (s.dismissed[key] ? s : { ...s, dismissed: { ...s.dismissed, [key]: true } }));
}

export function pushRecent(id: string): void {
  shellStore.set((s) => {
    if (s.recent[0] === id) return s;
    return { ...s, recent: [id, ...s.recent.filter((x) => x !== id)].slice(0, 20) };
  });
}
