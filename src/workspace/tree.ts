// File tree model for the Files pane (pure): lazily loaded folders flattened into fixed-height rows for VirtualList.

/** One entry of `list_dir_entries` (v0.3 wire shape, snake_case). `path` is workspace-relative with forward slashes. */
export interface DirEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  ignored: boolean;
}

export type DirNode = { status: "loading"; entries?: DirEntry[] } | { status: "ready"; entries: DirEntry[] } | { status: "error"; error: string };

export type TreeRow =
  | { kind: "entry"; key: string; entry: DirEntry; depth: number; expanded: boolean; loading: boolean }
  | { kind: "loading"; key: string; depth: number }
  | { kind: "error"; key: string; depth: number; path: string; error: string }
  | { kind: "empty"; key: string; depth: number };

export interface FlattenOptions {
  /** hide gitignored entries */
  hideIgnored?: boolean;
  /** hard cap on emitted rows (protects the UI from pathological folders) */
  maxRows?: number;
}

/**
 * Depth-first flattening of the loaded part of the tree. `nodes["."]` is the root listing. A folder's children are
 * emitted only when it is expanded; an expanded folder whose listing is missing or loading yields a "loading" row
 * (a refresh that keeps the previous entries shows them instead), an error yields an "error" row and an empty folder an
 * "empty" row.
 */
export function flattenTree(nodes: Readonly<Record<string, DirNode>>, expanded: ReadonlySet<string>, opts: FlattenOptions = {}): TreeRow[] {
  const out: TreeRow[] = [];
  const max = opts.maxRows ?? 200_000;
  const walk = (dir: string, depth: number): void => {
    const node = nodes[dir];
    const entries = node?.status === "ready" ? node.entries : node?.status === "loading" ? node.entries : undefined;
    if (!node || (node.status === "loading" && !entries)) {
      out.push({ kind: "loading", key: `${dir}\u0000loading`, depth });
      return;
    }
    if (node.status === "error") {
      out.push({ kind: "error", key: `${dir}\u0000error`, depth, path: dir, error: node.error });
      return;
    }
    const list = opts.hideIgnored ? (entries ?? []).filter((e) => !e.ignored) : (entries ?? []);
    if (!list.length) {
      out.push({ kind: "empty", key: `${dir}\u0000empty`, depth });
      return;
    }
    for (const entry of list) {
      if (out.length >= max) return;
      const isOpen = entry.is_dir && expanded.has(entry.path);
      const child = nodes[entry.path];
      out.push({ kind: "entry", key: entry.path, entry, depth, expanded: isOpen, loading: isOpen && child?.status === "loading" });
      if (isOpen) walk(entry.path, depth + 1);
    }
  };
  walk(".", 0);
  return out;
}

/** Folders that must be (re)loaded to show the expanded tree: the root plus every expanded folder whose parent chain is open. */
export function visibleFolders(nodes: Readonly<Record<string, DirNode>>, expanded: ReadonlySet<string>): string[] {
  const out = ["."];
  const walk = (dir: string) => {
    const node = nodes[dir];
    const entries = node && node.status !== "error" ? node.entries ?? [] : [];
    for (const e of entries) {
      if (e.is_dir && expanded.has(e.path)) {
        out.push(e.path);
        walk(e.path);
      }
    }
  };
  walk(".");
  return out;
}

/** Index of the row for `path` (an entry row), or -1. */
export function rowIndexOf(rows: readonly TreeRow[], path: string): number {
  const p = path.toLowerCase();
  return rows.findIndex((r) => r.kind === "entry" && r.entry.path.toLowerCase() === p);
}

/** Git status letter for display ("M", "A", "D", "R", "?", "U") from the porcelain index/worktree codes. */
export function gitLetter(f: { index: string; worktree: string; untracked: boolean; conflicted: boolean }): string {
  if (f.conflicted) return "U";
  if (f.untracked) return "?";
  const pick = (c: string) => (c && c !== "." && c !== " " ? c : "");
  const w = pick(f.worktree);
  const i = pick(f.index);
  const c = w || i;
  if (c === "T") return "M";
  return c || "M";
}
