// State actions (§4.2): the only way to mutate the stores (with ui.ts and library.ts). Every action updates the
// store immutably and enqueues persistence through PersistQueue. No hooks here (§0.1 rule 10).
import type {
  Artifact,
  Assistant,
  BlobRef,
  ChatMessage,
  ChatTools,
  ConvMode,
  Conversation,
  DecisionRubric,
  MessageStats,
  PendingApproval,
  PendingQuestion,
  QueuedInput,
  RunState,
  Settings,
  ToolMeta,
  UsageRow,
  WorkspaceInfo,
} from "../core/types";
import { folderName, localDay, uid } from "../core/format";
import { deepestLeaf, pathTo, reparentOnDelete, siblingInfo } from "../core/tree";
import { isTauri, call } from "../core/tauri";
import {
  THUMB_SIZE,
  collectBlobHashes,
  collectMessageBlobHashes,
  getBlobRecord,
  ingestBytesFull,
  ingestDataUrlFull,
  isBlobRef,
  prepareBlob,
  pruneMemoryOnly,
  putBlobRecords,
  readBlobBytes,
  readBlobText as readBlobTextImpl,
  resolveBlobForApi as resolveBlobForApiImpl,
  snapshotToolMeta,
  sweepBlobs,
  type BlobRecord,
} from "../storage/blobs";
import { DbError, deleteDB, iterate, openDB, txDone, withTx } from "../storage/db";
import { clearDebugStore, pruneDebug, readDebug, ringPut, writeDebug } from "../storage/debug";
import { INTERRUPTED_TEXT, MigrationError, deriveStats, messagePreview } from "../storage/rows";
import { persistQueue, type PendingRecord } from "../storage/persistQueue";
import { repo, type KvRecord, type SchemaMeta } from "../storage/repo";
import { clearLegacyApiKey as clearLegacyApiKeyImpl, cloneJson, legacyApiKey as legacyApiKeyImpl, readLegacySettings, type LegacySettingsV1 } from "../storage/settings";
import { BUILTIN_ASSISTANTS } from "./builtins";
import { artifactStore, convStore, flushSettingsSave, libraryStore, msgStore, runStore, settingsStore, uiStore, type ConvMessages, type UiState } from "./stores";

/* ═════════════════════════ errors */

export class BootstrapError extends Error {
  constructor(
    public code: "db_blocked" | "quota" | "open_failed" | "migration_failed" | "version_newer",
    message: string,
    public cause?: unknown,
  ) {
    super(message);
    this.name = "BootstrapError";
  }
}

/* ═════════════════════════ lazily loaded storage parts (kept out of the entry chunk) */

const loadMigrate = () => import("../storage/migrate");
const loadExport = () => import("../storage/export");

/* ═════════════════════════ small helpers */

const now = () => Date.now();
export const MAX_LOADED_CONVERSATIONS = 5;

function getConv(id: string): Conversation | undefined {
  return convStore.get().byId[id];
}

function setConv(c: Conversation): void {
  convStore.set((s) => ({ ...s, byId: { ...s.byId, [c.id]: c } }));
}

function persistConv(c: Conversation): void {
  if (c.incognito) return;
  persistQueue.put("convs", c.id, c);
}

function persistMsg(c: Conversation | undefined, m: ChatMessage): void {
  if (!c || c.incognito) return;
  persistQueue.put("messages", m.id, m);
}

function setEntry(convId: string, entry: ConvMessages | null): void {
  msgStore.set((s) => {
    const byConv = { ...s.byConv };
    if (entry) byConv[convId] = entry;
    else delete byConv[convId];
    return { byConv };
  });
}

function patchEntry(convId: string, fn: (byId: Record<string, ChatMessage>) => Record<string, ChatMessage>, status?: ConvMessages["status"]): void {
  msgStore.set((s) => {
    const cur = s.byConv[convId] ?? { byId: {}, status: "ready" as const };
    const next: ConvMessages = { ...cur, byId: fn(cur.byId) };
    if (status) next.status = status;
    if (next.status !== "error") delete next.error;
    return { byConv: { ...s.byConv, [convId]: next } };
  });
}

/** Preview from the visible path (≤ 140 chars of the last user/assistant text or modality output). */
function previewFromPath(path: ChatMessage[]): string {
  for (let i = path.length - 1; i >= 0; i--) {
    const m = path[i];
    if ((m.role === "user" || m.role === "assistant") && !m.notice) {
      const pv = messagePreview(m);
      if (pv) return pv;
    }
  }
  return "";
}

function statsTotals(s: MessageStats | undefined): { cost: number; tokens: number } {
  return { cost: s?.cost ?? 0, tokens: (s?.promptTokens ?? 0) + (s?.completionTokens ?? 0) };
}

/* ═════════════════════════ LRU of loaded conversations + pins */

const lru: string[] = [];
const pins = new Map<string, Set<string>>();
const loading = new Map<string, Promise<void>>();

function isPinned(convId: string): boolean {
  if (pins.get(convId)?.size) return true;
  if (uiStore.get().activeId === convId) return true;
  // incognito rows exist only in memory: evicting them would lose them
  if (convStore.get().byId[convId]?.incognito) return true;
  const r = runStore.get();
  if (r.runs[convId]) return true;
  if (r.queued[convId]?.length) return true;
  for (const k in r.approvals) if (r.approvals[k].convId === convId) return true;
  if (r.questions) for (const k in r.questions) if (r.questions[k].convId === convId) return true;
  return false;
}

function evict(): void {
  let i = 0;
  while (lru.length > MAX_LOADED_CONVERSATIONS && i < lru.length) {
    const id = lru[i];
    if (isPinned(id)) {
      i++;
      continue;
    }
    lru.splice(i, 1);
    if (msgStore.get().byConv[id]) setEntry(id, null);
  }
}

function touchLru(convId: string): void {
  const i = lru.indexOf(convId);
  if (i >= 0) lru.splice(i, 1);
  lru.push(convId);
  evict();
}

/** Conversation ids whose messages are currently loaded, least recent first (diagnostics/tests). */
export function loadedConversations(): string[] {
  return [...lru];
}

/** keep a conversation's messages loaded regardless of the LRU (reasons: "run" (engine), "remote" (P16), "quick" (P07)) */
export function pinMessages(convId: string, reason: "run" | "remote" | "quick", pinned: boolean): void {
  let set = pins.get(convId);
  if (pinned) {
    if (!set) pins.set(convId, (set = new Set()));
    set.add(reason);
    if (!lru.includes(convId)) lru.push(convId);
  } else if (set) {
    set.delete(reason);
    if (!set.size) pins.delete(convId);
    evict();
  }
}

/* ═════════════════════════ messages: load / read */

export function ensureMessages(convId: string): Promise<void> {
  const conv = getConv(convId);
  const cur = msgStore.get().byConv[convId];
  if (!conv && !cur) return Promise.resolve();
  touchLru(convId);
  if (cur?.status === "ready") return Promise.resolve();
  const inflight = loading.get(convId);
  if (inflight) return inflight;
  if (!conv) return Promise.resolve();
  if (conv.incognito || (conv.messageCount === 0 && !cur)) {
    if (!cur) setEntry(convId, { byId: {}, status: "ready" });
    else patchEntry(convId, (b) => b, "ready");
    return Promise.resolve();
  }
  patchEntry(convId, (b) => b, "loading");
  const p = repo
    .loadMessages(convId)
    .then((rows) => {
      const runActive = !!runStore.get().runs[convId];
      const loaded: Record<string, ChatMessage> = {};
      const fixed: ChatMessage[] = [];
      for (const r of rows) {
        let m = r;
        if (m.pending && !runActive) {
          m = { ...m, error: m.error ?? INTERRUPTED_TEXT, errorCode: m.errorCode ?? "interrupted" };
          delete m.pending;
          fixed.push(m);
        }
        loaded[m.id] = m;
      }
      patchEntry(convId, (inMemory) => ({ ...loaded, ...inMemory }), "ready");
      const c = getConv(convId);
      for (const m of fixed) persistMsg(c, m);
      if (fixed.length && c) {
        const next = { ...c, lastError: INTERRUPTED_TEXT };
        setConv(next);
        persistConv(next);
      }
      if (!lru.includes(convId)) lru.push(convId);
      evict();
    })
    .catch((e: unknown) => {
      msgStore.set((s) => {
        const prev = s.byConv[convId] ?? { byId: {}, status: "error" as const };
        return { byConv: { ...s.byConv, [convId]: { ...prev, status: "error", error: (e as Error)?.message ?? String(e) } } };
      });
    })
    .finally(() => loading.delete(convId));
  loading.set(convId, p);
  return p;
}

