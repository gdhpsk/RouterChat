// Inline message editor (§2.4): same width, autosized; Ctrl+Enter = primary action, Esc = cancel.
import { useEffect, useRef, useState } from "react";
import { Button, TextArea } from "../../ui";

export function InlineEditor(p: {
  initial: string;
  /** primary action label ("Save & resend" for user messages, "Save" for assistant text) */
  primaryLabel: string;
  onPrimary: (text: string) => void;
  /** Developer mode: "Save without resending" */
  onSecondary?: (text: string) => void;
  secondaryLabel?: string;
  onCancel: () => void;
}): JSX.Element {
  const [text, setText] = useState(p.initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }, []);
  const changed = text !== p.initial;
  return (
    <div className="ch-editor">
      <TextArea
        ref={ref}
        autoGrow
        maxHeight="60vh"
        value={text}
        aria-label="Edit message"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            p.onCancel();
          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            e.stopPropagation();
            if (text.trim()) p.onPrimary(text);
          }
        }}
      />
      <div className="ch-editor-actions">
        <Button size="sm" variant="ghost" onClick={p.onCancel}>
          Cancel
        </Button>
        {p.onSecondary && (
          <Button size="sm" variant="secondary" disabled={!text.trim() || !changed} onClick={() => p.onSecondary?.(text)}>
            {p.secondaryLabel ?? "Save without resending"}
          </Button>
        )}
        <Button size="sm" variant="primary" kbd="Ctrl+Enter" disabled={!text.trim()} onClick={() => p.onPrimary(text)}>
          {p.primaryLabel}
        </Button>
      </div>
    </div>
  );
}
