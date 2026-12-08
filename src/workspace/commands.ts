// P13 commands (§4.6.2): pane shortcuts, terminal, preview, changes. Heavy modules (xterm) load on first use.
import type { CommandContext, CommandDef } from "../ui/registry/commands";
import { openPane } from "../ui/registry/panes";
import { toast } from "../ui/registry/toastStore";
import { convStore, uiStore } from "../state/stores";
import { confirm, setInspector } from "../state/ui";
import { errorText } from "../core/tauri";
import { undoAllChanges } from "./changesActions";
import { revealInExplorer } from "./fileActions";
import { isAbsolutePath, normRel, toRel } from "./paths";
import { ensureGit, requestCommitFocus, requestReviewTurn, revealInTree, setPreview } from "./store";

function rootOf(ctx: CommandContext): string | null {
  const c = ctx.activeConvId ? convStore.get().byId[ctx.activeConvId] : undefined;
  return c?.workspace ?? null;
}

const hasRoot = (ctx: CommandContext) => !!rootOf(ctx);
const inWorkspace = (ctx: CommandContext) => ctx.view === "workspace";

function paneShown(id: string): boolean {
  const s = uiStore.get();
  return s.page.kind === "app" && s.inspector.open[s.view] && s.inspector.tab[s.view] === id;
}

function shortTitle(command: string): string {
  const one = command.replace(/\s+/g, " ").trim();
  return one.length > 24 ? one.slice(0, 23) + "…" : one;
}

async function openTerminalTab(root: string, opts: { command?: string; title?: string } = {}): Promise<void> {
  openPane("terminal");
  try {
    const m = await import("./terminalSessions");
    await m.openTerminal(root, opts);
  } catch (e) {
    toast.show({ text: `Couldn't open a terminal: ${errorText(e)}`, tone: "danger" });
  }
}

export function workspaceCommands(): CommandDef[] {
  return [
    { id: "pane.files", title: "Show Files", section: "View", icon: "folder", keys: "Alt+1", keywords: ["files", "tree", "explorer"], when: inWorkspace, run: () => openPane("files") },
    { id: "pane.changes", title: "Show Changes", section: "View", icon: "diff", keys: "Alt+2", keywords: ["diff", "git", "review"], when: inWorkspace, run: () => openPane("changes") },
    { id: "pane.plan", title: "Show Plan", section: "View", icon: "plan", keys: "Alt+3", keywords: ["todo", "tasks"], when: inWorkspace, run: () => openPane("plan") },
    {
      id: "pane.terminal",
      title: "Toggle terminal",
      section: "View",
      icon: "terminal",
      keys: ["Ctrl+`", "Alt+4"],
      allowInInput: true,
      keywords: ["shell", "powershell", "console"],
      when: inWorkspace,
      run: () => {
        if (paneShown("terminal")) setInspector(uiStore.get().view, { open: false });
        else openPane("terminal");
      },
    },
    {
      id: "terminal.new",
      title: "New terminal",
      section: "Workspace",
      icon: "terminal",
      keywords: ["shell", "powershell"],
      when: hasRoot,
      run: (ctx) => {
        const root = rootOf(ctx);
        if (root) return openTerminalTab(root);
      },
    },
    {
      id: "terminal.run",
      title: "Run in terminal",
      section: "Workspace",
      icon: "terminal",
      hidden: true,
      when: hasRoot,
      run: async (ctx, arg) => {
        const root = rootOf(ctx);
        const command = (arg ?? "").trim();
        if (!root || !command) return;
        const conv = ctx.activeConvId ? convStore.get().byId[ctx.activeConvId] : undefined;
        if (conv?.agentMode !== "full") {
          const ok = await confirm({ title: "Run this in a new terminal?", message: command.length > 2000 ? command.slice(0, 2000) + "…" : command, confirmLabel: "Run" });
          if (!ok) return;
        }
        await openTerminalTab(root, { command, title: shortTitle(command.split("\n")[0]) });
      },
    },
    {
      id: "files.preview",
      title: "Preview file",
      section: "Workspace",
      icon: "eye",
      hidden: true,
      when: hasRoot,
      run: (ctx, arg) => {
        const root = rootOf(ctx);
        const path = (arg ?? "").trim();
        if (!root || !path) return;
        const rel = isAbsolutePath(path) ? toRel(root, path) : normRel(path);
        setPreview(root, rel ?? path);
        openPane("files");
        if (rel && rel !== ".") void revealInTree(root, rel);
      },
    },
    {
      id: "files.reveal",
      title: "Reveal folder in Explorer",
      section: "Workspace",
      icon: "folder-open",
      keywords: ["explorer", "open folder"],
      when: hasRoot,
      run: (ctx) => {
        const root = rootOf(ctx);
        if (root) return revealInExplorer(root, ".");
      },
    },
    {
      id: "changes.undoAll",
      title: "Undo all changes in this session",
      section: "Workspace",
      icon: "undo",
      keywords: ["revert", "rollback"],
      when: hasRoot,
      run: async (ctx) => {
        if (!ctx.activeConvId) return;
        openPane("changes");
        await undoAllChanges(ctx.activeConvId, rootOf(ctx));
      },
    },
    {
      id: "changes.commit",
      title: "Commit staged changes…",
      section: "Workspace",
      icon: "git-commit",
      keywords: ["git", "commit"],
      when: hasRoot,
      run: (ctx) => {
        const root = rootOf(ctx);
        if (!root) return;
        ensureGit(root, 0);
        openPane("changes");
        requestCommitFocus();
      },
    },
    {
      id: "changes.reviewTurn",
      title: "Review turn changes",
      section: "Workspace",
      icon: "diff",
      hidden: true,
      when: hasRoot,
      run: (ctx, arg) => {
        if (!arg) return;
        openPane("changes");
        requestReviewTurn(ctx.activeConvId, arg);
      },
    },
  ];
}
