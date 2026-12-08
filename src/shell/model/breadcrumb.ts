// Title-bar breadcrumb model (§2.2 item 3): Mode ▸ [Project | Workspace (branch ±dirty)] ▸ Title.
import type { Conversation } from "../../core/types";
import { folderName } from "../../core/format";

export interface GitSummary {
  /** null = detached HEAD or not a repository */
  branch: string | null;
  /** changed files (staged + unstaged + untracked) */
  dirty: number;
  isRepo: boolean;
}

export interface BreadcrumbInput {
  conv: Pick<Conversation, "mode" | "title" | "incognito" | "projectId" | "workspace" | "tags" | "systemPrompt"> | undefined;
  projectName?: string | null;
  git?: GitSummary | null;
  folderMissing?: boolean;
  /** settings.defaultSystemPrompt: a conversation only "has its own instructions" when they differ from the default */
  defaultSystemPrompt?: string;
  /** visible tag chips before "+N" */
  maxTags?: number;
}

export type Crumb =
  | { kind: "mode"; label: "Chat" | "Workspace"; incognito: boolean }
  | { kind: "project"; label: string; projectId: string }
  | { kind: "workspace"; label: string; path: string; branchLabel: string | null; missing: boolean }
  | { kind: "title"; label: string; tags: string[]; extraTags: number; hasInstructions: boolean };

/** "main ±3", "main", null when not a repo / unknown */
export function branchLabel(git: GitSummary | null | undefined): string | null {
  if (!git || !git.isRepo) return null;
  const name = git.branch ?? "detached";
  return git.dirty > 0 ? `${name} ±${git.dirty.toLocaleString()}` : name;
}

export function hasOwnInstructions(systemPrompt: string | undefined, defaultSystemPrompt = ""): boolean {
  const own = (systemPrompt ?? "").trim();
  return own.length > 0 && own !== defaultSystemPrompt.trim();
}

export function buildBreadcrumb(i: BreadcrumbInput): Crumb[] {
  const c = i.conv;
  if (!c) return [];
  const out: Crumb[] = [{ kind: "mode", label: c.mode === "workspace" ? "Workspace" : "Chat", incognito: !!c.incognito }];
  if (c.mode === "workspace" && c.workspace) {
    out.push({ kind: "workspace", label: folderName(c.workspace), path: c.workspace, branchLabel: i.folderMissing ? null : branchLabel(i.git), missing: !!i.folderMissing });
  } else if (c.projectId && i.projectName) {
    out.push({ kind: "project", label: i.projectName, projectId: c.projectId });
  }
  const max = i.maxTags ?? 2;
  const tags = c.tags ?? [];
  out.push({
    kind: "title",
    label: c.title || "New chat",
    tags: tags.slice(0, max),
    extraTags: Math.max(0, tags.length - max),
    hasInstructions: hasOwnInstructions(c.systemPrompt, i.defaultSystemPrompt),
  });
  return out;
}
