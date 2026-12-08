import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnv } from "./env";
import {
  appendMessage,
  branchToNew,
  clearMessages,
  deleteConversations,
  deleteMessage,
  dequeueInput,
  enqueueInput,
  ensureMessages,
  flushPersistence,
  getPath,
  loadedConversations,
  newConversation,
  patchMessage,
  pinMessages,
  runBeforeQuitHooks,
  registerBeforeQuit,
  selectSibling,
  setActive,
  setRun,
  siblingsOf,
  updateSettings,
} from "../actions";
import { setView, pickModel, confirm, closeOverlay } from "../ui";
import { upsertAssistant, upsertProject } from "../library";
import { convStore, libraryStore, msgStore, runStore, settingsStore, uiStore } from "../stores";
import { streamStore } from "../stream";
import { convStatus, needsYouCounts, selectSidebarGroups } from "../selectors";
import { repo } from "../../storage/repo";
import { __resetStream } from "../stream";
import type { ChatMessage, Conversation } from "../../core/types";

const user = (content: string): Omit<ChatMessage, "convId" | "seq" | "parentId"> => ({ id: "", role: "user", content, createdAt: Date.now() });
const asst = (content: string, extra: Partial<ChatMessage> = {}): Omit<ChatMessage, "convId" | "seq" | "parentId"> => ({ id: "", role: "assistant", content, createdAt: Date.now(), ...extra });
const conv = (id: string): Conversation => convStore.get().byId[id];

beforeEach(async () => {
  await resetEnv();
  convStore.set({ byId: {}, loaded: true });
});

describe("newConversation reuse rule", () => {
  it("reuses the active empty conversation with identical mode/workspace/project/assistant", () => {
    const a = newConversation({ mode: "chat" });
    const b = newConversation({ mode: "chat" }, { reuseEmpty: true });
    expect(b.id).toBe(a.id);
    expect(Object.keys(convStore.get().byId)).toHaveLength(1);
  });

  it("patches the reused conversation with init", () => {
    const a = newConversation({ mode: "chat" });
    const b = newConversation({ mode: "chat", systemPrompt: "be brief" }, { reuseEmpty: true });
    expect(b.id).toBe(a.id);
    expect(conv(a.id).systemPrompt).toBe("be brief");
  });

  it("creates without reuseEmpty", () => {
    const a = newConversation({ mode: "chat" });
    const b = newConversation({ mode: "chat" });
    expect(b.id).not.toBe(a.id);
  });

  it("does not reuse a non-empty conversation", () => {
    const a = newConversation({ mode: "chat" });
    appendMessage(a.id, user("hi"));
    const b = newConversation({ mode: "chat" }, { reuseEmpty: true });
    expect(b.id).not.toBe(a.id);
  });

  it("does not reuse across mode, workspace, project, assistant or incognito", () => {
    upsertProject({ id: "p1", name: "P", instructions: "", knowledge: [], createdAt: 0, updatedAt: 0 });
    upsertAssistant({ id: "as1", name: "A", emoji: "🤖", description: "", instructions: "x", starters: [], createdAt: 0, updatedAt: 0 });
    const chat = newConversation({ mode: "chat" });
    expect(newConversation({ mode: "workspace", workspace: "C:\\w" }, { reuseEmpty: true }).id).not.toBe(chat.id);
    const ws = newConversation({ mode: "workspace", workspace: "C:\\w" });
    expect(newConversation({ mode: "workspace", workspace: "C:\\W\\" }, { reuseEmpty: true }).id).toBe(ws.id); // case-insensitive
    expect(newConversation({ mode: "workspace", workspace: "C:\\other" }, { reuseEmpty: true }).id).not.toBe(ws.id);
    const c2 = newConversation({ mode: "chat" });
    expect(newConversation({ mode: "chat", projectId: "p1" }, { reuseEmpty: true }).id).not.toBe(c2.id);
    const c3 = newConversation({ mode: "chat" });
    expect(newConversation({ mode: "chat", assistantId: "as1" }, { reuseEmpty: true }).id).not.toBe(c3.id);
    const inc = newConversation({ mode: "chat", incognito: true });
    expect(newConversation({ mode: "chat" }, { reuseEmpty: true }).id).not.toBe(inc.id);
    const plain = newConversation({ mode: "chat" });
    expect(newConversation({ mode: "chat", incognito: true }, { reuseEmpty: true }).id).not.toBe(plain.id);
  });

  it("applies defaults settings → workspace → project → assistant and never inherits", () => {
    updateSettings((s) => ({
      ...s,
      defaultModels: { chat: "openrouter:a/chat", workspace: "openrouter:a/ws" },
      defaultTools: { web: true },
      workspaces: [{ path: "C:\\w", name: "w", lastUsedAt: 1, defaultModel: "openrouter:a/wsmodel", defaultAgentMode: "auto-edit" }],
    }));
    upsertProject({ id: "p1", name: "P", instructions: "", knowledge: [], createdAt: 0, updatedAt: 0, defaultModel: "openrouter:p/model", defaultAssistantId: "as1" });
    upsertAssistant({ id: "as1", name: "A", emoji: "🤖", description: "", instructions: "x", starters: [], createdAt: 0, updatedAt: 0, model: "openrouter:as/model", tools: { web: false, computer: true } });
    const ws = newConversation({ mode: "workspace", workspace: "c:\\w" });
    expect(ws.model).toBe("openrouter:a/wsmodel");
    expect(ws.agentMode).toBe("auto-edit");
    expect(ws.tools.web).toBe(false);
    expect(ws.tools.connectors).toBe("all");
    const chat = newConversation({ mode: "chat" });
    expect(chat.model).toBe("openrouter:a/chat");
    expect(chat.tools).toEqual({ web: true, connectors: [], computer: false });
    expect(chat.workspace).toBeUndefined(); // no inheritance from the active workspace session
    const proj = newConversation({ mode: "chat", projectId: "p1" });
    expect(proj.assistantId).toBe("as1");
    expect(proj.model).toBe("openrouter:as/model");
    expect(proj.tools).toEqual({ web: false, connectors: [], computer: true });
  });
});