export function getMessage(convId: string, msgId: string): ChatMessage | undefined {
  return msgStore.get().byConv[convId]?.byId[msgId];
}

/* path memo shared with usePath: byId identity → leaf → path */
const pathCache = new WeakMap<Record<string, ChatMessage>, Map<string, ChatMessage[]>>();
const EMPTY_PATH: ChatMessage[] = [];

/** root → leaf (from msgStore; [] if not loaded). Reference-stable while messages and leaf are unchanged. */
export function getPath(convId: string): ChatMessage[] {
  const conv = getConv(convId);
  const entry = msgStore.get().byConv[convId];
  if (!conv || !entry || !conv.currentLeafId) return EMPTY_PATH;
  let byLeaf = pathCache.get(entry.byId);
  if (!byLeaf) pathCache.set(entry.byId, (byLeaf = new Map()));
  let p = byLeaf.get(conv.currentLeafId);
  if (!p) {
    p = pathTo(entry.byId, conv.currentLeafId);
    byLeaf.set(conv.currentLeafId, p);
  }
  return p;
}

/* ═════════════════════════ conversations */

function sameWorkspace(a?: string, b?: string): boolean {
  return (a ?? "").replace(/[\\/]+$/, "").toLowerCase() === (b ?? "").replace(/[\\/]+$/, "").toLowerCase();
}

function findWorkspace(s: Settings, path?: string): WorkspaceInfo | undefined {
  if (!path) return undefined;
  return s.workspaces.find((w) => sameWorkspace(w.path, path));
}

function mostRecentWorkspace(s: Settings): WorkspaceInfo | undefined {
  return [...s.workspaces].sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
}

function getAssistant(id: string | undefined | null): Assistant | undefined {
  if (!id) return undefined;
  return libraryStore.get().assistants[id] ?? BUILTIN_ASSISTANTS.find((a) => a.id === id);
}

/**
 * Resolves a new conversation (no side effects). Defaults: settings → workspace → project → assistant
 * (increasing priority), then `init` overrides. Never inherits from another conversation (§1.2).
 */
export function resolveNewConversation(init: Partial<Conversation> = {}, t = now()): Conversation {
  const s = settingsStore.get();
  const mode: ConvMode = init.mode ?? (init.workspace ? "workspace" : "chat");
  let workspace = init.workspace;
  if (mode === "workspace" && !workspace) workspace = mostRecentWorkspace(s)?.path;
  // settings layer
  let model = s.defaultModels[mode];
  let params = cloneJson(s.defaultParams);
  let agentMode = s.defaultAgentMode;
  const tools: ChatTools = {
    web: mode === "chat" ? !!s.defaultTools.web : false,
    connectors: s.connectorDefaults[mode] === "all" ? "all" : [],
    computer: false,
  };
  // workspace layer
  const ws = mode === "workspace" ? findWorkspace(s, workspace) : undefined;
  if (ws) {
    if (ws.defaultModel) model = ws.defaultModel;
    if (ws.defaultAgentMode) agentMode = ws.defaultAgentMode;
    if (ws.connectors !== undefined) tools.connectors = Array.isArray(ws.connectors) ? [...ws.connectors] : ws.connectors;
  }
  // project layer
  const project = init.projectId ? libraryStore.get().projects[init.projectId] : undefined;
  let assistantId = init.assistantId;
  if (project) {
    if (project.defaultModel) model = project.defaultModel;
    if (assistantId === undefined && project.defaultAssistantId) assistantId = project.defaultAssistantId;
  }
  if (assistantId === undefined && mode === "chat" && !project && s.defaultAssistantId) assistantId = s.defaultAssistantId;
  // assistant layer
  const assistant = getAssistant(assistantId);
  if (assistant) {
    if (assistant.model) model = assistant.model;
    if (assistant.params) params = cloneJson(assistant.params);
    if (assistant.agentMode) agentMode = assistant.agentMode;
    if (assistant.tools) {
      if (assistant.tools.web !== undefined) tools.web = assistant.tools.web;
      if (assistant.tools.connectors !== undefined) tools.connectors = Array.isArray(assistant.tools.connectors) ? [...assistant.tools.connectors] : assistant.tools.connectors;
      if (assistant.tools.computer !== undefined) tools.computer = assistant.tools.computer;
    }
  } else assistantId = undefined;
  const conv: Conversation = {
    id: uid(),
    title: "New chat",
    titleSource: "default",
    mode,
    model,
    systemPrompt: s.defaultSystemPrompt,
    params,
    tools,
    createdAt: t,
    updatedAt: t,
    currentLeafId: null,
    agentMode,
    messageCount: 0,
    nextSeq: 0,
    preview: "",
    totalCost: 0,
    totalTokens: 0,
    lastContextTokens: 0,
  };
  if (workspace) conv.workspace = workspace;
  if (init.projectId && project) conv.projectId = init.projectId;
  if (assistantId) conv.assistantId = assistantId;
  const out: Conversation = { ...conv, ...init, mode };
  if (workspace && !init.workspace) out.workspace = workspace;
  if (assistantId && init.assistantId === undefined) out.assistantId = assistantId;
  // tree/denormalised fields always start fresh
  out.currentLeafId = null;
  out.messageCount = 0;
  out.nextSeq = 0;
  out.preview = "";
  out.totalCost = 0;
  out.totalTokens = 0;
  out.lastContextTokens = 0;
  if (!init.id) out.id = conv.id;
  return out;
}

/**
 * Applies defaults (§1.2) and creates a conversation. With `reuseEmpty`, an empty, non-incognito active conversation
 * with the same mode, workspace (case-insensitive), projectId and assistantId is returned (patched with `init`) instead.
 */
export function newConversation(init?: Partial<Conversation>, opts?: { activate?: boolean; reuseEmpty?: boolean }): Conversation {
  const activate = opts?.activate !== false;
  const resolved = resolveNewConversation(init ?? {});
  if (opts?.reuseEmpty) {
    const activeId = uiStore.get().activeId;
    const cur = activeId ? getConv(activeId) : undefined;
    if (
      cur &&
      cur.messageCount === 0 &&
      !cur.incognito &&
      !resolved.incognito &&
      cur.mode === resolved.mode &&
      sameWorkspace(cur.workspace, resolved.workspace) &&
      (cur.projectId ?? null) === (resolved.projectId ?? null) &&
      (cur.assistantId ?? null) === (resolved.assistantId ?? null)
    ) {
      let next = cur;
      if (init && Object.keys(init).length) {
        const patch = { ...init };
        delete patch.id;
        next = { ...cur, ...patch };
        setConv(next);
        persistConv(next);
      }
      if (activate) {
        void setActive(next.id);
        requestFocus();
      }
      return next;
    }
  }
  setConv(resolved);
  persistConv(resolved);
  setEntry(resolved.id, { byId: {}, status: "ready" });
  if (resolved.mode === "workspace" && resolved.workspace) touchWorkspace(resolved.workspace);
  if (activate) {
    void setActive(resolved.id);
    requestFocus();
  } else touchLru(resolved.id);
  return resolved;
}

function requestFocus(): void {
  uiStore.set((s) => ({ ...s, focusComposer: s.focusComposer + 1 }));
}

export function updateConversation(id: string, fn: (c: Conversation) => Conversation, opts?: { touch?: boolean }): void {
  const c = getConv(id);
  if (!c) return;
  let next = fn(c);
  if (next === c) return;
  if (opts?.touch !== false) next = { ...next, updatedAt: now() };
  setConv(next);
  persistConv(next);
}

/** Persists or clears the active Decisions API rubric on a conversation. */
export function setDecisionRubric(convId: string, rubric: DecisionRubric | undefined): void {
  updateConversation(
    convId,
    (c) => {
      const next = { ...c };
      if (rubric !== undefined) next.decisionRubric = rubric;
      else delete next.decisionRubric;
      return next;
    },
    { touch: false },
  );
}

