// Session changes (pure): aggregates a conversation's file-changing tool messages by file and by turn for the Changes
// pane, its badge and Undo all. Works outside git (data comes from toolMeta, not from the repository).
import type { ChatMessage, DiffLine } from "../core/types";
import { diffStats, lineDiff } from "../core/diff";
import { FILE_CHANGE_TOOLS } from "../core/toolinfo";
import { normRel } from "./paths";

/** Tools whose change the engine can revert (make_directory has no undo, as in v0.3). */
export const UNDOABLE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "delete_path", "move_path"]);

export type ChangeKind = "edit" | "create" | "delete" | "move" | "mkdir";

export interface ChangeEntry {
  msgId: string;
  turnId: string;
  seq: number;
  createdAt: number;
  toolName: string;
  kind: ChangeKind;
  /** display path (destination for moves) */
  path: string;
  from?: string;
  to?: string;
  added: number;
  removed: number;
  hunks: DiffLine[];
  undone: boolean;
  undoable: boolean;
}

export interface FileChange {
  /** display path; the key is case-insensitive */
  path: string;
  key: string;
  /** every change to this file, oldest first */
  entries: ChangeEntry[];
  /** totals over the entries that are not undone */
  added: number;
  removed: number;
  /** kind of the newest live change (or of the newest change when all are undone) */
  kind: ChangeKind;
  /** every change was undone */
  undone: boolean;
  /** live changes the engine can still revert */
  undoable: number;
  lastSeq: number;
}

export interface TurnChanges {
  turnId: string;
  /** the user message that started the turn (when loaded) */
  userMsgId: string | null;
  title: string;
  seq: number;
  createdAt: number;
  entries: ChangeEntry[];
  /** distinct files touched by live changes */
  files: number;
  added: number;
  removed: number;
  undone: boolean;
  undoable: number;
}

export interface SessionChanges {
  files: FileChange[];
  turns: TurnChanges[];
  /** files with at least one live change (the pane badge) */
  fileCount: number;
  added: number;
  removed: number;
  /** live undoable entries across the conversation */
  undoable: number;
}

export const EMPTY_SESSION: SessionChanges = { files: [], turns: [], fileCount: 0, added: 0, removed: 0, undoable: 0 };

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function kindOf(m: ChatMessage): ChangeKind {
  const meta = m.toolMeta ?? {};
  switch (m.toolName) {
    case "delete_path":
      return "delete";
    case "move_path":
      return "move";
    case "make_directory":
      return "mkdir";
    case "write_file": {
      const legacyPrev = (meta as Record<string, unknown>).previous;
      return meta.created || meta.previousRef === null || legacyPrev === null ? "create" : "edit";
    }
    default:
      return "edit";
  }
}

function hunksOf(m: ChatMessage): DiffLine[] {
  const meta = m.toolMeta ?? {};
  if (Array.isArray(meta.hunks)) return meta.hunks;
  // v0.3 rows kept the full before/after text inline
  const legacy = meta as Record<string, unknown>;
  if (typeof legacy.after === "string") return lineDiff(typeof legacy.previous === "string" ? legacy.previous : "", legacy.after);
  return [];
}

/** One entry per successful file-changing tool message (null for anything else). */
export function changeEntryOf(m: ChatMessage): ChangeEntry | null {
  if (m.role !== "tool" || !m.toolName || !FILE_CHANGE_TOOLS.has(m.toolName) || m.toolStatus !== "ok") return null;
  const meta = m.toolMeta ?? {};
  const kind = kindOf(m);
  const from = str(meta.from);
  const to = str(meta.to);
  const path = kind === "move" ? (to ?? str(meta.path) ?? "") : (str(meta.path) ?? to ?? "");
  if (!path) return null;
  const hunks = hunksOf(m);
  let added = typeof meta.added === "number" ? meta.added : NaN;
  let removed = typeof meta.removed === "number" ? meta.removed : NaN;
  if (Number.isNaN(added) || Number.isNaN(removed)) {
    const s = diffStats(hunks);
    if (Number.isNaN(added)) added = s.added;
    if (Number.isNaN(removed)) removed = s.removed;
  }
  return {
    msgId: m.id,
    turnId: m.turnId ?? "",
    seq: m.seq,
    createdAt: m.createdAt,
    toolName: m.toolName,
    kind,
    path: normRel(path),
    ...(from ? { from: normRel(from) } : {}),
    ...(to ? { to: normRel(to) } : {}),
    added,
    removed,
    hunks,
    undone: !!m.undone,
    undoable: UNDOABLE_TOOLS.has(m.toolName) && !m.undone && !!m.toolMeta,
  };
}

