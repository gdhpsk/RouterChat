// Compaction summary row and inserted system messages.
import { memo, useState } from "react";
import type { ChatMessage } from "../../core/types";
import { Icon } from "../../ui";
import { ChatMarkdown } from "../markdown/Markdown";

export const SummaryRow = memo(function SummaryRow({ msg }: { msg: ChatMessage }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ch-summary" data-msg-id={msg.id}>
      <button type="button" className="ch-summary-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon name="history" size={14} />
        <span>Earlier messages were compacted into a summary</span>
        <Icon name="chevron-right" size={12} className="ch-chev" />
      </button>
      {open && (
        <div className="ch-summary-body" data-find-field="content">
          <ChatMarkdown text={msg.content} msgId={msg.id} convId={msg.convId} />
        </div>
      )}
    </div>
  );
});

export const SystemRow = memo(function SystemRow({ msg }: { msg: ChatMessage }) {
  return (
    <div className="ch-msg ch-msg--system" data-msg-id={msg.id}>
      <div className="ch-system-label">System</div>
      <div className="ch-system-body" data-find-field="content">
        {msg.content}
      </div>
    </div>
  );
});
