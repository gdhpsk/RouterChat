// Smaller composer pieces: suggestion list, prompt fill bar, Developer ⋯ menu, Full access dialog, drop overlay,
// no-key and folder-missing cards.
import { memo, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ChatMessage } from "../core/types";
import { folderName } from "../core/format";
import { getPath } from "../state/actions";
import { useStore } from "../state/createStore";
import { convStore } from "../state/stores";
import { openSettings } from "../state/ui";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { Menu, type MenuItem } from "../ui/Menu";
import { Checkbox } from "../ui/Switch";
import { highlightMatch } from "../ui/highlight";
import { runCommand } from "../ui/registry/commands";
import { confirmFullAccess, fullAccessPrompt } from "./actions";
import type { FillState } from "./logic/promptFill";

/* ───────────────────────── suggestions (@ and /) */

export interface SuggestItem {
  key: string;
  label: string;
  hint?: string;
  group?: string;
  /** "@" or "/" */
  prefix: string;
}

export const SuggestList = memo(function SuggestList(p: { id: string; title: string; items: SuggestItem[]; index: number; query: string; loading?: boolean; onPick: (i: number) => void; onHover: (i: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector(`[data-idx="${p.index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [p.index]);
  let lastGroup: string | undefined;
  return (
    <div className="cp-suggest" ref={ref} id={p.id} role="listbox" aria-label={p.title} onMouseDown={(e) => e.preventDefault()}>
      {!p.items.length ? (
        <div className="cp-suggest-empty">{p.loading ? "Searching…" : "No matches"}</div>
      ) : (
        p.items.map((it, i) => {
          const head = it.group && it.group !== lastGroup ? it.group : null;
          lastGroup = it.group;
          return (
            <div key={it.key}>
              {head && <div className="cp-suggest-head">{head}</div>}
              <div
                id={`${p.id}-${i}`}
                data-idx={i}
                role="option"
                aria-selected={i === p.index}
                className={`cp-suggest-item${i === p.index ? " is-active" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  p.onPick(i);
                }}
                onMouseMove={() => i !== p.index && p.onHover(i)}
              >
                <span className="cp-suggest-label">
                  {it.prefix}
                  {p.query ? highlightMatch(it.label, p.query) : it.label}
                </span>
                {it.hint && <span className="cp-suggest-hint">{it.hint}</span>}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
});

/* ───────────────────────── prompt fill */

export function PromptFillBar(p: {
  state: FillState;
  title: string;
  onSet: (index: number, value: string) => void;
  onFocusField: (index: number) => void;
  onNext: () => void;
  onPrev: () => void;
  onSubmit: () => void;
  onCancel: () => void;
}): JSX.Element {
  const refs = useRef<(HTMLInputElement | HTMLSelectElement | null)[]>([]);
  useEffect(() => {
    refs.current[p.state.index]?.focus({ preventScroll: true });
  }, [p.state.index]);
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === "Tab") {
      e.preventDefault();
      if (e.shiftKey) p.onPrev();
      else p.onNext();
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      p.onSubmit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      p.onCancel();
    }
  };
  return (
    <div className="cp-fill" role="group" aria-label={`Fill in ${p.title}`} data-rc-focus="composer" data-empty="false">
      <div className="cp-fill-head">
        <Icon name="book" size={14} />
        <span className="cp-fill-title">{p.title}</span>
        <span className="cp-fill-hint">Tab to move · Enter to insert · Esc to cancel</span>
        <IconButton icon="x" label="Cancel" size="xs" onClick={p.onCancel} />
      </div>
      <div className="cp-fill-fields">
        {p.state.fields.map((f, i) => (
          <label key={f.name} className={`cp-fill-field${i === p.state.index ? " is-active" : ""}`}>
            <span className="cp-fill-name">{f.name}</span>
            {f.options ? (
              <select
                ref={(el) => {
                  refs.current[i] = el;
                }}
                value={f.value}
                onChange={(e) => p.onSet(i, e.target.value)}
                onFocus={() => p.onFocusField(i)}
                onKeyDown={onKeyDown}
              >
                {f.options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ) : (
              <input
                ref={(el) => {
                  refs.current[i] = el;
                }}
                value={f.value}
                placeholder={f.placeholder ?? f.name}
                onChange={(e) => p.onSet(i, e.target.value)}
                onFocus={() => p.onFocusField(i)}
                onKeyDown={onKeyDown}
                spellCheck={false}
              />
            )}
          </label>
        ))}
        <Button size="sm" variant="primary" onClick={p.onSubmit}>
          Insert
        </Button>
      </div>
    </div>
  );
}

/* ───────────────────────── Developer ⋯ */

/** Tool calls on the visible path that have no tool result yet (custom/user-defined tools). */
export function openToolCalls(path: ChatMessage[]): { id: string; name: string }[] {
  const answered = new Set(path.filter((m) => m.role === "tool" && m.toolCallId).map((m) => m.toolCallId as string));
  const out: { id: string; name: string }[] = [];
  for (const m of path) {
    if (m.role !== "assistant" || !m.toolCalls) continue;
    for (const tc of m.toolCalls) if (!answered.has(tc.id)) out.push({ id: tc.id, name: tc.function.name });
  }
  return out;
}

export function DevMenu(p: {
  convId: string;
  disabled: boolean;
  onRole: (role: "assistant" | "system") => void;
  onReplyTool: (callId: string, name: string) => void;
  onGenerate: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [calls, setCalls] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    if (open) setCalls(openToolCalls(getPath(p.convId)).slice(-10));
  }, [open, p.convId]);
  const items: MenuItem[] = [
    { id: "assistant", label: "Insert as assistant (prefill)", icon: "bot", hint: "Added without generating", onSelect: () => p.onRole("assistant") },
    { id: "system", label: "Insert as system", icon: "settings", hint: "Inline system message", onSelect: () => p.onRole("system") },
    calls.length
      ? {
          id: "tool",
          type: "submenu",
          label: "Respond to tool call (raw)",
          icon: "reply",
          items: calls.map((c) => ({ id: c.id, label: c.name, hint: c.id, onSelect: () => p.onReplyTool(c.id, c.name) })),
        }
      : { id: "tool", label: "Respond to tool call (raw)", icon: "reply", hint: "No open tool calls", disabled: true },
    { id: "sep", type: "separator" },
    { id: "gen", label: "Generate from history", icon: "play", hint: "Reply to the conversation as it is", disabled: p.disabled, onSelect: p.onGenerate },
  ];
  return <Menu items={items} placement="top-end" width={300} open={open} onOpenChange={setOpen} trigger={<IconButton icon="more-horizontal" label="Developer actions" size="sm" />} />;
}

