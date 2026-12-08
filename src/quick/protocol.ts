/**
 * Quick-ask window ⇄ main window event protocol (SPEC §3.9). Shared by the quick UI (src/quick) and the
 * main-window bridge (src/desktop/quickBridge.ts). Type-only imports: safe for the quick bundle.
 */
import type { ModelRef } from "../core/types";

export const QUICK_ASK = "quick:ask";
export const QUICK_STOP = "quick:stop";
export const QUICK_DELTA = "quick:delta";
export const QUICK_DONE = "quick:done";
export const QUICK_OPEN = "quick:open";
export const QUICK_HELLO = "quick:hello";
export const QUICK_STATE = "quick:state";

/** quick → main */
export interface QuickAskPayload {
  text: string;
  model?: ModelRef;
  /** When set, send as a follow-up in this existing conversation instead of creating a new one. */
  convId?: string;
}
/** quick → main */
export interface QuickStopPayload {
  convId?: string;
}
/** main → quick: full answer text so far */
export interface QuickDeltaPayload {
  convId: string;
  content: string;
}
/** main → quick. `convId` is "" when the conversation could not be created. */
export interface QuickDonePayload {
  convId: string;
  error?: string;
}
/** quick → main */
export interface QuickOpenPayload {
  convId: string;
}
/** main → quick, in reply to quick:hello and whenever the default model or favorites change */
export interface QuickStatePayload {
  model: ModelRef;
  models: ModelRef[];
  /** display names when the main window knows them (additive to §3.9) */
  labels?: Record<ModelRef, string>;
}

/** "openrouter:anthropic/claude-sonnet-4.5" → "claude-sonnet-4.5" (fallback label when no name is known). */
export function modelLabel(ref: ModelRef, labels?: Record<ModelRef, string>): string {
  const named = labels?.[ref];
  if (named) return named;
  const id = ref.includes(":") ? ref.slice(ref.indexOf(":") + 1) : ref;
  const tail = id.split("/").pop() || id;
  return tail.replace(/:free$/, " (free)");
}
