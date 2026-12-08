// Inspector ▸ Files (§2.7): lazy tree (list_dir_entries) in a fixed-row VirtualList, git letters, index-backed filter,
// resizable preview split, row actions, refresh on files:changed and window focus, folder-missing state.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { PaneProps } from "../ui/registry/panes";
import { ContextMenu, EmptyState, Icon, IconButton, InlineError, Skeleton, TextField, VirtualList, highlightMatch, type MenuItem, type VirtualListHandle } from "../ui";
import { errorText } from "../core/tauri";
import { folderName } from "../core/format";
import { FolderMissing, NoFolder } from "./common";
import { FilePreviewView } from "./FilePreview";
import { copyPath, mentionPath, openExternally, revealInExplorer } from "./fileActions";
import { gitDecorations } from "./gitFlow";
import { useFolderExists, useGit, useOnWindowFocus, useTree, useWorkspaceRoot, useWsUi } from "./hooks";
import { baseName, isAbsolutePath, normRel, rootKey, toRel } from "./paths";
import { listFilesJson } from "./rustExtra";
import { collapseAll, ensureGit, ensureTree, loadDir, refreshGit, refreshTree, revealInTree, setFilter, setHideIgnored, setPreview, setSplit, toggleDir } from "./store";
import { flattenTree, rowIndexOf, type TreeRow } from "./tree";
import { WorkspaceSettingsSheet } from "./WorkspaceSettings";
import "./workspace.css";

const ROW_H = 26;
const FILTER_LIMIT = 300;

export default function FilesPane({ convId, active }: PaneProps): JSX.Element {
  const root = useWorkspaceRoot(convId);
  if (!root) return <NoFolder what="The file browser" />;
  return <FilesForRoot key={rootKey(root)} root={root} convId={convId} active={active} />;
}

function FilesForRoot({ root, convId, active }: { root: string; convId: string | null; active: boolean }): JSX.Element {
  const exists = useFolderExists(root, active);
  const k = rootKey(root);
  const preview = useWsUi((s) => s.preview[k] ?? null);
  const split = useWsUi((s) => s.split);
  const filter = useWsUi((s) => s.filter[k] ?? "");
  const git = useGit(root);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!active) return;
    ensureTree(root);
    ensureGit(root, 10_000);
  }, [root, active]);

  const onFocus = useCallback(() => {
    void refreshTree(root);
    void refreshGit(root);
  }, [root]);
  useOnWindowFocus(onFocus, active);

  if (exists === false) return <FolderMissing root={root} convId={convId} />;

  const startDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const body = bodyRef.current;
    if (!body) return;
    e.preventDefault();
    const rect = body.getBoundingClientRect();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => setSplit(1 - (ev.clientY - rect.top) / rect.height);
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const onSplitKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowUp") setSplit(split + 0.05);
    else if (e.key === "ArrowDown") setSplit(split - 0.05);
    else return;
    e.preventDefault();
  };

  const branch = git?.status?.isRepo ? git.status.branch ?? "detached" : null;

  return (
    <div className="ws-pane ws-files">
      <div className="ws-pane-head">
        <Icon name="folder" size={14} />
        <span className="ws-pane-title" title={root}>
          {folderName(root)}
        </span>
        {branch && (
          <span className="ws-branch" title={`Branch ${branch}`}>
            <Icon name="git-branch" size={12} />
            {branch}
          </span>
        )}
        <span className="ws-grow" />
        <IconButton icon="refresh" label="Refresh" size="sm" onClick={onFocus} />
        <IconButton icon="chevron-right" label="Collapse all" size="sm" onClick={() => collapseAll(root)} />
        <HideIgnoredToggle />
        <IconButton icon="folder-open" label="Reveal in Explorer" size="sm" onClick={() => void revealInExplorer(root, ".")} />
        <IconButton icon="settings" label="Workspace settings" size="sm" onClick={() => setSettingsOpen(true)} />
      </div>
      <div className="ws-files-filter">
        <TextField
          size="sm"
          icon="search"
          placeholder="Filter files"
          aria-label="Filter files"
          value={filter}
          onChange={(e) => setFilter(root, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && filter) {
              e.preventDefault();
              e.stopPropagation();
              setFilter(root, "");
            }
          }}
          suffix={filter ? <IconButton icon="x" label="Clear filter" size="xs" onClick={() => setFilter(root, "")} /> : undefined}
        />
      </div>
      <div className="ws-files-body" ref={bodyRef}>
        <div className="ws-files-tree" style={{ flexBasis: preview ? `${(1 - split) * 100}%` : "100%" }}>
          {filter.trim() ? <FilterResults root={root} query={filter} selected={preview?.path ?? null} /> : <Tree root={root} preview={preview} />}
        </div>
        {preview && (
          <>
            <div
              className="ws-split-handle"
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize preview"
              aria-valuenow={Math.round(split * 100)}
              aria-valuemin={20}
              aria-valuemax={80}
              tabIndex={0}
              onPointerDown={startDrag}
              onKeyDown={onSplitKey}
            />
            <div className="ws-files-preview" style={{ flexBasis: `${split * 100}%` }}>
              <FilePreviewView root={root} path={preview.path} onClose={() => setPreview(root, null)} />
            </div>
          </>
        )}
      </div>
      {settingsOpen && <WorkspaceSettingsSheet path={root} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}

