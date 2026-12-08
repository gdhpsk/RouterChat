// The conversation `⋯` menu (§2.2 item 8), shared by the title bar, sidebar rows (hover ⋯ and right-click) and the palette.
import type { MenuItem } from "../ui/Menu";
import { libraryStore } from "../state/stores";
import { effectiveKeys } from "../ui/registry/keymap";
import {
  archiveConversations,
  branchFromLast,
  copyConvMarkdown,
  deleteWithConfirm,
  detachFromFolder,
  editInstructions,
  exportConv,
  getConv,
  moveToProject,
  moveToWorkspace,
  printConv,
  togglePin,
} from "./services";
import { patchShell } from "./store";
import { setActive } from "../state/actions";
import { uiStore } from "../state/stores";

export interface ChatMenuHandlers {
  /** start an inline rename (title bar or sidebar row) */
  onRename: () => void;
  /** open the Tags… popover */
  onTags: () => void;
}

function kbd(id: string): string | undefined {
  return effectiveKeys(id)[0];
}

/** items for one conversation; read at open time (cheap) */
export function buildChatMenu(convId: string, h: ChatMenuHandlers): MenuItem[] {
  const c = getConv(convId);
  if (!c) return [];
  const ensureActive = () => {
    if (uiStore.get().activeId !== convId) void setActive(convId);
  };
  const projects = Object.values(libraryStore.get().projects)
    .filter((p) => !p.archived)
    .sort((a, b) => a.name.localeCompare(b.name));
  const items: MenuItem[] = [
    { id: "rename", label: "Rename", icon: "edit", kbd: kbd("chat.rename"), onSelect: h.onRename },
    {
      id: "instructions",
      label: "Edit instructions…",
      icon: "sliders",
      onSelect: () => {
        ensureActive();
        editInstructions();
      },
    },
    { id: "tags", label: "Tags…", icon: "tag", onSelect: h.onTags },
    { id: "pin", label: c.pinned ? "Unpin" : "Pin", icon: "pin", onSelect: () => togglePin(convId) },
    { id: "archive", label: c.archived ? "Unarchive" : "Archive", icon: "archive", onSelect: () => archiveConversations([convId], !c.archived) },
  ];
  if (c.mode === "chat") {
    const sub: MenuItem[] = projects.map((p) => ({
      id: `p:${p.id}`,
      type: "radio" as const,
      group: "project",
      label: `${p.emoji ? `${p.emoji} ` : ""}${p.name}`,
      checked: c.projectId === p.id,
      onSelect: () => moveToProject([convId], p.id),
    }));
    if (sub.length) sub.push({ id: "p-sep", type: "separator" });
    if (c.projectId) sub.push({ id: "p:none", label: "Remove from project", onSelect: () => moveToProject([convId], null) });
    sub.push({ id: "p:new", label: "New project…", icon: "plus", onSelect: () => patchShell({ projectEditor: { projectId: null } }) });
    items.push({ id: "project", type: "submenu", label: "Move to project", icon: "folder", items: sub });
    items.push({ id: "to-ws", label: "Move to workspace…", icon: "workspace", onSelect: () => void moveToWorkspace(convId) });
  } else {
    items.push({ id: "to-ws", label: "Move to another folder…", icon: "workspace", onSelect: () => void moveToWorkspace(convId) });
    items.push({ id: "detach", label: "Detach from folder", icon: "message", onSelect: () => void detachFromFolder(convId) });
  }
  items.push(
    { id: "branch", label: "Branch from last message", icon: "branch", disabled: !c.currentLeafId, onSelect: () => void branchFromLast(convId) },
    {
      id: "export",
      type: "submenu",
      label: "Export",
      icon: "download",
      disabled: c.messageCount === 0,
      items: [
        { id: "md", label: "Markdown", onSelect: () => void exportConv(convId, "markdown") },
        { id: "json", label: "JSON", onSelect: () => void exportConv(convId, "json") },
        { id: "html", label: "HTML", onSelect: () => void exportConv(convId, "html") },
        { id: "sep", type: "separator" },
        { id: "copy", label: "Copy as Markdown", icon: "copy", onSelect: () => void copyConvMarkdown(convId) },
        { id: "print", label: "Print…", onSelect: () => void printConv(convId) },
      ],
    },
    { id: "sep-del", type: "separator" },
    { id: "delete", label: "Delete", icon: "trash", danger: true, onSelect: () => void deleteWithConfirm([convId]) },
  );
  return items;
}