/** Persists or clears the candidate documents list for Rerank models on a conversation. */
export function setRerankDocs(convId: string, docs: string[] | undefined): void {
  updateConversation(
    convId,
    (c) => {
      const next = { ...c };
      if (docs !== undefined) next.rerankDocs = [...docs];
      else delete next.rerankDocs;
      return next;
    },
    { touch: false },
  );
}

export function setArchived(ids: string[], archived: boolean): void {
  for (const id of ids) {
    const c = getConv(id);
    if (!c || !!c.archived === archived) continue;
    const next = { ...c };
    if (archived) next.archived = true;
    else delete next.archived;
    setConv(next);
    persistConv(next);
  }
}

export function markUnread(convId: string, unread: boolean): void {
  const c = getConv(convId);
  if (!c || !!c.unread === unread) return;
  const next = { ...c };
  if (unread) next.unread = true;
  else delete next.unread;
  setConv(next);
  persistConv(next);
}

/** switches the view to its mode, loads messages, clears unread */
export function setActive(id: string | null): Promise<void> {
  if (id === null) {
    uiStore.set((s) => ({ ...s, activeId: null }));
    saveLayout();
    return Promise.resolve();
  }
  const c = getConv(id);
  if (!c) return Promise.resolve();
  uiStore.set((s) => ({ ...s, activeId: id, view: c.mode, lastActive: { ...s.lastActive, [c.mode]: id } }));
  if (c.unread) markUnread(id, false);
  saveLayout();
  return ensureMessages(id);
}

/**
 * Main-column target for a view (§1.2): lastActive[view] if it exists and isn't archived, else the most recently
 * updated conversation of that mode, else the mode's empty state (Chat: a fresh empty chat; Workspace: a new session in
 * the most recently used folder, or the first-use state (activeId null) when there are no folders).
 */
export function openViewTarget(view: ConvMode): void {
  const ui = uiStore.get();
  const convs = convStore.get().byId;
  const last = ui.lastActive[view];
  const lc = last ? convs[last] : undefined;
  if (lc && !lc.archived && lc.mode === view) {
    void setActive(lc.id);
    return;
  }
  let best: Conversation | undefined;
  for (const id in convs) {
    const c = convs[id];
    if (c.mode !== view || c.archived) continue;
    if (!best || c.updatedAt > best.updatedAt) best = c;
  }
  if (best) {
    void setActive(best.id);
    return;
  }
  const s = settingsStore.get();
  if (view === "chat" || s.workspaces.length) {
    newConversation({ mode: view }, { activate: true, reuseEmpty: true });
    return;
  }
  uiStore.set((st) => ({ ...st, view, activeId: null }));
  saveLayout();
}

export function deleteConversations(ids: string[]): { undo(): void } {
  const snaps: { conv: Conversation; rows: Promise<ChatMessage[]>; loaded: boolean; artifacts: Artifact[] }[] = [];
  const idSet = new Set(ids);
  for (const id of ids) {
    const conv = getConv(id);
    if (!conv) continue;
    const entry = msgStore.get().byConv[id];
    const loaded = entry?.status === "ready";
    const rows = loaded || conv.incognito ? Promise.resolve(Object.values(entry?.byId ?? {})) : repo.loadMessages(id).catch(() => Object.values(entry?.byId ?? {}));
    const artifacts = Object.values(artifactStore.get().byId).filter((a) => a.convId === id);
    snaps.push({ conv, rows, loaded, artifacts });
  }
  if (!snaps.length) return { undo() {} };
  convStore.set((s) => {
    const byId = { ...s.byId };
    for (const id of idSet) delete byId[id];
    return { ...s, byId };
  });
  msgStore.set((s) => {
    const byConv = { ...s.byConv };
    for (const id of idSet) delete byConv[id];
    return { byConv };
  });
  artifactStore.set((s) => {
    const byId: Record<string, Artifact> = {};
    for (const k in s.byId) if (!idSet.has(s.byId[k].convId)) byId[k] = s.byId[k];
    return { byId };
  });
  for (const id of idSet) {
    const i = lru.indexOf(id);
    if (i >= 0) lru.splice(i, 1);
    drafts.delete(id);
  }
  for (const sn of snaps) {
    if (sn.conv.incognito) continue;
    persistQueue.del("convs", sn.conv.id);
    persistQueue.deleteRange("messages", sn.conv.id);
    persistQueue.deleteRange("artifacts", sn.conv.id);
    persistQueue.del("kv", `draft:${sn.conv.id}`);
  }
  const ui = uiStore.get();
  const wasActive = ui.activeId !== null && idSet.has(ui.activeId);
  uiStore.set((s) => ({
    ...s,
    selection: s.selection.filter((x) => !idSet.has(x)),
    lastActive: { chat: s.lastActive.chat && idSet.has(s.lastActive.chat) ? null : s.lastActive.chat, workspace: s.lastActive.workspace && idSet.has(s.lastActive.workspace) ? null : s.lastActive.workspace },
    activeId: wasActive ? null : s.activeId,
  }));
  if (wasActive) openViewTarget(ui.view);
  let undone = false;
  return {
    undo() {
      if (undone) return;
      undone = true;
      for (const sn of snaps) {
        setConv(sn.conv);
        if (!sn.conv.incognito) {
          persistQueue.cancelRanges(sn.conv.id);
          persistConv(sn.conv);
        }
        if (sn.artifacts.length) {
          artifactStore.set((s) => {
            const byId = { ...s.byId };
            for (const a of sn.artifacts) byId[a.id] = a;
            return { byId };
          });
          if (!sn.conv.incognito) for (const a of sn.artifacts) persistQueue.put("artifacts", a.id, a);
        }
        void sn.rows.then((rows) => {
          if (!sn.conv.incognito) for (const r of rows) persistQueue.put("messages", r.id, r);
          if (sn.loaded || sn.conv.incognito) {
            const byId: Record<string, ChatMessage> = {};
            for (const r of rows) byId[r.id] = r;
            setEntry(sn.conv.id, { byId, status: "ready" });
            touchLru(sn.conv.id);
          }
        });
      }
    },
  };
}

/* ═════════════════════════ message tree actions */

export function appendMessage(
  convId: string,
  msg: Omit<ChatMessage, "convId" | "seq" | "parentId"> & { parentId?: string | null },
  opts?: { setLeaf?: boolean },
): ChatMessage {
  const conv = getConv(convId);
  if (!conv) throw new Error(`Conversation ${convId} not found`);
  const parentId = msg.parentId !== undefined ? msg.parentId : conv.currentLeafId;
  const m = { ...msg, id: msg.id || uid(), convId, parentId, seq: conv.nextSeq } as ChatMessage;
  if (!m.createdAt) m.createdAt = now();
  const entry = msgStore.get().byConv[convId];
  const needsLoad = !entry && conv.messageCount > 0 && !conv.incognito;
  patchEntry(convId, (b) => ({ ...b, [m.id]: m }), entry ? undefined : needsLoad ? "loading" : "ready");
  const setLeaf = opts?.setLeaf !== false;
  const t = statsTotals(m.stats);
  const next: Conversation = {
    ...conv,
    messageCount: conv.messageCount + 1,
    nextSeq: conv.nextSeq + 1,
    updatedAt: now(),
    currentLeafId: setLeaf ? m.id : conv.currentLeafId,
    totalCost: conv.totalCost + t.cost,
    totalTokens: conv.totalTokens + t.tokens,
  };
  if (setLeaf && (m.role === "user" || m.role === "assistant") && !m.notice) {
    const pv = messagePreview(m);
    if (pv) next.preview = pv;
  }
  if (m.stats?.promptTokens) next.lastContextTokens = (m.stats.promptTokens ?? 0) + (m.stats.completionTokens ?? 0);
  setConv(next);
  persistConv(next);
  persistMsg(next, m);
  if (needsLoad) void ensureMessages(convId);
  else touchLru(convId);
  return m;
}

