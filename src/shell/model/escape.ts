// Esc rule steps 2–5 (§2.12); step 1 (topmost layer) is handled by P02's keymap before onEscape is called. Pure.
import type { FocusKind } from "./attention";

export type EscapeAction =
  | "page-back"
  | "exit-fullscreen"
  | "close-inspector-overlay"
  | "close-find"
  | "blur-composer"
  | "arm-stop"
  | "stop"
  | "none";

/** the second Esc must come within this window to stop the run */
export const DOUBLE_ESC_MS = 1000;

export interface EscapeState {
  /** a page (Settings / Library / Onboarding) is open */
  pageOpen: boolean;
  /** a wide pane is shown fullscreen over the main column */
  fullscreen: boolean;
  /** the inspector is open as an overlay (window < 1280 px) */
  inspectorOverlayOpen: boolean;
  /** the chat find bar is open */
  findOpen: boolean;
  focus: FocusKind;
  focusIsBody: boolean;
  /** the active conversation is running */
  running: boolean;
  /** time of the first Esc of a double-Esc, or null */
  armedAt: number | null;
  now: number;
}

export function decideEscape(s: EscapeState): EscapeAction {
  if (s.pageOpen) return "page-back";
  if (s.fullscreen) return "exit-fullscreen";
  if (s.inspectorOverlayOpen) return "close-inspector-overlay";
  if (s.findOpen) return "close-find";
  if (s.focus === "composer") return "blur-composer";
  const stopFocus = s.focus === "composer-empty" || s.focus === "messages" || (s.focus === "other" && s.focusIsBody);
  if (s.running && stopFocus) {
    if (s.armedAt !== null && s.now - s.armedAt <= DOUBLE_ESC_MS) return "stop";
    return "arm-stop";
  }
  return "none";
}
