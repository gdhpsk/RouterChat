// P13 stores: per-workspace tree and git caches, pane UI requests (preview, review turn, commit focus) and terminal tabs.
// Kept outside React so state survives the inspector hiding/remounting panes. No JSX, no hooks (hooks live in hooks.ts).
import { createStore, type Store } from "../state/createStore";
import { msgStore } from "../state/stores";
import { gitStatus, type GitStatus } from "../core/rust";
import { errorText } from "../core/tauri";
import type { DiffComment } from "../ui/DiffView";
import { ancestorsOf, normRel, rootKey } from "./paths";
import { listDirEntries, listProcesses } from "./rustExtra";
import { agentCommandsMemo, initialTerminalState, terminalReducer, type TerminalAction, type TerminalState } from "./terminalState";
import { visibleFolders, type DirNode } from "./tree";

/* ═════════════════════════ pane UI state */

export interface TreeState {
  nodes: Record<string, DirNode>;
  /** expanded folder paths (workspace-relative) */
  expanded: string[];
}

export interface WsUiState {
  /** file previewed in the Files pane, per workspace root key */
  preview: Record<string, { path: string; seq: number } | null>;
  /** changes.reviewTurn request */
  reviewTurn: { convId: string | null; turnId: string; seq: number } | null;
  /** changes.commit request (focus the message box) */
  commitFocus: number;
  /** commit message drafts per root key */
  commitDraft: Record<string, string>;
  /** Files filter text per root key */
  filter: Record<string, string>;
  /** Files tree/preview split: preview height as a fraction of the pane (0.2–0.8) */
  split: number;
  /** "Hide ignored files" toggle */
  hideIgnored: boolean;
  /** draft inline diff review comments: scopeKey (convId|rootKey) → file path → comments */
  diffComments: Record<string, Record<string, DiffComment[]>>;
  trees: Record<string, TreeState>;
}

let seq = 0;
export const wsStore: Store<WsUiState> = createStore<WsUiState>({
  preview: {},
  reviewTurn: null,
  commitFocus: 0,
  commitDraft: {},
  filter: {},
  split: 0.45,
  hideIgnored: false,
  diffComments: {},
  trees: {},
});

export function setPreview(root: string, path: string | null): void {
  const k = rootKey(root);
  wsStore.set((s) => ({ ...s, preview: { ...s.preview, [k]: path ? { path, seq: ++seq } : null } }));
}

export function requestReviewTurn(convId: string | null, turnId: string): void {
  wsStore.set((s) => ({ ...s, reviewTurn: { convId, turnId, seq: ++seq } }));
}

export function clearReviewTurn(): void {
  wsStore.set((s) => (s.reviewTurn ? { ...s, reviewTurn: null } : s));
}

export function requestCommitFocus(): void {
  wsStore.set((s) => ({ ...s, commitFocus: s.commitFocus + 1 }));
}

export function setCommitDraft(root: string, text: string): void {
  const k = rootKey(root);
  wsStore.set((s) => (s.commitDraft[k] === text ? s : { ...s, commitDraft: { ...s.commitDraft, [k]: text } }));
}

export function setFilter(root: string, text: string): void {
  const k = rootKey(root);
  wsStore.set((s) => (s.filter[k] === text ? s : { ...s, filter: { ...s.filter, [k]: text } }));
}

export function setSplit(fraction: number): void {
  const v = Math.min(0.8, Math.max(0.2, fraction));
  wsStore.set((s) => (Math.abs(s.split - v) < 0.001 ? s : { ...s, split: v }));
}

export function setHideIgnored(v: boolean): void {
  wsStore.set((s) => (s.hideIgnored === v ? s : { ...s, hideIgnored: v }));
}

/* ═════════════════════════ diff review comments */

const EMPTY_DIFF_COMMENTS: Record<string, DiffComment[]> = {};

/** Scope key for draft inline review comments (per conversation + workspace folder). */
export function diffCommentScope(convId: string, root: string): string {
  return `${convId}|${rootKey(root)}`;
}

export function getDiffComments(scope: string): Record<string, DiffComment[]> {
  return wsStore.get().diffComments[scope] ?? EMPTY_DIFF_COMMENTS;
}

export function addDiffComment(
  scope: string,
  path: string,
  comment: { line: number; side: "old" | "new"; text: string },
): DiffComment | null {
  const text = comment.text.trim();
  if (!text) return null;
  const entry: DiffComment = { id: `dc-${++seq}`, line: comment.line, side: comment.side, text };
  wsStore.set((s) => {
    const byPath = s.diffComments[scope] ?? {};
    const prev = byPath[path] ?? [];
    return {
      ...s,
      diffComments: {
        ...s.diffComments,
        [scope]: { ...byPath, [path]: [...prev, entry] },
      },
    };
  });
  return entry;
}