export function patchMessage(convId: string, msgId: string, patch: Partial<ChatMessage>, opts?: { persist?: "now" | "idle" | "none" }): void {
  const entry = msgStore.get().byConv[convId];
  const old = entry?.byId[msgId];
  if (!old) return;
  const next: ChatMessage = { ...old, ...patch, id: old.id, convId: old.convId, seq: old.seq };
  for (const k of Object.keys(patch) as (keyof ChatMessage)[]) if (patch[k] === undefined) delete (next as unknown as Record<string, unknown>)[k];
  patchEntry(convId, (b) => ({ ...b, [msgId]: next }));
  const conv = getConv(convId);
  if (conv) {
    let c = conv;
    if ("stats" in patch) {
      const a = statsTotals(old.stats);
      const b = statsTotals(next.stats);
      if (a.cost !== b.cost || a.tokens !== b.tokens) c = { ...c, totalCost: c.totalCost - a.cost + b.cost, totalTokens: c.totalTokens - a.tokens + b.tokens };
      if (next.stats?.promptTokens && next.role === "assistant") c = { ...c, lastContextTokens: (next.stats.promptTokens ?? 0) + (next.stats.completionTokens ?? 0) };
    }
    const previewKeys =
      "content" in patch ||
      "images" in patch ||
      "audio" in patch ||
      "videos" in patch ||
      "decision" in patch ||
      "embedding" in patch ||
      "rerank" in patch;
    if (previewKeys && (next.role === "user" || next.role === "assistant") && !next.notice && c.currentLeafId === msgId) {
      const pv = messagePreview(next);
      if (pv && pv !== c.preview) c = { ...c, preview: pv };
    }
    if (c !== conv) {
      setConv(c);
      if (opts?.persist !== "none") persistConv(c);
    }
    const mode = opts?.persist ?? "idle";
    if (mode !== "none") {
      persistMsg(c, next);
      if (mode === "now") void persistQueue.flush().catch(() => {});
    }
  }
}

export function setLeaf(convId: string, leafId: string | null): void {
  const c = getConv(convId);
  if (!c || c.currentLeafId === leafId) return;
  let next: Conversation = { ...c, currentLeafId: leafId };
  const entry = msgStore.get().byConv[convId];
  if (entry) {
    const path = pathTo(entry.byId, leafId);
    next = { ...next, preview: previewFromPath(path) };
  }
  setConv(next);
  persistConv(next);
}

export function siblingsOf(convId: string, msgId: string): { index: number; count: number; ids: string[] } {
  const entry = msgStore.get().byConv[convId];
  if (!entry) return { index: 0, count: 0, ids: [] };
  return siblingInfo(entry.byId, msgId);
}

export function selectSibling(convId: string, msgId: string, target: number | "prev" | "next"): void {
  const entry = msgStore.get().byConv[convId];
  if (!entry || !entry.byId[msgId]) return;
  const info = siblingInfo(entry.byId, msgId);
  if (info.count < 2) return;
  let idx = target === "prev" ? info.index - 1 : target === "next" ? info.index + 1 : target;
  idx = Math.max(0, Math.min(info.count - 1, idx));
  if (idx === info.index && typeof target !== "number") return;
  setLeaf(convId, deepestLeaf(entry.byId, info.ids[idx]));
}

export function deleteMessage(convId: string, msgId: string): { undo(): void } {
  const conv = getConv(convId);
  const entry = msgStore.get().byConv[convId];
  const m = entry?.byId[msgId];
  if (!conv || !entry || !m) return { undo() {} };
  const oldById = entry.byId;
  const children = Object.values(oldById).filter((c) => c.parentId === msgId);
  const nextById = reparentOnDelete(oldById, msgId);
  let leaf = conv.currentLeafId === msgId ? m.parentId : conv.currentLeafId;
  if (leaf === null && Object.keys(nextById).length) {
    const roots = Object.values(nextById)
      .filter((x) => x.parentId === null)
      .sort((a, b) => a.seq - b.seq);
    if (roots.length) leaf = deepestLeaf(nextById, roots[roots.length - 1].id);
  }
  setEntry(convId, { ...entry, byId: nextById });
  const next: Conversation = { ...conv, messageCount: Math.max(0, conv.messageCount - 1), currentLeafId: leaf, preview: previewFromPath(pathTo(nextById, leaf)) };
  setConv(next);
  persistConv(next);
  if (!conv.incognito) {
    persistQueue.del("messages", msgId);
    for (const c of children) persistQueue.put("messages", c.id, nextById[c.id]);
  }
  let undone = false;
  return {
    undo() {
      if (undone) return;
      undone = true;
      const cur = getConv(convId);
      if (!cur) return;
      patchEntry(convId, (b) => {
        const out = { ...b, [m.id]: m };
        for (const c of children) if (out[c.id]) out[c.id] = { ...out[c.id], parentId: msgId };
        return out;
      });
      const restored: Conversation = { ...cur, messageCount: cur.messageCount + 1, currentLeafId: conv.currentLeafId };
      const after = msgStore.get().byConv[convId]?.byId ?? {};
      restored.preview = previewFromPath(pathTo(after, restored.currentLeafId));
      setConv(restored);
      persistConv(restored);
      if (!cur.incognito) {
        persistQueue.put("messages", m.id, m);
        for (const c of children) if (after[c.id]) persistQueue.put("messages", c.id, after[c.id]);
      }
    },
  };
}

export function clearMessages(convId: string): { undo(): void } {
  const conv = getConv(convId);
  if (!conv) return { undo() {} };
  const entry = msgStore.get().byConv[convId];
  const loaded = entry?.status === "ready";
  const rowsP: Promise<ChatMessage[]> =
    loaded || conv.incognito ? Promise.resolve(Object.values(entry?.byId ?? {})) : repo.loadMessages(convId).catch(() => Object.values(entry?.byId ?? {}));
  const cutoff = conv.nextSeq;
  setEntry(convId, { byId: {}, status: "ready" });
  const next: Conversation = { ...conv, messageCount: 0, currentLeafId: null, preview: "", lastContextTokens: 0, updatedAt: now() };
  delete next.plan;
  delete next.lastError;
  setConv(next);
  persistConv(next);
  if (!conv.incognito) persistQueue.deleteRange("messages", convId, cutoff);
  let undone = false;
  return {
    undo() {
      if (undone) return;
      undone = true;
      void rowsP.then((rows) => {
        const cur = getConv(convId);
        if (!cur) return;
        patchEntry(convId, (b) => {
          const out = { ...b };
          for (const r of rows) out[r.id] = r;
          return out;
        });
        const leaf = cur.messageCount === 0 ? conv.currentLeafId : cur.currentLeafId;
        const byId = msgStore.get().byConv[convId]?.byId ?? {};
        const restored: Conversation = { ...cur, messageCount: cur.messageCount + rows.length, currentLeafId: leaf, preview: previewFromPath(pathTo(byId, leaf)) };
        if (conv.plan && !restored.plan) restored.plan = conv.plan;
        restored.lastContextTokens = conv.lastContextTokens;
        setConv(restored);
        if (!cur.incognito) {
          persistQueue.cancelRanges(convId);
          persistConv(restored);
          for (const r of rows) persistQueue.put("messages", r.id, r);
        }
      });
    },
  };
}

/** Copies the path up to `msgId` into a new conversation (new ids, same structure) and activates it. */
export function branchToNew(convId: string, msgId: string): Conversation {
  const conv = getConv(convId);
  const entry = msgStore.get().byConv[convId];
  if (!conv || !entry || !entry.byId[msgId]) throw new Error("Message not loaded");
  const path = pathTo(entry.byId, msgId);
  const t = now();
  const ids = new Map<string, string>();
  for (const m of path) ids.set(m.id, uid());
  const newId = uid();
  const rows: ChatMessage[] = path.map((m, i) => {
    const r: ChatMessage = { ...m, id: ids.get(m.id) as string, convId: newId, parentId: i === 0 ? null : (ids.get(path[i - 1].id) as string), seq: i };
    if (m.turnId) r.turnId = ids.get(m.turnId) ?? m.turnId;
    delete r.pending;
    delete r.hasDebug;
    delete r.artifactIds;
    return r;
  });
  const leaf = rows.length ? rows[rows.length - 1].id : null;
  const c: Conversation = {
    ...conv,
    id: newId,
    title: conv.title === "New chat" ? conv.title : `${conv.title} (branch)`,
    titleSource: conv.titleSource === "default" ? "default" : "user",
    createdAt: t,
    updatedAt: t,
    currentLeafId: leaf,
    ...deriveStats(rows, rows),
  };
  delete c.unread;
  delete c.lastError;
  delete c.plan;
  delete c.pinned;
  delete c.archived;
  setConv(c);
  persistConv(c);
  const byId: Record<string, ChatMessage> = {};
  for (const r of rows) {
    byId[r.id] = r;
    persistMsg(c, r);
  }
  setEntry(newId, { byId, status: "ready" });
  void setActive(newId);
  return c;
}