describe("setView target resolution", () => {
  it("opens lastActive when it exists and isn't archived", async () => {
    const a = newConversation({ mode: "chat" });
    appendMessage(a.id, user("a"));
    const w = newConversation({ mode: "workspace", workspace: "C:\\w" });
    expect(uiStore.get().view).toBe("workspace");
    setView("chat");
    expect(uiStore.get().activeId).toBe(a.id);
    setView("workspace");
    expect(uiStore.get().activeId).toBe(w.id);
  });

  it("falls back to the most recent conversation of the mode", async () => {
    const a = newConversation({ mode: "chat" });
    appendMessage(a.id, user("a"));
    const b = newConversation({ mode: "chat" });
    appendMessage(b.id, user("b"));
    convStore.set((s) => ({ ...s, byId: { ...s.byId, [b.id]: { ...s.byId[b.id], archived: true } } }));
    uiStore.set((s) => ({ ...s, lastActive: { chat: b.id, workspace: null }, view: "workspace", activeId: null }));
    setView("chat");
    expect(uiStore.get().activeId).toBe(a.id);
  });

  it("chat without conversations creates an empty chat; workspace without folders shows the first-use state", () => {
    setView("chat");
    const id = uiStore.get().activeId as string;
    expect(conv(id).mode).toBe("chat");
    setView("workspace");
    expect(uiStore.get().view).toBe("workspace");
    expect(uiStore.get().activeId).toBeNull();
    setView("chat");
    expect(uiStore.get().activeId).toBe(id);
    expect(Object.keys(convStore.get().byId)).toHaveLength(1);
  });

  it("workspace with folders but no sessions starts one in the most recent folder", () => {
    updateSettings((s) => ({ ...s, workspaces: [{ path: "C:\\old", name: "old", lastUsedAt: 1 }, { path: "C:\\new", name: "new", lastUsedAt: 2 }] }));
    setView("workspace");
    const c = conv(uiStore.get().activeId as string);
    expect(c.mode).toBe("workspace");
    expect(c.workspace).toBe("C:\\new");
  });
});

