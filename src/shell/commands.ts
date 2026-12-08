// P09 registrations: commands (§4.6.2), command-context provider, pane opener and the keymap onEscape (§2.12).
import { engine, hasEngine } from "../core/engine";
import { closePage, openLibrary, openOverlay, openSettings, requestComposerFocus, setInspector, setPalette, setSidebar } from "../state/ui";
import { convStore, runStore, settingsStore, uiStore } from "../state/stores";
import { setActive, updateSettings } from "../state/actions";
import { classifyFocus, registerCommands, runCommand, setCommandContextProvider, type CommandContext, type CommandDef } from "../ui/registry/commands";
import { getPanes, openPane, setPaneOpener, getPane } from "../ui/registry/panes";
import { toast } from "../ui/registry/toastStore";
import { approvalShortcutAllowed } from "./model/attention";
import { decideEscape, DOUBLE_ESC_MS } from "./model/escape";
import { breakpointFor, paneAvailable, selectedPane } from "./model/inspector";
import { currentWindowWidth } from "./hooks";
import { adjacentConv } from "./model/sidebarOrder";
import {
  allowAll,
  approvalsOf,
  archiveConversations,
  copyConvMarkdown,
  decideApproval,
  deleteWithConfirm,
  detachFromFolder,
  editInstructions,
  exportConv,
  getConv,
  locateWorkspace,
  moveToProject,
  moveToWorkspace,
  newIncognitoChat,
  newInView,
  newPlainChat,
  openFolderFlow,
  printConv,
  switchView,
  togglePin,
} from "./services";
import { patchShell, shellStore } from "./store";
import { sidebarVisibleOrder } from "./sidebarOrderState";

/* ───────────────────────── focus helpers */

function activeEl(): Element | null {
  return typeof document !== "undefined" ? document.activeElement : null;
}

function focusIsBody(): boolean {
  const el = activeEl();
  return !el || (typeof document !== "undefined" && el === document.body);
}

/** true while a command chosen in the palette runs (the palette is an explicit choice, so focus rules don't apply) */
let fromPalette = false;

/** run a command picked in the command palette */
export async function runFromPalette(id: string, arg?: string): Promise<boolean> {
  fromPalette = true;
  try {
    return await runCommand(id, arg);
  } finally {
    fromPalette = false;
  }
}

function hasApprovalFor(convId: string | null): boolean {
  if (!convId) return false;
  const a = runStore.get().approvals;
  for (const k in a) if (a[k].convId === convId) return true;
  return false;
}

function runningNow(convId: string | null): boolean {
  if (!convId) return false;
  if (hasEngine()) return engine().isRunning(convId);
  const r = runStore.get().runs[convId];
  return !!r && (r.status === "running" || r.status === "waiting");
}

export function commandContext(): Omit<CommandContext, "source"> {
  const ui = uiStore.get();
  const id = ui.activeId;
  return { activeConvId: id, view: ui.view, focus: classifyFocus(activeEl()), running: runningNow(id), hasApproval: hasApprovalFor(id) };
}

/* ───────────────────────── find bar protocol (P10) */

/**
 * The chat find bar (P10) marks its root with `data-rc-find`. Closing it: a cancelable `rc-find-close` event is
 * dispatched on that element (P10 listens and calls preventDefault); otherwise its `[data-rc-find-close]` button is clicked.
 */
export function closeFindBar(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.querySelector<HTMLElement>("[data-rc-find]");
  if (!el) return false;
  const ev = new CustomEvent("rc-find-close", { cancelable: true, bubbles: false });
  el.dispatchEvent(ev);
  if (ev.defaultPrevented) return true;
  const btn = el.querySelector<HTMLElement>("[data-rc-find-close]");
  if (btn) {
    btn.click();
    return true;
  }
  return false;
}

/* ───────────────────────── Esc rule (steps 2–5) */

let disarmTimer: ReturnType<typeof setTimeout> | null = null;

function inspectorOverlayOpen(): boolean {
  if (typeof window === "undefined") return false;
  const ui = uiStore.get();
  return ui.page.kind === "app" && breakpointFor(currentWindowWidth()) !== "wide" && ui.inspector.open[ui.view];
}

function fullscreenOpen(): boolean {
  const ui = uiStore.get();
  if (ui.page.kind !== "app" || !ui.inspector.fullscreen || !ui.inspector.open[ui.view]) return false;
  const panes = getPanes(ui.view);
  const sel = selectedPane(panes, ui.inspector.tab[ui.view]);
  return !!(sel && getPane(sel)?.wide);
}

