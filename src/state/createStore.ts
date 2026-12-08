import { useRef, useSyncExternalStore } from "react";

export interface Store<T> {
  get(): T;
  /** replace state (immutable update); notifies only if the reference changed */
  set(next: T | ((prev: T) => T)): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next) {
      const value = typeof next === "function" ? (next as (p: T) => T)(state) : next;
      if (Object.is(value, state)) return;
      state = value;
      for (const l of [...listeners]) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

/** useSyncExternalStore + selector; re-renders only when `equal(prevSlice, nextSlice)` is false (default Object.is). */
export function useStore<T, S>(store: Store<T>, selector: (s: T) => S, equal: (a: S, b: S) => boolean = Object.is): S {
  const cache = useRef<{ state: T; selector: (s: T) => S; slice: S } | null>(null);
  const getSnapshot = (): S => {
    const state = store.get();
    const c = cache.current;
    if (c && Object.is(c.state, state) && c.selector === selector) return c.slice;
    const slice = selector(state);
    if (c && equal(c.slice, slice)) {
      cache.current = { state, selector, slice: c.slice };
      return c.slice;
    }
    cache.current = { state, selector, slice };
    return slice;
  };
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