describe("tree actions", () => {
  it("append, regenerate sibling, edit-resend, select sibling deepest leaf", () => {
    const c = newConversation({ mode: "chat" });
    const u1 = appendMessage(c.id, user("q1"));
    const a1 = appendMessage(c.id, asst("a1"));
    expect(a1.parentId).toBe(u1.id);
    expect(conv(c.id).messageCount).toBe(2);
    expect(conv(c.id).preview).toBe("a1");
    // regenerate a1
    const a1b = appendMessage(c.id, { ...asst("a1b"), parentId: a1.parentId });
    expect(siblingsOf(c.id, a1b.id)).toEqual({ index: 1, count: 2, ids: [a1.id, a1b.id] });
    const u2 = appendMessage(c.id, user("q2"));
    expect(getPath(c.id).map((m) => m.id)).toEqual([u1.id, a1b.id, u2.id]);
    // select previous version of the answer → deepest leaf of a1 is a1 itself
    selectSibling(c.id, a1b.id, "prev");
    expect(conv(c.id).currentLeafId).toBe(a1.id);
    selectSibling(c.id, a1.id, "next");
    expect(conv(c.id).currentLeafId).toBe(u2.id);
    // edit-resend u1 → sibling root
    const u1b = appendMessage(c.id, { ...user("q1 edited"), parentId: u1.parentId });
    expect(u1b.parentId).toBeNull();
    expect(siblingsOf(c.id, u1b.id).count).toBe(2);
    selectSibling(c.id, u1b.id, 0);
    expect(conv(c.id).currentLeafId).toBe(u2.id);
    expect(getPath(c.id)).toBe(getPath(c.id)); // memoized identity
  });

  it("delete re-parents children and undo restores", () => {
    const c = newConversation({ mode: "chat" });
    const u1 = appendMessage(c.id, user("q1"));
    const a1 = appendMessage(c.id, asst("a1"));
    const u2 = appendMessage(c.id, user("q2"));
    const r = deleteMessage(c.id, a1.id);
    expect(msgStore.get().byConv[c.id].byId[u2.id].parentId).toBe(u1.id);
    expect(getPath(c.id).map((m) => m.id)).toEqual([u1.id, u2.id]);
    expect(conv(c.id).messageCount).toBe(2);
    r.undo();
    expect(getPath(c.id).map((m) => m.id)).toEqual([u1.id, a1.id, u2.id]);
    expect(conv(c.id).messageCount).toBe(3);
    // deleting the leaf moves the leaf to its parent
    deleteMessage(c.id, u2.id);
    expect(conv(c.id).currentLeafId).toBe(a1.id);
  });

  it("compaction root and clear with undo", async () => {
    const c = newConversation({ mode: "chat" });
    appendMessage(c.id, user("q1"));
    appendMessage(c.id, asst("a1"));
    const s = appendMessage(c.id, { ...user("summary"), summary: true, parentId: null });
    expect(getPath(c.id).map((m) => m.id)).toEqual([s.id]);
    expect(siblingsOf(c.id, s.id).count).toBe(2);
    const r = clearMessages(c.id);
    expect(conv(c.id).messageCount).toBe(0);
    expect(getPath(c.id)).toEqual([]);
    r.undo();
    await new Promise((res) => setTimeout(res, 0));
    expect(conv(c.id).messageCount).toBe(3);
    expect(conv(c.id).currentLeafId).toBe(s.id);
  });

  it("patchMessage updates totals and preview; branchToNew copies the path", async () => {
    const c = newConversation({ mode: "chat" });
    const u = appendMessage(c.id, user("q"));
    const a = appendMessage(c.id, asst("", { pending: true }));
    patchMessage(c.id, a.id, { content: "answer", pending: undefined, stats: { cost: 0.5, promptTokens: 100, completionTokens: 20 } });
    expect(conv(c.id).totalCost).toBe(0.5);
    expect(conv(c.id).totalTokens).toBe(120);
    expect(conv(c.id).lastContextTokens).toBe(120);
    expect(conv(c.id).preview).toBe("answer");
    expect(msgStore.get().byConv[c.id].byId[a.id].pending).toBeUndefined();
    const b = branchToNew(c.id, a.id);
    expect(b.id).not.toBe(c.id);
    const path = getPath(b.id);
    expect(path.map((m) => m.content)).toEqual(["q", "answer"]);
    expect(path[0].id).not.toBe(u.id);
    expect(path[1].turnId).toBe(path[0].turnId ?? path[1].turnId);
    expect(uiStore.get().activeId).toBe(b.id);
  });

  it("persists rows, reloads them and marks pending rows interrupted on load", async () => {
    const c = newConversation({ mode: "chat" });
    appendMessage(c.id, user("q"));
    const a = appendMessage(c.id, asst("partial", { pending: true }));
    await flushPersistence();
    // simulate a fresh start: drop in-memory messages
    msgStore.set({ byConv: {} });
    await ensureMessages(c.id);
    const m = msgStore.get().byConv[c.id].byId[a.id];
    expect(m.pending).toBeUndefined();
    expect(m.errorCode).toBe("interrupted");
    expect(m.content).toBe("partial");
    expect((await repo.loadMessages(c.id)).length).toBe(2);
  });

  it("incognito conversations are never persisted", async () => {
    const c = newConversation({ mode: "chat", incognito: true });
    appendMessage(c.id, user("secret"));
    await flushPersistence();
    expect(await repo.getConversation(c.id)).toBeUndefined();
    expect(await repo.loadMessages(c.id)).toEqual([]);
  });

  it("deleteConversations removes rows and undo restores them", async () => {
    const c = newConversation({ mode: "chat" });
    appendMessage(c.id, user("q"));
    await flushPersistence();
    msgStore.set({ byConv: {} });
    const r = deleteConversations([c.id]);
    expect(conv(c.id)).toBeUndefined();
    await flushPersistence();
    expect(await repo.getConversation(c.id)).toBeUndefined();
    expect(await repo.loadMessages(c.id)).toEqual([]);
    r.undo();
    await new Promise((res) => setTimeout(res, 10));
    await flushPersistence();
    expect(conv(c.id)).toBeDefined();
    expect((await repo.loadMessages(c.id)).length).toBe(1);
  });
});