/** keymap `onEscape` (P99 passes it to installKeymap). Returns true when Esc was consumed. */
export function shellEscape(ctx: CommandContext): boolean {
  const ui = uiStore.get();
  const action = decideEscape({
    pageOpen: ui.page.kind !== "app",
    fullscreen: fullscreenOpen(),
    inspectorOverlayOpen: inspectorOverlayOpen(),
    findOpen: typeof document !== "undefined" && !!document.querySelector("[data-rc-find]"),
    focus: ctx.focus,
    focusIsBody: focusIsBody(),
    running: ctx.running,
    armedAt: shellStore.get().escArmedAt,
    now: Date.now(),
  });
  switch (action) {
    case "page-back":
      closePage();
      return true;
    case "exit-fullscreen":
      setInspector(ui.view, { fullscreen: false });
      return true;
    case "close-inspector-overlay":
      setInspector(ui.view, { open: false });
      return true;
    case "close-find":
      return closeFindBar();
    case "blur-composer": {
      const el = activeEl();
      if (el instanceof HTMLElement) el.blur();
      return true;
    }
    case "arm-stop":
      patchShell({ escArmedAt: Date.now() });
      if (disarmTimer) clearTimeout(disarmTimer);
      disarmTimer = setTimeout(() => patchShell({ escArmedAt: null }), DOUBLE_ESC_MS + 50);
      return true;
    case "stop":
      if (disarmTimer) clearTimeout(disarmTimer);
      patchShell({ escArmedAt: null });
      if (ctx.activeConvId && hasEngine()) engine().stop(ctx.activeConvId);
      return true;
    default:
      return false;
  }
}

/* ───────────────────────── pane opener */

export function openPaneInView(id: string): void {
  const ui = uiStore.get();
  const mode = ui.view;
  if (!paneAvailable(getPanes(mode), id)) return;
  if (ui.page.kind !== "app") closePage();
  setInspector(mode, { open: true, tab: id });
}

export function toggleInspector(): void {
  const ui = uiStore.get();
  if (ui.page.kind !== "app") closePage();
  setInspector(ui.view, { open: !ui.inspector.open[ui.view], fullscreen: false });
}

export function toggleSidebar(): void {
  if (typeof window !== "undefined" && breakpointFor(currentWindowWidth()) === "narrow") {
    patchShell((s) => ({ railOpen: !s.railOpen }));
    return;
  }
  setSidebar({ open: !uiStore.get().sidebar.open });
}

export function openAgents(): void {
  patchShell({ agentsOpen: true });
}

/** rename the focused sidebar row if focus is in the sidebar, else the active conversation in the title bar */
function startRename(convId: string): void {
  const row = activeEl()?.closest?.("[data-conv-id]");
  const id = row?.getAttribute("data-conv-id");
  if (id && convStore.get().byId[id]) {
    patchShell({ sidebarRename: id });
    return;
  }
  closePage();
  if (uiStore.get().activeId !== convId) void setActive(convId);
  patchShell({ renaming: true });
}

function toggleTheme(): void {
  const s = settingsStore.get();
  const dark = s.theme === "dark" || (s.theme === "system" && typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches);
  updateSettings({ theme: dark ? "light" : "dark" });
}

function cycleConversation(dir: 1 | -1): void {
  const next = adjacentConv(sidebarVisibleOrder(), uiStore.get().activeId, dir);
  if (next) {
    closePage();
    void setActive(next);
  }
}

/* ───────────────────────── command definitions */

const hasConv = (ctx: CommandContext) => !!ctx.activeConvId && !!convStore.get().byId[ctx.activeConvId];
const approvalKeyOk = (ctx: CommandContext) =>
  ctx.hasApproval && (fromPalette || ctx.source === "remote" || approvalShortcutAllowed({ hasApproval: ctx.hasApproval, focus: ctx.focus, focusIsBody: focusIsBody() }));

function firstApproval(convId: string | null) {
  return convId ? approvalsOf(convId)[0] : undefined;
}

