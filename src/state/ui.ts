// UI actions (§4.2): the only way to change uiStore (besides setActive in actions.ts). No hooks here.
import type { ConvMode, LibraryTab, ModelPurpose, ModelRef, SettingsSection } from "../core/types";
import { deepestLeaf, isOnPath } from "../core/tree";
import { convStore, msgStore, uiStore, type Overlay, type Page, type UiState } from "./stores";
import { ensureMessages, openViewTarget, saveLayout, setActive, setLeaf } from "./actions";

/** opens lastActive[view] / most recent / empty state (§1.2) */
export function setView(view: ConvMode): void {
  uiStore.set((s) => (s.view === view ? s : { ...s, view, selection: [] }));
  openViewTarget(view);
  saveLayout();
}

export function openPage(page: Page): void {
  uiStore.set((s) => ({ ...s, page, palette: s.palette.open ? { open: false, query: "" } : s.palette }));
}

/** back to { kind: "app" } */
export function closePage(): void {
  uiStore.set((s) => (s.page.kind === "app" ? s : { ...s, page: { kind: "app" } }));
}

export function openSettings(section: SettingsSection = "general", anchor?: string): void {
  openPage(anchor ? { kind: "settings", section, anchor } : { kind: "settings", section });
}

export function openLibrary(tab: LibraryTab = "assistants", itemId?: string): void {
  openPage(itemId ? { kind: "library", tab, itemId } : { kind: "library", tab });
}

/* overlays that resolve a promise (pickModel, confirm) settle when they close without an answer */
const settlers = new WeakMap<Overlay, () => void>();

function settle(o: Overlay | null): void {
  if (!o) return;
  const f = settlers.get(o);
  if (f) {
    settlers.delete(o);
    f();
  }
}

export function openOverlay(o: Overlay): void {
  const prev = uiStore.get().overlay;
  uiStore.set((s) => ({ ...s, overlay: o }));
  if (prev && prev !== o) settle(prev);
}

export function closeOverlay(): void {
  const prev = uiStore.get().overlay;
  if (!prev) return;
  uiStore.set((s) => ({ ...s, overlay: null }));
  settle(prev);
}

/** opens the full picker for a purpose and resolves with the chosen ref, or null if dismissed */
export function pickModel(purpose: ModelPurpose, opts?: { current?: ModelRef; convId?: string | null }): Promise<ModelRef | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: ModelRef | null) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    const o: Overlay = {
      kind: "model-picker",
      convId: opts?.convId ?? null,
      purpose,
      ...(opts?.current ? { current: opts.current } : {}),
      onPick: (ref) => {
        finish(ref);
        if (uiStore.get().overlay === o) closeOverlay();
      },
    };
    settlers.set(o, () => finish(null));
    openOverlay(o);
  });
}

export function confirm(o: { title: string; message: string; confirmLabel: string; danger?: boolean; requireText?: string }): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    const ov: Overlay = {
      kind: "confirm",
      ...o,
      onConfirm: () => {
        finish(true);
        if (uiStore.get().overlay === ov) closeOverlay();
      },
    };
    settlers.set(ov, () => finish(false));
    openOverlay(ov);
  });
}

export function setPalette(open: boolean, query?: string): void {
  uiStore.set((s) => {
    const next = { open, query: open ? (query ?? s.palette.query) : "" };
    return next.open === s.palette.open && next.query === s.palette.query ? s : { ...s, palette: next };
  });
}

export function setSidebar(patch: Partial<UiState["sidebar"]>): void {
  uiStore.set((s) => ({ ...s, sidebar: { ...s.sidebar, ...patch } }));
  saveLayout();
}

export function setInspector(mode: ConvMode, patch: { open?: boolean; tab?: string; width?: number; fullscreen?: boolean }): void {
  uiStore.set((s) => ({
    ...s,
    inspector: {
      open: patch.open === undefined ? s.inspector.open : { ...s.inspector.open, [mode]: patch.open },
      tab: patch.tab === undefined ? s.inspector.tab : { ...s.inspector.tab, [mode]: patch.tab },
      width: patch.width ?? s.inspector.width,
      fullscreen: patch.fullscreen ?? s.inspector.fullscreen,
    },
  }));
  saveLayout();
}

export function setSelection(ids: string[]): void {
  uiStore.set((s) => ({ ...s, selection: ids }));
}

export function setTagFilter(tag: string | null): void {
  uiStore.set((s) => ({ ...s, tagFilter: tag }));
}

export function requestComposerFocus(): void {
  uiStore.set((s) => ({ ...s, focusComposer: s.focusComposer + 1 }));
}

/** setActive if needed + flash; switches to the branch containing the message when it is not on the visible path */
export function highlightMessage(convId: string, msgId: string): void {
  const run = async () => {
    if (uiStore.get().activeId !== convId) await setActive(convId);
    else await ensureMessages(convId);
    const conv = convStore.get().byId[convId];
    const entry = msgStore.get().byConv[convId];
    if (conv && entry?.byId[msgId] && !isOnPath(entry.byId, conv.currentLeafId, msgId)) setLeaf(convId, deepestLeaf(entry.byId, msgId));
    uiStore.set((s) => ({ ...s, page: s.page.kind === "app" ? s.page : { kind: "app" }, highlight: { convId, msgId, at: Date.now() } }));
  };
  void run();
}

/** also opens the Artifacts pane */
export function openArtifact(id: string | null, version?: number | null): void {
  uiStore.set((s) => {
    const next: UiState = { ...s, artifact: { id, version: version ?? null } };
    if (id) next.inspector = { ...s.inspector, open: { ...s.inspector.open, [s.view]: true }, tab: { ...s.inspector.tab, [s.view]: "artifacts" } };
    return next;
  });
  saveLayout();
}

export function setNotice(n: UiState["notice"]): void {
  uiStore.set((s) => ({ ...s, notice: n }));
}

export function setUpdateAvailable(u: UiState["update"]): void {
  uiStore.set((s) => ({ ...s, update: u }));
}

export function setDesktopStatus(patch: Partial<UiState["desktop"]>): void {
  uiStore.set((s) => ({ ...s, desktop: { ...s.desktop, ...patch } }));
}
