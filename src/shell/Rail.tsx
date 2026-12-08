// Icon rail (§2.1, window < 1024 px): New, Search, Mode, Agents, Library, Settings.
import { useNeedsYouCounts, useUi } from "../state/hooks";
import { openLibrary, openSettings, setPalette } from "../state/ui";
import { IconButton } from "../ui";
import { effectiveKeys } from "../ui/registry/keymap";
import { openAgents, toggleSidebar } from "./commands";
import { newInView, switchView } from "./services";

const kbd = (id: string) => effectiveKeys(id)[0];

export function Rail() {
  const view = useUi((s) => s.view);
  const counts = useNeedsYouCounts();
  const other = view === "chat" ? "workspace" : "chat";
  const otherNeeds = counts[other];
  return (
    <nav className="sh-rail" aria-label="Navigation">
      <IconButton icon="panel-left" label="Show sidebar" kbd={kbd("app.toggleSidebar")} tooltipSide="right" onClick={toggleSidebar} />
      <IconButton icon="plus" label={view === "chat" ? "New chat" : "New session"} kbd={kbd("app.newInView")} tooltipSide="right" onClick={() => newInView()} />
      <IconButton icon="search" label="Search" kbd={kbd("app.palette")} tooltipSide="right" onClick={() => setPalette(true, "")} />
      <IconButton
        icon={view === "chat" ? "message" : "workspace"}
        label={`${view === "chat" ? "Chat" : "Workspace"} view · switch to ${other === "chat" ? "Chat" : "Workspace"}`}
        tooltipSide="right"
        badge={otherNeeds ? otherNeeds : undefined}
        onClick={() => switchView(other)}
      />
      <IconButton icon="bot" label="Agents" kbd={kbd("app.agents")} tooltipSide="right" badge={counts.chat + counts.workspace ? "warn" : undefined} onClick={openAgents} />
      <div className="sh-rail-spacer" />
      <IconButton icon="book" label="Library" tooltipSide="right" onClick={() => openLibrary()} />
      <IconButton icon="settings" label="Settings" kbd={kbd("app.settings")} tooltipSide="right" onClick={() => openSettings()} />
    </nav>
  );
}