function HideIgnoredToggle(): JSX.Element {
  const hide = useWsUi((s) => s.hideIgnored);
  return <IconButton icon={hide ? "eye-off" : "eye"} label={hide ? "Show ignored files" : "Hide ignored files"} size="sm" active={hide} onClick={() => setHideIgnored(!hide)} />;
}

/* ───────────────────────── tree */

function rowMenu(root: string, path: string, isDir: boolean): MenuItem[] {
  const items: MenuItem[] = [];
  if (!isDir) items.push({ id: "preview", label: "Preview", icon: "eye", onSelect: () => setPreview(root, path) });
  items.push(
    { id: "mention", label: "Mention in message", icon: "at", onSelect: () => mentionPath(path, isDir) },
    { id: "open", label: "Open with default app", icon: "external", onSelect: () => void openExternally(root, path) },
    { id: "reveal", label: "Reveal in Explorer", icon: "folder-open", onSelect: () => void revealInExplorer(root, path) },
    { id: "sep", type: "separator" },
    { id: "copy", label: "Copy path", icon: "copy", onSelect: () => void copyPath(root, path) },
    { id: "copy-rel", label: "Copy relative path", icon: "copy", onSelect: () => void copyPath(root, path, true) },
  );
  return items;
}

function Tree({ root, preview }: { root: string; preview: { path: string; seq: number } | null }): JSX.Element {
  const tree = useTree(root);
  const hideIgnored = useWsUi((s) => s.hideIgnored);
  const git = useGit(root);
  const expanded = useMemo(() => new Set(tree.expanded), [tree.expanded]);
  const rows = useMemo(() => flattenTree(tree.nodes, expanded, { hideIgnored }), [tree.nodes, expanded, hideIgnored]);
  const deco = useMemo(() => gitDecorations(git?.status ?? null, root), [git?.status, root]);
  const listRef = useRef<VirtualListHandle>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [focusIdx, setFocusIdx] = useState(0);
  const previewRel = useMemo(() => (preview ? (isAbsolutePath(preview.path) ? toRel(root, preview.path) : normRel(preview.path)) : null), [preview, root]);

  // scroll a newly requested preview into view once its row exists
  const scrolledSeq = useRef(0);
  useEffect(() => {
    if (!preview || !previewRel || scrolledSeq.current === preview.seq) return;
    const i = rowIndexOf(rows, previewRel);
    if (i >= 0) {
      scrolledSeq.current = preview.seq;
      setFocusIdx(i);
      listRef.current?.scrollToIndex(i, "center");
    }
  }, [preview, previewRel, rows]);

  const focusRow = (i: number) => {
    const n = Math.max(0, Math.min(rows.length - 1, i));
    setFocusIdx(n);
    listRef.current?.scrollToIndex(n, "center");
    requestAnimationFrame(() => boxRef.current?.querySelector<HTMLElement>(`[data-index="${n}"]`)?.focus());
  };

  const activate = (r: TreeRow) => {
    if (r.kind !== "entry") return;
    if (r.entry.is_dir) toggleDir(root, r.entry.path);
    else setPreview(root, r.entry.path);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target as HTMLElement;
    const idx = Number(t.closest<HTMLElement>("[data-index]")?.dataset.index ?? focusIdx);
    const r = rows[idx];
    switch (e.key) {
      case "ArrowDown":
        focusRow(idx + 1);
        break;
      case "ArrowUp":
        focusRow(idx - 1);
        break;
      case "Home":
        focusRow(0);
        break;
      case "End":
        focusRow(rows.length - 1);
        break;
      case "ArrowRight":
        if (r?.kind === "entry" && r.entry.is_dir) {
          if (!r.expanded) toggleDir(root, r.entry.path, true);
          else focusRow(idx + 1);
        }
        break;
      case "ArrowLeft":
        if (r?.kind === "entry") {
          if (r.entry.is_dir && r.expanded) toggleDir(root, r.entry.path, false);
          else {
            // move to the parent folder row
            for (let j = idx - 1; j >= 0; j--) {
              const p = rows[j];
              if (p.kind === "entry" && p.depth < r.depth) {
                focusRow(j);
                break;
              }
            }
          }
        }
        break;
      case "Enter":
      case " ":
        if (r) activate(r);
        break;
      default:
        if (e.key === "@" && r?.kind === "entry") mentionPath(r.entry.path, r.entry.is_dir);
        else return;
    }
    e.preventDefault();
  };

  const rootNode = tree.nodes["."];
  if (!rootNode || (rootNode.status === "loading" && !rootNode.entries)) return <Skeleton rows={8} height={ROW_H - 6} />;
  if (rootNode.status === "error") return <InlineError message={`Couldn't list this folder: ${rootNode.error}`} onRetry={() => void loadDir(root, ".")} />;
  if (rows.length === 1 && rows[0].kind === "empty") return <EmptyState compact icon="folder" title="This folder is empty" />;

  return (
    <div className="ws-tree" ref={boxRef} onKeyDown={onKeyDown}>
      <VirtualList
        handleRef={listRef}
        items={rows}
        rowHeight={ROW_H}
        role="tree"
        ariaLabel="Files"
        getKey={(r) => r.key}
        render={(r, i) => (
          <TreeRowView
            row={r}
            index={i}
            root={root}
            tabbable={i === Math.min(focusIdx, rows.length - 1)}
            selected={r.kind === "entry" && !!previewRel && r.entry.path.toLowerCase() === previewRel.toLowerCase()}
            letter={r.kind === "entry" ? deco.files.get(r.entry.path.toLowerCase()) : undefined}
            dirty={r.kind === "entry" && r.entry.is_dir && deco.dirs.has(r.entry.path.toLowerCase())}
            onActivate={activate}
            onFocusRow={setFocusIdx}
          />
        )}
      />
    </div>
  );
}

