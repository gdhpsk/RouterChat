/** Shared UI hooks (P02 §4.5). */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type Ref, type RefCallback, type RefObject } from "react";
import { layerStack } from "./registry/layerStack";
import { isInLayerAbove, useLayerId } from "./registry/layers";

/** stable callback that always calls the latest `fn` */
export function useEvent<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...a: A) => ref.current(...a), []);
}

export interface DismissOptions {
  /** Esc dismisses (default true). Inside a Layer, Esc is handled by the layer stack instead. */
  escape?: boolean;
  /** pointer-down outside `ref` dismisses (default true) */
  outside?: boolean;
  enabled?: boolean;
  /** extra elements that don't count as "outside" (e.g. the trigger) — P02 extension */
  ignoreRefs?: RefObject<HTMLElement>[];
}

/**
 * Outside-click and Esc dismissal. Clicks inside layers stacked above the current one (submenus,
 * nested popovers, dialogs) never count as outside.
 */
export function useDismiss(ref: RefObject<HTMLElement>, onDismiss: () => void, opts?: DismissOptions): void {
  const { escape = true, outside = true, enabled = true, ignoreRefs } = opts ?? {};
  const layerId = useLayerId();
  const cb = useEvent(onDismiss);
  const ignore = useRef(ignoreRefs);
  ignore.current = ignoreRefs;

  useEffect(() => {
    if (!enabled || !outside) return;
    const onDown = (e: PointerEvent | MouseEvent) => {
      const el = ref.current;
      const t = e.target;
      if (!el || !(t instanceof Node)) return;
      if (el.contains(t)) return;
      if (ignore.current?.some((r) => r.current?.contains(t))) return;
      if (isInLayerAbove(t, layerId)) return;
      cb();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [enabled, outside, ref, layerId, cb]);

  useEffect(() => {
    if (!enabled || !escape || layerId !== null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      // an open layer (menu, dialog…) takes Esc first
      if (layerStack.isAnyOpen()) return;
      if (e.target instanceof Element && e.target.closest("[data-rc-keycapture]")) return;
      e.preventDefault();
      cb();
    };
    // capture phase + preventDefault: runs before the keymap, which then skips this Esc
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [enabled, escape, layerId, cb]);
}

function isDisabled(el: HTMLElement): boolean {
  return el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
}

/**
 * Roving tabindex: one item in the container is tabbable; arrows / Home / End move focus.
 * Items matching `selector` that are disabled are skipped.
 */
export function useRovingFocus(containerRef: RefObject<HTMLElement>, opts: { selector: string; orientation?: "vertical" | "horizontal"; loop?: boolean }): void {
  const { selector, orientation = "vertical", loop = true } = opts;

  // (re)assign tabindex after every render: exactly one tabbable item
  useEffect(() => {
    const c = containerRef.current;
    if (!c) return;
    const items = Array.from(c.querySelectorAll<HTMLElement>(selector));
    if (!items.length) return;
    const active = document.activeElement;
    let current = items.find((el) => el === active || el.contains(active));
    if (!current) current = items.find((el) => el.tabIndex === 0 && !isDisabled(el));
    if (!current) current = items.find((el) => el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-current") === "true");
    if (!current) current = items.find((el) => !isDisabled(el)) ?? items[0];
    for (const el of items) el.tabIndex = el === current ? 0 : -1;
  });

  useEffect(() => {
    const c = containerRef.current;
    if (!c) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const prevKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
      const nextKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
      if (![prevKey, nextKey, "Home", "End"].includes(e.key)) return;
      const items = Array.from(c.querySelectorAll<HTMLElement>(selector)).filter((el) => !isDisabled(el));
      if (!items.length) return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      const idx = items.findIndex((el) => el === t || (t !== null && el.contains(t)));
      if (idx < 0) return;
      let next = idx;
      if (e.key === "Home") next = 0;
      else if (e.key === "End") next = items.length - 1;
      else if (e.key === nextKey) next = idx + 1 >= items.length ? (loop ? 0 : idx) : idx + 1;
      else next = idx - 1 < 0 ? (loop ? items.length - 1 : idx) : idx - 1;
      e.preventDefault();
      for (const el of items) el.tabIndex = -1;
      items[next].tabIndex = 0;
      items[next].focus();
    };
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (!t) return;
      const items = Array.from(c.querySelectorAll<HTMLElement>(selector));
      const hit = items.find((el) => el === t);
      if (!hit) return;
      for (const el of items) el.tabIndex = el === hit ? 0 : -1;
    };
    c.addEventListener("keydown", onKey);
    c.addEventListener("focusin", onFocusIn);
    return () => {
      c.removeEventListener("keydown", onKey);
      c.removeEventListener("focusin", onFocusIn);
    };
  }, [containerRef, selector, orientation, loop]);
}

// one ResizeObserver for all useResizeObserver users
type RoCallback = (r: DOMRectReadOnly, entry: ResizeObserverEntry) => void;
const roCallbacks = new Map<Element, Set<RoCallback>>();
let sharedRo: ResizeObserver | null = null;

function getSharedRo(): ResizeObserver {
  if (!sharedRo) {
    sharedRo = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const set = roCallbacks.get(entry.target);
        if (set) for (const cb of [...set]) cb(entry.contentRect, entry);
      }
    });
  }
  return sharedRo;
}

/** Observe an element with the app-wide shared ResizeObserver. Returns an unobserve function. */
export function observeResize(el: Element, cb: RoCallback): () => void {
  let set = roCallbacks.get(el);
  if (!set) {
    set = new Set();
    roCallbacks.set(el, set);
    getSharedRo().observe(el);
  }
  set.add(cb);
  return () => {
    const s = roCallbacks.get(el);
    if (!s) return;
    s.delete(cb);
    if (!s.size) {
      roCallbacks.delete(el);
      sharedRo?.unobserve(el);
    }
  };
}

export function useResizeObserver(ref: RefObject<HTMLElement>, cb: (r: DOMRectReadOnly) => void): void {
  const fn = useEvent(cb);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    return observeResize(el, (r) => fn(r));
  }, [ref, fn]);
}

export function useMediaQuery(q: string): boolean {
  const get = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(q).matches : false);
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(q);
    const on = () => setMatches(mql.matches);
    on();
    mql.addEventListener("change", on);
    return () => mql.removeEventListener("change", on);
  }, [q]);
  return matches;
}

/** controlled/uncontrolled state helper */
export function useControllable<T>(value: T | undefined, defaultValue: T, onChange?: (v: T) => void): [T, (v: T) => void] {
  const [inner, setInner] = useState(defaultValue);
  const controlled = value !== undefined;
  const current = controlled ? value : inner;
  const set = useEvent((v: T) => {
    if (!controlled) setInner(v);
    onChange?.(v);
  });
  return [current, set];
}

/** merge several refs into one callback ref */
export function mergeRefs<T>(...refs: (Ref<T> | undefined | null)[]): RefCallback<T> {
  return (node: T | null) => {
    for (const r of refs) {
      if (!r) continue;
      if (typeof r === "function") r(node);
      else (r as MutableRefObject<T | null>).current = node;
    }
  };
}

let idSeq = 0;
/** stable unique id (React 18 useId produces ":r1:" which is awkward in CSS selectors) */
export function useStableId(prefix = "ui"): string {
  const [id] = useState(() => `${prefix}-${++idSeq}`);
  return id;
}
