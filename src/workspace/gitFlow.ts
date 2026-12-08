// Git section logic for the Changes pane: grouping, discard with a restorable backup, worktrees, and commit-message prompt.
import type { DiscardResult, GitFile, GitStatus, GitWorktree } from "../core/rust";
import { fileIndexInvalidate, gitDiscard, gitRestoreDiscarded, gitWorktreeAdd, gitWorktreeList, gitWorktreeRemove } from "../core/rust";
import { errorText } from "../core/tauri";
import { gitPathToWorkspace } from "./paths";
import { gitLetter } from "./tree";

export interface GitRow {
  /** "s:" / "u:" + repository path */
  key: string;
  file: GitFile;
  /** workspace-relative path, null when the file is outside the workspace folder */
  rel: string | null;
  letter: string;
}

export interface GitGroups {
  staged: GitRow[];
  /** unstaged, untracked and conflicted */
  changes: GitRow[];
}

/** Splits porcelain entries into Staged and Changes (a file with both kinds of changes appears in both). */
export function groupGitFiles(status: GitStatus | null, wsRoot: string): GitGroups {
  const staged: GitRow[] = [];
  const changes: GitRow[] = [];
  if (!status?.isRepo) return { staged, changes };
  for (const f of status.files) {
    const rel = gitPathToWorkspace(status.root, wsRoot, f.path);
    if (f.staged && !f.conflicted) {
      const c = f.index && f.index !== "." ? f.index : "M";
      staged.push({ key: `s:${f.path}`, file: f, rel, letter: c === "T" ? "M" : c });
    }
    if (f.unstaged || f.untracked || f.conflicted) changes.push({ key: `u:${f.path}`, file: f, rel, letter: gitLetter(f) });
  }
  const byPath = (a: GitRow, b: GitRow) => a.file.path.localeCompare(b.file.path);
  return { staged: staged.sort(byPath), changes: changes.sort(byPath) };
}

/** Letter per workspace-relative path (lower-case key) for the Files tree, plus dirty folders. */
export function gitDecorations(status: GitStatus | null, wsRoot: string): { files: Map<string, string>; dirs: Set<string> } {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  if (!status?.isRepo) return { files, dirs };
  for (const f of status.files) {
    const rel = gitPathToWorkspace(status.root, wsRoot, f.path);
    if (!rel || rel === ".") continue;
    const clean = rel.replace(/\/+$/, "");
    files.set(clean.toLowerCase(), gitLetter(f));
    const parts = clean.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return { files, dirs };
}

/** "Moved 2 untracked files to backup", "Reverted 3 files", or both joined. */
export function discardSummary(r: DiscardResult): string {
  const parts: string[] = [];
  const n = (k: number, w: string) => `${k.toLocaleString()} ${w}${k === 1 ? "" : "s"}`;
  if (r.moved.length) parts.push(`Moved ${n(r.moved.length, "untracked file")} to backup`);
  if (r.reverted.length) parts.push(`${r.moved.length ? "reverted" : "Reverted"} ${n(r.reverted.length, "file")}`);
  return parts.join(" · ") || "Nothing to discard";
}

export interface DiscardUi {
  confirm(o: { title: string; message: string; confirmLabel: string; danger?: boolean }): Promise<boolean>;
  toast(o: { text: string; tone?: "neutral" | "ok" | "warn" | "danger"; action?: { label: string; run: () => void }; durationMs?: number }): void;
  /** called after the working tree changed (discard or restore): refresh git, tree, index */
  changed?(): void;
}

/** confirmation text listing the files (at most 12, then "and N more") */
export function discardMessage(paths: string[]): string {
  const shown = paths.slice(0, 12).map((p) => `• ${p}`);
  if (paths.length > 12) shown.push(`…and ${(paths.length - 12).toLocaleString()} more`);
  return `${shown.join("\n")}\n\nChanges to tracked files are reverted. Untracked files are moved to a backup folder (kept 14 days) and can be restored from the notification.`;
}

/**
 * Discard flow: confirm (listing the files) → git_discard → toast with "Undo" when untracked files were moved to a
 * backup (Undo → git_restore_discarded). Returns the result, or null when cancelled or failed.
 */
export async function discardWithUndo(root: string, paths: string[], ui: DiscardUi): Promise<DiscardResult | null> {
  if (!paths.length) return null;
  const ok = await ui.confirm({
    title: paths.length === 1 ? `Discard changes to ${paths[0]}?` : `Discard changes to ${paths.length.toLocaleString()} files?`,
    message: discardMessage(paths),
    confirmLabel: "Discard",
    danger: true,
  });
  if (!ok) return null;
  let r: DiscardResult;
  try {
    r = await gitDiscard(root, paths);
  } catch (e) {
    ui.toast({ text: `Couldn't discard: ${errorText(e)}`, tone: "danger" });
    return null;
  }
  void fileIndexInvalidate(root).catch(() => {});
  ui.changed?.();
  const backupDir = r.backupDir;
  if (r.moved.length && backupDir) {
    ui.toast({
      text: discardSummary(r),
      durationMs: 12_000,
      action: { label: "Undo", run: () => void restoreDiscarded(root, backupDir, ui) },
    });
  } else {
    ui.toast({ text: discardSummary(r), tone: "ok" });
  }
  return r;
}

/** Moves backed-up files back; reports conflicts (files that exist again) as an error toast. */
export async function restoreDiscarded(root: string, backupDir: string, ui: Pick<DiscardUi, "toast" | "changed">): Promise<string[] | null> {
  try {
    const restored = await gitRestoreDiscarded(root, backupDir);
    void fileIndexInvalidate(root).catch(() => {});
    ui.changed?.();
    ui.toast({ text: `Restored ${restored.length.toLocaleString()} file${restored.length === 1 ? "" : "s"}`, tone: "ok" });
    return restored;
  } catch (e) {
    ui.changed?.();
    ui.toast({ text: `Couldn't restore: ${errorText(e)}`, tone: "danger", durationMs: 0 });
    return null;
  }
}

/* ───────────────────────── commit message */

/** Most a staged diff may contribute to the prompt. */
export const COMMIT_DIFF_LIMIT = 30_000;

export const COMMIT_SYSTEM =
  "You write git commit messages. Reply with the commit message only: a summary line in the imperative mood of at most 72 " +
  "characters, then (only when it helps) a blank line and a short body of plain sentences or '-' bullets wrapped at 72 " +
  "characters explaining what changed and why. No code fences, no quotes, no preamble, no trailing period on the summary.";

/** User content for the utility model: the staged diff, cut at COMMIT_DIFF_LIMIT characters on a line boundary. */
export function commitPrompt(diff: string, truncated: boolean): string {
  let body = diff;
  let cut = truncated;
  if (body.length > COMMIT_DIFF_LIMIT) {
    const at = body.lastIndexOf("\n", COMMIT_DIFF_LIMIT);
    body = body.slice(0, at > COMMIT_DIFF_LIMIT / 2 ? at : COMMIT_DIFF_LIMIT);
    cut = true;
  }
  return `Write a commit message for this staged diff${cut ? " (truncated; describe what is visible)" : ""}:\n\n${body}`;
}

/** Strips fences, quotes and "Commit message:" preambles that models add anyway. */
export function cleanCommitMessage(raw: string): string {
  let s = raw.replace(/\r\n/g, "\n").trim();
  const fence = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(s);
  if (fence) s = fence[1].trim();
  s = s.replace(/^(commit message|message|summary)\s*:\s*/i, "");
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith("`") && s.endsWith("`"))) s = s.slice(1, -1).trim();
  const lines = s.split("\n");
  lines[0] = lines[0].replace(/\.$/, "").trim();
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ───────────────────────── worktrees */

