// Undo and inline diff review comment flows shared by the Changes pane and commands.
import { errorText } from "../core/tauri";
import { msgStore } from "../state/stores";
import { ensureMessages } from "../state/actions";
import { confirm, openOverlay } from "../state/ui";
import type { DiffComment } from "../ui/DiffView";
import { toast } from "../ui/registry/toastStore";
import { maybeEngine } from "./engineEvents";
import { sessionChangesFor, turnsToUndo } from "./sessionChanges";
import { clearDiffComments, getDiffComments, refreshRoot } from "./store";

/** Result toast; failures get a sticky danger toast with "Show details". */
export function undoResultToast(what: string, failed: string[], reverted: number): void {
  if (!failed.length) {
    toast.show({ text: reverted ? `${what}: reverted ${reverted.toLocaleString()} change${reverted === 1 ? "" : "s"}` : `${what}: nothing to revert`, tone: "ok" });
    return;
  }
  toast.show({
    text: `${what}: ${failed.length.toLocaleString()} change${failed.length === 1 ? "" : "s"} couldn't be reverted`,
    tone: "danger",
    durationMs: 0,
    action: { label: "Show details", run: () => openOverlay({ kind: "json", title: `${what}: failures`, data: failed }) },
  });
}

/**
 * Undo all: confirm, then engine().undoTurn for every turn with live changes, newest turn first (v0.3 rows without a
 * turn id are undone one by one). Returns false when cancelled or there was nothing to undo.
 */
export async function undoAllChanges(convId: string, root: string | null): Promise<boolean> {
  const eng = maybeEngine();
  if (!eng) return false;
  await ensureMessages(convId).catch(() => {});
  const changes = sessionChangesFor(msgStore.get().byConv[convId]?.byId);
  if (!changes.undoable) {
    toast.show({ text: "Nothing to undo in this session" });
    return false;
  }
  const ok = await confirm({
    title: "Undo all changes?",
    message: `Reverts ${changes.fileCount.toLocaleString()} file${changes.fileCount === 1 ? "" : "s"} changed in this session, newest change first. Files the agent created are deleted again.`,
    confirmLabel: "Undo all",
    danger: true,
  });
  if (!ok) return false;
  let reverted = 0;
  const failed: string[] = [];
  try {
    for (const turnId of turnsToUndo(changes)) {
      if (turnId) {
        try {
          const r = await eng.undoTurn(convId, turnId);
          reverted += r.reverted;
          failed.push(...r.failed);
        } catch (e) {
          failed.push(errorText(e));
        }
        continue;
      }
      const t = changes.turns.find((x) => x.turnId === "");
      for (const e of [...(t?.entries ?? [])].filter((x) => x.undoable).sort((a, b) => b.seq - a.seq)) {
        try {
          await eng.undoChange(convId, e.msgId);
          reverted++;
        } catch (err) {
          failed.push(`${e.path}: ${errorText(err)}`);
        }
      }
    }
  } finally {
    if (root) refreshRoot(root, 0);
  }
  undoResultToast("Undo all", failed, reverted);
  return true;
}

/* ───────────────────────── inline diff review comments */

/** Counts all draft inline review comments across files. */
export function countDiffComments(byPath: Readonly<Record<string, readonly DiffComment[]>> | undefined): number {
  if (!byPath) return 0;
  let total = 0;
  for (const k in byPath) total += byPath[k]?.length ?? 0;
  return total;
}

/**
 * Formats draft inline review comments grouped by file, with each entry as `path:line (side): comment`.
 * Returns `""` when there are no comments.
 */
export function formatDiffComments(byPath: Readonly<Record<string, readonly DiffComment[]>>): string {
  const paths = Object.keys(byPath)
    .filter((p) => (byPath[p]?.length ?? 0) > 0)
    .sort((a, b) => a.localeCompare(b));
  if (!paths.length) return "";
  const sections: string[] = [];
  for (const path of paths) {
    const sorted = [...byPath[path]].sort((a, b) => a.line - b.line || (a.side === b.side ? 0 : a.side === "old" ? -1 : 1));
    const lines = sorted.map((c) => `- ${path}:${c.line} (${c.side}): ${c.text.replace(/\r\n/g, "\n").trim()}`);
    sections.push(`### ${path}\n${lines.join("\n")}`);
  }
  return `Please address these diff review comments:\n\n${sections.join("\n\n")}`;
}

/** Formats and sends all draft review comments in `scope` into `convId`, clearing drafts on success. */
export async function sendDiffComments(convId: string, scope: string): Promise<boolean> {
  const byPath = getDiffComments(scope);
  const text = formatDiffComments(byPath);
  if (!text) return false;
  const eng = maybeEngine();
  if (!eng) {
    toast.show({ text: "Couldn't send review comments: engine is not ready", tone: "danger" });
    return false;
  }
  try {
    await eng.send(convId, { text });
    clearDiffComments(scope);
    return true;
  } catch (e) {
    toast.show({ text: `Couldn't send review comments: ${errorText(e)}`, tone: "danger" });
    return false;
  }
}
