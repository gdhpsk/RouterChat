// Dev-only performance instrumentation (performance.md §10.1), enabled with localStorage.rcPerf = "1".
// Marks/measures are cheap no-ops when disabled.

export function perfEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("rcPerf") === "1";
  } catch {
    return false;
  }
}

export interface PerfSample {
  name: string;
  ms: number;
  at: number;
  detail?: Record<string, unknown>;
}

const samples: PerfSample[] = [];
const listeners = new Set<() => void>();
let lastMark = new Map<string, number>();

export function perfSamples(): PerfSample[] {
  return samples;
}
export function onPerfSample(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function push(s: PerfSample): void {
  samples.push(s);
  if (samples.length > 200) samples.splice(0, samples.length - 200);
  for (const l of [...listeners]) l();
}

/** Records a mark; for "chat-first-paint" it measures from the latest "chat-switch" mark. */
export function perfMark(name: string, detail?: Record<string, unknown>): void {
  if (!perfEnabled() || typeof performance === "undefined") return;
  const now = performance.now();
  try {
    performance.mark(`rc:${name}`, { detail });
  } catch {
    /* old engines */
  }
  if (name === "chat-first-paint") {
    const from = lastMark.get("chat-switch");
    if (from !== undefined) {
      // measured after the browser painted the commit
      requestAnimationFrame(() => push({ name, ms: performance.now() - from, at: Date.now(), detail }));
    }
  }
  lastMark.set(name, now);
}

export function resetPerf(): void {
  samples.length = 0;
  lastMark = new Map();
}