/* ═════════════════════════ settings, workspaces, artifacts */

export function updateSettings(patch: Partial<Settings> | ((s: Settings) => Settings)): void {
  settingsStore.set((s) => (typeof patch === "function" ? patch(s) : { ...s, ...patch }));
}

/** add/update settings.workspaces, lastUsedAt = now */
export function touchWorkspace(path: string): WorkspaceInfo {
  const s = settingsStore.get();
  const existing = findWorkspace(s, path);
  const info: WorkspaceInfo = existing ? { ...existing, lastUsedAt: now() } : { path, name: folderName(path), lastUsedAt: now() };
  updateSettings((st) => ({
    ...st,
    workspaces: existing ? st.workspaces.map((w) => (sameWorkspace(w.path, path) ? info : w)) : [...st.workspaces, info],
  }));
  return info;
}

export function upsertArtifact(a: Artifact): void {
  artifactStore.set((s) => ({ byId: { ...s.byId, [a.id]: a } }));
  if (!getConv(a.convId)?.incognito) persistQueue.put("artifacts", a.id, a);
}

export function deleteArtifact(id: string): void {
  const a = artifactStore.get().byId[id];
  if (!a) return;
  artifactStore.set((s) => {
    const byId = { ...s.byId };
    delete byId[id];
    return { byId };
  });
  persistQueue.del("artifacts", id);
}

/* ═════════════════════════ usage */

const usageCache = new Map<string, UsageRow>();
let usageChain: Promise<void> = Promise.resolve();

export function recordUsage(convId: string, msg: ChatMessage): void {
  const st = msg.stats;
  if (!st) return;
  const conv = getConv(convId);
  const ref = st.ref ?? conv?.model ?? "";
  if (!ref) return;
  const providerId = st.providerId ?? (ref.includes(":") ? ref.slice(0, ref.indexOf(":")) : "openrouter");
  const projectId = conv?.projectId;
  const day = localDay(msg.createdAt || now());
  const key = `${day}|${ref}|${projectId ?? ""}`;
  usageChain = usageChain
    .then(async () => {
      let row = usageCache.get(key) ?? persistQueue.peek<UsageRow>("usage", key) ?? undefined;
      if (!row) row = await repo.getUsage(key).catch(() => undefined);
      const base: UsageRow = row ?? { key, day, ref, providerId, requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningTokens: 0, cost: 0, estimated: false };
      const next: UsageRow = {
        ...base,
        requests: base.requests + 1,
        promptTokens: base.promptTokens + (st.promptTokens ?? 0),
        completionTokens: base.completionTokens + (st.completionTokens ?? 0),
        cachedTokens: base.cachedTokens + (st.cachedTokens ?? 0),
        reasoningTokens: base.reasoningTokens + (st.reasoningTokens ?? 0),
        cost: base.cost + (st.cost ?? 0),
        estimated: base.estimated || !!st.costEstimated,
      };
      if (projectId) next.projectId = projectId;
      usageCache.set(key, next);
      persistQueue.put("usage", key, next);
    })
    .catch((e) => console.error("RouterChat: usage not recorded", e));
}

export async function queryUsage(fromDay: string, toDay: string): Promise<UsageRow[]> {
  await usageChain;
  await persistQueue.flush().catch(() => {});
  return repo.queryUsage(fromDay, toDay);
}

/* ═════════════════════════ drafts, layout, kv */

const drafts = new Map<string, string>();

export function saveDraft(convId: string, text: string): void {
  drafts.set(convId, text);
  if (getConv(convId)?.incognito) return;
  if (text) persistQueue.put("kv", `draft:${convId}`, { key: `draft:${convId}`, value: text } satisfies KvRecord);
  else persistQueue.del("kv", `draft:${convId}`);
}

export async function loadDraft(convId: string): Promise<string> {
  const mem = drafts.get(convId);
  if (mem !== undefined) return mem;
  const queued = persistQueue.peek<KvRecord<string>>("kv", `draft:${convId}`);
  if (queued !== undefined) return queued?.value ?? "";
  try {
    return (await repo.kvGet<string>(`draft:${convId}`)) ?? "";
  } catch {
    return "";
  }
}

interface LayoutRecord {
  view: ConvMode;
  lastActive: UiState["lastActive"];
  sidebar: UiState["sidebar"];
  inspector: { open: Record<ConvMode, boolean>; tab: Record<ConvMode, string>; width: number };
}

let layoutTimer: ReturnType<typeof setTimeout> | null = null;

function writeLayout(): void {
  if (layoutTimer) clearTimeout(layoutTimer);
  layoutTimer = null;
  const u = uiStore.get();
  const value: LayoutRecord = { view: u.view, lastActive: u.lastActive, sidebar: u.sidebar, inspector: { open: u.inspector.open, tab: u.inspector.tab, width: u.inspector.width } };
  persistQueue.put("kv", "layout", { key: "layout", value } satisfies KvRecord);
}

/** persists sidebar/inspector layout (and the view / last active ids) to kv (debounced) */
export function saveLayout(): void {
  if (layoutTimer) clearTimeout(layoutTimer);
  layoutTimer = setTimeout(writeLayout, 400);
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  const q = persistQueue.peek<KvRecord<T>>("kv", key);
  if (q !== undefined) return q === null ? undefined : q.value;
  return repo.kvGet<T>(key);
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  persistQueue.drop("kv", key);
  await repo.kvSet(key, value);
}

/* ═════════════════════════ legacy key, persistence, quit hooks, online */

export function legacyApiKey(): string {
  return legacyApiKeyImpl();
}

export function clearLegacyApiKey(): void {
  clearLegacyApiKeyImpl();
}

export async function flushPersistence(): Promise<void> {
  flushSettingsSave();
  if (layoutTimer) writeLayout();
  await usageChain;
  await persistQueue.flush();
}

const quitHooks = new Set<() => Promise<void> | void>();

/** quit/update hooks (§3.12): the engine and the remote bridge register; P07 runs them before desktop_quit / install */
export function registerBeforeQuit(fn: () => Promise<void> | void): () => void {
  quitHooks.add(fn);
  return () => {
    quitHooks.delete(fn);
  };
}

/** runs all hooks in parallel, each with a 2 s timeout; never throws */
export async function runBeforeQuitHooks(): Promise<void> {
  await Promise.allSettled(
    [...quitHooks].map(
      (fn) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          Promise.resolve()
            .then(fn)
            .catch((e) => console.error("RouterChat: before-quit hook failed", e))
            .finally(() => {
              clearTimeout(timer);
              resolve();
            });
        }),
    ),
  );
}

export function setOnline(online: boolean): void {
  if (uiStore.get().online === online) return;
  uiStore.set((s) => ({ ...s, online }));
}

/* ═════════════════════════ engine-only run actions */

export function setRun(convId: string, run: RunState | null): void {
  runStore.set((s) => {
    const runs = { ...s.runs };
    if (run) runs[convId] = run;
    else delete runs[convId];
    return { ...s, runs };
  });
  if (run) pinMessages(convId, "run", true);
  else pinMessages(convId, "run", false);
}

export function patchRun(convId: string, patch: Partial<RunState>): void {
  const cur = runStore.get().runs[convId];
  if (!cur) return;
  runStore.set((s) => ({ ...s, runs: { ...s.runs, [convId]: { ...cur, ...patch, convId } } }));
}

export function addApproval(a: PendingApproval): void {
  runStore.set((s) => ({ ...s, approvals: { ...s.approvals, [a.callId]: a } }));
}

