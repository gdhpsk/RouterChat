// Subscribe to engine events even when the engine is created after registerWorkspacePanes() runs.
import { engine, hasEngine, type EngineEvent } from "../core/engine";

/** Attaches `listener` to engine().on as soon as an engine exists (checks every 250 ms until then). */
export function onEngineEvent(listener: (e: EngineEvent) => void): () => void {
  let off: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const attach = () => {
    timer = null;
    if (stopped) return;
    if (hasEngine()) {
      off = engine().on(listener);
      return;
    }
    timer = setTimeout(attach, 250);
  };
  attach();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    off?.();
  };
}

/** engine() when available, else null (UI code that may run before bootstrap finished). */
export function maybeEngine(): ReturnType<typeof engine> | null {
  return hasEngine() ? engine() : null;
}