function TreeRowView(p: {
  row: TreeRow;
  index: number;
  root: string;
  tabbable: boolean;
  selected: boolean;
  letter?: string;
  dirty: boolean;
  onActivate: (r: TreeRow) => void;
  onFocusRow: (i: number) => void;
}): JSX.Element {
  const { row, root } = p;
  const indent = { paddingLeft: `calc(var(--sp-2) + ${row.depth} * 14px)` };
  if (row.kind === "loading")
    return (
      <div className="ws-tree-row ws-tree-note" style={indent} role="none">
        Loading…
      </div>
    );
  if (row.kind === "empty")
    return (
      <div className="ws-tree-row ws-tree-note" style={indent} role="none">
        Empty folder
      </div>
    );
  if (row.kind === "error")
    return (
      <div className="ws-tree-row ws-tree-note ws-tree-error" style={indent} role="none" title={row.error}>
        <Icon name="error" size={12} /> {row.error}
        <button type="button" className="ws-linkbtn" onClick={() => void loadDir(root, row.path)}>
          Retry
        </button>
      </div>
    );
  const e = row.entry;
  return (
    <ContextMenu items={() => rowMenu(root, e.path, e.is_dir)}>
      <div
        className={`ws-tree-row${p.selected ? " is-selected" : ""}${e.ignored ? " is-ignored" : ""}`}
        style={indent}
        role="treeitem"
        aria-level={row.depth + 1}
        aria-expanded={e.is_dir ? row.expanded : undefined}
        aria-selected={p.selected}
        data-index={p.index}
        tabIndex={p.tabbable ? 0 : -1}
        title={e.is_dir ? e.path : `${e.path}\nClick: preview · Double-click: open · @: mention`}
        onFocus={() => p.onFocusRow(p.index)}
        onClick={() => p.onActivate(row)}
        onDoubleClick={() => {
          if (!e.is_dir) void openExternally(root, e.path);
        }}
      >
        <span className="ws-tree-chev">{e.is_dir && <Icon name={row.expanded ? "chevron-down" : "chevron-right"} size={12} />}</span>
        <Icon name={e.is_dir ? (row.expanded ? "folder-open" : "folder") : "file"} size={14} className={e.is_dir ? "ws-tree-icon ws-tree-icon--dir" : "ws-tree-icon"} />
        <span className="ws-tree-name">{e.name}</span>
        {row.loading && <span className="ws-muted ws-small">…</span>}
        {p.dirty && (
          <span className="ws-tree-dirty" title="Contains changes" aria-label="Contains changes">
            •
          </span>
        )}
        {p.letter && (
          <span className={`ws-git-letter ws-git-${letterClass(p.letter)}`} title={letterTitle(p.letter)} aria-label={letterTitle(p.letter)}>
            {p.letter}
          </span>
        )}
        <span className="ws-tree-actions">
          <IconButton
            icon="at"
            label="Mention in message"
            size="xs"
            tabIndex={-1}
            onClick={(ev) => {
              ev.stopPropagation();
              mentionPath(e.path, e.is_dir);
            }}
          />
        </span>
      </div>
    </ContextMenu>
  );
}

