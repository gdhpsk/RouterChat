// Compare mode state & submission helpers (pure): 2–4 distinct models side by side.
import type { Attachment, ConvMode, ModelRef } from "../../core/types";
import type { EngineApi, SendResult } from "../../core/engine";
import type { WhenBusy } from "./send";

export const COMPARE_MIN_MODELS = 2;
export const COMPARE_MAX_MODELS = 4;

export interface CompareState {
  active: boolean;
  models: ModelRef[];
}

export const COMPARE_OFF: CompareState = { active: false, models: [] };

/** Compare is available in Chat mode or whenever no acting tool harness is forced. */
export function canCompare(convMode: ConvMode, harness: boolean): boolean {
  return convMode === "chat" || !harness;
}

/** Enter compare mode initialized with the conversation's current model. */
export function enterCompare(currentModel: ModelRef | null | undefined): CompareState {
  return { active: true, models: currentModel ? [currentModel] : [] };
}

export function exitCompare(): CompareState {
  return COMPARE_OFF;
}

export function toggleCompare(state: CompareState, currentModel: ModelRef | null | undefined): CompareState {
  return state.active ? exitCompare() : enterCompare(currentModel);
}

/** Adds a distinct model up to COMPARE_MAX_MODELS (4). */
export function addCompareModel(state: CompareState, ref: ModelRef): CompareState {
  if (!state.active || !ref) return state;
  if (state.models.includes(ref) || state.models.length >= COMPARE_MAX_MODELS) return state;
  return { active: true, models: [...state.models, ref] };
}

/** Removes a model; removing the last model exits compare mode cleanly. */
export function removeCompareModel(state: CompareState, ref: ModelRef): CompareState {
  if (!state.active) return state;
  const next = state.models.filter((m) => m !== ref);
  if (next.length === 0) return COMPARE_OFF;
  return { active: true, models: next };
}

/** True when submitting should call engine().compare(...) instead of engine().send(...). */
export function shouldSubmitCompare(state: CompareState): boolean {
  return state.active && state.models.length >= COMPARE_MIN_MODELS && state.models.length <= COMPARE_MAX_MODELS;
}

/** Routes a normal composer submission to engine.compare (when ≥ 2 models) or engine.send. */
export function submitNormalMessage(
  eng: Pick<EngineApi, "send" | "compare">,
  convId: string,
  input: { text: string; attachments: Attachment[] },
  compare: CompareState,
  whenBusy: WhenBusy,
): Promise<SendResult | { messageId: string; compareGroup: string }> {
  if (shouldSubmitCompare(compare)) {
    return eng.compare(convId, input, compare.models);
  }
  return eng.send(convId, input, { whenBusy });
}
