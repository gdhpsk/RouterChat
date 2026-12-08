// Ctrl+N target resolution (§1.2). Pure.
import type { ConvMode, Conversation, WorkspaceInfo } from "../../core/types";
import { wsKey } from "./common";

export type NewTarget = { kind: "chat" } | { kind: "workspace"; path: string } | { kind: "open-folder" };

/**
 * Chat view → a plain chat. Workspace view → a session in the current workspace: the active conversation's folder
 * (when it is a Workspace conversation), else the most recently used workspace (skipping folders known to be missing),
 * else the Open-folder dialog. Reuse of an empty conversation is decided by `newConversation({…}, {reuseEmpty:true})`.
 */
export function resolveNewTarget(
  view: ConvMode,
  active: Pick<Conversation, "mode" | "workspace"> | undefined,
  workspaces: readonly WorkspaceInfo[],
  missing?: ReadonlySet<string>,
): NewTarget {
  if (view === "chat") return { kind: "chat" };
  if (active?.mode === "workspace" && active.workspace && !missing?.has(wsKey(active.workspace))) return { kind: "workspace", path: active.workspace };
  const recent = mostRecentWorkspace(workspaces, missing);
  return recent ? { kind: "workspace", path: recent.path } : { kind: "open-folder" };
}

export function mostRecentWorkspace(workspaces: readonly WorkspaceInfo[], missing?: ReadonlySet<string>): WorkspaceInfo | undefined {
  let best: WorkspaceInfo | undefined;
  for (const w of workspaces) {
    if (missing?.has(wsKey(w.path))) continue;
    if (!best || w.lastUsedAt > best.lastUsedAt) best = w;
  }
  return best;
}

/** recent folders for the New ▾ menu, most recent first */
export function recentWorkspaces(workspaces: readonly WorkspaceInfo[], limit = 5): WorkspaceInfo[] {
  return [...workspaces].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastUsedAt - a.lastUsedAt).slice(0, limit);
}
