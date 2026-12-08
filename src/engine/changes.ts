// Undo per change, undo turn and rewind (§3.4 "Checkpoints & rewind"). Snapshots come from gzip blobs (previousRef)
// through readBlobText; v0.3 rows that still carry `previous` inline are supported too.
import type { ChatMessage } from "../core/types";
import { EngineError } from "../core/engine";
import { ensureMessages, getMessage, patchMessage, readBlobText, setLeaf } from "../state/actions";
import { msgStore } from "../state/stores";
import { invalidateInstructions } from "./system";
import { errText, getConv, type Runtime } from "./runtime";

/** Tools whose changes can be reverted (make_directory has no undo, as in v0.3). */
export const UNDOABLE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "delete_path", "move_path"]);

export function isUndoable(m: ChatMessage): boolean {
  return m.role === "tool" && !!m.toolName && UNDOABLE_TOOLS.has(m.toolName) && m.toolStatus === "ok" && !m.undone && !!m.toolMeta;
}

async function previousText(m: ChatMessage): Promise<string | null> {
  const meta = m.toolMeta ?? {};
  if (meta.created) return null;
  if (meta.previousRef === null) return null;
  if (typeof meta.previousRef === "string") {
    const t = await readBlobText(meta.previousRef);
    if (t === null) throw new Error("The saved copy of this file is missing, so the change can't be undone.");
    return t;
  }
  const legacy = (meta as Record<string, unknown>).previous;
  if (typeof legacy === "string") return legacy;
  if (legacy === null) return null;
  throw new Error("No saved copy of the file was kept for this change.");
}

/** Reverts one file change through the v0.3 Rust commands. Throws with a readable message. */
async function revert(rt: Runtime, m: ChatMessage): Promise<void> {
  const meta = m.toolMeta ?? {};
  switch (m.toolName) {
    case "write_file":
    case "edit_file":
      if (!meta.path) throw new Error("The changed path wasn't recorded.");
      await rt.call("undo_write", { path: meta.path, previous: await previousText(m) });
      return;
    case "delete_path":
      if (!meta.backup || !meta.path) throw new Error("No backup was kept for this delete.");
      await rt.call("restore_backup", { backup: meta.backup, path: meta.path });
      return;
    case "move_path":
      if (!meta.from || !meta.to) throw new Error("The move wasn't recorded.");
      await rt.call("undo_move", { from: meta.from, to: meta.to });
      return;
    default:
      throw new Error(`${m.toolName ?? "This change"} can't be undone.`);
  }
}

function changedPaths(m: ChatMessage): string[] {
  const meta = m.toolMeta ?? {};
  return [meta.path, meta.from, meta.to].filter((p): p is string => typeof p === "string" && !!p);
}

function label(m: ChatMessage): string {
  const meta = m.toolMeta ?? {};
  return meta.path ?? (meta.from && meta.to ? `${meta.from} → ${meta.to}` : (m.toolName ?? "change"));
}

/** Reverts the given tool messages newest first; marks each `undone` and emits files:changed per turn. */
async function revertAll(rt: Runtime, convId: string, msgs: ChatMessage[]): Promise<{ reverted: number; failed: string[] }> {
  const sorted = [...msgs].sort((a, b) => b.seq - a.seq);
  const failed: string[] = [];
  let reverted = 0;
  const byTurn = new Map<string, string[]>();
  const root = getConv(convId)?.workspace ?? "";
  for (const m of sorted) {
    try {
      await revert(rt, m);
      patchMessage(convId, m.id, { undone: true }, { persist: "now" });
      reverted++;
      const list = byTurn.get(m.turnId ?? "") ?? [];
      list.push(...changedPaths(m));
      byTurn.set(m.turnId ?? "", list);
    } catch (e) {
      failed.push(`${label(m)}: ${errText(e)}`);
    }
  }
  if (root) invalidateInstructions(rt, root);
  for (const [turnId, paths] of byTurn) rt.emit({ type: "files:changed", convId, turnId, root, paths });
  return { reverted, failed };
}

export async function undoChange(rt: Runtime, convId: string, toolMsgId: string): Promise<void> {
  await ensureMessages(convId);
  const m = getMessage(convId, toolMsgId);
  if (!m) throw new EngineError("not_found", "That change no longer exists.");
  if (m.undone) return;
  if (!isUndoable(m)) throw new EngineError("invalid", "This change can't be undone.");
  const r = await revertAll(rt, convId, [m]);
  if (r.failed.length) throw new Error(`Undo failed: ${r.failed[0]}`);
}

function allMessages(convId: string): ChatMessage[] {
  return Object.values(msgStore.get().byConv[convId]?.byId ?? {});
}

export async function undoTurn(rt: Runtime, convId: string, turnId: string): Promise<{ reverted: number; failed: string[] }> {
  await ensureMessages(convId);
  return revertAll(
    rt,
    convId,
    allMessages(convId).filter((m) => m.turnId === turnId && isUndoable(m)),
  );
}

/**
 * Rewind to message M: "code" undoes, newest first, every non-undone change in turns at or after M's turn; "chat" sets the
 * leaf to M's parent (M and later stay as a branch); "both" does both.
 */
export async function rewind(rt: Runtime, convId: string, messageId: string, what: "code" | "chat" | "both"): Promise<{ reverted: number; failed: string[] }> {
  await ensureMessages(convId);
  const m = getMessage(convId, messageId);
  if (!m) throw new EngineError("not_found", "That message no longer exists.");
  let result = { reverted: 0, failed: [] as string[] };
  if (what === "code" || what === "both") {
    const turnId = m.turnId ?? (m.role === "user" ? m.id : undefined);
    const start = turnId ? (getMessage(convId, turnId)?.seq ?? m.seq) : m.seq;
    const from = Math.min(start, m.seq);
    result = await revertAll(
      rt,
      convId,
      allMessages(convId).filter((x) => x.seq >= from && isUndoable(x)),
    );
  }
  if (what === "chat" || what === "both") setLeaf(convId, m.parentId);
  return result;
}