export interface WorktreeUi {
  confirm(o: { title: string; message: string; confirmLabel: string; danger?: boolean }): Promise<boolean>;
  toast(o: { text: string; tone?: "neutral" | "ok" | "warn" | "danger"; action?: { label: string; run: () => void }; durationMs?: number }): void;
}

/** Lists git worktrees for `root`. */
export function loadWorktrees(root: string): Promise<GitWorktree[]> {
  return gitWorktreeList(root);
}

/** Creates a git worktree for `branch` (optionally creating a new branch) and notifies via toast. */
export async function addWorktree(
  root: string,
  branch: string,
  createBranch: boolean,
  ui: Pick<WorktreeUi, "toast">,
  onOpenSession?: (wt: GitWorktree) => void,
): Promise<GitWorktree | null> {
  const name = branch.trim();
  if (!name) return null;
  try {
    const wt = await gitWorktreeAdd(root, name, undefined, createBranch);
    ui.toast({
      text: `Created worktree for ${wt.branch ?? name}`,
      tone: "ok",
      ...(onOpenSession ? { durationMs: 10_000, action: { label: "Open session", run: () => onOpenSession(wt) } } : {}),
    });
    return wt;
  } catch (e) {
    ui.toast({ text: `Couldn't create worktree: ${errorText(e)}`, tone: "danger" });
    return null;
  }
}

/** Confirms and removes a non-main git worktree. Returns true if removed. */
export async function removeWorktree(root: string, wt: GitWorktree, ui: WorktreeUi): Promise<boolean> {
  if (wt.isMain) return false;
  const label = wt.branch ?? wt.path;
  const ok = await ui.confirm({
    title: `Remove worktree ${label}?`,
    message: `Removes the worktree checkout at ${wt.path}. Uncommitted changes inside it may prevent removal.`,
    confirmLabel: "Remove",
    danger: true,
  });
  if (!ok) return false;
  try {
    await gitWorktreeRemove(root, wt.path);
    ui.toast({ text: `Removed worktree ${label}`, tone: "ok" });
    return true;
  } catch (e) {
    ui.toast({ text: `Couldn't remove worktree: ${errorText(e)}`, tone: "danger" });
    return false;
  }
}
