// File preview (Files pane split and the `file-preview` slot): text with line numbers, images, extracted document text
// with a PDF page selector, binary / too-large fallbacks.
import { useCallback, useEffect, useMemo, useState } from "react";
import { filePreview, type FilePreview as Preview } from "../core/rust";
import { errorText } from "../core/tauri";
import { Badge, EmptyState, IconButton, InlineError, Select, Skeleton, Button } from "../ui";
import { baseName, isAbsolutePath, normRel, samePath, toRel } from "./paths";
import { copyPath, mentionPath, openExternally, revealInExplorer } from "./fileActions";
import { onEngineEvent } from "./engineEvents";
import "./workspace.css";

const LINE_STEP = 2000;
const BASE_BYTES = 512 * 1024;
const MAX_BYTES = 32 * 1024 * 1024;
const PDF_CHUNK = 30;

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n.toLocaleString()} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

type LoadState = { status: "loading"; prev?: Preview } | { status: "ready"; data: Preview } | { status: "error"; error: string };

/** "Pages 1–30", "Pages 31–60", … for a PDF with `pages` pages */
export function pageRanges(pages: number, chunk = PDF_CHUNK): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  for (let start = 1; start <= pages; start += chunk) {
    const end = Math.min(pages, start + chunk - 1);
    out.push({ value: start === end ? `${start}` : `${start}-${end}`, label: start === end ? `Page ${start}` : `Pages ${start}–${end}` });
  }
  return out;
}

export interface FilePreviewProps {
  root: string;
  /** workspace-relative or absolute */
  path: string;
  onClose?: () => void;
  /** hide the mention/reveal actions (e.g. when shown outside a workspace context) */
  minimal?: boolean;
}

export function FilePreviewView({ root, path, onClose, minimal }: FilePreviewProps): JSX.Element {
  const rel = useMemo(() => (isAbsolutePath(path) ? toRel(root, path) : normRel(path)), [root, path]);
  const display = rel ?? path;
  const [maxBytes, setMaxBytes] = useState(BASE_BYTES);
  const [pages, setPages] = useState<string | undefined>(undefined);
  const [shownLines, setShownLines] = useState(LINE_STEP);
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [reload, setReload] = useState(0);

  // reset when the file changes
  useEffect(() => {
    setMaxBytes(BASE_BYTES);
    setPages(undefined);
    setShownLines(LINE_STEP);
  }, [root, path]);

  useEffect(() => {
    let alive = true;
    setState((s) => ({ status: "loading", prev: s.status === "ready" ? s.data : s.status === "loading" ? s.prev : undefined }));
    filePreview(root, path, { maxBytes, ...(pages ? { pages } : {}) })
      .then((data) => {
        if (alive) setState({ status: "ready", data });
      })
      .catch((e) => {
        if (alive) setState({ status: "error", error: errorText(e) });
      });
    return () => {
      alive = false;
    };
  }, [root, path, maxBytes, pages, reload]);

  // reload when the agent changes this file
  useEffect(
    () =>
      onEngineEvent((e) => {
        if (e.type !== "files:changed" || !samePath(e.root, root)) return;
        const mine = (rel ?? path).toLowerCase();
        if (e.paths.some((p) => normRel(isAbsolutePath(p) ? toRel(root, p) ?? p : p).toLowerCase() === mine)) setReload((n) => n + 1);
      }),
    [root, path, rel],
  );

  const refresh = useCallback(() => setReload((n) => n + 1), []);
  const data = state.status === "ready" ? state.data : state.status === "loading" ? state.prev : undefined;
  const isPdf = /\.pdf$/i.test(path);

  return (
    <div className="ws-preview" aria-label={`Preview of ${display}`}>
      <div className="ws-preview-head">
        <span className="ws-preview-name" title={display}>
          {baseName(display)}
        </span>
        {data && <span className="ws-muted ws-small">{fmtBytes(data.size)}</span>}
        {data?.language && <Badge>{data.language}</Badge>}
        <span className="ws-grow" />
        {!minimal && rel && <IconButton icon="at" label="Mention in message" size="xs" onClick={() => mentionPath(rel)} />}
        <IconButton icon="external" label="Open with default app" size="xs" onClick={() => void openExternally(root, rel ?? path)} />
        {!minimal && <IconButton icon="folder-open" label="Reveal in Explorer" size="xs" onClick={() => void revealInExplorer(root, rel ?? path)} />}
        <IconButton icon="copy" label="Copy path" size="xs" onClick={() => void copyPath(root, rel ?? path)} />
        <IconButton icon="refresh" label="Reload preview" size="xs" onClick={refresh} />
        {onClose && <IconButton icon="x" label="Close preview" size="xs" onClick={onClose} />}
      </div>
      <div className="ws-preview-body">
        {state.status === "error" ? (
          <InlineError message={`Couldn't preview this file: ${state.error}`} onRetry={refresh} />
        ) : !data ? (
          <Skeleton rows={6} />
        ) : (
          <PreviewContent
            data={data}
            root={root}
            path={rel ?? path}
            shownLines={shownLines}
            onMoreLines={() => setShownLines((n) => n + LINE_STEP)}
            onMoreBytes={maxBytes < MAX_BYTES ? () => setMaxBytes((b) => Math.min(MAX_BYTES, b * 4)) : undefined}
            pdfPages={isPdf ? data.pages : null}
            pages={pages}
            onPages={setPages}
          />
        )}
      </div>
    </div>
  );
}

