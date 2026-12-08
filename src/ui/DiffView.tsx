import { Fragment, memo, useMemo, useState } from "react";
import type { DiffLine } from "../core/types";
import { Button } from "./Button";
import { diffCounts, toSplitRows } from "./diffRows";
import { Segmented } from "./Segmented";

export interface DiffComment {
  id: string;
  /** 1-based line number (new line if available, else old line) */
  line: number;
  side: "old" | "new";
  text: string;
}

export interface DiffViewProps {
  lines: DiffLine[];
  mode?: "unified" | "split";
  /** default 600, then "Show all" */
  maxLines?: number;
  path?: string;
  onModeChange?: (m: "unified" | "split") => void;
  wrap?: boolean;
  comments?: DiffComment[];
  onAddComment?: (comment: { line: number; side: "old" | "new"; text: string }) => void;
  onDeleteComment?: (id: string) => void;
}

interface CommentTarget {
  line: number;
  side: "old" | "new";
}

const MODES = [
  { value: "unified" as const, label: "Unified" },
  { value: "split" as const, label: "Split" },
];

function sign(t: DiffLine["type"]): string {
  return t === "add" ? "+" : t === "del" ? "−" : " ";
}

function commentKey(side: "old" | "new", line: number): string {
  return `${side}:${line}`;
}

function unifiedTarget(l: DiffLine): CommentTarget | null {
  if (l.type === "del") return l.a != null ? { line: l.a, side: "old" } : null;
  if (l.type === "add") return l.b != null ? { line: l.b, side: "new" } : null;
  if (l.type === "ctx") {
    if (l.b != null) return { line: l.b, side: "new" };
    if (l.a != null) return { line: l.a, side: "old" };
  }
  return null;
}