export function shellCommands(): CommandDef[] {
  return [
    // General
    { id: "app.palette", title: "Command palette", section: "General", icon: "command", keys: "Ctrl+K", hidden: true, run: () => setPalette(!uiStore.get().palette.open, "") },
    { id: "app.newInView", title: "New chat or session", section: "General", icon: "plus", keys: "Ctrl+N", keywords: ["new", "create"], run: () => newInView() },
    { id: "app.newChat", title: "New chat", section: "General", icon: "message", keys: "Ctrl+Shift+N", run: () => newPlainChat() },
    { id: "app.newIncognito", title: "New incognito chat", section: "General", icon: "eye-off", keywords: ["private", "not saved"], run: () => newIncognitoChat() },
    {
      id: "app.openFolder",
      title: "Open folder…",
      section: "Workspace",
      icon: "folder-open",
      keys: "Ctrl+O",
      keywords: ["workspace", "project", "directory"],
      slash: { name: "folder", hint: "Open a folder in a new workspace session" },
      run: () => openFolderFlow(),
    },
    { id: "app.agents", title: "Agents", section: "General", icon: "bot", keys: "Ctrl+Shift+A", keywords: ["running", "runs", "approvals"], run: () => openAgents() },
    { id: "app.library", title: "Open Library", section: "Library", icon: "book", keywords: ["assistants", "prompts", "projects", "memory"], run: () => openLibrary() },
    { id: "app.settings", title: "Settings", section: "Settings", icon: "settings", keys: "Ctrl+,", slash: { name: "settings", hint: "Open Settings" }, run: () => openSettings() },
    { id: "app.shortcuts", title: "Keyboard shortcuts", section: "General", icon: "keyboard", keys: "Ctrl+/", keywords: ["keys", "cheat sheet"], run: () => openOverlay({ kind: "shortcuts" }) },
    { id: "app.help", title: "Show all commands", section: "General", icon: "slash", keywords: ["help"], slash: { name: "help", hint: "List every command" }, run: () => setPalette(true, "/") },
    { id: "app.searchMessages", title: "Search messages", section: "General", icon: "search", keys: "Ctrl+Shift+F", keywords: ["find", "full text"], run: () => setPalette(true, ">") },
    {
      id: "app.focusComposer",
      title: "Focus composer",
      section: "Composer",
      icon: "edit",
      keys: ["Ctrl+L", "/"],
      run: () => {
        closePage();
        requestComposerFocus();
      },
    },
    // View
    { id: "app.toggleSidebar", title: "Toggle sidebar", section: "View", icon: "panel-left", keys: "Ctrl+B", run: () => toggleSidebar() },
    { id: "app.toggleInspector", title: "Toggle inspector", section: "View", icon: "panel-right", keys: "Ctrl+Shift+B", run: () => toggleInspector() },
    { id: "app.toggleTheme", title: "Toggle theme", section: "View", icon: "moon", keywords: ["dark", "light", "appearance"], run: () => toggleTheme() },
    { id: "app.viewChat", title: "Switch to Chat", section: "View", icon: "message", keywords: ["mode", "view"], run: () => switchView("chat") },
    { id: "app.viewWorkspace", title: "Switch to Workspace", section: "View", icon: "workspace", keywords: ["mode", "view", "agent"], run: () => switchView("workspace") },
    { id: "app.prevConv", title: "Previous conversation", section: "View", icon: "chevron-left", keys: "Ctrl+Shift+[", run: () => cycleConversation(-1) },
    { id: "app.nextConv", title: "Next conversation", section: "View", icon: "chevron-right", keys: "Ctrl+Shift+]", run: () => cycleConversation(1) },
    { id: "app.artifacts", title: "Artifacts…", section: "View", icon: "artifact", keywords: ["documents", "code", "diagrams"], run: () => openPane("artifacts") },
    // Conversation
    { id: "chat.rename", title: "Rename chat", section: "Conversation", icon: "edit", keys: "F2", allowInInput: false, when: hasConv, run: (ctx) => startRename(ctx.activeConvId as string) },
    { id: "chat.editInstructions", title: "Edit instructions…", section: "Conversation", icon: "sliders", keywords: ["system prompt"], when: hasConv, run: () => editInstructions() },
    {
      id: "chat.tags",
      title: "Tags…",
      section: "Conversation",
      icon: "tag",
      when: hasConv,
      run: () => {
        closePage();
        patchShell({ tagsOpen: true });
      },
    },
    { id: "chat.pin", title: "Pin or unpin chat", section: "Conversation", icon: "pin", when: hasConv, run: (ctx) => togglePin(ctx.activeConvId as string) },
    {
      id: "chat.archive",
      title: "Archive chat",
      section: "Conversation",
      icon: "archive",
      when: hasConv,
      run: (ctx) => {
        const c = getConv(ctx.activeConvId);
        if (c) archiveConversations([c.id], !c.archived);
      },
    },
    { id: "chat.delete", title: "Delete chat", section: "Conversation", icon: "trash", when: hasConv, run: (ctx) => deleteWithConfirm([ctx.activeConvId as string]) },
    { id: "chat.export.markdown", title: "Export chat as Markdown", section: "Conversation", icon: "download", when: hasConv, run: (ctx) => exportConv(ctx.activeConvId as string, "markdown") },
    { id: "chat.export.json", title: "Export chat as JSON", section: "Conversation", icon: "download", when: hasConv, run: (ctx) => exportConv(ctx.activeConvId as string, "json") },
    { id: "chat.export.html", title: "Export chat as HTML", section: "Conversation", icon: "download", when: hasConv, run: (ctx) => exportConv(ctx.activeConvId as string, "html") },
    { id: "chat.copyMarkdown", title: "Copy chat as Markdown", section: "Conversation", icon: "copy", when: hasConv, run: (ctx) => copyConvMarkdown(ctx.activeConvId as string) },
    { id: "chat.print", title: "Print chat…", section: "Conversation", icon: "external", when: hasConv, run: (ctx) => printConv(ctx.activeConvId as string) },
    {
      id: "chat.moveToProject",
      title: "Move to project…",
      section: "Conversation",
      icon: "folder",
      when: (ctx) => hasConv(ctx) && getConv(ctx.activeConvId)?.mode === "chat",
      run: (ctx, arg) => {
        const id = ctx.activeConvId as string;
        if (arg !== undefined) moveToProject([id], arg || null);
        else patchShell({ moveToProject: [id] });
      },
    },
    { id: "chat.moveToWorkspace", title: "Move to workspace…", section: "Conversation", icon: "workspace", when: hasConv, run: (ctx, arg) => moveToWorkspace(ctx.activeConvId as string, arg || undefined) },
    {
      id: "chat.detach",
      title: "Detach from folder",
      section: "Conversation",
      icon: "message",
      when: (ctx) => hasConv(ctx) && getConv(ctx.activeConvId)?.mode === "workspace",
      run: (ctx) => detachFromFolder(ctx.activeConvId as string),
    },
    {
      id: "chat.stop",
      title: "Stop generating",
      section: "Conversation",
      icon: "stop",
      keys: "Ctrl+.",
      when: (ctx) => ctx.running,
      run: (ctx) => {
        if (ctx.activeConvId && hasEngine()) engine().stop(ctx.activeConvId);
      },
    },
    // Approvals (§2.5 focus rule)
    {
      id: "approval.allow",
      title: "Allow pending action",
      section: "Conversation",
      icon: "check",
      keys: "Ctrl+Enter",
      allowInInput: true,
      when: approvalKeyOk,
      run: (ctx) => {
        const a = firstApproval(ctx.activeConvId);
        if (a) decideApproval(a.callId, "once");
      },
    },
    {
      id: "approval.deny",
      title: "Deny pending action",
      section: "Conversation",
      icon: "x",
      keys: "Ctrl+Shift+Backspace",
      allowInInput: true,
      when: approvalKeyOk,
      run: (ctx) => {
        const a = firstApproval(ctx.activeConvId);
        if (a) decideApproval(a.callId, "deny");
      },
    },
    { id: "approval.allowAll", title: "Allow all pending actions", section: "Conversation", icon: "list-check", when: (ctx) => ctx.hasApproval, run: (ctx) => allowAll(ctx.activeConvId as string) },
    {
      id: "approval.review",
      title: "Review pending action",
      section: "Conversation",
      icon: "diff",
      when: (ctx) => ctx.hasApproval,
      run: (ctx) => {
        const a = firstApproval(ctx.activeConvId);
        if (a) openOverlay({ kind: "approval-review", callId: a.callId });
      },
    },
    // Workspace
    {
      id: "workspace.locate",
      title: "Locate missing folder…",
      section: "Workspace",
      icon: "folder-open",
      hidden: true,
      run: (ctx, arg) => {
        const path = arg || getConv(ctx.activeConvId)?.workspace;
        if (path) return locateWorkspace(path);
        toast.show({ text: "No folder to locate", tone: "warn" });
      },
    },
  ];
}

/** commands, the command-context provider and the pane opener (§4.7 registerShell) */
export function registerShellRegistrations(): () => void {
  setCommandContextProvider(commandContext);
  setPaneOpener(openPaneInView);
  return registerCommands(shellCommands());
}

/** used by unit tests and the palette: does the active conversation have a pending approval */
export function activeHasApproval(): boolean {
  return hasApprovalFor(uiStore.get().activeId);
}

export { focusIsBody };
