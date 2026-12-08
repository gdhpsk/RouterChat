// P10-local view state (not persisted): find bar, expanded groups/reasoning, flash target, sibling pagers,
// and the active message list handle (for commands).
import { createStore, useStore } from "../state/createStore";
import type { VirtualListHandle } from "../ui";
import type { FindHit } from "./model/findInPath";

export interface FindState {
  open: boolean;
  query: string;
  /** current hit index, -1 = none */
  index: number;
  hits: FindHit[];
  /** bumped to focus the input */
  focusTick: number;
}

export const findStore = createStore<FindState>({ open: false, query: "", index: -1, hits: [], focusTick: 0 });

export function openFind(): void {
  findStore.set((s) => ({ ...s, open: true, focusTick: s.focusTick + 1 }));
}
export function closeFind(): void {
  findStore.set((s) => (s.open ? { ...s, open: false, hits: [], index: -1 } : s));
}
export function useFind<S>(sel: (s: FindState) => S, eq?: (a: S, b: S) => boolean): S {
  return useStore(findStore, sel, eq);
}

/** user overrides of turn-group expansion (turn key → open) */
export const groupOpenStore = createStore<Record<string, boolean>>({});
export function setGroupOpen(key: string, open: boolean): void {
  groupOpenStore.set((s) => (s[key] === open ? s : { ...s, [key]: open }));
}

/** expanded fold rows ("Read 4 files ▸") by fold key */
export const foldOpenStore = createStore<Record<string, boolean>>({});
export function setFoldOpen(key: string, open: boolean): void {
  foldOpenStore.set((s) => (s[key] === open ? s : { ...s, [key]: open }));
}

/** expanded tool rows by call id */
export const toolOpenStore = createStore<Record<string, boolean>>({});
export function setToolOpen(key: string, open: boolean): void {
  toolOpenStore.set((s) => (s[key] === open ? s : { ...s, [key]: open }));
}

/** reasoning disclosures opened by the user (msg id → open) */
export const reasoningOpenStore = createStore<Record<string, boolean>>({});
export function setReasoningOpen(msgId: string, open: boolean): void {
  reasoningOpenStore.set((s) => (s[msgId] === open ? s : { ...s, [msgId]: open }));
}

/** search-jump flash (1.2 s) */
export const flashStore = createStore<{ msgId: string | null; at: number }>({ msgId: null, at: 0 });

/** version pager state per message id: "index/count" (1-based index), only for messages with siblings */
export const siblingStore = createStore<Record<string, string>>({});

/** the message list of the active conversation (commands: jump to latest, find) */
let activeHandle: { convId: string; handle: VirtualListHandle; scrollToMsg: (msgId: string, align?: "start" | "center" | "end") => boolean } | null = null;
export function setActiveList(v: typeof activeHandle): void {
  activeHandle = v;
}
export function getActiveList(): typeof activeHandle {
  return activeHandle;
}