function PreviewContent(p: {
  data: Preview;
  root: string;
  path: string;
  shownLines: number;
  onMoreLines: () => void;
  onMoreBytes?: () => void;
  pdfPages: number | null;
  pages: string | undefined;
  onPages: (v: string) => void;
}): JSX.Element {
  const { data } = p;
  switch (data.kind) {
    case "image":
      return data.dataUrl ? (
        <div className="ws-preview-image">
          <img src={data.dataUrl} alt={baseName(p.path)} />
        </div>
      ) : (
        <EmptyState compact icon="image" title="Image can't be shown" />
      );
    case "text":
    case "document": {
      const ranges = p.pdfPages && p.pdfPages > PDF_CHUNK ? pageRanges(p.pdfPages) : [];
      return (
        <>
          {data.kind === "document" && (
            <div className="ws-preview-doc-bar">
              <span className="ws-muted ws-small">
                Extracted text{data.pages ? ` · ${data.pages.toLocaleString()} ${p.pdfPages ? "pages" : "pages or slides"}` : ""}
              </span>
              {ranges.length > 0 && (
                <Select ariaLabel="Pages to show" size="sm" value={p.pages ?? ranges[0].value} options={ranges} onChange={p.onPages} />
              )}
            </div>
          )}
          <NumberedText text={data.text ?? ""} shown={p.shownLines} onMore={p.onMoreLines} truncated={data.truncated} onMoreBytes={p.onMoreBytes} />
        </>
      );
    }
    case "binary":
      return (
        <EmptyState
          compact
          icon="file"
          title="Binary file"
          description={`${fmtBytes(data.size)} · no text preview`}
          actions={<Button size="sm" icon="external" onClick={() => void openExternally(p.root, p.path)}>Open with default app</Button>}
        />
      );
    case "too-large":
    default:
      return (
        <EmptyState
          compact
          icon="file"
          title="Too large to preview"
          description={fmtBytes(data.size)}
          actions={<Button size="sm" icon="external" onClick={() => void openExternally(p.root, p.path)}>Open with default app</Button>}
        />
      );
  }
}

/** Text with a line-number gutter; first `shown` lines, then "Load more". */
export function NumberedText({ text, shown, onMore, truncated, onMoreBytes }: { text: string; shown: number; onMore: () => void; truncated: boolean; onMoreBytes?: () => void }): JSX.Element {
  const lines = useMemo(() => {
    const all = text.replace(/\r\n/g, "\n").split("\n");
    if (all.length > 1 && all[all.length - 1] === "") all.pop();
    return all;
  }, [text]);
  const visible = lines.length > shown ? lines.slice(0, shown) : lines;
  const gutter = useMemo(() => visible.map((_, i) => i + 1).join("\n"), [visible]);
  const body = useMemo(() => visible.join("\n"), [visible]);
  const moreLines = lines.length > shown;
  return (
    <div className="ws-code">
      <div className="ws-code-scroll">
        <pre className="ws-code-gutter" aria-hidden="true">
          {gutter}
        </pre>
        <pre className="ws-code-text" tabIndex={0}>
          {body}
        </pre>
      </div>
      {(moreLines || (truncated && onMoreBytes)) && (
        <div className="ws-code-more">
          <span className="ws-muted ws-small">
            {moreLines
              ? `Showing ${visible.length.toLocaleString()} of ${lines.length.toLocaleString()}${truncated ? "+" : ""} lines`
              : "Preview cut at the size limit"}
          </span>
          <Button size="sm" variant="ghost" onClick={moreLines ? onMore : onMoreBytes}>
            Load more
          </Button>
        </div>
      )}
      {truncated && !onMoreBytes && !moreLines && <div className="ws-code-more ws-muted ws-small">Preview cut at the size limit</div>}
    </div>
  );
}

/** `file-preview` slot component. */
export default function FilePreviewSlot(p: { root: string; path: string }): JSX.Element {
  return <FilePreviewView root={p.root} path={p.path} />;
}
