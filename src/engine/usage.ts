// Usage recording on completion and the recent-models list (settings.recentModels, most recent first, ≤ 12).
import type { ChatMessage, ModelRef } from "../core/types";
import { recordUsage as recordUsageRow, updateSettings } from "../state/actions";
import { settingsStore } from "../state/stores";
import type { Budget } from "./budget";

export const MAX_RECENT_MODELS = 12;

/** Records a usage row for a finished model call (incognito included: rows carry no content). */
export function recordUsage(convId: string, msg: ChatMessage, budget?: Budget): void {
  const st = msg.stats;
  if (!st) return;
  if (st.promptTokens === undefined && st.completionTokens === undefined && st.cost === undefined) return;
  recordUsageRow(convId, msg);
  budget?.addSpend(st.cost);
}

export function touchRecentModel(ref: ModelRef): void {
  if (!ref) return;
  const cur = settingsStore.get().recentModels ?? [];
  if (cur[0] === ref) return;
  updateSettings((s) => ({ ...s, recentModels: [ref, ...(s.recentModels ?? []).filter((r) => r !== ref)].slice(0, MAX_RECENT_MODELS) }));
}
