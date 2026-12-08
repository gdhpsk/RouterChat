// P13 public entry: registerWorkspacePanes() (§4.7). Everything heavy (panes, xterm, preview, settings sheet) is lazy.
import { registerPane } from "../ui/registry/panes";
import { registerSlot } from "../ui/registry/slots";
import { registerCommands } from "../ui/registry/commands";
import { convStore, msgStore } from "../state/stores";
import { changesBadge, planBadge, subscribeMany, terminalBadge } from "./badges";
import { workspaceCommands } from "./commands";
import { onEngineEvent } from "./engineEvents";
import { ChangesPaneLazy, FilePreviewSlot, FilesPaneLazy, PlanPaneLazy, TerminalPaneLazy, WorkspaceSettingsSlot } from "./lazy";
import { refreshRoot, scheduleProcPoll, termStore } from "./store";

/** Panes files/changes/plan/terminal (with badges), commands, the file-preview and workspace-settings slots, and the
 *  engine listener that keeps tree/git caches and agent process states fresh. Returns an unregister function. */
export function registerWorkspacePanes(): () => void {
  const offs: (() => void)[] = [];
  offs.push(
    registerPane({ id: "files", title: "Files", icon: "folder", modes: ["workspace"], order: 10, component: FilesPaneLazy }),
    registerPane({
      id: "changes",
      title: "Changes",
      icon: "diff",
      modes: ["workspace"],
      order: 20,
      component: ChangesPaneLazy,
      badge: changesBadge,
      subscribe: msgStore.subscribe,
    }),
    registerPane({ id: "plan", title: "Plan", icon: "plan", modes: ["workspace"], order: 30, component: PlanPaneLazy, badge: planBadge, subscribe: convStore.subscribe }),
    registerPane({
      id: "terminal",
      title: "Terminal",
      icon: "terminal",
      modes: ["workspace"],
      order: 40,
      component: TerminalPaneLazy,
      badge: terminalBadge,
      subscribe: subscribeMany(termStore.subscribe, msgStore.subscribe, convStore.subscribe),
    }),
    registerSlot("file-preview", FilePreviewSlot),
    registerSlot("workspace-settings", WorkspaceSettingsSlot),
    registerCommands(workspaceCommands()),
    onEngineEvent((e) => {
      if (e.type === "files:changed") refreshRoot(e.root);
      else if ((e.type === "tool:start" || e.type === "tool:end") && (e.toolName === "run_command" || e.toolName === "kill_command")) scheduleProcPoll();
    }),
  );
  return () => {
    for (const off of offs.reverse()) off();
  };
}
