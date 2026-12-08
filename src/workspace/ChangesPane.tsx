// Inspector ▸ Changes (§2.7): session changes from this conversation's tool messages (undo per file, Undo all), git
// (status, diffs, stage / unstage / discard with a restorable backup, commit with ✨ Generate) and a turn timeline
// with Rewind.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { PaneProps } from "../ui/registry/panes";
import { Badge, Button, Checkbox, DiffView, Disclosure, EmptyState, Icon, IconButton, InlineError, Menu, Skeleton, TextArea, TextField, type MenuItem } from "../ui";
import { toast } from "../ui/registry/toastStore";
import { gitCommit, gitDiff, gitLog, gitStage, gitUnstage, fileIndexInvalidate, type GitCommit, type GitWorktree } from "../core/rust";
import { parseUnifiedDiff } from "../core/diff";
import { errorText } from "../core/tauri";
import { relativeTime } from "../core/format";
import type { DiffLine } from "../core/types";
import { newConversation, setActive, touchWorkspace } from "../state/actions";
import { useConversation, useRun, useSettings } from "../state/hooks";
import { confirm } from "../state/ui";
import { countDiffComments, sendDiffComments, undoAllChanges, undoResultToast } from "./changesActions";
import { FolderMissing, NoFolder, SectionHeader, Stat } from "./common";
import { maybeEngine } from "./engineEvents";
import { copyPath, mentionPath, openExternally, revealInExplorer } from "./fileActions";
import { addWorktree, discardWithUndo, groupGitFiles, loadWorktrees, removeWorktree, type GitRow } from "./gitFlow";
import { generateCommitMessage } from "./commitMessage";
import { useFolderExists, useGit, useOnWindowFocus, useSessionChanges, useWorkspaceRoot, useWsUi } from "./hooks";
import { baseName, joinPath, rootKey } from "./paths";
import {
  addDiffComment,
  clearDiffComments,
  clearReviewTurn,
  deleteDiffComment,
  diffCommentScope,
  ensureGit,
  refreshGit,
  refreshRoot,
  setCommitDraft,
  setPreview,
} from "./store";
import { fileHunks, fileUndoOrder, type ChangeEntry, type FileChange, type SessionChanges, type TurnChanges } from "./sessionChanges";
import { openPane } from "../ui/registry/panes";
import "./workspace.css";

export default function ChangesPane({ convId, active }: PaneProps): JSX.Element {
  const root = useWorkspaceRoot(convId);
  if (!root || !convId) return <NoFolder what="Change review" />;
  return <ChangesForRoot key={`${convId}|${rootKey(root)}`} root={root} convId={convId} active={active} />;
}

function ChangesForRoot({ root, convId, active }: { root: string; convId: string; active: boolean }): JSX.Element {
  const exists = useFolderExists(root, active);
  const changes = useSessionChanges(convId);
  const git = useGit(root);
  const containerRef = useRef<HTMLDivElement>(null);
  const commentScope = diffCommentScope(convId, root);
  const commentsByPath = useWsUi((s) => s.diffComments[commentScope]);
  const totalComments = useMemo(() => countDiffComments(commentsByPath), [commentsByPath]);
  const [sendingComments, setSendingComments] = useState(false);

  useEffect(() => {
    if (active) ensureGit(root, 3_000);
  }, [root, active]);
  const onFocus = useCallback(() => void refreshGit(root), [root]);
  useOnWindowFocus(onFocus, active);

  if (exists === false) return <FolderMissing root={root} convId={convId} />;

  const gitHasChanges = !!git?.status?.isRepo && git.status.files.length > 0;
  const nothing = !changes.files.length && !changes.turns.length;

  const sendComments = async () => {
    if (sendingComments || totalComments === 0) return;
    setSendingComments(true);
    try {
      await sendDiffComments(convId, commentScope);
    } finally {
      setSendingComments(false);
    }
  };

  return (
    <div className="ws-pane ws-changes" ref={containerRef}>
      {totalComments > 0 && (
        <div className="ws-review-bar" role="region" aria-label="Draft diff review comments">
          <span className="ws-review-bar-count">
            {totalComments.toLocaleString()} review comment{totalComments === 1 ? "" : "s"}
          </span>
          <span className="ws-review-bar-sep" aria-hidden="true">
            ·
          </span>
          <Button size="sm" variant="primary" icon="send" loading={sendingComments} onClick={() => void sendComments()}>
            Send to agent
          </Button>
          <Button size="sm" variant="ghost" disabled={sendingComments} onClick={() => clearDiffComments(commentScope)}>
            Clear
          </Button>
        </div>
      )}
      <div className="ws-scroll">
        <SessionSection convId={convId} root={root} changes={changes} commentScope={commentScope} />
        {nothing && !gitHasChanges && git?.status && (
          <EmptyState compact icon="diff" title="Nothing changed yet" description="Edits the agent makes will appear here for review. Nothing changed yet." />
        )}
        <GitSection root={root} convId={convId} commentScope={commentScope} />
        {changes.turns.length > 0 && <TimelineSection convId={convId} root={root} changes={changes} commentScope={commentScope} scrollRef={containerRef} />}
      </div>
    </div>
  );
}