function firstLine(s: string, max = 80): string {
  const line = (s.split(/\r?\n/).find((l) => l.trim()) ?? "").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

/** Aggregates every message of a conversation (all branches: changes on disk don't depend on the visible path). */
export function aggregateSessionChanges(byId: Readonly<Record<string, ChatMessage>>): SessionChanges {
  const all = Object.values(byId);
  const entries: ChangeEntry[] = [];
  for (const m of all) {
    const e = changeEntryOf(m);
    if (e) entries.push(e);
  }
  if (!entries.length) return EMPTY_SESSION;
  entries.sort((a, b) => a.seq - b.seq);

  const files = new Map<string, FileChange>();
  for (const e of entries) {
    const key = e.path.toLowerCase();
    let f = files.get(key);
    if (!f) {
      f = { path: e.path, key, entries: [], added: 0, removed: 0, kind: e.kind, undone: true, undoable: 0, lastSeq: e.seq };
      files.set(key, f);
    }
    f.entries.push(e);
    f.lastSeq = e.seq;
    if (!e.undone) {
      f.added += e.added;
      f.removed += e.removed;
      f.undone = false;
      f.kind = e.kind;
      if (e.undoable) f.undoable++;
    } else if (f.undone) f.kind = e.kind;
  }

  const turns = new Map<string, TurnChanges>();
  for (const e of entries) {
    let t = turns.get(e.turnId);
    if (!t) {
      const user = e.turnId ? byId[e.turnId] : undefined;
      t = {
        turnId: e.turnId,
        userMsgId: user ? user.id : null,
        title: user ? firstLine(user.content) || "Turn" : "Earlier changes",
        seq: user ? user.seq : e.seq,
        createdAt: user ? user.createdAt : e.createdAt,
        entries: [],
        files: 0,
        added: 0,
        removed: 0,
        undone: true,
        undoable: 0,
      };
      turns.set(e.turnId, t);
    }
    t.entries.push(e);
  }
  for (const t of turns.values()) {
    const live = new Set<string>();
    for (const e of t.entries) {
      if (e.undone) continue;
      t.undone = false;
      t.added += e.added;
      t.removed += e.removed;
      live.add(e.path.toLowerCase());
      if (e.undoable) t.undoable++;
    }
    t.files = live.size;
  }

  const fileList = [...files.values()].sort((a, b) => b.lastSeq - a.lastSeq);
  let added = 0;
  let removed = 0;
  let undoable = 0;
  let fileCount = 0;
  for (const f of fileList) {
    if (f.undone) continue;
    fileCount++;
    added += f.added;
    removed += f.removed;
    undoable += f.undoable;
  }
  return { files: fileList, turns: [...turns.values()].sort((a, b) => a.seq - b.seq), fileCount, added, removed, undoable };
}

const memo = new WeakMap<object, SessionChanges>();

/** Memoized on the identity of the conversation's message map (msgStore replaces it on every change). */
export function sessionChangesFor(byId: Readonly<Record<string, ChatMessage>> | undefined): SessionChanges {
  if (!byId) return EMPTY_SESSION;
  let r = memo.get(byId);
  if (!r) {
    r = aggregateSessionChanges(byId);
    memo.set(byId, r);
  }
  return r;
}

/** Turn ids with live undoable changes, newest first (the order Undo all reverts them in). */
export function turnsToUndo(s: SessionChanges): string[] {
  return s.turns
    .filter((t) => t.undoable > 0)
    .sort((a, b) => b.seq - a.seq)
    .map((t) => t.turnId);
}

/** Message ids to revert for one file, newest first. */
export function fileUndoOrder(f: FileChange): string[] {
  return f.entries
    .filter((e) => e.undoable)
    .sort((a, b) => b.seq - a.seq)
    .map((e) => e.msgId);
}

/** Concatenated display diff of a file's live changes (one gap row per change when several). */
export function fileHunks(f: FileChange): DiffLine[] {
  const live = f.entries.filter((e) => !e.undone);
  const list = live.length ? live : f.entries;
  if (list.length === 1) return list[0].hunks;
  const out: DiffLine[] = [];
  list.forEach((e, i) => {
    out.push({ type: "gap", text: `Change ${i + 1} of ${list.length}${e.undone ? " (undone)" : ""}` });
    out.push(...e.hunks);
  });
  return out;
}
