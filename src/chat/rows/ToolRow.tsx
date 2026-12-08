// ToolRow (§2.4): one-line row for agent, MCP, computer and custom tools with states running (spinner +
// live elapsed), waiting (⛨), ok (✓), error (!), denied (⊘), cancelled (–). Clicking expands the detail:
// diff (P02 DiffView from toolMeta.hunks), output with "Show all", screenshots, arguments.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, DiffLine, PendingApproval, Todo } from "../../core/types";
import { engine } from "../../core/engine";
import { copyText } from "../../core/format";
import { capHunks, diffStats, lineDiff } from "../../core/diff";
import { isComputerTool, isLocalTool, isMcpTool, parseArgs, parseMcpToolName, toolTitle } from "../../core/toolinfo";
import { useStore } from "../../state/createStore";
import { useToolOutput } from "../../state/hooks";
import { mcpStore, runStore, settingsStore } from "../../state/stores";
import { openOverlay } from "../../state/ui";
import { Button, DiffView, Icon, IconButton, runCommand, Spinner, type IconName } from "../../ui";
import { ArtifactCard } from "../artifacts/ArtifactCard";
import { fmtDuration } from "../helpers";
import { ChatMarkdown } from "../markdown/Markdown";
import { CHECKPOINT_TOOLS, type ToolStep } from "../model/groupTurns";
import { setToolOpen, toolOpenStore } from "../state";
import { reportError } from "./actions";
import { useNow } from "./hooks";
import { Thumb } from "./parts";

const ICONS: Record<string, IconName> = {
  list_directory: "folder",
  read_file: "file",
  view_image: "image",
  file_info: "info",
  find_files: "search",
  search_text: "search",
  write_file: "edit",
  edit_file: "edit",
  delete_path: "trash",
  move_path: "file",
  make_directory: "folder",
  run_command: "terminal",
  command_output: "terminal",
  kill_command: "stop",
  fetch_url: "globe",
  todo_write: "list-check",
  propose_plan: "plan",
  create_artifact: "artifact",
  memory_add: "brain",
  memory_update: "brain",
  memory_delete: "brain",
  task: "bot",
  computer: "monitor",
};

export type RowStatus = "running" | "waiting" | "ok" | "error" | "denied" | "cancelled" | "reply";

const OUTPUT_PREVIEW_LINES = 200;
const OUTPUT_PREVIEW_CHARS = 20_000;
const LIVE_TAIL_COMPACT_LINES = 120;
const LIVE_TAIL_COMPACT_CHARS = 16_000;

function tailPreview(text: string): string {
  const sliced = text.length > LIVE_TAIL_COMPACT_CHARS ? text.slice(text.length - LIVE_TAIL_COMPACT_CHARS) : text;
  const lines = sliced.split("\n");
  return lines.length > LIVE_TAIL_COMPACT_LINES ? lines.slice(lines.length - LIVE_TAIL_COMPACT_LINES).join("\n") : sliced;
}