export function removeApproval(callId: string): void {
  if (!runStore.get().approvals[callId]) return;
  runStore.set((s) => {
    const approvals = { ...s.approvals };
    delete approvals[callId];
    return { ...s, approvals };
  });
  evict();
}

export function addQuestion(q: PendingQuestion): void {
  runStore.set((s) => ({ ...s, questions: { ...(s.questions ?? {}), [q.callId]: q } }));
}

export function removeQuestion(callId: string): void {
  if (!runStore.get().questions?.[callId]) return;
  runStore.set((s) => {
    const questions = { ...(s.questions ?? {}) };
    delete questions[callId];
    return { ...s, questions };
  });
  evict();
}

export function enqueueInput(convId: string, q: QueuedInput): void {
  runStore.set((s) => ({ ...s, queued: { ...s.queued, [convId]: [...(s.queued[convId] ?? []), q] } }));
}

/** first when id omitted */
export function dequeueInput(convId: string, id?: string): QueuedInput | undefined {
  const list = runStore.get().queued[convId] ?? [];
  const idx = id === undefined ? (list.length ? 0 : -1) : list.findIndex((q) => q.id === id);
  if (idx < 0) return undefined;
  const item = list[idx];
  runStore.set((s) => {
    const queued = { ...s.queued };
    const rest = list.filter((_, i) => i !== idx);
    if (rest.length) queued[convId] = rest;
    else delete queued[convId];
    return { ...s, queued };
  });
  evict();
  return item;
}

/* ═════════════════════════ blobs */

/** memoryOnly for incognito */
export async function ingestDataUrl(dataUrl: string, opts?: { thumb?: boolean; memoryOnly?: boolean }): Promise<BlobRef> {
  return (await ingestDataUrlFull(dataUrl, opts)).ref;
}

export async function ingestBytes(bytes: ArrayBuffer | Blob, mime: string, opts?: { gzip?: boolean; thumb?: boolean; memoryOnly?: boolean }): Promise<BlobRef> {
  return (await ingestBytesFull(bytes, mime, opts)).ref;
}

/** Like ingestDataUrl but also returns the thumbnail ref (attachments set `thumbRef`). */
export async function ingestAttachmentData(dataUrl: string, opts?: { thumb?: boolean; memoryOnly?: boolean }): Promise<{ ref: BlobRef; thumbRef?: BlobRef }> {
  const r = await ingestDataUrlFull(dataUrl, opts);
  return { ref: r.ref, thumbRef: r.thumbRef };
}

/** Moves Rust's `toolMeta.previous/after` text snapshots into gzip blobs + ≤ 600 precomputed hunks (§3.3 Blobs). */
export async function ingestToolMeta(meta: ToolMeta | undefined, opts?: { memoryOnly?: boolean }): Promise<ToolMeta | undefined> {
  return snapshotToolMeta(meta, async (text) => (await ingestBytesFull(new TextEncoder().encode(text), "text/plain;charset=utf-8", { gzip: true, thumb: false, memoryOnly: opts?.memoryOnly })).ref);
}

/** un-gzips text snapshots */
export function readBlobText(ref: BlobRef): Promise<string | null> {
  return readBlobTextImpl(ref);
}

/** BlobRef → data: URL (passes https/data through); decodes without fetch() */
export function resolveBlobForApi(ref: string): Promise<string> {
  return resolveBlobForApiImpl(ref);
}

/** replaces full screenshots beyond settings.computer.keepFullScreenshots with thumbs */
export async function applyScreenshotRetention(convId: string): Promise<void> {
  const keep = Math.max(0, settingsStore.get().computer.keepFullScreenshots ?? 20);
  const entry = msgStore.get().byConv[convId];
  const conv = getConv(convId);
  if (!entry || !conv) return;
  const shots = Object.values(entry.byId)
    .filter((m) => m.role === "tool" && m.toolName === "computer" && m.toolImages?.length)
    .sort((a, b) => b.seq - a.seq);
  let seen = 0;
  for (const m of shots) {
    const imgs = m.toolImages as string[];
    const out = imgs.slice();
    let changed = false;
    for (let i = imgs.length - 1; i >= 0; i--) {
      seen++;
      if (seen <= keep) continue;
      const ref = imgs[i];
      if (!isBlobRef(ref)) continue;
      const rec = await getBlobRecord(ref);
      if (!rec || !rec.mime.startsWith("image/")) continue;
      if (!rec.thumbHash && (rec.width ?? Infinity) <= THUMB_SIZE && (rec.height ?? Infinity) <= THUMB_SIZE) continue;
      let thumb = rec.thumbHash ? `rcblob:${rec.thumbHash}` : null;
      if (!thumb) {
        const r = await readBlobBytes(ref);
        if (!r) continue;
        const p = await prepareBlob(r.bytes, r.mime, { thumb: true });
        if (!p.thumbRef) continue;
        const recs: BlobRecord[] = p.records.slice(1);
        if (conv.incognito) {
          await ingestBytesFull(r.bytes, r.mime, { thumb: true, memoryOnly: true });
        } else {
          await putBlobRecords(recs);
          await withTx("blobs", "readwrite", (tx) => {
            tx.objectStore("blobs").put({ ...rec, thumbHash: p.records[0].thumbHash, width: p.records[0].width, height: p.records[0].height });
          });
        }
        thumb = p.thumbRef;
      }
      out[i] = thumb;
      changed = true;
    }
    if (changed) patchMessage(convId, m.id, { toolImages: out });
  }
}

/* ═════════════════════════ debug */

let lastPrune = 0;

export function saveDebug(convId: string, msgId: string, request: unknown, response?: unknown): void {
  ringPut(msgId, request, response);
  const conv = getConv(convId);
  const m = getMessage(convId, msgId);
  if (m && !m.hasDebug) patchMessage(convId, msgId, { hasDebug: true });
  if (conv?.incognito) return;
  void writeDebug({ msgId, convId, createdAt: m?.createdAt ?? now(), request, response }).catch((e) => console.error("RouterChat: debug record not saved", e));
  if (now() - lastPrune > 60_000) {
    lastPrune = now();
    idle(() => void pruneDebug().catch(() => {}));
  }
}

export function getDebug(msgId: string): Promise<{ full: boolean; request: unknown; response?: unknown } | null> {
  return readDebug(msgId);
}

function idle(fn: () => void): void {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof ric === "function") ric(fn, { timeout: 5000 });
  else setTimeout(fn, 50);
}

/* ═════════════════════════ data: export / import / storage */

