// User message (§2.4): right-aligned bubble, attachments above, "from Pixel 8" when sent remotely,
// hover actions Copy · Edit · ⋯ (Branch, Rewind to here ▸, Delete) and the inline editor.
import { memo, useState } from "react";
import type { ChatMessage, ConvMode } from "../../core/types";
import { useRun, useSettings } from "../../state/hooks";
import { IconButton, Menu, type MenuItem } from "../../ui";
import { Attachments, VersionPager } from "./parts";
import { UserVideoAttachment } from "./MediaBlocks";
import { branch, copyMessage, deleteWithUndo, editMessage, rewind } from "./actions";
import { InlineEditor } from "./InlineEditor";

export function rewindItems(convId: string, msgId: string, mode: ConvMode): MenuItem {
  return {
    id: "rewind",
    type: "submenu",
    label: "Rewind to here",
    icon: "rewind",
    items:
      mode === "workspace"
        ? [
            { id: "rw-code", label: "Restore code", onSelect: () => void rewind(convId, msgId, "code") },
            { id: "rw-chat", label: "Restore conversation", onSelect: () => void rewind(convId, msgId, "chat") },
            { id: "rw-both", label: "Both", onSelect: () => void rewind(convId, msgId, "both") },
          ]
        : [{ id: "rw-chat", label: "Restore conversation", onSelect: () => void rewind(convId, msgId, "chat") }],
  };
}

export const UserMessage = memo(function UserMessage({ msg, mode, enter }: { msg: ChatMessage; mode: ConvMode; enter: boolean }) {
  const [editing, setEditing] = useState(false);
  const [animate] = useState(enter);
  const developer = useSettings((s) => s.developerMode);
  const running = !!useRun(msg.convId);
  const convId = msg.convId;

  const menu: MenuItem[] = [
    { id: "branch", label: "Branch to new chat", icon: "branch", onSelect: () => branch(convId, msg.id) },
    rewindItems(convId, msg.id, mode),
    { id: "sep", type: "separator" },
    { id: "delete", label: "Delete", icon: "trash", danger: true, disabled: running, onSelect: () => deleteWithUndo(convId, msg.id) },
  ];

  const allAttachments = msg.attachments ?? [];
  const videoAttachments = allAttachments.filter((a) => a.kind === "video");
  const otherAttachments = allAttachments.filter((a) => a.kind !== "video");

  return (
    <div className={`ch-msg ch-msg--user${animate ? " ch-enter" : ""}`} data-msg-id={msg.id}>
      {otherAttachments.length > 0 ? <Attachments items={otherAttachments} /> : null}
      {videoAttachments.length > 0 ? (
        <div className="ch-user-videos">
          {videoAttachments.map((a) => (
            <UserVideoAttachment key={a.id} attachment={a} />
          ))}
        </div>
      ) : null}
      {msg.via && <div className="ch-via">from {msg.via.deviceName}</div>}
      {editing ? (
        <div className="ch-user-editor">
          <InlineEditor
            initial={msg.content}
            primaryLabel="Save & resend"
            onPrimary={(t) => {
              setEditing(false);
              void editMessage(convId, msg.id, t, true);
            }}
            onSecondary={
              developer
                ? (t) => {
                    setEditing(false);
                    void editMessage(convId, msg.id, t, false);
                  }
                : undefined
            }
            onCancel={() => setEditing(false)}
          />
        </div>
      ) : (
        msg.content && (
          <div className="ch-bubble" data-find-field="content">
            {msg.content}
          </div>
        )
      )}
      {!editing && (
        <div className="ch-user-actions">
          <VersionPager convId={convId} msgId={msg.id} />
          <IconButton icon="copy" size="xs" label="Copy" onClick={() => copyMessage(msg)} />
          <IconButton icon="edit" size="xs" label="Edit" disabled={running} onClick={() => setEditing(true)} />
          <Menu items={menu} placement="bottom-end" trigger={<IconButton icon="more-horizontal" size="xs" label="More actions" />} />
        </div>
      )}
    </div>
  );
});
