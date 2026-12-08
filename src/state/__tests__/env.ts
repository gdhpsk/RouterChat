// Shared test environment: fake IndexedDB, in-memory localStorage, store/module resets.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { closeDB } from "../../storage/db";
import { persistQueue } from "../../storage/persistQueue";
import { __resetBlobCaches } from "../../storage/blobs";
import { ringClear } from "../../storage/debug";
import { defaultSettings } from "../../storage/settings";
import { __resetActionsState } from "../actions";
import { __resetStream } from "../stream";
import { artifactStore, convStore, initialUiState, libraryStore, mcpStore, msgStore, runStore, settingsStore, uiStore } from "../stores";

export class MemoryStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.has(k) ? (this.m.get(k) as string) : null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
}

export function installLocalStorage(): MemoryStorage {
  const ls = new MemoryStorage();
  (globalThis as { localStorage?: Storage }).localStorage = ls;
  return ls;
}

/** Fresh database + fresh stores. */
export async function resetEnv(): Promise<void> {
  await persistQueue.flush().catch(() => {});
  closeDB();
  (globalThis as { indexedDB?: IDBFactory }).indexedDB = new IDBFactory();
  persistQueue.setPendingMirror({});
  __resetActionsState();
  __resetBlobCaches();
  __resetStream();
  ringClear();
  installLocalStorage();
  settingsStore.set(defaultSettings());
  convStore.set({ byId: {}, loaded: false });
  msgStore.set({ byConv: {} });
  runStore.set({ runs: {}, approvals: {}, queued: {}, questions: {} });
  uiStore.set(initialUiState());
  mcpStore.set({ states: {} });
  libraryStore.set({ projects: {}, assistants: {}, prompts: {}, memory: {}, loaded: false });
  artifactStore.set({ byId: {} });
}

/** Writes a v0.3 legacy conversations value into idb-keyval's default store. */
export async function putLegacy(value: unknown): Promise<void> {
  const { createStore, set } = await import("idb-keyval");
  await set("routerchat.conversations.v1", value, createStore("keyval-store", "keyval"));
}

export const tick = () => new Promise((r) => setTimeout(r, 0));
