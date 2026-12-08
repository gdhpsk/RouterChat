/**
 * Layers (§4.6.1): every menu, popover, dialog, sheet, palette, toast and tooltip renders through
 * `Layer` — a portal into `#rc-layers` that sits on the layer stack while mounted.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { allocateLayerId, keymapHandlesEscape, layerStack, type LayerHandle, type LayerZ } from "./layerStack";

export type { LayerHandle, LayerZ } from "./layerStack";

/** Base numeric z-index per layer kind (matches --z-* tokens). */
export const BASE_Z: Record<LayerZ, number> = {
  dropdown: 30,
  sheet: 40,
  dialog: 50,
  palette: 60,
  toast: 70,
  tooltip: 80,
};

/** Computed z-index of the innermost enclosing Layer (0 = outside any layer). */
export const LayerZContext = createContext<number>(0);

/** Computes a layer's effective z-index so nested layers always paint above their parent layer. */
export function computeLayerZ(z: LayerZ, parentZ: number): number {
  return z === "toast" || z === "tooltip"
    ? Math.max(BASE_Z[z], parentZ + 10)
    : Math.max(BASE_Z[z], parentZ + 1);
}

/** id of the innermost Layer a component renders in (null = not in a layer) */
export const LayerContext = createContext<number | null>(null);
export function useLayerId(): number | null {
  return useContext(LayerContext);
}

export const layers: { isAnyOpen(): boolean; top(): LayerHandle | null; closeTop(): boolean; subscribe(fn: () => void): () => void } = {
  isAnyOpen: () => layerStack.isAnyOpen(),
  top: () => layerStack.top(),
  closeTop: () => layerStack.closeTop(),
  subscribe: (fn) => layerStack.subscribe(fn),
};

/** re-renders when the set of open (non-passive) layers changes */
export function useAnyLayerOpen(): boolean {
  return useSyncExternalStore(layerStack.subscribe, layerStack.isAnyOpen, layerStack.isAnyOpen);
}

export function getLayerRoot(): HTMLElement {
  let el = document.getElementById("rc-layers");
  if (!el) {
    el = document.createElement("div");
    el.id = "rc-layers";
    document.body.appendChild(el);
  }
  el.style.position = "relative";
  el.style.zIndex = "100";
  return el;
}

const FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"]), [contenteditable=""], [contenteditable="true"]';

export function focusableIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.hasAttribute("inert") && el.getAttribute("aria-hidden") !== "true" && el.getClientRects().length > 0,
  );
}

/** true when `target` is inside a layer stacked above layer `id` */
export function isInLayerAbove(target: EventTarget | null, id: number | null): boolean {
  if (!(target instanceof Element)) return false;
  const host = target.closest<HTMLElement>("[data-layer-id]");
  if (!host) return false;
  const other = Number(host.dataset.layerId);
  if (id === null) return true;
  if (other === id) return false;
  return layerStack.indexOf(other) > layerStack.indexOf(id);
}

let escListenerInstalled = false;
function ensureEscListener(): void {
  if (escListenerInstalled || typeof window === "undefined") return;
  escListenerInstalled = true;
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || keymapHandlesEscape()) return;
    const t = e.target instanceof Element ? e.target : null;
    if (t?.closest("[data-rc-keycapture]")) return;
    if (layerStack.closeTop()) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
}

/** Portals bubble synthetic events to their React ancestors; pointer events stop at the layer boundary
 *  so a click in a menu never reaches, say, the list row that opened it. Key events keep bubbling (keymap). */
function stopBubble(e: { stopPropagation(): void }): void {
  e.stopPropagation();
}

export interface LayerProps {
  onEscape?: () => void;
  /** keep Tab focus inside the layer (dialogs, sheets, palette) */
  trapFocus?: boolean;
  /** restore focus to the previously focused element on unmount (default true) */
  returnFocus?: boolean;
  children: ReactNode;
  zIndex?: LayerZ;
}

/** Rendered through a portal into #rc-layers; pushes onto the layer stack while mounted. */
export function Layer({ onEscape, trapFocus = false, returnFocus = true, children, zIndex = "dropdown" }: LayerProps): JSX.Element {
  const [id] = useState(allocateLayerId);
  const parentZ = useContext(LayerZContext);
  const effectiveZ = computeLayerZ(zIndex, parentZ);
  const escRef = useRef(onEscape);
  escRef.current = onEscape;
  const containerRef = useRef<HTMLDivElement>(null);
  const [root] = useState(getLayerRoot);

  useLayoutEffect(() => {
    const prev = document.activeElement;
    layerStack.push({ id, z: zIndex, trapFocus, onEscape: () => escRef.current?.() });
    ensureEscListener();
    return () => {
      layerStack.remove(id);
      if (!returnFocus) return;
      const active = document.activeElement;
      const container = containerRef.current;
      const focusInside = !active || active === document.body || (container !== null && container.contains(active));
      if (focusInside && prev instanceof HTMLElement && prev.isConnected && prev !== document.body) {
        prev.focus({ preventScroll: true });
      }
    };
    // the stack entry is created once per mount; trapFocus/zIndex are updated below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    layerStack.update(id, { trapFocus, z: zIndex });
  }, [id, trapFocus, zIndex]);

  // keep focus inside a modal layer
  useEffect(() => {
    if (!trapFocus) return;
    const onFocusIn = (e: FocusEvent) => {
      const c = containerRef.current;
      if (!c || !(e.target instanceof Node)) return;
      if (c.contains(e.target) || isInLayerAbove(e.target, id)) return;
      // only the topmost modal pulls focus back
      const entries = layerStack.entries().filter((x) => x.trapFocus);
      if (entries.length && entries[entries.length - 1].id !== id) return;
      const f = focusableIn(c);
      (f[0] ?? c).focus({ preventScroll: true });
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [trapFocus, id]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!trapFocus || e.key !== "Tab" || e.defaultPrevented) return;
    const c = containerRef.current;
    if (!c) return;
    // a nested layer handles its own Tab
    if (isInLayerAbove(e.target, id)) return;
    const f = focusableIn(c);
    if (!f.length) {
      e.preventDefault();
      c.focus({ preventScroll: true });
      return;
    }
    const first = f[0];
    const last = f[f.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !c.contains(active))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !c.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <LayerContext.Provider value={id}>
      <LayerZContext.Provider value={effectiveZ}>
        <div
          ref={containerRef}
          className={`ui-layer ui-layer-${zIndex}`}
          style={{ zIndex: effectiveZ }}
          data-layer-id={id}
          data-layer-z={zIndex}
          tabIndex={trapFocus ? -1 : undefined}
          onKeyDown={onKeyDown}
          onClick={stopBubble}
          onDoubleClick={stopBubble}
          onMouseDown={stopBubble}
          onPointerDown={stopBubble}
          onContextMenu={stopBubble}
        >
          {children}
        </div>
      </LayerZContext.Provider>
    </LayerContext.Provider>,
    root,
  );
}
