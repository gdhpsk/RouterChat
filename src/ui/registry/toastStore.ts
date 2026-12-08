/**
 * Toast queue (§4.6.6), DOM-free so non-UI modules may show toasts.
 * At most ONE action (Undo / Show details); never for state the user must act on (§2.5).
 */

export interface ToastOptions {
  text: string;
  tone?: "neutral" | "ok" | "warn" | "danger";
  action?: { label: string; run: () => void };
  /** default 4000; 0 = sticky */
  durationMs?: number;
  id?: string;
}

export type ToastEntry = ToastOptions & { id: string };

/** visible at most; older toasts are dropped when a new one arrives */
export const MAX_TOASTS = 3;
const DEFAULT_DURATION = 4000;

interface Timer {
  handle: ReturnType<typeof setTimeout> | null;
  remaining: number;
  startedAt: number;
}

let entries: ToastEntry[] = [];
const timers = new Map<string, Timer>();
const listeners = new Set<() => void>();
let seq = 0;
let paused = false;

function emit(): void {
  for (const l of [...listeners]) l();
}

function clearTimer(id: string): void {
  const t = timers.get(id);
  if (t?.handle) clearTimeout(t.handle);
  timers.delete(id);
}

function startTimer(id: string, ms: number): void {
  clearTimer(id);
  if (ms <= 0) return;
  const t: Timer = { handle: null, remaining: ms, startedAt: Date.now() };
  timers.set(id, t);
  if (!paused) t.handle = setTimeout(() => toast.dismiss(id), ms);
}

export const toast: {
  show(o: ToastOptions | string): string;
  dismiss(id: string): void;
  subscribe(fn: () => void): () => void;
  list(): ToastEntry[];
} = {
  show(o) {
    const opts: ToastOptions = typeof o === "string" ? { text: o } : o;
    const id = opts.id ?? `toast-${++seq}`;
    const entry: ToastEntry = { ...opts, id };
    const existing = entries.findIndex((e) => e.id === id);
    if (existing >= 0) {
      entries = entries.map((e, i) => (i === existing ? entry : e));
    } else {
      entries = [...entries, entry];
      while (entries.length > MAX_TOASTS) {
        const dropped = entries[0];
        clearTimer(dropped.id);
        entries = entries.slice(1);
      }
    }
    startTimer(id, opts.durationMs ?? DEFAULT_DURATION);
    emit();
    return id;
  },
  dismiss(id) {
    clearTimer(id);
    const before = entries.length;
    entries = entries.filter((e) => e.id !== id);
    if (entries.length !== before) emit();
  },
  subscribe(fn) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  list: () => entries,
};

/** pause auto-dismiss while the pointer or focus is on the toast stack (ToastHost) */
export function pauseToasts(p: boolean): void {
  if (p === paused) return;
  paused = p;
  const now = Date.now();
  for (const [id, t] of timers) {
    if (p) {
      if (t.handle) clearTimeout(t.handle);
      t.handle = null;
      t.remaining = Math.max(500, t.remaining - (now - t.startedAt));
    } else {
      t.startedAt = now;
      t.handle = setTimeout(() => toast.dismiss(id), t.remaining);
    }
  }
}