export function letterClass(l: string): string {
  return l === "A" || l === "?" ? "add" : l === "D" ? "del" : l === "U" ? "conflict" : "mod";
}

export function letterTitle(l: string): string {
  switch (l) {
    case "A":
      return "Added";
    case "D":
      return "Deleted";
    case "R":
      return "Renamed";
    case "C":
      return "Copied";
    case "?":
      return "Untracked";
    case "U":
      return "Conflict";
    default:
      return "Modified";
  }
}

/* ───────────────────────── filter results */

function FilterResults({ root, query, selected }: { root: string; query: string; selected: string | null }): JSX.Element {
  const [state, setState] = useState<{ q: string; files: string[]; error: string | null; loading: boolean }>({ q: "", files: [], error: null, loading: true });
  const [slow, setSlow] = useState(false);
  const [retry, setRetry] = useState(0);
  const firstDone = useRef(false);

  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    const slowTimer = !firstDone.current ? setTimeout(() => alive && setSlow(true), 300) : null;
    const t = setTimeout(() => {
      listFilesJson(root, query.trim(), FILTER_LIMIT)
        .then((files) => {
          if (!alive) return;
          firstDone.current = true;
          setSlow(false);
          setState({ q: query, files, error: null, loading: false });
        })
        .catch((e) => {
          if (!alive) return;
          setSlow(false);
          setState({ q: query, files: [], error: errorText(e), loading: false });
        });
    }, 120);
    return () => {
      alive = false;
      clearTimeout(t);
      if (slowTimer) clearTimeout(slowTimer);
    };
  }, [root, query, retry]);

  const open = (p: string) => {
    if (p.endsWith("/")) {
      const dir = p.slice(0, -1);
      setFilter(root, "");
      void revealInTree(root, dir).then(() => toggleDir(root, dir, true));
    } else {
      setPreview(root, p);
    }
  };

  if (state.error) return <InlineError message={`File search failed: ${state.error}`} onRetry={() => setRetry((n) => n + 1)} />;
  if (slow && state.loading && !state.files.length)
    return (
      <div className="ws-files-indexing" role="status">
        <Skeleton rows={3} delayMs={0} />
        <span className="ws-muted ws-small">Indexing files…</span>
      </div>
    );
  if (!state.loading && !state.files.length) return <EmptyState compact icon="search" title="No matching files" description={`Nothing matches "${query.trim()}".`} />;
  const selKey = selected ? normRel(selected).toLowerCase() : null;
  return (
    <div className="ws-tree" aria-busy={state.loading}>
      <VirtualList
        items={state.files}
        rowHeight={ROW_H}
        role="listbox"
        ariaLabel="Matching files"
        getKey={(f) => f}
        render={(f) => {
          const isDir = f.endsWith("/");
          const clean = isDir ? f.slice(0, -1) : f;
          const name = baseName(clean);
          const dir = clean.length > name.length ? clean.slice(0, clean.length - name.length - 1) : "";
          return (
            <ContextMenu items={() => rowMenu(root, clean, isDir)}>
              <div
                className={`ws-tree-row${selKey === clean.toLowerCase() ? " is-selected" : ""}`}
                role="option"
                aria-selected={selKey === clean.toLowerCase()}
                tabIndex={0}
                title={clean}
                onClick={() => open(f)}
                onDoubleClick={() => !isDir && void openExternally(root, clean)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    open(f);
                  }
                }}
              >
                <Icon name={isDir ? "folder" : "file"} size={14} className={isDir ? "ws-tree-icon ws-tree-icon--dir" : "ws-tree-icon"} />
                <span className="ws-tree-name">{highlightMatch(name, query.trim().split(/[\\/]/).pop() ?? "")}</span>
                {dir && <span className="ws-tree-dir">{dir}</span>}
              </div>
            </ContextMenu>
          );
        }}
      />
    </div>
  );
}
