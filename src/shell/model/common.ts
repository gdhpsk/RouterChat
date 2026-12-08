// Small pure helpers shared by the shell models (no React, no stores).
import type { AgentMode, Conversation, RunState } from "../../core/types";

/** case-insensitive, trailing-separator-insensitive key for a folder path (Windows-first, §0.1 rule 7) */
export function wsKey(path: string | null | undefined): string {
  return (path ?? "").replace(/[\\/]+$/, "").toLowerCase();
}

export function sameFolder(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return wsKey(a) === wsKey(b);
}

/** permission modes that can write to a folder (§2.5 "Shared folder") */
export const WRITE_MODES: ReadonlySet<AgentMode> = new Set<AgentMode>(["ask", "auto-edit", "full"]);

/** a run that is actively working (not paused, not errored) */
export function isActiveRun(run: RunState | undefined | null): boolean {
  return !!run && (run.status === "running" || run.status === "waiting");
}

export function effectiveAgentMode(conv: Pick<Conversation, "agentMode">, fallback: AgentMode): AgentMode {
  return conv.agentMode ?? fallback;
}

/** "3 chats" / "1 chat" */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** "1m 12s", "45s", "2h 3m" */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
