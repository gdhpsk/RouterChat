// Tune ▸ Instructions: every inherited system-prompt source in send order (read-only, collapsible, Edit link resolved
// from its editTarget) followed by the conversation's own instructions box.
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { ContextPart } from "../core/engine";
import { fmtTokens } from "../core/format";
import { updateConversation } from "../state/actions";
import { useStore } from "../state/createStore";
import { convStore } from "../state/stores";
import { Button, Disclosure, Skeleton, Slot, TextArea } from "../ui";
import { openAssistant, openFileExternally, openMemory, openSettingsAt } from "./actions";
import { editActionFor, inheritedParts, SOURCE_LABEL, type EditAction } from "./model";
import { useContextBreakdown } from "./useContextBreakdown";

export interface InstructionsHandle {
  focus(): void;
}

type OpenSlot = { kind: "workspace"; path: string } | { kind: "project"; projectId: string } | null;

function InheritedItem(p: { part: ContextPart; onEdit: (a: EditAction) => void }): JSX.Element {
  const action = editActionFor(p.part.editTarget);
  const label = p.part.label || SOURCE_LABEL[p.part.source];
  return (
    <Disclosure
      title={
        <span className="tn-inh-title">
          <span className="tn-inh-label">{label}</span>
          <span className="tn-inh-tokens">{fmtTokens(p.part.tokens)} tok</span>
        </span>
      }
      right={
        action ? (
          <Button size="sm" variant="ghost" onClick={() => p.onEdit(action)}>
            {action.label}
          </Button>
        ) : (
          <span className="tn-muted tn-inh-builtin">Built in</span>
        )
      }
    >
      <pre className="tn-inh-preview">
        {p.part.preview}
        {p.part.preview.length >= 400 ? "…" : ""}
      </pre>
    </Disclosure>
  );
}

export const InstructionsSection = forwardRef<InstructionsHandle, { convId: string; active: boolean }>(function InstructionsSection(p, ref) {
  const stored = useStore(convStore, (s) => s.byId[p.convId]?.systemPrompt ?? "");
  const [draft, setDraft] = useState(stored);
  const focused = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<{ convId: string; text: string } | null>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const [slot, setSlot] = useState<OpenSlot>(null);
  const ctx = useContextBreakdown(p.convId, p.active);

  useImperativeHandle(ref, () => ({
    focus: () => {
      const el = boxRef.current;
      if (!el) return;
      el.scrollIntoView({ block: "nearest" });
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    },
  }));

  const flush = () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const w = pending.current;
    pending.current = null;
    if (w) updateConversation(w.convId, (c) => (c.systemPrompt === w.text ? c : { ...c, systemPrompt: w.text }));
  };

  // external changes (assistant switch, another surface) while not typing
  useEffect(() => {
    if (!focused.current && !pending.current) setDraft(stored);
  }, [stored]);

  // conversation switch: write what was typed for the old one, then show the new one
  useEffect(() => {
    setDraft(convStore.get().byId[p.convId]?.systemPrompt ?? "");
    return () => flush();
  }, [p.convId]);

  const onChange = (text: string) => {
    setDraft(text);
    pending.current = { convId: p.convId, text };
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, 400);
  };

  const onEdit = (a: EditAction) => {
    switch (a.kind) {
      case "settings":
        openSettingsAt(a.section, a.anchor);
        break;
      case "workspace":
        setSlot({ kind: "workspace", path: a.path });
        break;
      case "project":
        setSlot({ kind: "project", projectId: a.projectId });
        break;
      case "library":
        if (a.tab === "assistants") openAssistant(a.itemId);
        else openMemory();
        break;
      case "file":
        void openFileExternally(a.path);
        break;
      case "conversation":
        boxRef.current?.focus();
        break;
    }
  };

  const inherited = ctx.data ? inheritedParts(ctx.data.parts) : [];
  return (
    <div className="tn-instructions">
      {ctx.data ? (
        inherited.length > 0 && (
          <div className="tn-inherited">
            <div className="tn-sub">Inherited, in send order</div>
            {inherited.map((part, i) => (
              <InheritedItem key={`${i}:${part.source}:${part.label}`} part={part} onEdit={onEdit} />
            ))}
          </div>
        )
      ) : ctx.loading ? (
        <Skeleton rows={2} />
      ) : ctx.error ? (
        <div className="tn-row-warn">Couldn't list inherited instructions: {ctx.error}</div>
      ) : null}
      <TextArea
        ref={boxRef}
        className="tn-instr-box"
        autoGrow
        rows={3}
        maxHeight="40vh"
        value={draft}
        placeholder="Instructions for this chat, e.g. “Answer briefly. Use British English.”"
        aria-label="Instructions for this chat"
        onFocus={() => {
          focused.current = true;
        }}
        onBlur={() => {
          focused.current = false;
          flush();
        }}
        onChange={(e) => onChange(e.target.value)}
      />
      {slot?.kind === "workspace" && <Slot id="workspace-settings" props={{ path: slot.path, onClose: () => setSlot(null) }} />}
      {slot?.kind === "project" && <Slot id="project-editor" props={{ projectId: slot.projectId, onClose: () => setSlot(null) }} />}
    </div>
  );
});
