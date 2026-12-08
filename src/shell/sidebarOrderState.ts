// The sidebar's currently displayed conversation order (published by the Sidebar; read by Ctrl+Shift+[ / ]).
import { selectSidebarGroups } from "../state/selectors";
import { convStore, libraryStore, runStore, settingsStore, uiStore } from "../state/stores";
import { visibleConvOrder } from "./model/sidebarOrder";
import { shellStore } from "./store";

let current: string[] | null = null;

export function setSidebarVisibleOrder(order: string[] | null): void {
  current = order;
}

/** displayed order when the sidebar is mounted, else the live order of the current view */
export function sidebarVisibleOrder(): string[] {
  if (current) return current;
  const ui = uiStore.get();
  const sh = shellStore.get();
  const groups = selectSidebarGroups(ui.view, convStore.get(), settingsStore.get(), libraryStore.get(), runStore.get(), { showArchived: false, tag: ui.tagFilter });
  return visibleConvOrder(groups, sh.collapsed);
}
