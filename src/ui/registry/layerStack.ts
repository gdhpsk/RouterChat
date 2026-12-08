/**
 * Pure layer stack (no DOM): ordering, Esc dispatch and subscriptions.
 * `Layer` (layers.tsx) pushes entries while mounted; the keymap consults it for the Esc rule.
 */

export type LayerZ = "dropdown" | "sheet" | "dialog" | "palette" | "toast" | "tooltip";

export interface LayerHandle {
  id: number;
  close(): void;
}

export interface LayerEntry {
  id: number;
  z: LayerZ;
  onEscape?: () => void;
  trapFocus: boolean;
}

/** Toasts and tooltips are rendered through layers but never take part in the Esc rule or `isAnyOpen()`. */
export function isPassive(z: LayerZ): boolean {
  return z === "toast" || z === "tooltip";
}

export interface LayerStack {
  /** pushes on top; `id` may be pre-allocated with allocateLayerId() */
  push(e: Omit<LayerEntry, "id"> & { id?: number }): number;
  remove(id: number): void;
  update(id: number, patch: Partial<Omit<LayerEntry, "id">>): void;
  /** active (non-passive) entries, bottom → top */
  entries(): LayerEntry[];
  isAnyOpen(): boolean;
  top(): LayerHandle | null;
  /** calls the top layer's onEscape; true when a layer existed (Esc consumed) */
  closeTop(): boolean;
  /** true when a focus-trapping (modal) layer is open */
  hasModal(): boolean;
  /** stacking position of a layer (higher = above); -1 when unknown */
  indexOf(id: number): number;
  subscribe(fn: () => void): () => void;
}

export function createLayerStack(): LayerStack {
  let nextId = 1;
  let list: LayerEntry[] = [];
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const l of [...listeners]) l();
  };
  const active = () => list.filter((e) => !isPassive(e.z));
  const handle = (e: LayerEntry): LayerHandle => ({ id: e.id, close: () => e.onEscape?.() });
  return {
    push(e) {
      const id = e.id ?? nextId++;
      if (id >= nextId) nextId = id + 1;
      list = [...list.filter((x) => x.id !== id), { ...e, id }];
      emit();
      return id;
    },
    remove(id) {
      const before = list.length;
      list = list.filter((e) => e.id !== id);
      if (list.length !== before) emit();
    },
    update(id, patch) {
      list = list.map((e) => (e.id === id ? { ...e, ...patch } : e));
    },
    entries: active,
    isAnyOpen: () => active().length > 0,
    top() {
      const a = active();
      return a.length ? handle(a[a.length - 1]) : null;
    },
    closeTop() {
      const a = active();
      if (!a.length) return false;
      a[a.length - 1].onEscape?.();
      return true;
    },
    hasModal: () => active().some((e) => e.trapFocus),
    indexOf: (id) => list.findIndex((e) => e.id === id),
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

/** The application-wide stack. */
export const layerStack = createLayerStack();

let globalLayerId = 1_000_000;
/** Ids for the app-wide stack, allocated before mount so the first render already knows its layer id. */
export function allocateLayerId(): number {
  return globalLayerId++;
}

let keymapOwnsEscape = false;
/** installKeymap() takes over Esc handling; without it, layers handle Esc themselves. */
export function setKeymapOwnsEscape(v: boolean): void {
  keymapOwnsEscape = v;
}
export function keymapHandlesEscape(): boolean {
  return keymapOwnsEscape;
}

/**
 * Esc rule (§2.12) as pure logic: (1) the topmost layer consumes Esc; otherwise the
 * caller's `onEscape` (page back / find bar / blur composer / double-Esc stop) decides.
 * Returns true when Esc was consumed.
 */
export function dispatchEscape(stack: Pick<LayerStack, "closeTop">, onEscape?: () => boolean): boolean {
  if (stack.closeTop()) return true;
  return onEscape ? onEscape() : false;
}