/* ═════════════════════════ session */

function SessionSection({ convId, root, changes, commentScope }: { convId: string; root: string; changes: SessionChanges; commentScope: string }): JSX.Element | null {
  const [busy, setBusy] = useState(false);
  if (!changes.files.length) return null;

  const undoAll = async () => {
    setBusy(true);
    try {
      await undoAllChanges(convId, root);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="ws-section" aria-label="Session changes">
      <SectionHeader
        title="Session"
        meta={
          <>
            {changes.fileCount.toLocaleString()} file{changes.fileCount === 1 ? "" : "s"} <Stat added={changes.added} removed={changes.removed} />
          </>
        }
        actions={
          changes.undoable > 0 ? (
            <Button size="sm" variant="ghost" icon="undo" loading={busy} onClick={() => void undoAll()}>
              Undo all
            </Button>
          ) : undefined
        }
      />
      <ul className="ws-list" role="list">
        {changes.files.map((f) => (
          <SessionFileRow key={f.key} f={f} convId={convId} root={root} commentScope={commentScope} />
        ))}
      </ul>
    </section>
  );
}

const KIND_LABEL: Record<string, string> = { create: "new", delete: "deleted", move: "moved", mkdir: "folder" };

function SessionFileRow({ f, convId, root, commentScope }: { f: FileChange; convId: string; root: string; commentScope: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const hunks = useMemo(() => (open ? fileHunks(f) : []), [open, f]);
  const comments = useWsUi((s) => s.diffComments[commentScope]?.[f.path]);

  const undo = async () => {
    const eng = maybeEngine();
    if (!eng) return;
    setBusy(true);
    const failed: string[] = [];
    let reverted = 0;
    for (const id of fileUndoOrder(f)) {
      try {
        await eng.undoChange(convId, id);
        reverted++;
      } catch (e) {
        failed.push(`${f.path}: ${errorText(e)}`);
        break;
      }
    }
    setBusy(false);
    refreshRoot(root, 0);
    if (failed.length) undoResultToast(`Undo ${baseName(f.path)}`, failed, reverted);
  };

  const menu: MenuItem[] = [
    ...(f.kind !== "delete" && f.kind !== "mkdir" ? [{ id: "preview", label: "Preview file", icon: "eye" as const, onSelect: () => previewInFiles(root, f.path) }] : []),
    { id: "mention", label: "Mention in message", icon: "at", onSelect: () => mentionPath(f.path, f.kind === "mkdir") },
    { id: "open", label: "Open with default app", icon: "external", onSelect: () => void openExternally(root, f.path) },
    { id: "reveal", label: "Reveal in Explorer", icon: "folder-open", onSelect: () => void revealInExplorer(root, f.path) },
    { id: "copy", label: "Copy path", icon: "copy", onSelect: () => void copyPath(root, f.path) },
  ];
  const move = f.entries.find((e) => e.kind === "move" && !e.undone);

  return (
    <li className={`ws-file${f.undone ? " is-undone" : ""}`}>
      <div className="ws-file-row">
        <button type="button" className="ws-file-toggle" aria-expanded={open} onClick={() => setOpen(!open)} title={joinPath(root, f.path)}>
          <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
          <PathLabel path={f.path} />
          {KIND_LABEL[f.kind] && <span className="ws-tag">{KIND_LABEL[f.kind]}</span>}
          {f.undone && <span className="ws-tag">undone</span>}
          {f.entries.length > 1 && <span className="ws-muted ws-small">×{f.entries.length}</span>}
          {!!comments?.length && <span className="ws-tag ws-tag--accent">{comments.length}</span>}
        </button>
        <Stat added={f.undone ? 0 : f.added} removed={f.undone ? 0 : f.removed} />
        {f.undoable > 0 && <IconButton icon="undo" label="Undo changes to this file" size="xs" disabled={busy} onClick={() => void undo()} />}
        <Menu items={menu} placement="bottom-end" trigger={<IconButton icon="more-horizontal" label="More" size="xs" />} />
      </div>
      {open && (
        <div className="ws-file-detail">
          {move?.from && (
            <div className="ws-muted ws-small">
              Moved from <span className="ws-mono">{move.from}</span>
            </div>
          )}
          {hunks.length ? (
            <DiffView
              lines={hunks}
              path={f.path}
              comments={comments}
              onAddComment={(c) => void addDiffComment(commentScope, f.path, c)}
              onDeleteComment={(id) => deleteDiffComment(commentScope, f.path, id)}
            />
          ) : (
            <div className="ws-muted ws-small">{f.kind === "delete" ? "Deleted (a backup was kept for undo)" : f.kind === "mkdir" ? "Folder created" : "No line changes recorded"}</div>
          )}
        </div>
      )}
    </li>
  );
}

function previewInFiles(root: string, path: string): void {
  setPreview(root, path);
  openPane("files");
}

function PathLabel({ path }: { path: string }): JSX.Element {
  const name = baseName(path);
  const dir = path.length > name.length ? path.slice(0, path.length - name.length - 1) : "";
  return (
    <span className="ws-path">
      <span className="ws-path-name">{name}</span>
      {dir && <span className="ws-path-dir">{dir}</span>}
    </span>
  );
}

/* ═════════════════════════ git */

function GitSection({ root, convId, commentScope }: { root: string; convId: string; commentScope: string }): JSX.Element | null {
  const git = useGit(root);
  const groups = useMemo(() => groupGitFiles(git?.status ?? null, root), [git?.status, root]);
  const [busy, setBusy] = useState<string | null>(null);

  if (!git || (!git.status && git.loading))
    return (
      <section className="ws-section" aria-label="Git">
        <SectionHeader title="Git" />
        <Skeleton rows={3} />
      </section>
    );
  if (!git.status && git.error)
    return (
      <section className="ws-section" aria-label="Git">
        <SectionHeader title="Git" />
        <InlineError message={`Couldn't read git status: ${git.error}`} onRetry={() => void refreshGit(root)} />
      </section>
    );
  const st = git.status;
  if (!st) return null;
  if (!st.gitAvailable)
    return (
      <section className="ws-section" aria-label="Git">
        <SectionHeader title="Git" />
        <p className="ws-note">Git not found on PATH. Install Git for Windows to stage and commit from here.</p>
      </section>
    );
  if (!st.isRepo) return null;

  const run = async (id: string, fn: () => Promise<unknown>, what: string) => {
    setBusy(id);
    try {
      await fn();
    } catch (e) {
      toast.show({ text: `${what} failed: ${errorText(e)}`, tone: "danger" });
    } finally {
      setBusy(null);
      void refreshGit(root);
    }
  };
  const stage = (paths: string[]) => run(`stage:${paths.join("|")}`, () => gitStage(root, paths), "Stage");
  const unstage = (paths: string[]) => run(`unstage:${paths.join("|")}`, () => gitUnstage(root, paths), "Unstage");
  const discard = async (paths: string[]) => {
    setBusy(`discard:${paths.join("|")}`);
    try {
      await discardWithUndo(root, paths, {
        confirm,
        toast: (o) => void toast.show(o),
        changed: () => {
          void fileIndexInvalidate(root).catch(() => {});
          refreshRoot(root, 0);
        },
      });
    } finally {
      setBusy(null);
    }
  };

  const upstream = st.upstream ? (st.ahead || st.behind ? ` ${st.ahead ? `↑${st.ahead}` : ""}${st.behind ? ` ↓${st.behind}` : ""}` : "") : "";
  const count = st.files.length;
  const changePaths = groups.changes.filter((r) => !r.file.conflicted).map((r) => r.file.path);

  return (
    <section className="ws-section" aria-label="Git">
      <SectionHeader
        title="Git"
        meta={
          <>
            <Icon name="git-branch" size={12} /> {st.branch ?? "detached HEAD"}
            {upstream} · {count ? `${count.toLocaleString()} changed` : "clean"}
          </>
        }
        actions={<IconButton icon="refresh" label="Refresh git status" size="xs" onClick={() => void refreshGit(root)} disabled={git.loading} />}
      />
      {git.error && <InlineError message={git.error} onRetry={() => void refreshGit(root)} />}
      {groups.staged.length > 0 && (
        <GitGroup
          title="Staged"
          rows={groups.staged}
          root={root}
          commentScope={commentScope}
          staged
          busy={busy}
          headerAction={
            <Button size="sm" variant="ghost" onClick={() => void unstage(groups.staged.map((r) => r.file.path))}>
              Unstage all
            </Button>
          }
          onUnstage={(r) => void unstage([r.file.path])}
        />
      )}
      {groups.changes.length > 0 && (
        <GitGroup
          title="Changes"
          rows={groups.changes}
          root={root}
          commentScope={commentScope}
          staged={false}
          busy={busy}
          headerAction={
            <>
              {changePaths.length > 1 && (
                <Button size="sm" variant="ghost" onClick={() => void discard(changePaths)}>
                  Discard all
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => void stage(groups.changes.map((r) => r.file.path))}>
                Stage all
              </Button>
            </>
          }
          onStage={(r) => void stage([r.file.path])}
          onDiscard={(r) => void discard([r.file.path])}
        />
      )}
      {!count && <p className="ws-note">Working tree clean.</p>}
      <CommitBox root={root} convId={convId} stagedCount={groups.staged.length} />
      <RecentCommits root={root} at={git.at} />
      <WorktreesSection root={root} at={git.at} />
    </section>
  );
}

function GitGroup(p: {
  title: string;
  rows: GitRow[];
  root: string;
  commentScope: string;
  staged: boolean;
  busy: string | null;
  headerAction: ReactNode;
  onStage?: (r: GitRow) => void;
  onUnstage?: (r: GitRow) => void;
  onDiscard?: (r: GitRow) => void;
}): JSX.Element {
  return (
    <div className="ws-git-group">
      <div className="ws-git-group-head">
        <span className="ws-git-group-title">
          {p.title} ({p.rows.length.toLocaleString()})
        </span>
        <span className="ws-grow" />
        {p.headerAction}
      </div>
      <ul className="ws-list" role="list">
        {p.rows.map((r) => (
          <GitFileRow key={r.key} row={r} {...p} />
        ))}
      </ul>
    </div>
  );
}

function GitFileRow(p: {
  row: GitRow;
  root: string;
  commentScope: string;
  staged: boolean;
  busy: string | null;
  onStage?: (r: GitRow) => void;
  onUnstage?: (r: GitRow) => void;
  onDiscard?: (r: GitRow) => void;
}): JSX.Element {
  const { row, root, commentScope, staged } = p;
  const [open, setOpen] = useState(false);
  const f = row.file;
  const comments = useWsUi((s) => s.diffComments[commentScope]?.[f.path]);
  const busy = !!p.busy && p.busy.split(":")[1]?.split("|").includes(f.path);
  const letterTitle = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", C: "Copied", "?": "Untracked", U: "Conflict" }[row.letter] ?? "Changed";
  const pathForActions = row.rel ?? f.path;
  const menu: MenuItem[] = [
    ...(row.letter !== "D" && row.rel ? [{ id: "preview", label: "Preview file", icon: "eye" as const, onSelect: () => previewInFiles(root, pathForActions) }] : []),
    ...(row.rel ? [{ id: "mention", label: "Mention in message", icon: "at" as const, onSelect: () => mentionPath(pathForActions) }] : []),
    { id: "open", label: "Open with default app", icon: "external", onSelect: () => void openExternally(root, pathForActions), disabled: row.letter === "D" },
    { id: "reveal", label: "Reveal in Explorer", icon: "folder-open", onSelect: () => void revealInExplorer(root, pathForActions) },
    { id: "copy", label: "Copy path", icon: "copy", onSelect: () => void copyPath(root, pathForActions) },
  ];
  return (
    <li className="ws-file">
      <div className="ws-file-row">
        <button type="button" className="ws-file-toggle" aria-expanded={open} onClick={() => setOpen(!open)} title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}>
          <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
          <PathLabel path={f.path} />
          {!!comments?.length && <span className="ws-tag ws-tag--accent">{comments.length}</span>}
        </button>
        {!staged && <Stat added={f.added ?? 0} removed={f.removed ?? 0} />}
        <span className={`ws-git-letter ws-git-${row.letter === "A" || row.letter === "?" ? "add" : row.letter === "D" ? "del" : row.letter === "U" ? "conflict" : "mod"}`} title={letterTitle} aria-label={letterTitle}>
          {row.letter}
        </span>
        {staged ? (
          <button type="button" className="ws-sign-btn" aria-label="Unstage" title="Unstage" disabled={busy} onClick={() => p.onUnstage?.(row)}>
            −
          </button>
        ) : (
          <>
            {!f.conflicted && <IconButton icon="undo" label="Discard changes" size="xs" variant="danger" disabled={busy} onClick={() => p.onDiscard?.(row)} />}
            <IconButton icon="plus" label={f.conflicted ? "Mark resolved (stage)" : "Stage"} size="xs" disabled={busy} onClick={() => p.onStage?.(row)} />
          </>
        )}
        <Menu items={menu} placement="bottom-end" trigger={<IconButton icon="more-horizontal" label="More" size="xs" />} />
      </div>
      {open && (
        <div className="ws-file-detail">
          <GitDiffView root={root} path={f.path} staged={staged} commentScope={commentScope} />
        </div>
      )}
    </li>
  );
}

function GitDiffView({ root, path, staged, commentScope }: { root: string; path: string; staged: boolean; commentScope: string }): JSX.Element {
  const git = useGit(root);
  const comments = useWsUi((s) => s.diffComments[commentScope]?.[path]);
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; lines: DiffLine[]; truncated: boolean; binary: boolean } | { status: "error"; error: string }>({
    status: "loading",
  });
  const [retry, setRetry] = useState(0);
  // reload when git status changes (e.g. after the agent edited the file)
  const at = git?.at ?? 0;
  useEffect(() => {
    let alive = true;
    gitDiff(root, { path, staged })
      .then((d) => {
        if (!alive) return;
        const files = parseUnifiedDiff(d.text);
        const lines = files.flatMap((f, i) => (i === 0 ? f.hunks : [{ type: "gap" as const, text: f.path }, ...f.hunks]));
        setState({ status: "ready", lines, truncated: d.truncated, binary: /^Binary files /m.test(d.text) || /GIT binary patch/.test(d.text) });
      })
      .catch((e) => {
        if (alive) setState({ status: "error", error: errorText(e) });
      });
    return () => {
      alive = false;
    };
  }, [root, path, staged, at, retry]);
  if (state.status === "loading") return <Skeleton rows={3} delayMs={150} />;
  if (state.status === "error") return <InlineError message={`Couldn't load the diff: ${state.error}`} onRetry={() => setRetry((n) => n + 1)} />;
  if (state.binary) return <div className="ws-muted ws-small">Binary file changed</div>;
  if (!state.lines.length) return <div className="ws-muted ws-small">No line changes (mode or whitespace only)</div>;
  return (
    <>
      <DiffView
        lines={state.lines}
        path={path}
        comments={comments}
        onAddComment={(c) => void addDiffComment(commentScope, path, c)}
        onDeleteComment={(id) => deleteDiffComment(commentScope, path, id)}
      />
      {state.truncated && <div className="ws-muted ws-small">The diff was cut at 2 MB.</div>}
    </>
  );
}

function CommitBox({ root, convId, stagedCount }: { root: string; convId: string; stagedCount: number }): JSX.Element {
  const k = rootKey(root);
  const draft = useWsUi((s) => s.commitDraft[k] ?? "");
  const focusReq = useWsUi((s) => s.commitFocus);
  const conv = useConversation(convId);
  const utility = useSettings((s) => s.utilityModel);
  const [committing, setCommitting] = useState(false);
  const [generating, setGenerating] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const lastFocus = useRef(focusReq);

  useEffect(() => {
    if (focusReq !== lastFocus.current) {
      lastFocus.current = focusReq;
      boxRef.current?.focus();
      boxRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [focusReq]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const model = utility ?? conv?.model ?? null;
  const canCommit = stagedCount > 0 && !!draft.trim() && !committing;

  const commit = async () => {
    if (!canCommit) return;
    setCommitting(true);
    try {
      const r = await gitCommit(root, draft.trim());
      setCommitDraft(root, "");
      toast.show({ text: `Committed ${r.hash.slice(0, 7)} · ${r.summary || draft.split("\n")[0]}`, tone: "ok" });
    } catch (e) {
      toast.show({ text: `Commit failed: ${errorText(e)}`, tone: "danger", durationMs: 0 });
    } finally {
      setCommitting(false);
      void refreshGit(root);
    }
  };

  const generate = async () => {
    if (generating) {
      abortRef.current?.abort();
      return;
    }
    if (!model) {
      toast.show({ text: "Choose a model for this conversation first", tone: "warn" });
      return;
    }
    const ac = new AbortController();
    abortRef.current = ac;
    setGenerating(true);
    try {
      const msg = await generateCommitMessage(root, model, ac.signal);
      if (!ac.signal.aborted) setCommitDraft(root, msg);
    } catch (e) {
      if (!ac.signal.aborted) toast.show({ text: `Couldn't generate a message: ${errorText(e)}`, tone: "danger" });
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setGenerating(false);
    }
  };

  return (
    <div className="ws-commit">
      <TextArea
        ref={boxRef}
        value={draft}
        onChange={(e) => setCommitDraft(root, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.ctrlKey) {
            e.preventDefault();
            void commit();
          }
        }}
        placeholder={stagedCount ? "Commit message" : "Stage changes to commit"}
        aria-label="Commit message"
        rows={2}
        autoGrow
        maxHeight="30vh"
      />
      <div className="ws-commit-actions">
        <Button size="sm" variant="ghost" icon="sparkles" onClick={() => void generate()} disabled={!stagedCount && !generating} title={model ? `Write a message with ${model}` : undefined}>
          {generating ? "Stop" : "Generate"}
        </Button>
        <span className="ws-grow" />
        <Button size="sm" variant="primary" icon="git-commit" onClick={() => void commit()} disabled={!canCommit} loading={committing} kbd="Ctrl+Enter">
          Commit
        </Button>
      </div>
    </div>
  );
}

function RecentCommits({ root, at }: { root: string; at: number }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ list: GitCommit[] | null; error: string | null }>({ list: null, error: null });
  useEffect(() => {
    if (!open) return;
    let alive = true;
    gitLog(root, 10)
      .then((list) => alive && setState({ list, error: null }))
      .catch((e) => alive && setState({ list: null, error: errorText(e) }));
    return () => {
      alive = false;
    };
  }, [open, root, at]);
  return (
    <Disclosure title="Recent commits" open={open} onOpenChange={setOpen}>
      {state.error ? (
        <InlineError message={state.error} />
      ) : !state.list ? (
        <Skeleton rows={2} />
      ) : !state.list.length ? (
        <p className="ws-note">No commits yet.</p>
      ) : (
        <ul className="ws-list ws-commits" role="list">
          {state.list.map((c) => (
            <li key={c.hash} className="ws-commit-row" title={`${c.hash}\n${c.author}`}>
              <span className="ws-mono ws-muted">{c.short}</span>
              <span className="ws-commit-subject">{c.subject}</span>
              <span className="ws-muted ws-small">{relativeTime(c.date * 1000)}</span>
            </li>
          ))}
        </ul>
      )}
    </Disclosure>
  );
}

function openWorktreeSession(path: string): void {
  touchWorkspace(path);
  const conv = newConversation({ mode: "workspace", workspace: path }, { activate: false });
  void setActive(conv.id);
}

function WorktreesSection({ root, at }: { root: string; at: number }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [state, setState] = useState<{ list: GitWorktree[] | null; loading: boolean; error: string | null }>({
    list: null,
    loading: false,
    error: null,
  });
  const [adding, setAdding] = useState(false);
  const [branch, setBranch] = useState("");
  const [createBranch, setCreateBranch] = useState(true);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [created, setCreated] = useState<GitWorktree | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    loadWorktrees(root)
      .then((list) => alive && setState({ list, loading: false, error: null }))
      .catch((e) => alive && setState((s) => ({ ...s, loading: false, error: errorText(e) })));
    return () => {
      alive = false;
    };
  }, [open, root, at, refreshTick]);

  const refresh = () => setRefreshTick((n) => n + 1);

  const handleCreate = async () => {
    const trimmed = branch.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      const wt = await addWorktree(
        root,
        trimmed,
        createBranch,
        { toast: (o) => void toast.show(o) },
        (w) => openWorktreeSession(w.path),
      );
      if (wt) {
        setBranch("");
        setAdding(false);
        setCreated(wt);
        refresh();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemove = async (wt: GitWorktree) => {
    setBusyPath(wt.path);
    try {
      const ok = await removeWorktree(root, wt, { confirm, toast: (o) => void toast.show(o) });
      if (ok) {
        if (created && created.path === wt.path) setCreated(null);
        refresh();
      }
    } finally {
      setBusyPath(null);
    }
  };

  return (
    <Disclosure
      title="Worktrees"
      open={open}
      onOpenChange={setOpen}
      right={
        open ? (
          <IconButton icon="refresh" label="Refresh worktrees" size="xs" onClick={refresh} disabled={state.loading} />
        ) : undefined
      }
    >
      <div className="ws-worktrees">
        {state.error ? (
          <InlineError message={state.error} onRetry={refresh} />
        ) : !state.list ? (
          <Skeleton rows={2} />
        ) : !state.list.length ? (
          <p className="ws-note">No worktrees found.</p>
        ) : (
          <ul className="ws-list ws-wt-list" role="list">
            {state.list.map((wt) => {
              const label = wt.branch ?? (wt.detached ? `detached (${wt.head.slice(0, 7)})` : wt.head.slice(0, 7));
              const busy = busyPath === wt.path;
              return (
                <li key={wt.path} className="ws-wt-row">
                  <div className="ws-wt-main">
                    <div className="ws-wt-head">
                      <Icon name="git-branch" size={12} />
                      <span className="ws-wt-branch" title={label}>
                        {label}
                      </span>
                      {wt.isMain && <Badge tone="accent">Main</Badge>}
                    </div>
                    <div className="ws-wt-path ws-mono ws-muted" title={wt.path}>
                      {wt.path}
                    </div>
                  </div>
                  <div className="ws-wt-actions">
                    <Button size="sm" variant="ghost" icon="workspace" onClick={() => openWorktreeSession(wt.path)} title="Open a new agent session in this worktree">
                      Open session
                    </Button>
                    {!wt.isMain && (
                      <IconButton
                        icon="trash"
                        label={`Remove worktree ${label}`}
                        size="xs"
                        variant="danger"
                        disabled={busy}
                        onClick={() => void handleRemove(wt)}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {created && (
          <div className="ws-wt-created" role="status">
            <span className="ws-small">
              Ready: <span className="ws-mono">{created.branch ?? created.path}</span>
            </span>
            <span className="ws-grow" />
            <Button
              size="sm"
              variant="primary"
              icon="workspace"
              onClick={() => {
                openWorktreeSession(created.path);
                setCreated(null);
              }}
            >
              Open session
            </Button>
            <IconButton icon="x" label="Dismiss" size="xs" onClick={() => setCreated(null)} />
          </div>
        )}

        {adding ? (
          <form
            className="ws-wt-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleCreate();
            }}
          >
            <TextField
              size="sm"
              monospace
              autoFocus
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              placeholder="Branch name (e.g. feat/my-task)"
              aria-label="Worktree branch name"
            />
            <Checkbox checked={createBranch} onChange={setCreateBranch} label="Create new branch" />
            <div className="ws-wt-form-actions">
              <Button size="sm" variant="ghost" onClick={() => setAdding(false)} disabled={submitting}>
                Cancel
              </Button>
              <Button type="submit" size="sm" variant="primary" disabled={!branch.trim()} loading={submitting}>
                Create
              </Button>
            </div>
          </form>
        ) : (
          <div className="ws-wt-footer">
            <Button size="sm" variant="ghost" icon="plus" onClick={() => setAdding(true)}>
              New worktree
            </Button>
          </div>
        )}
      </div>
    </Disclosure>
  );
}

/* ═════════════════════════ timeline */

function TimelineSection({ convId, root, changes, commentScope, scrollRef }: { convId: string; root: string; changes: SessionChanges; commentScope: string; scrollRef: RefObject<HTMLDivElement> }): JSX.Element {
  const review = useWsUi((s) => s.reviewTurn);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const run = useRun(convId);
  const running = !!run && (run.status === "running" || run.status === "waiting");

  useEffect(() => {
    if (!review || (review.convId && review.convId !== convId)) return;
    const t = changes.turns.find((x) => x.turnId === review.turnId);
    if (!t) return;
    setExpanded((e) => ({ ...e, [t.turnId]: true }));
    clearReviewTurn();
    requestAnimationFrame(() => {
      const el = scrollRef.current?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(t.turnId)}"]`);
      el?.scrollIntoView({ block: "start", behavior: "smooth" });
      el?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    });
  }, [review, changes.turns, convId, scrollRef]);

  return (
    <section className="ws-section" aria-label="Timeline">
      <SectionHeader title="Timeline" meta={`${changes.turns.length.toLocaleString()} turn${changes.turns.length === 1 ? "" : "s"} with changes`} />
      <ol className="ws-list ws-timeline">
        {changes.turns.map((t, i) => (
          <TurnRow
            key={t.turnId || "legacy"}
            t={t}
            n={i + 1}
            convId={convId}
            root={root}
            commentScope={commentScope}
            running={running}
            open={!!expanded[t.turnId]}
            onToggle={() => setExpanded((e) => ({ ...e, [t.turnId]: !e[t.turnId] }))}
          />
        ))}
      </ol>
    </section>
  );
}

function TurnRow({ t, n, convId, root, commentScope, running, open, onToggle }: { t: TurnChanges; n: number; convId: string; root: string; commentScope: string; running: boolean; open: boolean; onToggle: () => void }): JSX.Element {
  const [busy, setBusy] = useState(false);

  const rewind = async (what: "code" | "chat" | "both") => {
    const eng = maybeEngine();
    if (!eng || !t.userMsgId) return;
    const copy = {
      code: { title: "Restore code to before this turn?", message: `Undoes every file change from turn ${n} onwards, newest first. The conversation stays as it is.`, label: "Restore code" },
      chat: { title: "Restore the conversation to before this turn?", message: `The conversation continues from before turn ${n}. Later messages stay available as a branch. Files are not touched.`, label: "Restore conversation" },
      both: { title: "Restore code and conversation?", message: `Undoes every file change from turn ${n} onwards and continues the conversation from before it. Later messages stay available as a branch.`, label: "Restore both" },
    }[what];
    const ok = await confirm({ title: copy.title, message: copy.message, confirmLabel: copy.label, danger: what !== "chat" });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await eng.rewind(convId, t.userMsgId, what);
      if (what === "chat") toast.show({ text: "Conversation restored to before this turn", tone: "ok" });
      else undoResultToast("Rewind", r.failed, r.reverted);
    } catch (e) {
      toast.show({ text: `Rewind failed: ${errorText(e)}`, tone: "danger" });
    } finally {
      setBusy(false);
      refreshRoot(root, 0);
    }
  };

  const undoTurn = async () => {
    const eng = maybeEngine();
    if (!eng || !t.turnId) return;
    const ok = await confirm({ title: `Undo turn ${n}?`, message: `Reverts the ${t.files.toLocaleString()} file${t.files === 1 ? "" : "s"} this turn changed.`, confirmLabel: "Undo turn", danger: true });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await eng.undoTurn(convId, t.turnId);
      undoResultToast("Undo turn", r.failed, r.reverted);
    } catch (e) {
      toast.show({ text: `Undo failed: ${errorText(e)}`, tone: "danger" });
    } finally {
      setBusy(false);
      refreshRoot(root, 0);
    }
  };

  const items: MenuItem[] = [
    { id: "code", label: "Restore code", hint: "Undo file changes from here on", icon: "undo", disabled: !t.userMsgId || running, onSelect: () => void rewind("code") },
    { id: "chat", label: "Restore conversation", hint: "Continue from before this turn", icon: "history", disabled: !t.userMsgId || running, onSelect: () => void rewind("chat") },
    { id: "both", label: "Restore both", icon: "rewind", disabled: !t.userMsgId || running, onSelect: () => void rewind("both") },
    { id: "sep", type: "separator" },
    { id: "undo", label: "Undo this turn only", icon: "undo", disabled: !t.turnId || t.undoable === 0 || running, onSelect: () => void undoTurn() },
  ];

  return (
    <li className={`ws-turn${t.undone ? " is-undone" : ""}`} data-turn={t.turnId}>
      <div className="ws-file-row">
        <button type="button" className="ws-file-toggle" aria-expanded={open} onClick={onToggle}>
          <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
          <span className="ws-turn-dot" aria-hidden="true">
            ●
          </span>
          <span className="ws-turn-title">
            Turn {n} <span className="ws-muted">“{t.title}”</span>
          </span>
        </button>
        <span className="ws-muted ws-small ws-nowrap">
          {t.undone ? "undone" : `${t.files.toLocaleString()} file${t.files === 1 ? "" : "s"}`} · {relativeTime(t.createdAt)}
        </span>
        <Menu
          items={items}
          placement="bottom-end"
          trigger={
            <Button size="sm" variant="ghost" iconRight="chevron-down" loading={busy} disabled={!t.userMsgId && !t.turnId}>
              Rewind
            </Button>
          }
        />
      </div>
      {open && (
        <div className="ws-file-detail">
          {t.entries.map((e) => (
            <TurnEntry key={e.msgId} e={e} commentScope={commentScope} />
          ))}
        </div>
      )}
    </li>
  );
}

function TurnEntry({ e, commentScope }: { e: ChangeEntry; commentScope: string }): JSX.Element {
  const comments = useWsUi((s) => s.diffComments[commentScope]?.[e.path]);
  const label = e.kind === "move" && e.from ? `${e.from} → ${e.path}` : e.path;
  return (
    <Disclosure
      title={
        <span className={`ws-entry-title${e.undone ? " is-undone" : ""}`}>
          <span className="ws-mono">{label}</span>
          {KIND_LABEL[e.kind] && <span className="ws-tag">{KIND_LABEL[e.kind]}</span>}
          {e.undone && <span className="ws-tag">undone</span>}
          {!!comments?.length && <span className="ws-tag ws-tag--accent">{comments.length}</span>}
        </span>
      }
      right={<Stat added={e.added} removed={e.removed} />}
      defaultOpen={e.hunks.length > 0 && e.hunks.length <= 80}
    >
      {e.hunks.length ? (
        <DiffView
          lines={e.hunks}
          path={e.path}
          comments={comments}
          onAddComment={(c) => void addDiffComment(commentScope, e.path, c)}
          onDeleteComment={(id) => deleteDiffComment(commentScope, e.path, id)}
        />
      ) : (
        <div className="ws-muted ws-small">No line changes recorded</div>
      )}
    </Disclosure>
  );
}
