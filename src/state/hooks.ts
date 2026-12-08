// All React hooks of P01. Every array/object result is reference-stable until its content changes.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChatMessage, ConvMode, Conversation, PendingApproval, PendingQuestion, QueuedInput, RunState, Settings } from "../core/types";
import { blobObjectUrl, isBlobRef, peekObjectUrl } from "../storage/blobs";
import { getPath } from "./actions";
import { shallowEqual, useStore, type Store } from "./createStore";
import { convStatus, needsYouCounts, type ConvStatus } from "./selectors";
import { streamStore, type LiveMessage } from "./stream";
import { convStore, msgStore, runStore, settingsStore, uiStore, type RunStoreState, type UiState } from "./stores";

/** Subscribes to several stores and recomputes only when one of their states changed. */
function useDerived<S>(stores: Store<unknown>[], compute: () => S, equal: (a: S, b: S) => boolean = Object.is): S {
  const cache = useRef<{ states: unknown[]; value: S; compute: () => S } | null>(null);
  const subscribe = useCallback(
    (fn: () => void) => {
      const uns = stores.map((s) => s.subscribe(fn));
      return () => uns.forEach((u) => u());
    },
    // stores are module singletons; the list's identity is irrelevant
    // eslint-disable-next-line react-hooks/exhaustive-deps
    stores,
  );
  const getSnapshot = (): S => {
    const states = stores.map((s) => s.get());
    const c = cache.current;
    if (c && c.compute === compute && c.states.length === states.length && c.states.every((x, i) => Object.is(x, states[i]))) return c.value;
    const next = compute();
    const value = c && equal(c.value, next) ? c.value : next;
    cache.current = { states, value, compute };
    return value;
  };
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const STATUS_STORES = [runStore, convStore] as Store<unknown>[];
const PATH_STORES = [msgStore, convStore] as Store<unknown>[];
const EMPTY_PATH: ChatMessage[] = [];
const EMPTY_QUEUE: QueuedInput[] = [];

export function useConvStatus(convId: string): ConvStatus {
  const compute = useCallback(() => convStatus(convId), [convId]);
  return useDerived(STATUS_STORES, compute);
}

/** shallowEqual */
export function useNeedsYouCounts(): Record<ConvMode, number> {
  return useDerived(STATUS_STORES, needsYouCounts, shallowEqual);
}

/** visible path, stable identity per change; [] while loading */
export function usePath(convId: string | null): ChatMessage[] {
  const compute = useCallback(() => (convId ? getPath(convId) : EMPTY_PATH), [convId]);
  return useDerived(PATH_STORES, compute, shallowEqual);
}

/** conv.messageCount === 0 (never derived from usePath) */
export function useIsEmpty(convId: string | null): boolean {
  return useStore(convStore, (s) => (convId ? (s.byId[convId]?.messageCount ?? 0) === 0 : true));
}

export function useMessagesStatus(convId: string | null): "loading" | "ready" | "error" | null {
  return useStore(msgStore, (s) => (convId ? s.byConv[convId]?.status ?? null : null));
}

export function useConversation(convId: string | null): Conversation | undefined {
  return useStore(convStore, (s) => (convId ? s.byId[convId] : undefined));
}

export function useSettings<S>(selector: (s: Settings) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(settingsStore, selector, equal);
}

export function useRun(convId: string | null): RunState | undefined {
  return useStore(runStore, (s) => (convId ? s.runs[convId] : undefined));
}

/* approvals list memoized per approvals-map identity */
const approvalsMemo = new WeakMap<RunStoreState["approvals"], Map<string, PendingApproval[]>>();

function approvalsFor(map: RunStoreState["approvals"], convId?: string): PendingApproval[] {
  let per = approvalsMemo.get(map);
  if (!per) approvalsMemo.set(map, (per = new Map()));
  const key = convId ?? "*";
  let list = per.get(key);
  if (!list) {
    list = Object.values(map)
      .filter((a) => !convId || a.convId === convId)
      .sort((a, b) => a.createdAt - b.createdAt);
    per.set(key, list);
  }
  return list;
}

export function useApprovals(convId?: string): PendingApproval[] {
  return useStore(runStore, (s) => approvalsFor(s.approvals, convId), shallowEqual);
}

/* questions list memoized per questions-map identity */
const questionsMemo = new WeakMap<Record<string, PendingQuestion>, Map<string, PendingQuestion[]>>();
const EMPTY_QUESTIONS: Record<string, PendingQuestion> = {};

function questionsFor(map: Record<string, PendingQuestion> | undefined, convId?: string): PendingQuestion[] {
  const m = map ?? EMPTY_QUESTIONS;
  let per = questionsMemo.get(m);
  if (!per) questionsMemo.set(m, (per = new Map()));
  const key = convId ?? "*";
  let list = per.get(key);
  if (!list) {
    list = Object.values(m)
      .filter((q) => !convId || q.convId === convId)
      .sort((a, b) => a.createdAt - b.createdAt);
    per.set(key, list);
  }
  return list;
}

export function useQuestions(convId?: string): PendingQuestion[] {
  return useStore(runStore, (s) => questionsFor(s.questions, convId), shallowEqual);
}

export function useQueued(convId: string | null): QueuedInput[] {
  return useStore(runStore, (s) => (convId ? s.queued[convId] ?? EMPTY_QUEUE : EMPTY_QUEUE));
}

export function useUi<S>(selector: (s: UiState) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(uiStore, selector, equal);
}

export function useLiveMessage(msgId: string | undefined): LiveMessage | undefined {
  const subscribe = useCallback((fn: () => void) => (msgId ? streamStore.subscribe(msgId, fn) : () => {}), [msgId]);
  const get = useCallback(() => (msgId ? streamStore.get(msgId) : undefined), [msgId]);
  return useSyncExternalStore(subscribe, get, get);
}

export function useToolOutput(callId: string | undefined): string {
  const subscribe = useCallback((fn: () => void) => (callId ? streamStore.subscribeTool(callId, fn) : () => {}), [callId]);
  const get = useCallback(() => (callId ? streamStore.getTool(callId) : ""), [callId]);
  return useSyncExternalStore(subscribe, get, get);
}

/** object URL (LRU 200, revoked on eviction); https/data/blob strings pass through */
export function useBlobUrl(ref: string | undefined): string | undefined {
  const initial = useMemo(() => (!ref ? undefined : isBlobRef(ref) ? peekObjectUrl(ref) : ref), [ref]);
  const [state, setState] = useState<{ ref: string | undefined; url: string | undefined }>({ ref, url: initial });
  useEffect(() => {
    if (!ref || !isBlobRef(ref)) return;
    if (peekObjectUrl(ref)) {
      setState((s) => (s.ref === ref && s.url === peekObjectUrl(ref) ? s : { ref, url: peekObjectUrl(ref) }));
      return;
    }
    let alive = true;
    void blobObjectUrl(ref).then((url) => {
      if (alive) setState({ ref, url });
    });
    return () => {
      alive = false;
    };
  }, [ref]);
  if (!ref) return undefined;
  if (!isBlobRef(ref)) return ref;
  return state.ref === ref ? state.url ?? initial : initial;
}
