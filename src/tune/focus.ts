// Focus requests for the Tune pane ("pane.tune instructions" from chat.editInstructions, the empty-state chip, …).
// Tiny module-level store so the (lazy) pane can pick up a request made before it mounted.
import { createStore } from "../state/createStore";

export type TuneSection = "instructions" | "basics" | "providers" | "advanced" | "raw";

export const TUNE_SECTIONS: readonly TuneSection[] = ["instructions", "basics", "providers", "advanced", "raw"];

export interface TuneFocusRequest {
  section: TuneSection;
  /** increments per request so the same section can be focused twice */
  seq: number;
}

export const tuneFocusStore = createStore<TuneFocusRequest | null>(null);

let seq = 0;

/** Parses a command/slash argument ("instructions", "Basics", "raw") into a section, or null. */
export function parseTuneSection(arg: string | undefined | null): TuneSection | null {
  const a = (arg ?? "").trim().toLowerCase();
  if (!a) return null;
  if (a === "system" || a === "prompt" || a === "system prompt") return "instructions";
  if (a === "extra" || a === "extra body" || a === "json") return "raw";
  if (a === "routing" || a === "endpoints") return "providers";
  return (TUNE_SECTIONS as readonly string[]).includes(a) ? (a as TuneSection) : null;
}

export function requestTuneFocus(section: TuneSection): void {
  seq += 1;
  tuneFocusStore.set({ section, seq });
}

/** Called by the pane once it has handled a request. */
export function clearTuneFocus(handled: TuneFocusRequest): void {
  tuneFocusStore.set((cur) => (cur && cur.seq === handled.seq ? null : cur));
}