function LiveTail({ text, compact }: { text: string; compact?: boolean }): JSX.Element {
  const preRef = useRef<HTMLPreElement>(null);
  const stickRef = useRef(true);
  const shown = useMemo(() => (compact ? tailPreview(text) : text), [text, compact]);

  useEffect(() => {
    const el = preRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  return (
    <div className={`ch-tool-output-wrap ch-tool-live${compact ? " ch-tool-live--compact" : ""}`} data-live-tail="true">
      <pre
        ref={preRef}
        className="ch-tool-output ch-tool-live-pre"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {shown}
      </pre>
      <IconButton className="ch-tool-copy" icon="copy" size="xs" label="Copy output" onClick={() => void copyText(text)} />
    </div>
  );
}

function statusGlyph(s: RowStatus): JSX.Element {
  switch (s) {
    case "running":
      return <Spinner size={12} label="Running" />;
    case "waiting":
      return <Icon name="shield" size={14} title="Waiting for approval" />;
    case "ok":
      return <Icon name="check" size={14} title="Done" />;
    case "error":
      return <span className="ch-tool-glyph-err" aria-label="Error">!</span>;
    case "denied":
      return <span className="ch-tool-glyph" aria-label="Denied">⊘</span>;
    case "reply":
      return <Icon name="reply" size={14} title="Waiting for your reply" />;
    default:
      return <span className="ch-tool-glyph" aria-label="Cancelled">–</span>;
  }
}

function useMcpLabels(name: string): { serverName?: string; toolTitle?: string } | undefined {
  const parsed = parseMcpToolName(name);
  const serverId = parsed?.server;
  const toolTitleText = useStore(mcpStore, (s) => {
    if (!parsed) return undefined;
    for (const [id, st] of Object.entries(s.states)) {
      if (id !== serverId && id.replace(/[^a-zA-Z0-9_-]/g, "_") !== serverId) continue;
      const t = st.tools.find((x) => x.name === parsed.tool || x.name.replace(/[^a-zA-Z0-9_-]/g, "_") === parsed.tool);
      return t?.title ?? t?.annotations?.title;
    }
    return undefined;
  });
  if (!parsed) return undefined;
  const server = settingsStore.get().mcpServers.find((x) => x.id === serverId || x.id.replace(/[^a-zA-Z0-9_-]/g, "_") === serverId);
  return { serverName: server?.name, toolTitle: toolTitleText };
}

/** Legacy v0.3 tool meta carried `previous` / `after` strings instead of hunks. */
function legacyDiff(meta: Record<string, unknown> | undefined): DiffLine[] | null {
  if (!meta || typeof meta.after !== "string") return null;
  return capHunks(lineDiff(typeof meta.previous === "string" ? meta.previous : "", meta.after));
}

function proposedDiff(name: string, args: Record<string, unknown>): DiffLine[] | null {
  if (name === "write_file" && typeof args.content === "string") return capHunks(lineDiff("", args.content));
  if (name === "edit_file") {
    const edits = Array.isArray(args.edits) ? (args.edits as Record<string, unknown>[]) : args.old_string !== undefined ? [args] : [];
    const out: DiffLine[] = [];
    edits.forEach((e, i) => {
      if (i) out.push({ type: "gap", text: `edit ${i + 1}` });
      out.push(...lineDiff(String(e.old_string ?? ""), String(e.new_string ?? ""), 2));
    });
    return out.length ? capHunks(out) : null;
  }
  return null;
}

function Output({ text, error }: { text: string; error: boolean }): JSX.Element {
  const [all, setAll] = useState(false);
  const { preview, hidden } = useMemo(() => {
    if (text.length <= OUTPUT_PREVIEW_CHARS) {
      const lines = text.split("\n");
      if (lines.length <= OUTPUT_PREVIEW_LINES) return { preview: text, hidden: 0 };
      return { preview: lines.slice(0, OUTPUT_PREVIEW_LINES).join("\n"), hidden: lines.length - OUTPUT_PREVIEW_LINES };
    }
    const cut = text.slice(0, OUTPUT_PREVIEW_CHARS);
    return { preview: cut, hidden: text.split("\n").length - cut.split("\n").length || 1 };
  }, [text]);
  return (
    <div className="ch-tool-output-wrap">
      <pre className={`ch-tool-output${error ? " is-error" : ""}`}>{all ? text : preview}</pre>
      <IconButton className="ch-tool-copy" icon="copy" size="xs" label="Copy output" onClick={() => void copyText(text)} />
      {hidden > 0 && (
        <button type="button" className="ch-tool-more" onClick={() => setAll((a) => !a)}>
          {all ? "Show less" : `Show all (${hidden.toLocaleString()} more lines)`}
        </button>
      )}
    </div>
  );
}

function TodoList({ todos }: { todos: Todo[] }): JSX.Element {
  return (
    <ul className="ch-todos">
      {todos.map((t, i) => (
        <li key={i} className={`ch-todo ch-todo--${t.status}`}>
          <span className="ch-todo-box" aria-hidden="true">
            {t.status === "completed" ? <Icon name="check" size={12} /> : t.status === "in_progress" ? <span className="ch-todo-dot" /> : null}
          </span>
          <span>{t.content}</span>
        </li>
      ))}
    </ul>
  );
}

function ApprovalDetail({ a }: { a: PendingApproval }): JSX.Element {
  const decide = (d: "once" | "always" | "deny") => {
    try {
      engine().decide(a.callId, d, "desktop");
    } catch (e) {
      reportError(e, "Couldn't answer");
    }
  };
  return (
    <div className="ch-tool-approval">
      <div className="ch-tool-approval-text">
        <Icon name="shield" size={14} /> {a.reason}
      </div>
      {a.outside.length > 0 && <div className="ch-tool-approval-paths">{a.outside.join(", ")}</div>}
      {a.preview?.kind === "diff" && <DiffView lines={a.preview.hunks} path={a.preview.path} />}
      {a.preview?.kind === "command" && (
        <div className="ch-cmdline">
          <span className="ch-cmd-prompt">{a.preview.cwd ? `${a.preview.cwd}>` : "$"}</span> {a.preview.command}
        </div>
      )}
      {a.preview?.kind === "computer" && <div className="ch-tool-approval-paths">{a.preview.description}</div>}
      {a.preview?.kind === "paths" && <div className="ch-tool-approval-paths">{a.preview.paths.join("\n")}</div>}
      {a.preview?.kind === "json" && <pre className="ch-tool-output">{a.preview.json}</pre>}
      <div className="ch-tool-approval-actions">
        <Button size="sm" variant="primary" onClick={() => decide("once")}>
          Allow
        </Button>
        {a.canAlways && (
          <Button size="sm" variant="secondary" onClick={() => decide("always")}>
            Always allow
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => decide("deny")}>
          Deny
        </Button>
        {a.preview?.kind === "diff" && (
          <Button size="sm" variant="ghost" onClick={() => openOverlay({ kind: "approval-review", callId: a.callId })}>
            Review
          </Button>
        )}
      </div>
    </div>
  );
}

export const ToolRow = memo(function ToolRow({ step, convId, runActive }: { step: ToolStep; convId: string; runActive: boolean }) {
  const { call, result } = step;
  const name = call.function.name || "tool";
  const approval = useStore(runStore, (s) => s.approvals[call.id]);
  const userOpen = useStore(toolOpenStore, (s) => s[call.id]);
  const { args, error: argError } = useMemo(() => parseArgs(call.function.arguments), [call.function.arguments]);
  const mcpLabels = useMcpLabels(name);
  const { verb, target } = toolTitle(name, args, mcpLabels);
  const mcp = isMcpTool(name);
  const custom = !isLocalTool(name) && !mcp && !isComputerTool(name);

  const status: RowStatus = approval
    ? "waiting"
    : result?.toolStatus && result.toolStatus !== "running"
      ? result.toolStatus
      : custom && !result
        ? "reply"
        : runActive
          ? "running"
          : "cancelled";
  const running = status === "running";
  const isLiveCmd = running && (result?.toolName ?? name) === "run_command";
  const liveOutput = useToolOutput(isLiveCmd ? call.id : undefined);
  const now = useNow(running && !!result, 1000);
  const startedAt = result?.createdAt ?? step.assistant.createdAt;

  const meta = result?.toolMeta;
  const isChange = CHECKPOINT_TOOLS.has(name) || name === "make_directory";
  const stats = useMemo(() => {
    if (!meta) return null;
    if (typeof meta.added === "number" || typeof meta.removed === "number") return { added: Number(meta.added ?? 0), removed: Number(meta.removed ?? 0) };
    if (meta.hunks) return diffStats(meta.hunks);
    return null;
  }, [meta]);

  const open = userOpen ?? status === "waiting";
  const canUndo =
    !!result &&
    result.toolStatus === "ok" &&
    !result.undone &&
    ((name === "write_file" || name === "edit_file" ? !!meta?.path : false) || (name === "delete_path" && !!meta?.backup) || (name === "move_path" && !!meta?.from));
  const canStop = running && (name === "run_command" || name === "task" || mcp || isComputerTool(name));

  const undo = () => {
    if (!result) return;
    engine()
      .undoChange(convId, result.id)
      .catch((e: unknown) => reportError(e, "Couldn't undo"));
  };
  const stop = () => {
    try {
      engine().killTool(convId, call.id);
    } catch (e) {
      reportError(e, "Couldn't stop");
    }
  };

  const duration = result?.toolDurationMs;
  const icon: IconName = mcp ? "plug" : ICONS[name] ?? "tool";

  return (
    <div className={`ch-tool ch-tool--${status}${open ? " is-open" : ""}${result?.undone ? " is-undone" : ""}`} data-call-id={call.id}>
      <div className="ch-tool-row">
        <button type="button" className="ch-tool-head" aria-expanded={open} onClick={() => setToolOpen(call.id, !open)}>
          <span className="ch-tool-status">{statusGlyph(status)}</span>
          <Icon name={icon} size={14} className="ch-tool-icon" />
          <span className="ch-tool-verb" data-find-field="tool">
            {verb}
          </span>
          {target && (
            <span className="ch-tool-target" title={target}>
              {target}
            </span>
          )}
          {stats && (stats.added > 0 || stats.removed > 0) && (
            <span className="ch-diffstat">
              <span className="ch-add">+{stats.added}</span> <span className="ch-del">−{stats.removed}</span>
            </span>
          )}
          {result?.undone && <span className="ch-tag">undone</span>}
          {status === "waiting" && <span className="ch-tool-state">waiting</span>}
          {status === "reply" && <span className="ch-tool-state">needs your reply</span>}
          {running && result && <span className="ch-tool-time">{fmtDuration(now - startedAt)}</span>}
          {!running && duration !== undefined && duration >= 400 && <span className="ch-tool-time">{fmtDuration(duration)}</span>}
        </button>
        <span className="ch-tool-actions">
          {canUndo && <IconButton icon="undo" size="xs" label="Undo this change" onClick={undo} />}
          {canStop && (
            <Button size="sm" variant="ghost" icon="stop" onClick={stop}>
              Stop
            </Button>
          )}
          {status === "reply" && (
            <Button size="sm" variant="secondary" icon="reply" onClick={() => void runCommand("composer.replyTool", call.id)}>
              Respond…
            </Button>
          )}
        </span>
      </div>
      {!open && userOpen !== false && isLiveCmd && liveOutput.length > 0 && <LiveTail text={liveOutput} compact />}
      {open && (
        <ToolDetail
          name={name}
          args={args}
          argError={argError}
          result={result}
          approval={approval}
          liveOutput={isLiveCmd ? liveOutput : ""}
          isChange={isChange}
          mcp={mcp}
          custom={custom}
        />
      )}
    </div>
  );
});

function ToolDetail(p: {
  name: string;
  args: Record<string, unknown>;
  argError?: string;
  result?: ChatMessage;
  approval?: PendingApproval;
  liveOutput: string;
  isChange: boolean;
  mcp: boolean;
  custom: boolean;
}): JSX.Element {
  const { name, args, result, approval, liveOutput } = p;
  const meta = result?.toolMeta;
  // hunks come precomputed with the tool result; lineDiff only runs for legacy rows or proposed changes
  const diff = useMemo<DiffLine[] | null>(() => {
    if (!p.isChange) return null;
    if (meta?.hunks?.length) return meta.hunks;
    const legacy = legacyDiff(meta as Record<string, unknown> | undefined);
    if (legacy) return legacy;
    if (!result && !approval) return proposedDiff(name, args);
    return null;
  }, [p.isChange, meta, result, approval, name, args]);
  const artifactId = typeof meta?.artifactId === "string" ? meta.artifactId : name === "create_artifact" && typeof args.id === "string" ? args.id : null;
  const showOutput = !!result?.content && name !== "todo_write" && !(p.isChange && result.toolStatus === "ok" && diff);
  const showArgs = (p.mcp || p.custom || name === "computer" || name === "task") && Object.keys(args).length > 0;
  const path = typeof meta?.path === "string" ? meta.path : typeof args.path === "string" ? args.path : undefined;

  return (
    <div className="ch-tool-body">
      {p.argError && <div className="ch-tool-argerr">{p.argError}</div>}
      {approval && <ApprovalDetail a={approval} />}
      {name === "run_command" && (
        <div className="ch-cmdline">
          <span className="ch-cmd-prompt">{typeof args.cwd === "string" && args.cwd ? `${args.cwd}>` : "$"}</span> {String(args.command ?? "")}
          {args.background ? <span className="ch-tag">background</span> : null}
          {typeof meta?.exitCode === "number" && <span className={`ch-tag${meta.exitCode ? " ch-tag--danger" : ""}`}>exit {meta.exitCode}</span>}
        </div>
      )}
      {name === "todo_write" && Array.isArray(args.todos) && <TodoList todos={args.todos as Todo[]} />}
      {name === "propose_plan" && typeof args.markdown === "string" && <ChatMarkdown text={args.markdown} />}
      {artifactId && <ArtifactCard artifactId={artifactId} />}
      {showArgs && (
        <details className="ch-tool-args" open={!result}>
          <summary>Arguments</summary>
          <pre className="ch-tool-output is-dim">{JSON.stringify(args, null, 2)}</pre>
        </details>
      )}
      {diff && diff.length > 0 && <DiffView lines={diff} path={path} />}
      {result?.toolImages?.length ? (
        <div className="ch-attachments">
          {result.toolImages.map((src, i) => (
            <Thumb key={i} src={src} alt={`Screenshot ${i + 1}`} className={name === "computer" ? "ch-thumb--screen" : undefined} />
          ))}
        </div>
      ) : null}
      {liveOutput && <LiveTail text={liveOutput} />}
      {!liveOutput && showOutput && result && <Output text={result.content} error={result.toolStatus === "error"} />}
      {!result && !approval && !diff && !showArgs && name !== "run_command" && name !== "todo_write" && Object.keys(args).length > 0 && (
        <pre className="ch-tool-output is-dim">{JSON.stringify(args, null, 2)}</pre>
      )}
    </div>
  );
}
