// Pane badges (cheap, store-derived): Changes = changed file count, Plan = done/total, Terminal = running count.
import { convStore, msgStore } from "../state/stores";
import { sessionChangesFor } from "./sessionChanges";
import { termStore } from "./store";
import { agentCommandsMemo, agentTabs, runningCount } from "./terminalState";

export function changesBadge(convId: string | null): number | null {
  if (!convId) return null;
  const n = sessionChangesFor(msgStore.get().byConv[convId]?.byId).fileCount;
  return n > 0 ? n : null;
}

export function planBadge(convId: string | null): string | null {
  if (!convId) return null;
  const todos = convStore.get().byId[convId]?.todos;
  if (!todos?.length) return null;
  const done = todos.filter((t) => t.status === "completed").length;
  return `${done}/${todos.length}`;
}

export function terminalBadge(convId: string | null): number | null {
  const conv = convId ? convStore.get().byId[convId] : undefined;
  const term = termStore.get();
  const agents = convId ? agentTabs(term.procs, convId, agentCommandsMemo(msgStore.get().byConv[convId]?.byId)) : [];
  const n = runningCount(term, conv?.workspace ?? null, agents);
  return n > 0 ? n : null;
}

export function subscribeMany(...subs: ((fn: () => void) => () => void)[]): (fn: () => void) => () => void {
  return (fn) => {
    const offs = subs.map((s) => s(fn));
    return () => offs.forEach((o) => o());
  };
}