export function deleteDiffComment(scope: string, path: string, id: string): void {
  wsStore.set((s) => {
    const byPath = s.diffComments[scope];
    const prev = byPath?.[path];
    if (!prev || !prev.some((c) => c.id === id)) return s;
    const nextList = prev.filter((c) => c.id !== id);
    const nextByPath = { ...byPath };
    if (nextList.length) nextByPath[path] = nextList;
    else delete nextByPath[path];
    const nextAll = { ...s.diffComments };
    if (Object.keys(nextByPath).length) nextAll[scope] = nextByPath;
    else delete nextAll[scope];
    return { ...s, diffComments: nextAll };
  });
}

export function clearDiffComments(scope: string): void {
  wsStore.set((s) => {
    if (!(scope in s.diffComments)) return s;
    const nextAll = { ...s.diffComments };
    delete nextAll[scope];
    return { ...s, diffComments: nextAll };
  });
}

/* ═════════════════════════ file tree */

const EMPTY_TREE: TreeState = { nodes: {}, expanded: [] };

export function treeOf(root: string): TreeState {
  return wsStore.get().trees[rootKey(root)] ?? EMPTY_TREE;
}

function patchTree(root: string, fn: (t: TreeState) => TreeState): void {
  const k = rootKey(root);
  wsStore.set((s) => {
    const cur = s.trees[k] ?? EMPTY_TREE;
    const next = fn(cur);
    return next === cur ? s : { ...s, trees: { ...s.trees, [k]: next } };
  });
}

const loadTokens = new Map<string, number>();

/** (Re)loads one folder listing; keeps the previous entries visible while loading. */
export async function loadDir(root: string, path: string): Promise<void> {
  const dir = normRel(path);
  const key = `${rootKey(root)}|${dir.toLowerCase()}`;
  const token = (loadTokens.get(key) ?? 0) + 1;
  loadTokens.set(key, token);
  patchTree(root, (t) => {
    const prev = t.nodes[dir];
    const entries = prev?.status === "ready" ? prev.entries : prev?.status === "loading" ? prev.entries : undefined;
    return { ...t, nodes: { ...t.nodes, [dir]: entries ? { status: "loading", entries } : { status: "loading" } } };
  });
  let node: DirNode;
  try {
    node = { status: "ready", entries: await listDirEntries(root, dir) };
  } catch (e) {
    node = { status: "error", error: errorText(e) };
  }
  if (loadTokens.get(key) !== token) return;
  patchTree(root, (t) => ({ ...t, nodes: { ...t.nodes, [dir]: node } }));
}

/** Loads the root listing once (no-op when it is already loaded or loading). */
export function ensureTree(root: string): void {
  if (!treeOf(root).nodes["."]) void loadDir(root, ".");
}

/** Reloads every visible folder (root + open folders). */
export async function refreshTree(root: string): Promise<void> {
  const t = treeOf(root);
  if (!t.nodes["."]) return;
  const dirs = visibleFolders(t.nodes, new Set(t.expanded));
  // drop cached listings of folders that are not visible any more so they reload when reopened
  patchTree(root, (cur) => {
    const keep: Record<string, DirNode> = {};
    for (const d of dirs) if (cur.nodes[d]) keep[d] = cur.nodes[d];
    return { ...cur, nodes: keep };
  });
  await Promise.all(dirs.map((d) => loadDir(root, d)));
}

export function toggleDir(root: string, path: string, open?: boolean): void {
  const dir = normRel(path);
  const t = treeOf(root);
  const isOpen = t.expanded.includes(dir);
  const want = open ?? !isOpen;
  if (want === isOpen) return;
  patchTree(root, (cur) => ({ ...cur, expanded: want ? [...cur.expanded, dir] : cur.expanded.filter((p) => p !== dir) }));
  if (want) {
    const n = t.nodes[dir];
    if (!n || n.status === "error") void loadDir(root, dir);
  }
}

export function collapseAll(root: string): void {
  patchTree(root, (cur) => (cur.expanded.length ? { ...cur, expanded: [] } : cur));
}

/** Expands every ancestor of `rel` and loads the missing listings (for "reveal in tree"). */
export async function revealInTree(root: string, rel: string): Promise<void> {
  const chain = ancestorsOf(rel);
  if (!chain.length) {
    ensureTree(root);
    return;
  }
  patchTree(root, (cur) => {
    const set = new Set(cur.expanded);
    let changed = false;
    for (const d of chain)
      if (!set.has(d)) {
        set.add(d);
        changed = true;
      }
    return changed ? { ...cur, expanded: [...set] } : cur;
  });
  const t = treeOf(root);
  const loads: Promise<void>[] = [];
  if (!t.nodes["."]) loads.push(loadDir(root, "."));
  for (const d of chain) if (!t.nodes[d] || t.nodes[d].status === "error") loads.push(loadDir(root, d));
  await Promise.all(loads);
}