function persistedConversations(): Conversation[] {
  return Object.values(convStore.get().byId)
    .filter((c) => !c.incognito)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** v2 full backup (default) or v0.3-compatible (§3.3) */
export async function exportAll(opts?: { compatible?: boolean }): Promise<Blob> {
  await flushPersistence();
  const { buildExportAll } = await loadExport();
  return buildExportAll({ settings: settingsStore.get(), conversations: persistedConversations() }, opts);
}

export async function exportConversation(convId: string, format: "markdown" | "json" | "html"): Promise<Blob> {
  const conv = getConv(convId);
  if (!conv) throw new Error("Conversation not found");
  await ensureMessages(convId);
  const rows = Object.values(msgStore.get().byConv[convId]?.byId ?? {}).sort((a, b) => a.seq - b.seq);
  const { buildConversationExport } = await loadExport();
  return buildConversationExport(conv, rows, format);
}

function legacyShapedSettings(): LegacySettingsV1 {
  return { mcpServers: settingsStore.get().mcpServers.map((m) => ({ ...m })) };
}

export async function importFile(file: File, opts?: { replaceLibrary?: boolean }): Promise<{ conversations: number; assistants: number; prompts: number; projects: number; skipped: number }> {
  const text = await file.text();
  await flushPersistence();
  const { importBackupText } = await loadExport();
  const counts = await importBackupText(text, { replaceLibrary: opts?.replaceLibrary, legacySettings: legacyShapedSettings() });
  await reloadFromDb();
  return counts;
}

/** Re-reads metas, library and artifacts from the DB, keeping in-memory (newer) objects. */
async function reloadFromDb(): Promise<void> {
  const [convs, projects, assistants, prompts, memory, artifacts] = await Promise.all([
    repo.loadConversations(),
    repo.loadProjects(),
    repo.loadAssistants(),
    repo.loadPrompts(),
    repo.loadMemory(),
    repo.loadArtifacts(),
  ]);
  convStore.set((s) => {
    const byId = { ...s.byId };
    for (const c of convs) if (!byId[c.id]) byId[c.id] = c;
    return { ...s, byId };
  });
  libraryStore.set((s) => {
    const merged = { ...s, projects: { ...s.projects }, assistants: { ...s.assistants }, prompts: { ...s.prompts }, memory: { ...s.memory } };
    for (const p of projects) merged.projects[p.id] = p;
    for (const a of assistants) merged.assistants[a.id] = a;
    for (const p of prompts) merged.prompts[p.id] = p;
    for (const m of memory) merged.memory[m.id] = m;
    return merged;
  });
  artifactStore.set((s) => {
    const byId = { ...s.byId };
    for (const a of artifacts) if (!byId[a.id]) byId[a.id] = a;
    return { byId };
  });
}

function jsonSize(v: unknown): number {
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}

export async function storageUsage(): Promise<{ chats: number; blobs: number; debug: number; total: number }> {
  await flushPersistence().catch(() => {});
  const db = await openDB();
  let chats = 0;
  let blobs = 0;
  let debug = 0;
  const tx = db.transaction(["convs", "messages", "blobs", "debug"], "readonly");
  const done = txDone(tx);
  await Promise.all([
    iterate(tx.objectStore("convs"), null, "next", (c) => {
      chats += jsonSize(c.value);
    }),
    iterate(tx.objectStore("messages"), null, "next", (c) => {
      chats += jsonSize(c.value);
    }),
    iterate(tx.objectStore("blobs"), null, "next", (c) => {
      const v = c.value as BlobRecord;
      blobs += v.data?.size ?? v.size ?? 0;
    }),
    iterate(tx.objectStore("debug"), null, "next", (c) => {
      const v = c.value as { size?: number };
      debug += v.size ?? jsonSize(c.value);
    }),
  ]);
  await done;
  let total = chats + blobs + debug;
  try {
    const est = await (globalThis as { navigator?: Navigator }).navigator?.storage?.estimate?.();
    if (est?.usage && est.usage > total) total = est.usage;
  } catch {
    /* ignore */
  }
  return { chats, blobs, debug, total };
}

export async function storagePersisted(): Promise<boolean> {
  try {
    return !!(await (globalThis as { navigator?: Navigator }).navigator?.storage?.persisted?.());
  } catch {
    return false;
  }
}

export async function requestPersistentStorage(): Promise<boolean> {
  try {
    return !!(await (globalThis as { navigator?: Navigator }).navigator?.storage?.persist?.());
  } catch {
    return false;
  }
}

export async function clearDebugData(): Promise<void> {
  await clearDebugStore();
}

/** drops search-index meta in kv and restarts the worker */
export async function rebuildSearchIndex(): Promise<void> {
  await kvSet("search-index", undefined);
  const { resetSearch } = await import("../search/index");
  resetSearch();
}

export async function deleteAllConversations(): Promise<void> {
  await flushPersistence().catch(() => {});
  await repo.clearStores(["convs", "messages", "artifacts", "debug"]);
  await repo.kvDeletePrefix("draft:");
  await withTx("meta", "readwrite", (tx) => {
    tx.objectStore("meta").put({ key: "pending", ids: {} } satisfies PendingRecord);
  });
  persistQueue.setPendingMirror({});
  drafts.clear();
  lru.length = 0;
  convStore.set((s) => ({ ...s, byId: {} }));
  msgStore.set({ byConv: {} });
  artifactStore.set({ byId: {} });
  uiStore.set((s) => ({ ...s, activeId: null, selection: [], lastActive: { chat: null, workspace: null }, highlight: null, artifact: { id: null, version: null } }));
  openViewTarget(uiStore.get().view);
}

/** recovery screen (P99): raw dump of every object store + the legacy key, works even when migration failed */
export async function exportRawBackup(): Promise<Blob> {
  const { buildRawBackup } = await loadExport();
  return buildRawBackup();
}

/** recovery screen: optionally writes exportRawBackup() via backup_write, then deletes and recreates the database */
export async function resetDatabase(opts: { backup: boolean }): Promise<{ backupPath?: string }> {
  let backupPath: string | undefined;
  if (opts.backup) {
    const blob = await exportRawBackup();
    const d = new Date();
    const stamp = `${localDay(d.getTime())}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
    backupPath = await call<string>("backup_write", { name: `routerchat-raw-${stamp}.json`, content: await blob.text() });
  }
  await deleteDB();
  await openDB();
  return backupPath ? { backupPath } : {};
}

/* ═════════════════════════ migration controls (recovery / "Upgrade paused" screen) */

/** "Skip for now": next bootstrapState starts with the chats migrated so far; the legacy key is kept. */
export async function skipMigration(): Promise<void> {
  const { skipMigration: skip } = await loadMigrate();
  await skip();
}

/** "Retry": resets the attempts counter so the next bootstrapState migrates again. */
export async function retryMigration(): Promise<void> {
  const { resetMigrationAttempts } = await loadMigrate();
  await resetMigrationAttempts();
}

let interruptedCommands: string[] = [];

/** Background commands recorded by the engine at quit (kv "interrupted"); returned once per launch. */
export function takeInterruptedCommands(): string[] {
  const out = interruptedCommands;
  interruptedCommands = [];
  return out;
}

/* ═════════════════════════ bootstrap */

let listenersRegistered = false;
let gcTimer: ReturnType<typeof setTimeout> | null = null;

function registerFlushListeners(): void {
  if (listenersRegistered) return;
  const d = (globalThis as { document?: Document }).document;
  const w = (globalThis as { window?: Window }).window;
  if (!d || !w) return;
  listenersRegistered = true;
  d.addEventListener("visibilitychange", () => {
    if (d.visibilityState === "hidden") void flushPersistence().catch(() => {});
  });
  w.addEventListener("pagehide", () => {
    void flushPersistence().catch(() => {});
  });
}

const WHATS_NEW_TITLE = "What's new in RouterChat 1.0";

export function whatsNewLines(failed: { title: string }[] = []): string[] {
  const lines = [
    "Chats and workspaces are now two modes: switch with the Chat / Workspace toggle at the top of the sidebar.",
    "Temperature and the other parameters moved to Tune ▸ Basics (the Parameters panel became the Tune pane).",
    "Role insert, prefill and generate from history are in the composer ⋯ menu (Developer mode is on for you).",
    "Presets are now Assistants: Library ▸ Assistants.",
    "MCP servers are Connectors: + menu ▸ Connectors, per chat.",
    "Quick ask from anywhere: turn on Ctrl+Alt+Space in Settings ▸ General.",
  ];
  if (failed.length) lines.push(`${failed.length} chat${failed.length === 1 ? "" : "s"} couldn't be upgraded and stayed in the old data: ${failed.map((f) => f.title).join(", ")}.`);
  return lines;
}

async function markInterruptedAtBoot(): Promise<void> {
  const rec = await repo.meta<PendingRecord>("pending");
  const ids = rec?.ids ? Object.keys(rec.ids) : [];
  persistQueue.setPendingMirror({});
  if (!ids.length) return;
  const rows = await repo.getMessages(ids);
  const fixed: ChatMessage[] = [];
  const convErr = new Set<string>();
  for (const r of rows) {
    if (!r || !r.pending) continue;
    const m: ChatMessage = { ...r, error: INTERRUPTED_TEXT, errorCode: "interrupted" };
    delete m.pending;
    fixed.push(m);
    convErr.add(r.convId);
  }
  const convs = await Promise.all([...convErr].map((id) => repo.getConversation(id)));
  await repo.bulk([
    { store: "messages", put: fixed },
    { store: "convs", put: convs.filter((c): c is Conversation => !!c).map((c) => ({ ...c, lastError: INTERRUPTED_TEXT })) },
    { store: "meta", put: [{ key: "pending", ids: {} } satisfies PendingRecord] },
  ]);
}

async function runGc(): Promise<void> {
  await flushPersistence().catch(() => {});
  const referenced = new Set<string>();
  const convIds = await repo.convKeys();
  const orphans: string[] = [];
  const db = await openDB();
  {
    const tx = db.transaction(["messages", "artifacts", "knowledge", "memory"], "readonly");
    const done = txDone(tx);
    await Promise.all([
      iterate(tx.objectStore("messages"), null, "next", (c) => {
        const v = c.value as ChatMessage;
        if (!convIds.has(v.convId)) orphans.push(v.id);
        else collectMessageBlobHashes(v, referenced);
      }),
      iterate(tx.objectStore("artifacts"), null, "next", (c) => void collectBlobHashes(c.value, referenced)),
      iterate(tx.objectStore("knowledge"), null, "next", (c) => void collectBlobHashes(c.value, referenced)),
      iterate(tx.objectStore("memory"), null, "next", (c) => void collectBlobHashes(c.value, referenced)),
    ]);
    await done;
  }
  // in-memory rows (incognito conversations, unflushed edits) also keep their blobs
  const mem = new Set<string>();
  for (const id in msgStore.get().byConv) {
    const byId = msgStore.get().byConv[id].byId;
    for (const mid in byId) collectMessageBlobHashes(byId[mid], mem);
  }
  for (const id in artifactStore.get().byId) collectBlobHashes(artifactStore.get().byId[id], mem);
  for (const h of mem) referenced.add(h);
  pruneMemoryOnly(mem);
  // orphan rows (conversation meta deleted, e.g. a crash during delete) are removed; skip anything in memory
  const live = new Set(Object.keys(convStore.get().byId));
  const doomed = orphans.filter((id) => {
    for (const cid of live) if (msgStore.get().byConv[cid]?.byId[id]) return false;
    return true;
  });
  if (doomed.length) await repo.bulk([{ store: "messages", del: doomed }]);
  await sweepBlobs(referenced);
}

/** Schedules the once-per-launch maintenance (GC 30 s after start, debug pruning, legacy key housekeeping). */
function scheduleMaintenance(): void {
  if (gcTimer) return;
  gcTimer = setTimeout(() => {
    idle(() => {
      void runGc().catch((e) => console.error("RouterChat: blob GC failed", e));
      void pruneDebug().catch(() => {});
      void runLegacyHousekeeping().catch(() => {});
    });
  }, 30_000);
}

/** Legacy-key backup/deletion (§3.3 item 9); the migration module is loaded only for migrated profiles. */
async function runLegacyHousekeeping(): Promise<void> {
  const schema = await repo.meta<SchemaMeta>("schema");
  if (!schema?.migratedFromV1At || schema.legacyDeleted) return;
  const { legacyHousekeeping } = await loadMigrate();
  await legacyHousekeeping({ backupWrite: isTauri() ? (name, content) => call<string>("backup_write", { name, content }) : undefined });
}

/** Runs maintenance immediately (tests, Settings ▸ Data "Clean up"). */
export async function runMaintenanceNow(): Promise<void> {
  await runGc();
  await pruneDebug();
}

/** True when bootstrap failed because the migration failed twice ("Upgrade paused" screen, no automatic retry). */
export function isMigrationPaused(e: unknown): boolean {
  return e instanceof BootstrapError && e.code === "migration_failed" && e.cause instanceof MigrationError && e.cause.paused;
}

function toBootstrapError(e: unknown): BootstrapError {
  if (e instanceof BootstrapError) return e;
  if (e instanceof DbError) return new BootstrapError(e.code, e.message, e);
  if (e instanceof MigrationError) return new BootstrapError("migration_failed", e.message, e);
  const err = e as { name?: string; message?: string };
  if (err?.name === "QuotaExceededError") return new BootstrapError("quota", "The disk is full or storage quota was exceeded.", e);
  return new BootstrapError("open_failed", err?.message ?? String(e), e);
}

/** open DB, migrate (≤ 2 attempts, §3.3), mark interrupted pending messages, load metas+library+artifacts index, restore ui layout,
 *  apply startup mode, request persistent storage, register visibilitychange/pagehide flush. Throws BootstrapError. */
export async function bootstrapState(onProgress?: (p: { done: number; total: number }) => void): Promise<void> {
  try {
    await openDB();
  } catch (e) {
    throw toBootstrapError(e);
  }
  registerFlushListeners();
  // persistence protection: persisted() every start, persist() when not yet granted (non-blocking)
  void storagePersisted().then((p) => (p ? true : requestPersistentStorage()));

  let migration: { migrated: boolean; failed: { id: string; title: string }[] } = { migrated: false, failed: [] };
  try {
    await flushPersistence().catch(() => {});
    const schema = await repo.meta<SchemaMeta>("schema");
    if (!schema || schema.version < 2 || schema.migrating) {
      const { runMigration } = await loadMigrate();
      migration = await runMigration({ onProgress, legacySettings: readLegacySettings() });
    }
  } catch (e) {
    throw toBootstrapError(e);
  }

  try {
    await markInterruptedAtBoot();
    const [convs, projects, stored, prompts, memory, artifacts, layout, interrupted] = await Promise.all([
      repo.loadConversations(),
      repo.loadProjects(),
      repo.loadAssistants(),
      repo.loadPrompts(),
      repo.loadMemory(),
      repo.loadArtifacts(),
      repo.kvGet<LayoutRecord>("layout"),
      repo.kvGet<string[]>("interrupted"),
    ]);
    const byId: Record<string, Conversation> = {};
    for (const c of convs) byId[c.id] = c;
    // keep conversations created in memory before bootstrap finished (incognito/quick)
    convStore.set((s) => ({ byId: { ...byId, ...s.byId }, loaded: true }));
    const assistants: Record<string, Assistant> = {};
    for (const a of BUILTIN_ASSISTANTS) assistants[a.id] = a;
    for (const a of stored) assistants[a.id] = a;
    const rec = <T extends { id: string }>(list: T[]) => Object.fromEntries(list.map((x) => [x.id, x])) as Record<string, T>;
    libraryStore.set({ projects: rec(projects), assistants, prompts: rec(prompts), memory: rec(memory), loaded: true });
    artifactStore.set((s) => ({ byId: { ...rec(artifacts), ...s.byId } }));
    if (Array.isArray(interrupted) && interrupted.length) {
      interruptedCommands = interrupted.filter((x) => typeof x === "string");
      await repo.kvSet("interrupted", undefined);
    }
    // restore layout
    if (layout) {
      uiStore.set((s) => ({
        ...s,
        view: layout.view === "workspace" ? "workspace" : "chat",
        lastActive: { chat: layout.lastActive?.chat ?? null, workspace: layout.lastActive?.workspace ?? null },
        sidebar: { open: layout.sidebar?.open ?? s.sidebar.open, width: layout.sidebar?.width ?? s.sidebar.width },
        inspector: {
          open: { ...s.inspector.open, ...(layout.inspector?.open ?? {}) },
          tab: { ...s.inspector.tab, ...(layout.inspector?.tab ?? {}) },
          width: layout.inspector?.width ?? s.inspector.width,
          fullscreen: false,
        },
      }));
    }
  } catch (e) {
    throw toBootstrapError(e);
  }

  // startup mode
  const s = settingsStore.get();
  const startView: ConvMode = s.startupMode === "last" ? uiStore.get().view : s.startupMode;
  uiStore.set((u) => ({ ...u, view: startView }));
  openViewTarget(startView);

  if (!s.onboardingDone) uiStore.set((u) => ({ ...u, page: { kind: "onboarding", step: 0 } }));
  if (migration.migrated) {
    if (!s.developerMode) updateSettings({ developerMode: true });
    uiStore.set((u) => ({ ...u, notice: { title: WHATS_NEW_TITLE, lines: whatsNewLines(migration.failed) } }));
  }
  scheduleMaintenance();
}

/** Test helper: reset module state between tests (stores are reset by the caller). */
export function __resetActionsState(): void {
  lru.length = 0;
  pins.clear();
  loading.clear();
  drafts.clear();
  usageCache.clear();
  usageChain = Promise.resolve();
  quitHooks.clear();
  interruptedCommands = [];
  if (layoutTimer) clearTimeout(layoutTimer);
  layoutTimer = null;
  if (gcTimer) clearTimeout(gcTimer);
  gcTimer = null;
  lastPrune = 0;
}

