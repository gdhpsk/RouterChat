// Shell hooks (window size, ticking clock, needs-you list).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { shallowEqual, type Store } from "../state/createStore";
import { convStore, runStore } from "../state/stores";
import { breakpointFor, type Breakpoint } from "./model/inspector";
import { needsYouIds } from "./model/agents";
import { fmtElapsed } from "./model/common";

function subscribeResize(fn: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("resize", fn);
  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined" && typeof document !== "undefined" && document.documentElement) {
    ro = new ResizeObserver(fn);
    ro.observe(document.documentElement);
  }
  return () => {
    window.removeEventListener("resize", fn);
    ro?.disconnect();
  };
}

export function currentWindowWidth(): number {
  if (typeof window === "undefined") return 1280;
  return window.innerWidth > 0 ? window.innerWidth : document.documentElement?.clientWidth || 1280;
}

export function useWindowWidth(): number {
  return useSyncExternalStore(subscribeResize, currentWindowWidth, currentWindowWidth);
}

export function useBreakpoint(): Breakpoint {
  const get = useCallback(() => breakpointFor(currentWindowWidth()), []);
  return useSyncExternalStore(subscribeResize, get, get);
}

/** Date.now() re-rendered every `ms` while `enabled` */
export function useNow(ms: number, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, enabled]);
  return now;
}

const NEEDS_STORES = [convStore, runStore] as Store<unknown>[];
let needsMemo: { convs: unknown; approvals: unknown; questions: unknown; ids: string[] } | null = null;

function computeNeeds(): string[] {
  const convs = convStore.get().byId;
  const rs = runStore.get();
  const approvals = rs.approvals;
  const questions = rs.questions;
  if (needsMemo && needsMemo.convs === convs && needsMemo.approvals === approvals && needsMemo.questions === questions) return needsMemo.ids;
  const ids = needsYouIds(convs, approvals, questions);
  const prev = needsMemo?.ids;
  needsMemo = { convs, approvals, questions, ids: prev && shallowEqual(prev, ids) ? prev : ids };
  return needsMemo.ids;
}

function subscribeNeeds(fn: () => void): () => void {
  const uns = NEEDS_STORES.map((s) => s.subscribe(fn));
  return () => uns.forEach((u) => u());
}

/** conversations needing the user (pending approval or plan), oldest first; reference-stable */
export function useNeedsYouIds(): string[] {
  return useSyncExternalStore(subscribeNeeds, computeNeeds, computeNeeds);
}

/** true while the window has focus */
export function useWindowFocused(): boolean {
  const [f, setF] = useState(() => (typeof document === "undefined" ? true : document.hasFocus()));
  useEffect(() => {
    const on = () => setF(true);
    const off = () => setF(false);
    window.addEventListener("focus", on);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", off);
    };
  }, []);
  return f;
}

/** previous value of a variable (from the last render) */
export function usePrevious<T>(v: T): T | undefined {
  const r = useRef<T>();
  useEffect(() => {
    r.current = v;
  }, [v]);
  return r.current;
}

/** live elapsed text ("1m 12s"), ticking every second */
export function useElapsed(startedAt: number | undefined): string {
  const now = useNow(1000, startedAt !== undefined);
  return startedAt === undefined ? "" : fmtElapsed(now - startedAt);
}