describe("LRU and pins", () => {
  it("keeps at most 5 loaded conversations, never evicting pinned/running ones", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const c = newConversation({ mode: "chat" });
      appendMessage(c.id, user(`m${i}`));
      ids.push(c.id);
      if (i === 0) pinMessages(c.id, "remote", true);
      if (i === 1) setRun(c.id, { convId: c.id, status: "running", turnId: "t", startedAt: 0, step: 0, maxSteps: 1 });
    }
    await setActive(ids[7]);
    const loaded = Object.keys(msgStore.get().byConv);
    expect(loaded).toContain(ids[0]);
    expect(loaded).toContain(ids[1]);
    expect(loaded).toContain(ids[7]);
    expect(loaded.length).toBeLessThanOrEqual(5 + 0);
    expect(loadedConversations().length).toBe(loaded.length);
    setRun(ids[1], null);
    pinMessages(ids[0], "remote", false);
    expect(Object.keys(msgStore.get().byConv).length).toBeLessThanOrEqual(5);
  });
});

describe("run state, selectors, quit hooks", () => {
  it("queue and needs-you", () => {
    const c = newConversation({ mode: "workspace", workspace: "C:\\w" });
    enqueueInput(c.id, { id: "q1", text: "a", attachments: [], createdAt: 1 });
    enqueueInput(c.id, { id: "q2", text: "b", attachments: [], createdAt: 2 });
    expect(dequeueInput(c.id)?.id).toBe("q1");
    expect(dequeueInput(c.id, "q2")?.id).toBe("q2");
    expect(dequeueInput(c.id)).toBeUndefined();
    convStore.set((s) => ({ ...s, byId: { ...s.byId, [c.id]: { ...s.byId[c.id], plan: { msgId: "m", markdown: "p", status: "pending", createdAt: 1 } } } }));
    expect(convStatus(c.id)).toBe("needs-you");
    expect(needsYouCounts()).toEqual({ chat: 0, workspace: 1 });
  });

  it("sidebar groups by project, pinned and date", () => {
    upsertProject({ id: "p1", name: "Thesis", instructions: "", knowledge: [], createdAt: 0, updatedAt: 0 });
    const a = newConversation({ mode: "chat", projectId: "p1" });
    const b = newConversation({ mode: "chat", pinned: true });
    const c = newConversation({ mode: "chat" });
    const args = [convStore.get(), settingsStore.get(), libraryStore.get(), runStore.get()] as const;
    const groups = selectSidebarGroups("chat", ...args, { showArchived: false });
    expect(groups[0]).toMatchObject({ kind: "project", projectId: "p1", convIds: [a.id] });
    expect(groups[1]).toMatchObject({ kind: "pinned", convIds: [b.id] });
    expect(groups[2]).toMatchObject({ kind: "date", title: "Today", convIds: [c.id] });
    expect(selectSidebarGroups("chat", ...args, { showArchived: false })).toBe(groups);
  });

  it("runBeforeQuitHooks runs all hooks with a timeout and never throws", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    registerBeforeQuit(() => void order.push("sync"));
    registerBeforeQuit(async () => {
      throw new Error("boom");
    });
    const un = registerBeforeQuit(() => new Promise<void>(() => {}));
    const p = runBeforeQuitHooks();
    await vi.advanceTimersByTimeAsync(2100);
    await p;
    expect(order).toEqual(["sync"]);
    un();
    vi.useRealTimers();
  });
});

