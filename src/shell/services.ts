// Shell flows with side effects: new-conversation flows (§1.2), folder/git state, chat menu actions, approvals,
// exports. Everything mutates state through P01 actions; nothing here calls store.set on P01 stores.
import type { ConvMode, Conversation, Decision } from "../core/types";
import { copyText, downloadBlob, folderName, localDay, safeFilename, uid } from "../core/format";
import { errorText, isTauri } from "../core/tauri";
import { gitStatus, installUpdate, pathsExist, writeTemp } from "../core/rust";
import { engine, hasEngine } from "../core/engine";
import {
  appendMessage,
  branchToNew,
  deleteConversations,
  ensureMessages,
  exportConversation,
  flushPersistence,
  kvGet,
  kvSet,
  newConversation,
  queryUsage,
  runBeforeQuitHooks,
  setActive,
  setArchived,
  touchWorkspace,
  updateConversation,
  updateSettings,
} from "../state/actions";
import { closePage, confirm, setView } from "../state/ui";
import { convStore, runStore, settingsStore, uiStore } from "../state/stores";
import { getCommand, runCommand } from "../ui/registry/commands";
import { openPane } from "../ui/registry/panes";
import { toast } from "../ui/registry/toastStore";
import { allowAllNeedsConfirm } from "./model/attention";
import { wsKey } from "./model/common";
import { resolveNewTarget } from "./model/newTarget";
import { bumpOrder, patchShell, shellStore, type ShellState } from "./store";

/* ───────────────────────── small readers */

export function getConv(id: string | null | undefined): Conversation | undefined {
  return id ? convStore.get().byId[id] : undefined;
}

export function activeConv(): Conversation | undefined {
  return getConv(uiStore.get().activeId);
}

export function isRunning(convId: string): boolean {
  if (hasEngine()) return engine().isRunning(convId);
  const r = runStore.get().runs[convId];
  return !!r && (r.status === "running" || r.status === "waiting");
}

function reportError(prefix: string, e: unknown): void {
  console.error(`[shell] ${prefix}`, e);
  toast.show({ text: `${prefix}: ${errorText(e)}`, tone: "danger" });
}

/* ───────────────────────── folders */

/** every known workspace folder: settings.workspaces plus folders of existing conversations */
export function allWorkspacePaths(): string[] {
  const seen = new Map<string, string>();
  for (const w of settingsStore.get().workspaces) seen.set(wsKey(w.path), w.path);
  const convs = convStore.get().byId;
  for (const id in convs) {
    const p = convs[id].workspace;
    if (p && !seen.has(wsKey(p))) seen.set(wsKey(p), p);
  }
  return [...seen.values()];
}

/** wsKeys of folders known to be missing */
export function missingSet(): Set<string> {
  const out = new Set<string>();
  const f = shellStore.get().folders;
  for (const k in f) if (f[k] === false) out.add(k);
  return out;
}

export function isFolderMissing(path: string | undefined): boolean {
  return !!path && shellStore.get().folders[wsKey(path)] === false;
}

export function markFolder(path: string, exists: boolean): void {
  const k = wsKey(path);
  patchShell((s) => (s.folders[k] === exists ? {} : { folders: { ...s.folders, [k]: exists } }));
}

let lastFullCheck = 0;

/** `paths_exist` for the given folders (default: all known), on load, on window focus and when a conversation opens */
export async function checkFolders(paths?: string[]): Promise<void> {
  if (!isTauri()) return;
  const full = !paths;
  if (full) {
    const t = Date.now();
    if (t - lastFullCheck < 1500) return;
    lastFullCheck = t;
  }
  const list = [...new Map((paths ?? allWorkspacePaths()).filter(Boolean).map((p) => [wsKey(p), p])).values()];
  if (!list.length) return;
  try {
    const results: boolean[] = [];
    for (let i = 0; i < list.length; i += 64) results.push(...(await pathsExist(list.slice(i, i + 64))));
    patchShell((s) => {
      const folders = { ...s.folders };
      let changed = false;
      list.forEach((p, i) => {
        const k = wsKey(p);
        const v = results[i] ?? false;
        if (folders[k] !== v) {
          folders[k] = v;
          changed = true;
        }
      });
      return changed ? { folders } : {};
    });
  } catch (e) {
    console.warn("[shell] paths_exist failed", e);
  }
}