/** Shared diff renderer (approval Review sheet, ToolRow detail, apply-to-file dialog, Changes pane). */
export const DiffView = memo(function DiffView({
  lines,
  mode,
  maxLines = 600,
  path,
  onModeChange,
  wrap,
  comments,
  onAddComment,
  onDeleteComment,
}: DiffViewProps): JSX.Element {
  const [innerMode, setInnerMode] = useState<"unified" | "split">(mode ?? "unified");
  const [showAll, setShowAll] = useState(false);
  const [composing, setComposing] = useState<CommentTarget | null>(null);
  const [draft, setDraft] = useState("");
  const current = mode ?? innerMode;
  const setMode = (m: "unified" | "split") => {
    if (mode === undefined) setInnerMode(m);
    onModeChange?.(m);
  };
  const counts = useMemo(() => diffCounts(lines), [lines]);
  const limited = !showAll && lines.length > maxLines;
  const shown = limited ? lines.slice(0, maxLines) : lines;
  const split = useMemo(() => (current === "split" ? toSplitRows(shown) : []), [current, shown]);

  const commentMap = useMemo(() => {
    const map = new Map<string, DiffComment[]>();
    if (!comments || comments.length === 0) return map;
    for (const c of comments) {
      const k = commentKey(c.side, c.line);
      const bucket = map.get(k);
      if (bucket) bucket.push(c);
      else map.set(k, [c]);
    }
    return map;
  }, [comments]);

  const canComment = Boolean(onAddComment);

  const openComposer = (target: CommentTarget) => {
    setComposing(target);
    setDraft("");
  };

  const closeComposer = () => {
    setComposing(null);
    setDraft("");
  };

  const submitComment = () => {
    if (!composing || !onAddComment) return;
    const text = draft.trim();
    if (!text) return;
    onAddComment({ line: composing.line, side: composing.side, text });
    closeComposer();
  };

  const renderCommentCards = (list: DiffComment[]) =>
    list.map((c) => (
      <div key={c.id} className="ui-diff-comment-card">
        <div className="ui-diff-comment-text">{c.text}</div>
        {onDeleteComment && (
          <button
            type="button"
            className="ui-diff-comment-del"
            aria-label={`Remove comment on line ${c.line}`}
            title="Remove comment"
            onClick={() => onDeleteComment(c.id)}
          >
            ×
          </button>
        )}
      </div>
    ));

  const renderComposer = (target: CommentTarget) => (
    <div className="ui-diff-composer">
      <textarea
        className="ui-textarea ui-diff-composer-input"
        rows={2}
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder={`Comment on line ${target.line}… (Ctrl+Enter to submit)`}
        aria-label={`Comment on line ${target.line}`}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            closeComposer();
          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            submitComment();
          }
        }}
      />
      <div className="ui-diff-composer-actions">
        <Button size="sm" variant="ghost" onClick={closeComposer}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!draft.trim()} onClick={submitComment}>
          Add comment
        </Button>
      </div>
    </div>
  );

  return (
    <div className={`ui-diff ui-diff--${current}${wrap ? " ui-diff--wrap" : ""}${canComment ? " ui-diff--commentable" : ""}`}>
      <div className="ui-diff-head">
        {path && (
          <span className="ui-diff-path ui-mono" title={path}>
            {path}
          </span>
        )}
        <span className="ui-diff-counts">
          <span className="ui-diff-add-n">+{counts.added.toLocaleString()}</span> <span className="ui-diff-del-n">−{counts.removed.toLocaleString()}</span>
        </span>
        <span className="ui-diff-spacer" />
        <Segmented size="sm" options={MODES} value={current} onChange={setMode} ariaLabel="Diff layout" />
      </div>
      <div className="ui-diff-body ui-mono" role="table" aria-label={path ? `Changes in ${path}` : "Changes"}>
        <div className="ui-diff-rowgroup" role="rowgroup">
          {lines.length === 0 && (
            <div className="ui-diff-empty" role="row">
              <div role="cell">No changes</div>
            </div>
          )}
          {current === "unified"
            ? shown.map((l, i) => {
                if (l.type === "gap") {
                  return (
                    <div key={i} className="ui-diff-row ui-diff-gap" role="row">
                      <span className="ui-diff-gap-text" role="cell">
                        {l.text || "⋯"}
                      </span>
                    </div>
                  );
                }
                const target = unifiedTarget(l);
                const rowComments: DiffComment[] = [];
                if ((l.type === "del" || l.type === "ctx") && l.a != null) {
                  const oldList = commentMap.get(commentKey("old", l.a));
                  if (oldList) rowComments.push(...oldList);
                }
                if ((l.type === "add" || l.type === "ctx") && l.b != null) {
                  const newList = commentMap.get(commentKey("new", l.b));
                  if (newList) rowComments.push(...newList);
                }
                const isComposing =
                  composing != null &&
                  ((composing.side === "old" && (l.type === "del" || l.type === "ctx") && l.a === composing.line) ||
                    (composing.side === "new" && (l.type === "add" || l.type === "ctx") && l.b === composing.line));

                return (
                  <Fragment key={i}>
                    <div className={`ui-diff-row ui-diff-${l.type}`} role="row">
                      <span className="ui-diff-ln" role="cell">
                        {canComment && target && (
                          <button
                            type="button"
                            className="ui-diff-add-comment"
                            aria-label={`Add comment on line ${target.line}`}
                            title="Add comment"
                            onClick={() => openComposer(target)}
                          >
                            +
                          </button>
                        )}
                        <span className="ui-diff-ln-num">{l.a ?? ""}</span>
                      </span>
                      <span className="ui-diff-ln" role="cell">
                        <span className="ui-diff-ln-num">{l.b ?? ""}</span>
                      </span>
                      <span className="ui-diff-sign" role="cell" aria-label={l.type === "add" ? "added" : l.type === "del" ? "removed" : undefined}>
                        {sign(l.type)}
                      </span>
                      <span className="ui-diff-text" role="cell">
                        {l.text}
                      </span>
                    </div>
                    {(rowComments.length > 0 || isComposing) && (
                      <div className="ui-diff-comment-row" role="row">
                        <div className="ui-diff-comment-cell" role="cell">
                          {rowComments.length > 0 && <div className="ui-diff-comments">{renderCommentCards(rowComments)}</div>}
                          {isComposing && composing && renderComposer(composing)}
                        </div>
                      </div>
                    )}
                  </Fragment>
                );
              })
            : split.map((r, i) => {
                if (r.kind === "gap") {
                  return (
                    <div key={i} className="ui-diff-row ui-diff-gap" role="row">
                      <span className="ui-diff-gap-text" role="cell">
                        {r.left?.text || "⋯"}
                      </span>
                    </div>
                  );
                }
                const leftTarget: CommentTarget | null = r.left?.a != null ? { line: r.left.a, side: "old" } : null;
                const rightTarget: CommentTarget | null = r.right?.b != null ? { line: r.right.b, side: "new" } : null;
                const leftComments = leftTarget ? commentMap.get(commentKey("old", leftTarget.line)) ?? [] : [];
                const rightComments = rightTarget ? commentMap.get(commentKey("new", rightTarget.line)) ?? [] : [];
                const leftComposing = composing != null && leftTarget != null && composing.side === "old" && composing.line === leftTarget.line;
                const rightComposing = composing != null && rightTarget != null && composing.side === "new" && composing.line === rightTarget.line;
                const showCommentsRow = leftComments.length > 0 || rightComments.length > 0 || leftComposing || rightComposing;

                return (
                  <Fragment key={i}>
                    <div className="ui-diff-row ui-diff-split" role="row">
                      <span className={`ui-diff-ln${r.left ? ` ui-diff-${r.kind === "ctx" ? "ctx" : "del"}` : " ui-diff-none"}`} role="cell">
                        {canComment && leftTarget && (
                          <button
                            type="button"
                            className="ui-diff-add-comment"
                            aria-label={`Add comment on old line ${leftTarget.line}`}
                            title="Add comment"
                            onClick={() => openComposer(leftTarget)}
                          >
                            +
                          </button>
                        )}
                        <span className="ui-diff-ln-num">{r.left?.a ?? ""}</span>
                      </span>
                      <span className={`ui-diff-text ui-diff-half${r.left ? ` ui-diff-${r.kind === "ctx" ? "ctx" : "del"}` : " ui-diff-none"}`} role="cell">
                        {r.left?.text ?? ""}
                      </span>
                      <span className={`ui-diff-ln${r.right ? ` ui-diff-${r.kind === "ctx" ? "ctx" : "add"}` : " ui-diff-none"}`} role="cell">
                        {canComment && rightTarget && (
                          <button
                            type="button"
                            className="ui-diff-add-comment"
                            aria-label={`Add comment on new line ${rightTarget.line}`}
                            title="Add comment"
                            onClick={() => openComposer(rightTarget)}
                          >
                            +
                          </button>
                        )}
                        <span className="ui-diff-ln-num">{r.right?.b ?? ""}</span>
                      </span>
                      <span className={`ui-diff-text ui-diff-half${r.right ? ` ui-diff-${r.kind === "ctx" ? "ctx" : "add"}` : " ui-diff-none"}`} role="cell">
                        {r.right?.text ?? ""}
                      </span>
                    </div>
                    {showCommentsRow && (
                      <div className="ui-diff-comment-row ui-diff-comment-row--split" role="row">
                        <div className="ui-diff-comment-slot" role="cell">
                          {leftComments.length > 0 && <div className="ui-diff-comments">{renderCommentCards(leftComments)}</div>}
                          {leftComposing && composing && renderComposer(composing)}
                        </div>
                        <div className="ui-diff-comment-slot" role="cell">
                          {rightComments.length > 0 && <div className="ui-diff-comments">{renderCommentCards(rightComments)}</div>}
                          {rightComposing && composing && renderComposer(composing)}
                        </div>
                      </div>
                    )}
                  </Fragment>
                );
              })}
        </div>
      </div>
      {limited && (
        <div className="ui-diff-more">
          <Button size="sm" variant="ghost" onClick={() => setShowAll(true)}>
            Show all {lines.length.toLocaleString()} lines
          </Button>
        </div>
      )}
    </div>
  );
});