describe("ui promises", () => {
  it("pickModel resolves on pick, null on close; confirm resolves false on close", async () => {
    const p1 = pickModel("utility");
    const o = uiStore.get().overlay;
    expect(o?.kind).toBe("model-picker");
    if (o?.kind === "model-picker") o.onPick?.("openrouter:x/y");
    await expect(p1).resolves.toBe("openrouter:x/y");
    expect(uiStore.get().overlay).toBeNull();
    const p2 = pickModel("utility");
    closeOverlay();
    await expect(p2).resolves.toBeNull();
    const p3 = confirm({ title: "t", message: "m", confirmLabel: "OK" });
    closeOverlay();
    await expect(p3).resolves.toBe(false);
    const p4 = confirm({ title: "t", message: "m", confirmLabel: "OK" });
    const o4 = uiStore.get().overlay;
    if (o4?.kind === "confirm") o4.onConfirm();
    await expect(p4).resolves.toBe(true);
  });
});

describe("streamStore flush", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  afterEach(() => {
    delete g.document;
    delete g.requestAnimationFrame;
    __resetStream();
  });

  function stubDocument(state: "visible" | "hidden") {
    const listeners: (() => void)[] = [];
    const doc = {
      visibilityState: state,
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === "visibilitychange") listeners.push(fn);
      },
    };
    g.document = doc;
    return {
      set(s: "visible" | "hidden") {
        doc.visibilityState = s;
        for (const f of listeners) f();
      },
    };
  }

  it("uses requestAnimationFrame while visible", async () => {
    stubDocument("visible");
    const frames: (() => void)[] = [];
    g.requestAnimationFrame = vi.fn((cb: () => void) => frames.push(cb));
    const seen: string[][] = [];
    streamStore.onAny((ids) => seen.push(ids));
    streamStore.begin("c", "m1");
    streamStore.push("m1", { content: "a" });
    streamStore.push("m1", { content: "b" });
    expect(g.requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);
    frames.shift()?.();
    expect(seen).toEqual([["m1"]]);
    expect(streamStore.get("m1")?.content).toBe("ab");
  });

  it("switches to a MessageChannel when the document is hidden", async () => {
    const vis = stubDocument("visible");
    const frames: (() => void)[] = [];
    g.requestAnimationFrame = vi.fn((cb: () => void) => frames.push(cb));
    g.cancelAnimationFrame = vi.fn();
    let flushes = 0;
    streamStore.onFlush(() => flushes++);
    streamStore.begin("c", "m2");
    expect(g.requestAnimationFrame).toHaveBeenCalledTimes(1);
    vis.set("hidden"); // pending rAF moves to the channel
    await new Promise((r) => setTimeout(r, 5));
    expect(flushes).toBe(1);
    streamStore.push("m2", { content: "x" });
    expect(g.requestAnimationFrame).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 5));
    expect(flushes).toBe(2);
    expect(streamStore.get("m2")?.content).toBe("x");
    delete g.cancelAnimationFrame;
  });

  it("get() returns a new snapshot per version and the same object otherwise", () => {
    stubDocument("hidden");
    streamStore.begin("c", "m3");
    const a = streamStore.get("m3");
    expect(streamStore.get("m3")).toBe(a);
    streamStore.push("m3", { content: "x", images: ["data:"] });
    const b = streamStore.get("m3");
    expect(b).not.toBe(a);
    expect(b?.images).toEqual(["data:"]);
    expect(b?.firstTokenAt).toBeDefined();
    streamStore.end("m3");
    expect(streamStore.get("m3")).toBeUndefined();
  });
});