const gitAt = new Map<string, number>();
const gitInflight = new Map<string, Promise<void>>();

/** git branch + dirty count for a folder (refreshed on window focus and after files:changed) */
export function refreshGit(path: string, force = false): Promise<void> {
  if (!isTauri() || !path) return Promise.resolve();
  const k = wsKey(path);
  const running = gitInflight.get(k);
  if (running) return running;
  const t = Date.now();
  if (!force && t - (gitAt.get(k) ?? 0) < 3000) return Promise.resolve();
  gitAt.set(k, t);
  const p = gitStatus(path)
    .then((st) => {
      const v = st.gitAvailable && st.isRepo ? { branch: st.branch, dirty: st.files.length, isRepo: true } : null;
      patchShell((s) => {
        const prev = s.git[k];
        if (prev === v || (prev && v && prev.branch === v.branch && prev.dirty === v.dirty)) return k in s.git ? {} : { git: { ...s.git, [k]: v } };
        return { git: { ...s.git, [k]: v } };
      });
    })
    .catch(() => {
      patchShell((s) => (k in s.git && s.git[k] === null ? {} : { git: { ...s.git, [k]: null } }));
    })
    .finally(() => {
      gitInflight.delete(k);
    });
  gitInflight.set(k, p);
  return p;
}

/** refresh git for every visible workspace group (sequentially, bounded) */
export async function refreshAllGit(limit = 12): Promise<void> {
  const paths = allWorkspacePaths().filter((p) => !isFolderMissing(p)).slice(0, limit);
  for (const p of paths) await refreshGit(p);
}

