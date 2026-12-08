// Shared pane chrome: no-folder and folder-missing states, section headers.
import type { ReactNode } from "react";
import { Button, EmptyState } from "../ui";
import { runCommand } from "../ui/registry/commands";
import { folderName } from "../core/format";

export function NoFolder({ what }: { what: string }): JSX.Element {
  return (
    <EmptyState
      icon="folder"
      title="No folder"
      description={`${what} works in Workspace sessions. Open a folder to let an agent work in it.`}
      actions={
        <Button variant="primary" icon="folder-open" onClick={() => void runCommand("app.openFolder")}>
          Open folder…
        </Button>
      }
    />
  );
}

/** §1.2 "Folder missing": Locate… · Detach to chat · Remove from list (the actions are P09 commands). */
export function FolderMissing({ root, convId }: { root: string; convId: string | null }): JSX.Element {
  return (
    <EmptyState
      icon="warning"
      title="Folder not found"
      description={
        <>
          <span className="ws-mono ws-break">{root}</span>
          <br />
          It may have been moved, renamed or be on a drive that isn't available ({folderName(root)}).
        </>
      }
      actions={
        <>
          <Button variant="primary" onClick={() => void runCommand("workspace.locate", root)}>
            Locate…
          </Button>
          {convId && <Button onClick={() => void runCommand("chat.detach", undefined, { activeConvId: convId })}>Detach to chat</Button>}
        </>
      }
    />
  );
}

export function SectionHeader({ title, meta, actions, id }: { title: string; meta?: ReactNode; actions?: ReactNode; id?: string }): JSX.Element {
  return (
    <div className="ws-section-head" id={id}>
      <span className="ws-section-title">{title}</span>
      {meta && <span className="ws-section-meta">{meta}</span>}
      <span className="ws-grow" />
      {actions}
    </div>
  );
}

/** "+12 −3" with tokens for colour (never colour-only: the signs carry meaning) */
export function Stat({ added, removed }: { added: number; removed: number }): JSX.Element | null {
  if (!added && !removed) return null;
  return (
    <span className="ws-stat">
      {added > 0 && <span className="ws-add">+{added.toLocaleString()}</span>}
      {removed > 0 && <span className="ws-del">−{removed.toLocaleString()}</span>}
    </span>
  );
}