/* ═════════════════════════ git status cache */

export interface GitEntry {
  status: GitStatus | null;
  loading: boolean;
  error: string | null;
  at: number;
}

export const gitStore: Store<Record<string, GitEntry>> = createStore<Record<string, GitEntry>>({});
const gitInFlight = new Map<string, { again: boolean; promise: Promise<void> }>();

export function gitEntry(root: string): GitEntry | undefined {
  return gitStore.get()[rootKey(root)];
}

/** Refreshes git status (deduplicated: a refresh requested while one runs runs once more afterwards). */
export function refreshGit(root: string): Promise<void> {
  const k = rootKey(root);
  const running = gitInFlight.get(k);
  if (running) {
    running.again = true;
    return running.promise;
  }
  const slot = { again: false, promise: Promise.resolve() };
  const run = async (): Promise<void> => {
    gitStore.set((s) => ({ ...s, [k]: { status: s[k]?.status ?? null, loading: true, error: null, at: s[k]?.at ?? 0 } }));
    try {
      const status = await gitStatus(root);
      gitStore.set((s) => ({ ...s, [k]: { status, loading: false, error: null, at: Date.now() } }));
    } catch (e) {
      gitStore.set((s) => ({ ...s, [k]: { status: s[k]?.status ?? null, loading: false, error: errorText(e), at: Date.now() } }));
    }
    if (slot.again) {
      slot.again = false;
      await run();
    }
  };
  gitInFlight.set(k, slot);
  slot.promise = run().finally(() => gitInFlight.delete(k));
  return slot.promise;
}

/** Git status if older than `maxAgeMs` (or never loaded). */
export function ensureGit(root: string, maxAgeMs = 5_000): void {
  const e = gitEntry(root);
  if (!e || (!e.loading && Date.now() - e.at > maxAgeMs)) void refreshGit(root);
}

/* ═════════════════════════ refresh after file changes */

const pendingRefresh = new Map<string, ReturnType<typeof setTimeout>>();

/** Debounced refresh of everything cached for a workspace (tree listings, git status). */
export function refreshRoot(root: string, delayMs = 300): void {
  const k = rootKey(root);
  const t = pendingRefresh.get(k);
  if (t) clearTimeout(t);
  pendingRefresh.set(
    k,
    setTimeout(() => {
      pendingRefresh.delete(k);
      if (wsStore.get().trees[k]?.nodes["."]) void refreshTree(root);
      if (gitStore.get()[k]) void refreshGit(root);
    }, delayMs),
  );
}

/* ═════════════════════════ terminal */

export const termStore: Store<TerminalState> = createStore<TerminalState>(initialTerminalState);

export function termDispatch(a: TerminalAction): void {
  termStore.set((s) => terminalReducer(s, a));
}

/** Every background command id found in loaded conversations. */
function knownProcIds(): string[] {
  const ids: string[] = [];
  const byConv = msgStore.get().byConv;
  for (const c in byConv) for (const a of agentCommandsMemo(byConv[c].byId)) ids.push(a.procId);
  return ids;
}

let procTimer: ReturnType<typeof setInterval> | null = null;
let procWatchers = 0;

/** One `list_processes` round trip into termStore.procs. */
export async function pollProcsOnce(): Promise<void> {
  const known = knownProcIds();
  try {
    const list = await listProcesses();
    termDispatch({ type: "procs", list: list.map((p) => ({ id: p.id, running: p.running, seconds: p.seconds })), known });
  } catch {
    /* outside the desktop app */
  }
}

function anyProcLive(): boolean {
  const s = termStore.get();
  for (const id of knownProcIds()) {
    const st = s.procs[id];
    if (!st || (st !== "gone" && st.running)) return true;
  }
  return false;
}

/** Polls `list_processes` every 2 s while a known agent command runs (or a pane watches). Cheap in-memory Rust call. */
export function scheduleProcPoll(): void {
  void pollProcsOnce();
  if (procTimer) return;
  procTimer = setInterval(() => {
    if (!procWatchers && !anyProcLive()) {
      if (procTimer) clearInterval(procTimer);
      procTimer = null;
      return;
    }
    void pollProcsOnce();
  }, 2_000);
}

/** Keeps the process poll running while the Terminal pane is visible. */
export function watchProcs(): () => void {
  procWatchers++;
  scheduleProcPoll();
  return () => {
    procWatchers = Math.max(0, procWatchers - 1);
  };
}