/* ───────────────────────── Full access */

export function FullAccessDialog(): JSX.Element | null {
  const prompt = useStore(fullAccessPrompt, (s) => s);
  const conv = useStore(convStore, (s) => (prompt ? s.byId[prompt.convId] : undefined));
  const [dontAsk, setDontAsk] = useState(false);
  useEffect(() => setDontAsk(false), [prompt]);
  if (!prompt || !conv) return null;
  const ws = conv.mode === "workspace" && conv.workspace ? conv.workspace : null;
  return (
    <Dialog
      open
      size="sm"
      onClose={() => fullAccessPrompt.set(null)}
      title="Give the agent full access?"
      description={ws ? `In ${folderName(ws)}` : "In this chat"}
      footer={
        <>
          <Button variant="ghost" onClick={() => fullAccessPrompt.set(null)}>
            Cancel
          </Button>
          <Button variant="danger-solid" onClick={() => confirmFullAccess(conv.id, dontAsk)}>
            Use Full access
          </Button>
        </>
      }
    >
      <p className="cp-dialog-text">The agent will edit files and run commands without asking.</p>
      <p className="cp-dialog-text cp-dialog-muted">You can still stop it at any time (Esc twice, or Stop). Switch back with the permission chip or Shift+Tab.</p>
      {ws && <Checkbox checked={dontAsk} onChange={setDontAsk} label="Don't ask again for this folder" />}
    </Dialog>
  );
}

/* ───────────────────────── drop overlay */

function hasFiles(e: DragEvent): boolean {
  const types = e.dataTransfer?.types;
  if (!types) return false;
  for (let i = 0; i < types.length; i++) if (types[i] === "Files") return true;
  return false;
}

/** Full-window "Drop to attach" overlay (HTML5 drag-drop; the Tauri native drop handler stays off). */
export function DropOverlay({ onFiles, enabled }: { onFiles: (files: File[]) => void; enabled: boolean }): JSX.Element | null {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const cb = useRef(onFiles);
  cb.current = onFiles;
  useEffect(() => {
    if (!enabled) return;
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current++;
      setOver(true);
    };
    const overFn = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setOver(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setOver(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length) cb.current(files);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", overFn);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", overFn);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      depth.current = 0;
      setOver(false);
    };
  }, [enabled]);
  if (!over || typeof document === "undefined") return null;
  return createPortal(
    <div className="cp-drop" aria-live="polite">
      <div className="cp-drop-box">
        <Icon name="upload" size={20} />
        <span>Drop to attach</span>
      </div>
    </div>,
    document.body,
  );
}

/* ───────────────────────── cards */

export function ComposerCard(p: { icon: "key" | "folder" | "warning"; tone?: "neutral" | "warn"; children: ReactNode; actions: ReactNode }): JSX.Element {
  return (
    <div className={`cp-card${p.tone === "warn" ? " is-warn" : ""}`} role="status">
      <Icon name={p.icon} size={16} />
      <div className="cp-card-text">{p.children}</div>
      <div className="cp-card-actions">{p.actions}</div>
    </div>
  );
}

export function NoKeyCard({
  providerLabel,
  modelChip,
  hasOtherReady,
  onSwitchModel,
}: {
  providerLabel: string;
  modelChip?: ReactNode;
  hasOtherReady?: boolean;
  onSwitchModel?: () => void;
}): JSX.Element {
  return (
    <ComposerCard
      icon="key"
      actions={
        <>
          {modelChip}
          {!modelChip && onSwitchModel && (
            <Button variant="secondary" size="sm" onClick={onSwitchModel}>
              Switch model
            </Button>
          )}
          <Button variant="primary" size="sm" onClick={() => openSettings("providers")}>
            Add key
          </Button>
        </>
      }
    >
      {hasOtherReady ? (
        <>
          {providerLabel} needs an API key <span className="cp-card-muted">· switch to another model or add a key</span>
        </>
      ) : (
        <>
          Connect a provider to start <span className="cp-card-muted">· {providerLabel} needs an API key</span>
        </>
      )}
    </ComposerCard>
  );
}

export function FolderMissingCard({ path }: { path: string }): JSX.Element {
  return (
    <ComposerCard
      icon="warning"
      tone="warn"
      actions={
        <>
          <Button size="sm" onClick={() => void runCommand("workspace.locate", path)}>
            Locate…
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void runCommand("chat.detach")}>
            Detach to chat
          </Button>
        </>
      }
    >
      Folder not found <span className="cp-card-muted" title={path}>· {path}</span>
    </ComposerCard>
  );
}