/** folder picker (Tauri dialog); a prompt fallback in a plain browser (dev) */
export async function pickFolder(title?: string, defaultPath?: string): Promise<string | null> {
  if (!isTauri()) {
    const p = typeof window !== "undefined" ? window.prompt(title ?? "Folder path") : null;
    return p && p.trim() ? p.trim() : null;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const r = await open({ directory: true, multiple: false, title, defaultPath });
  return typeof r === "string" ? r : null;
}

export async function revealFolder(path: string): Promise<void> {
  try {
    if (!isTauri()) return;
    const { openPath } = await import("@tauri-apps/plugin-opener");
    await openPath(path);
  } catch (e) {
    reportError("Couldn't open the folder", e);
  }
}

/* ───────────────────────── new conversations (§1.2) */

function afterCreate(): void {
  closePage();
  bumpOrder(true);
}

/** Ctrl+N: new item in the current view (reuses an empty active conversation of the same kind) */
export function newInView(): void {
  const ui = uiStore.get();
  const target = resolveNewTarget(ui.view, activeConv(), settingsStore.get().workspaces, missingSet());
  if (target.kind === "open-folder") {
    void openFolderFlow();
    return;
  }
  if (target.kind === "chat") newConversation({ mode: "chat" }, { activate: true, reuseEmpty: true });
  else newConversation({ mode: "workspace", workspace: target.path }, { activate: true, reuseEmpty: true });
  afterCreate();
}

/** Ctrl+Shift+N: always a plain chat (reusing an empty plain chat) */
export function newPlainChat(): void {
  newConversation({ mode: "chat" }, { activate: true, reuseEmpty: true });
  afterCreate();
}

export function newIncognitoChat(): void {
  newConversation({ mode: "chat", incognito: true }, { activate: true });
  afterCreate();
}

export function newInProject(projectId: string): void {
  newConversation({ mode: "chat", projectId }, { activate: true, reuseEmpty: true });
  afterCreate();
}

export function newWithAssistant(assistantId: string): void {
  if (getCommand("chat.newWithAssistant")) {
    void runCommand("chat.newWithAssistant", assistantId).then(() => afterCreate());
    return;
  }
  newConversation({ mode: "chat", assistantId }, { activate: true, reuseEmpty: true });
  afterCreate();
}

export function newInWorkspace(path: string): void {
  if (isFolderMissing(path)) {
    toast.show({ text: `Folder not found: ${path}`, tone: "warn" });
    return;
  }
  newConversation({ mode: "workspace", workspace: path }, { activate: true, reuseEmpty: true });
  afterCreate();
}

/** Ctrl+O: pick a folder and start a session in it (never reuses) */
export async function openFolderFlow(): Promise<void> {
  let path: string | null;
  try {
    path = await pickFolder("Open folder");
  } catch (e) {
    reportError("Couldn't open the folder dialog", e);
    return;
  }
  if (!path) return;
  touchWorkspace(path);
  markFolder(path, true);
  newConversation({ mode: "workspace", workspace: path }, { activate: true });
  afterCreate();
  void refreshGit(path, true);
}

export function switchView(view: ConvMode): void {
  closePage();
  setView(view);
  bumpOrder(true);
}

/* ───────────────────────── workspace maintenance */

/** Locate…: point every conversation of the folder and its WorkspaceInfo at a new path */
export async function locateWorkspace(oldPath: string): Promise<void> {
  const parent = oldPath.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
  let next: string | null;
  try {
    next = await pickFolder(`Locate "${folderName(oldPath)}"`, parent || undefined);
  } catch (e) {
    reportError("Couldn't open the folder dialog", e);
    return;
  }
  if (!next) return;
  rewriteWorkspace(oldPath, next);
}

export function rewriteWorkspace(oldPath: string, newPath: string): void {
  const k = wsKey(oldPath);
  const nk = wsKey(newPath);
  const convs = convStore.get().byId;
  let moved = 0;
  for (const id in convs) {
    const c = convs[id];
    if (c.workspace && wsKey(c.workspace) === k) {
      updateConversation(id, (x) => ({ ...x, workspace: newPath }), { touch: false });
      moved++;
    }
  }
  updateSettings((s) => {
    const old = s.workspaces.find((w) => wsKey(w.path) === k);
    const existing = nk !== k ? s.workspaces.find((w) => wsKey(w.path) === nk) : undefined;
    const others = s.workspaces.filter((w) => wsKey(w.path) !== k && wsKey(w.path) !== nk);
    const customName = old && old.name && old.name !== folderName(oldPath) ? old.name : undefined;
    const merged = {
      ...(existing ?? {}),
      ...(old ?? {}),
      path: newPath,
      name: customName ?? existing?.name ?? folderName(newPath),
      lastUsedAt: Math.max(old?.lastUsedAt ?? 0, existing?.lastUsedAt ?? 0, Date.now()),
    };
    return { ...s, workspaces: [...others, merged] };
  });
  patchShell((s) => {
    const folders = { ...s.folders, [nk]: true };
    if (nk !== k) delete folders[k];
    return { folders };
  });
  void refreshGit(newPath, true);
  bumpOrder(true);
  toast.show({ text: `Now using ${newPath}${moved ? ` for ${moved === 1 ? "1 session" : `${moved} sessions`}` : ""}`, tone: "ok" });
}

/** Remove from list: archives the folder's sessions (files on disk are untouched) and forgets the folder */
export async function removeWorkspace(path: string): Promise<void> {
  const k = wsKey(path);
  const convs = Object.values(convStore.get().byId).filter((c) => !c.archived && c.workspace && wsKey(c.workspace) === k);
  const ok = await confirm({
    title: `Remove "${folderName(path)}" from the list?`,
    message: convs.length
      ? `Its ${convs.length === 1 ? "session is" : `${convs.length} sessions are`} archived. Files on disk are not touched.`
      : "Files on disk are not touched.",
    confirmLabel: "Remove",
  });
  if (!ok) return;
  for (const c of convs) if (isRunning(c.id) && hasEngine()) engine().stop(c.id);
  if (convs.length) setArchived(convs.map((c) => c.id), true);
  updateSettings((s) => ({ ...s, workspaces: s.workspaces.filter((w) => wsKey(w.path) !== k) }));
  bumpOrder(true);
}

/* ───────────────────────── conversation actions (chat ⋯ menu) */

function appendNotice(convId: string, text: string): void {
  const c = getConv(convId);
  if (!c || c.messageCount === 0) return;
  try {
    appendMessage(convId, { id: uid(), role: "system", content: text, createdAt: Date.now(), notice: true });
  } catch (e) {
    console.warn("[shell] notice failed", e);
  }
}

export function renameConversation(convId: string, title: string): void {
  const t = title.trim();
  if (!t) return;
  updateConversation(convId, (c) => (c.title === t && c.titleSource === "user" ? c : { ...c, title: t, titleSource: "user" }), { touch: false });
}

export function setTags(convId: string, tags: string[]): void {
  const clean = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  updateConversation(
    convId,
    (c) => {
      const n = { ...c };
      if (clean.length) n.tags = clean;
      else delete n.tags;
      return n;
    },
    { touch: false },
  );
}

export function togglePin(convId: string): void {
  updateConversation(
    convId,
    (c) => {
      const n = { ...c };
      if (c.pinned) delete n.pinned;
      else n.pinned = true;
      return n;
    },
    { touch: false },
  );
}

export function archiveConversations(ids: string[], archived = true): void {
  if (!ids.length) return;
  setArchived(ids, archived);
  const ui = uiStore.get();
  if (archived && ui.activeId && ids.includes(ui.activeId)) setView(ui.view);
  toast.show({
    text: archived ? (ids.length === 1 ? "Chat archived" : `${ids.length} chats archived`) : ids.length === 1 ? "Chat restored" : `${ids.length} chats restored`,
    action: { label: "Undo", run: () => setArchived(ids, !archived) },
  });
}

export async function deleteWithConfirm(ids: string[]): Promise<void> {
  const list = ids.map((id) => getConv(id)).filter((c): c is Conversation => !!c);
  if (!list.length) return;
  const ok = await confirm({
    title: list.length === 1 ? `Delete "${list[0].title || "New chat"}"?` : `Delete ${list.length} chats?`,
    message: list.length === 1 ? "The conversation and its messages are removed." : "These conversations and their messages are removed.",
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  if (hasEngine()) for (const c of list) if (engine().isRunning(c.id)) engine().stop(c.id);
  const r = deleteConversations(list.map((c) => c.id));
  toast.show({ text: list.length === 1 ? "Chat deleted" : `${list.length} chats deleted`, action: { label: "Undo", run: () => r.undo() }, durationMs: 6000 });
}

export function moveToProject(ids: string[], projectId: string | null): void {
  for (const id of ids) {
    updateConversation(
      id,
      (c) => {
        if (c.mode !== "chat" || (c.projectId ?? null) === projectId) return c;
        const n = { ...c };
        if (projectId) n.projectId = projectId;
        else delete n.projectId;
        return n;
      },
      { touch: false },
    );
  }
  bumpOrder(true);
}

/** Move to workspace…: mode becomes "workspace" bound to the picked folder */
export async function moveToWorkspace(convId: string, path?: string): Promise<void> {
  const c = getConv(convId);
  if (!c) return;
  if (isRunning(convId)) {
    toast.show({ text: "Stop the running turn before moving this chat", tone: "warn" });
    return;
  }
  let target = path ?? null;
  if (!target) {
    try {
      target = await pickFolder("Move to workspace");
    } catch (e) {
      reportError("Couldn't open the folder dialog", e);
      return;
    }
  }
  if (!target) return;
  const ws = touchWorkspace(target);
  const s = settingsStore.get();
  markFolder(target, true);
  updateConversation(convId, (x) => {
    const n: Conversation = {
      ...x,
      mode: "workspace",
      workspace: target as string,
      tools: { ...x.tools, connectors: ws.connectors !== undefined ? (Array.isArray(ws.connectors) ? [...ws.connectors] : ws.connectors) : s.connectorDefaults.workspace === "all" ? "all" : [] },
    };
    if (!n.agentMode) n.agentMode = ws.defaultAgentMode ?? s.defaultAgentMode;
    delete n.projectId;
    return n;
  });
  appendNotice(convId, `Moved to folder ${folderName(target)} · now a Workspace session`);
  if (uiStore.get().activeId === convId) void setActive(convId);
  void refreshGit(target, true);
  bumpOrder(true);
}

/** Detach from folder: mode becomes "chat", tools reset to chat defaults, a notice row is added */
export async function detachFromFolder(convId: string): Promise<void> {
  const c = getConv(convId);
  if (!c || c.mode !== "workspace") return;
  if (isRunning(convId)) {
    toast.show({ text: "Stop the running turn before detaching", tone: "warn" });
    return;
  }
  const s = settingsStore.get();
  const from = c.workspace ? folderName(c.workspace) : "folder";
  if (c.messageCount > 0) await ensureMessages(convId).catch(() => {});
  updateConversation(convId, (x) => {
    const n: Conversation = { ...x, mode: "chat", tools: { web: !!s.defaultTools.web, connectors: s.connectorDefaults.chat === "all" ? "all" : [], computer: false } };
    delete n.workspace;
    return n;
  });
  appendNotice(convId, `Detached from ${from} · now a Chat conversation`);
  if (uiStore.get().activeId === convId) void setActive(convId);
  bumpOrder(true);
}

export async function branchFromLast(convId: string): Promise<void> {
  const c = getConv(convId);
  if (!c || !c.currentLeafId) return;
  try {
    await ensureMessages(convId);
    const leaf = getConv(convId)?.currentLeafId;
    if (!leaf) return;
    branchToNew(convId, leaf);
    bumpOrder(true);
  } catch (e) {
    reportError("Couldn't branch this chat", e);
  }
}

const EXT = { markdown: "md", json: "json", html: "html" } as const;

export async function exportConv(convId: string, format: "markdown" | "json" | "html"): Promise<void> {
  const c = getConv(convId);
  if (!c) return;
  try {
    const blob = await exportConversation(convId, format);
    downloadBlob(`${safeFilename(c.title || "chat")}.${EXT[format]}`, blob);
  } catch (e) {
    reportError("Export failed", e);
  }
}

export async function copyConvMarkdown(convId: string): Promise<void> {
  try {
    const blob = await exportConversation(convId, "markdown");
    await copyText(await blob.text());
    toast.show({ text: "Copied as Markdown", tone: "ok" });
  } catch (e) {
    reportError("Copy failed", e);
  }
}

/** Print…: the HTML export opens in the default browser, which has a proper print dialog */
export async function printConv(convId: string): Promise<void> {
  const c = getConv(convId);
  if (!c) return;
  try {
    const blob = await exportConversation(convId, "html");
    if (isTauri()) {
      const path = await writeTemp(`${safeFilename(c.title || "chat")}.html`, await blob.text());
      const { openPath } = await import("@tauri-apps/plugin-opener");
      await openPath(path);
      toast.show({ text: "Opened in your browser · print with Ctrl+P" });
    } else {
      const url = URL.createObjectURL(blob);
      const w = window.open(url, "_blank");
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      if (!w) downloadBlob(`${safeFilename(c.title || "chat")}.html`, blob);
    }
  } catch (e) {
    reportError("Print failed", e);
  }
}

export function editInstructions(): void {
  closePage();
  // P15's pane.tune accepts the section to focus as its argument; fall back to just opening the pane
  if (getCommand("pane.tune")) void runCommand("pane.tune", "instructions");
  else openPane("tune");
}

/* ───────────────────────── approvals */

export function decideApproval(callId: string, decision: Decision): boolean {
  if (!hasEngine()) return false;
  return engine().decide(callId, decision, "desktop");
}

export function approvalsOf(convId: string) {
  return Object.values(runStore.get().approvals)
    .filter((a) => a.convId === convId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** Allow all N = decide(…, "once") for each pending call of this conversation; confirm when any is exec or outside */
export async function allowAll(convId: string): Promise<void> {
  const list = approvalsOf(convId);
  if (!list.length) return;
  if (allowAllNeedsConfirm(list)) {
    const ok = await confirm({
      title: `Allow all ${list.length} requests?`,
      message: list.map((a) => `• ${a.title}${a.outside.length ? ` (outside the folder: ${a.outside.join(", ")})` : ""}`).join("\n"),
      confirmLabel: `Allow all ${list.length}`,
      danger: true,
    });
    if (!ok) return;
  }
  for (const a of approvalsOf(convId)) decideApproval(a.callId, "once");
}

/* ───────────────────────── update, budget */

export async function installUpdateFlow(): Promise<void> {
  if (getCommand("app.installUpdate")) {
    await runCommand("app.installUpdate");
    return;
  }
  try {
    await runBeforeQuitHooks();
    await flushPersistence();
    await installUpdate();
  } catch (e) {
    reportError("Update failed", e);
  }
}

let spendSeq = 0;

/** today's and this month's spend for the budget attention item */
export async function refreshSpend(): Promise<void> {
  const b = settingsStore.get().budget;
  if (b.dailyUsd === null && b.monthlyUsd === null) {
    patchShell({ spend: null });
    return;
  }
  const seq = ++spendSeq;
  try {
    const today = localDay();
    const rows = await queryUsage(`${today.slice(0, 8)}01`, today);
    if (seq !== spendSeq) return;
    let day = 0;
    let month = 0;
    let estimated = false;
    for (const r of rows) {
      month += r.cost;
      if (r.day === today) day += r.cost;
      if (r.estimated) estimated = true;
    }
    patchShell({ spend: { day, month, estimated } });
  } catch (e) {
    console.warn("[shell] usage query failed", e);
  }
}

/* ───────────────────────── persisted shell prefs (kv) */

interface ShellPrefs {
  recent?: string[];
  collapsed?: Record<string, boolean>;
  showArchived?: boolean;
}

const PREFS_KEY = "shell.prefs";
let prefsTimer: ReturnType<typeof setTimeout> | null = null;
let prefsLoaded = false;

export async function loadShellPrefs(): Promise<void> {
  try {
    const p = await kvGet<ShellPrefs>(PREFS_KEY);
    if (p) {
      const convs = convStore.get().byId;
      patchShell({
        recent: (p.recent ?? []).filter((id) => convs[id]),
        collapsed: p.collapsed ?? {},
        showArchived: !!p.showArchived,
      });
    }
  } catch {
    /* first run or kv unavailable */
  }
  prefsLoaded = true;
}

export function startPrefsPersistence(): () => void {
  let prev: Pick<ShellState, "recent" | "collapsed" | "showArchived"> | null = null;
  return shellStore.subscribe(() => {
    if (!prefsLoaded) return;
    const s = shellStore.get();
    if (prev && prev.recent === s.recent && prev.collapsed === s.collapsed && prev.showArchived === s.showArchived) return;
    prev = { recent: s.recent, collapsed: s.collapsed, showArchived: s.showArchived };
    if (prefsTimer) clearTimeout(prefsTimer);
    prefsTimer = setTimeout(() => {
      const incognito = new Set(Object.values(convStore.get().byId).filter((c) => c.incognito).map((c) => c.id));
      void kvSet(PREFS_KEY, { recent: s.recent.filter((id) => !incognito.has(id)), collapsed: s.collapsed, showArchived: s.showArchived } satisfies ShellPrefs).catch(() => {});
    }, 500);
  });
}
