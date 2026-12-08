import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLocalStorage, putLegacy, resetEnv } from "../../state/__tests__/env";
import {
  __resetActionsState,
  appendMessage,
  bootstrapState,
  exportAll,
  exportConversation,
  exportRawBackup,
  flushPersistence,
  getDebug,
  getPath,
  importFile,
  ingestBytes,
  ingestDataUrl,
  ingestToolMeta,
  newConversation,
  queryUsage,
  readBlobText,
  recordUsage,
  resolveBlobForApi,
  saveDebug,
  saveDraft,
  loadDraft,
  upsertArtifact,
  updateSettings,
  kvGet,
  kvSet,
  applyScreenshotRetention,
  runMaintenanceNow,
} from "../../state/actions";
import { upsertAssistant, upsertProject, upsertPrompt, putKnowledgeChunks } from "../../state/library";
import { convStore, libraryStore, msgStore, uiStore, settingsStore } from "../../state/stores";
import { persistQueue } from "../persistQueue";
import { openDB, getAll } from "../db";
import { repo } from "../repo";
import { pruneDebug, FULL_CAP, type DebugRecord } from "../debug";
import { REDACTED } from "../export";
import type { BlobRecord } from "../blobs";
import type { ChatMessage } from "../../core/types";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const user = (content: string, extra: Partial<ChatMessage> = {}) => ({ id: "", role: "user" as const, content, createdAt: Date.now(), ...extra });
const asst = (content: string, extra: Partial<ChatMessage> = {}) => ({ id: "", role: "assistant" as const, content, createdAt: Date.now(), ...extra });

beforeEach(async () => {
  await resetEnv();
  convStore.set({ byId: {}, loaded: true });
});
afterEach(() => __resetActionsState());

describe("PersistQueue", () => {
  it("batches many dirty rows into one readwrite transaction per flush", async () => {
    const c = newConversation({ mode: "chat" });
    for (let i = 0; i < 30; i++) appendMessage(c.id, user(`m${i}`));
    const db = await openDB();
    const spy = vi.spyOn(db, "transaction");
    const before = persistQueue.flushCount;
    await flushPersistence();
    const rw = spy.mock.calls.filter((call) => call[1] === "readwrite");
    expect(rw).toHaveLength(1);
    expect(persistQueue.flushCount).toBe(before + 1);
    expect((await repo.loadMessages(c.id)).length).toBe(30);
    expect((await repo.getConversation(c.id))?.messageCount).toBe(30);
    spy.mockRestore();
  });

  it("tracks pending rows so bootstrap can mark them interrupted", async () => {
    const c = newConversation({ mode: "chat" });
    appendMessage(c.id, user("q"));
    const a = appendMessage(c.id, asst("half", { pending: true }));
    await flushPersistence();
    expect((await repo.meta<{ ids: Record<string, string> }>("pending"))?.ids).toEqual({ [a.id]: c.id });
    // restart
    __resetActionsState();
    convStore.set({ byId: {}, loaded: false });
    msgStore.set({ byConv: {} });
    await bootstrapState();
    const row = (await repo.loadMessages(c.id)).find((m) => m.id === a.id) as ChatMessage;
    expect(row.pending).toBeUndefined();
    expect(row.errorCode).toBe("interrupted");
    expect(row.content).toBe("half");
    expect(convStore.get().byId[c.id].lastError).toMatch(/Interrupted/);
    expect((await repo.meta<{ ids: Record<string, string> }>("pending"))?.ids).toEqual({});
  });
});

describe("blobs", () => {
  it("dedupes identical content and resolves for the API without fetch", async () => {
    const r1 = await ingestDataUrl(PNG);
    const r2 = await ingestDataUrl(PNG);
    expect(r1).toBe(r2);
    expect((await getAll<BlobRecord>("blobs")).length).toBe(1);
    expect(await resolveBlobForApi(r1)).toBe(PNG);
    expect(await resolveBlobForApi("https://x/y.png")).toBe("https://x/y.png");
    const t = await ingestBytes(new TextEncoder().encode("hello snapshot").buffer as ArrayBuffer, "text/plain", { gzip: true });
    expect(await readBlobText(t)).toBe("hello snapshot");
  });

  it("memory-only blobs never reach IndexedDB", async () => {
    const r = await ingestDataUrl("data:text/plain;base64,c2VjcmV0", { memoryOnly: true });
    expect((await getAll<BlobRecord>("blobs")).length).toBe(0);
    expect(await resolveBlobForApi(r)).toBe("data:text/plain;base64,c2VjcmV0");
  });

  it("ingestToolMeta moves snapshots to gzip blobs with hunks", async () => {
    const meta = await ingestToolMeta({ path: "a.ts", created: false, previous: "a\nb\n", after: "a\nc\n" } as never);
    expect(meta?.previousRef).toMatch(/^rcblob:/);
    expect(meta?.hunks?.length).toBeGreaterThan(0);
    expect(meta?.added).toBe(1);
    expect(await readBlobText(String(meta?.afterRef))).toBe("a\nc\n");
    const created = await ingestToolMeta({ path: "n.ts", created: true, previous: null, after: "x" } as never);
    expect(created?.previousRef).toBeNull();
  });
});

describe("screenshot retention and GC", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  afterEach(() => {
    delete g.createImageBitmap;
    delete g.OffscreenCanvas;
  });

  it("replaces full screenshots beyond keepFullScreenshots with thumbnails", async () => {
    g.createImageBitmap = async () => ({ width: 1280, height: 800, close() {} });
    g.OffscreenCanvas = class {
      constructor(
        public w: number,
        public h: number,
      ) {}
      getContext() {
        return { fillStyle: "", fillRect() {}, drawImage() {} };
      }
      async convertToBlob() {
        return new Blob([new Uint8Array([9, this.w, this.h])], { type: "image/jpeg" });
      }
    };
    updateSettings((s) => ({ ...s, computer: { ...s.computer, keepFullScreenshots: 2 } }));
    const c = newConversation({ mode: "chat" });
    const refs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const ref = await ingestBytes(new Uint8Array([1, 2, 3, i]).buffer as ArrayBuffer, "image/jpeg", { thumb: false });
      refs.push(ref);
      appendMessage(c.id, { id: "", role: "tool", content: "shot", createdAt: i, toolName: "computer", toolStatus: "ok", toolImages: [ref] });
    }
    await applyScreenshotRetention(c.id);
    const rows = Object.values(msgStore.get().byConv[c.id].byId).sort((a, b) => a.seq - b.seq);
    expect(rows[3].toolImages).toEqual([refs[3]]);
    expect(rows[2].toolImages).toEqual([refs[2]]);
    expect(rows[1].toolImages?.[0]).not.toBe(refs[1]);
    expect(rows[0].toolImages?.[0]).toMatch(/^rcblob:/);
    expect(rows[0].toolImages?.[0]).not.toBe(refs[0]);
  });

  it("GC sweeps unreferenced old blobs and orphan rows, keeping referenced ones", async () => {
    const c = newConversation({ mode: "chat" });
    const keep = await ingestDataUrl(PNG);
    appendMessage(c.id, user("x", { attachments: [{ id: "a", kind: "image", name: "p", mime: "image/png", size: 1, dataUrl: keep }] }));
    const old = Date.now() - 2 * 3600_000;
    const rec = (hash: string, createdAt: number): BlobRecord => ({ hash, mime: "text/plain", size: 1, data: new Blob(["x"]), createdAt });
    await repo.bulk([
      { store: "blobs", put: [rec("a".repeat(64), old), rec("b".repeat(64), Date.now())] },
      { store: "messages", put: [{ id: "orphan", convId: "gone", parentId: null, seq: 0, role: "user", content: "", createdAt: 0 }] },
    ]);
    await repo.bulk([{ store: "blobs", put: [{ ...(((await getAll<BlobRecord>("blobs")).find((b) => `rcblob:${b.hash}` === keep)) as BlobRecord), createdAt: old }] }]);
    await flushPersistence();
    await runMaintenanceNow();
    const hashes = (await getAll<BlobRecord>("blobs")).map((b) => b.hash);
    expect(hashes).toContain(keep.slice(7));
    expect(hashes).toContain("b".repeat(64));
    expect(hashes).not.toContain("a".repeat(64));
    expect((await repo.getMessages(["orphan"]))[0]).toBeUndefined();
  });
});

describe("drafts, kv, usage, debug", () => {
  it("drafts and kv round trip", async () => {
    const c = newConversation({ mode: "chat" });
    saveDraft(c.id, "half typed");
    expect(await loadDraft(c.id)).toBe("half typed");
    await flushPersistence();
    __resetActionsState();
    expect(await loadDraft(c.id)).toBe("half typed");
    await kvSet("catalog:x", { a: 1 });
    expect(await kvGet("catalog:x")).toEqual({ a: 1 });
  });

  it("usage rows accumulate per day/ref/project", async () => {
    const c = newConversation({ mode: "chat", model: "openrouter:a/b" });
    const m = appendMessage(c.id, asst("x", { stats: { ref: "openrouter:a/b", providerId: "openrouter", promptTokens: 10, completionTokens: 5, cost: 0.1 } }));
    recordUsage(c.id, m);
    recordUsage(c.id, { ...m, stats: { ...m.stats, cost: 0.2, costEstimated: true } });
    const rows = await queryUsage("2000-01-01", "2999-12-31");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requests: 2, promptTokens: 20, completionTokens: 10, estimated: true, ref: "openrouter:a/b", providerId: "openrouter" });
    expect(rows[0].cost).toBeCloseTo(0.3);
  });

  it("debug records: ring, store, downgrade beyond the cap", async () => {
    const c = newConversation({ mode: "chat" });
    const m = appendMessage(c.id, asst("x"));
    saveDebug(c.id, m.id, { url: "u", body: { model: "m", messages: [1, 2, 3], tools: [{ function: { name: "t" } }] } }, { id: "r", choices: [{ message: { content: "secret" }, finish_reason: "stop" }] });
    expect((await getDebug(m.id))?.full).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    const recs: DebugRecord[] = [];
    for (let i = 0; i < FULL_CAP + 5; i++) recs.push({ msgId: `d${i}`, convId: c.id, createdAt: i, full: true, request: { body: { model: "m", messages: [] } }, response: { choices: [] }, size: 10 });
    await repo.bulk([{ store: "debug", put: recs }]);
    const res = await pruneDebug();
    expect(res.downgraded).toBeGreaterThanOrEqual(5);
    const d0 = await getDebug("d0");
    expect(d0?.full).toBe(false);
    expect(d0?.request).toMatchObject({ model: "m", messageCount: 0 });
  });
});

async function seedRich() {
  updateSettings((s) => ({
    ...s,
    mcpServers: [{ id: "m1", name: "gh", enabled: true, transport: "http", url: "https://h", headers: { Authorization: "Bearer SECRET-HEADER" }, env: { TOKEN: "SECRET-ENV" }, approval: "ask" }],
    providers: [{ id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true, headers: { "X-Secret": "SECRET-PROVIDER" } }],
  }));
  upsertProject({ id: "p1", name: "Thesis", instructions: "cite", knowledge: [], createdAt: 1, updatedAt: 1 });
  upsertAssistant({ id: "as1", name: "Mine", emoji: "🦊", description: "", instructions: "be nice", starters: [], createdAt: 1, updatedAt: 1 });
  upsertPrompt({ id: "pr1", name: "Commit", body: "{{diff}}", tags: [], createdAt: 1, updatedAt: 1 });
  await putKnowledgeChunks("p1", "f1", [{ id: "k1", projectId: "p1", fileId: "f1", index: 0, text: "chunk", tokens: 2 }]);
  const c = newConversation({ mode: "chat", projectId: "p1" });
  const u = appendMessage(c.id, user("question", { attachments: [{ id: "a", kind: "image", name: "p.png", mime: "image/png", size: 70, dataUrl: await ingestDataUrl(PNG) }] }));
  const a1 = appendMessage(c.id, asst("answer one"));
  appendMessage(c.id, { ...asst("answer two"), parentId: u.id }); // regenerated sibling
  upsertArtifact({ id: "art1", convId: c.id, title: "Page", type: "html", versions: [{ content: "<p>x</p>", msgId: a1.id, createdAt: 1 }], createdAt: 1, updatedAt: 1 });
  const w = newConversation({ mode: "workspace", workspace: "C:\\w" });
  appendMessage(w.id, user("ws task"));
  await flushPersistence();
  return { c, w, u, a1 };
}

describe("export / import", () => {
  it("v2 export round trip keeps branches and library; contains no MCP/provider secrets", async () => {
    const { c } = await seedRich();
    const blob = await exportAll();
    const text = await blob.text();
    const json = JSON.parse(text);
    expect(json.format).toBe("routerchat-backup");
    expect(json.version).toBe(2);
    expect(text).not.toContain("SECRET-HEADER");
    expect(text).not.toContain("SECRET-ENV");
    expect(text).not.toContain("SECRET-PROVIDER");
    expect(json.settings.mcpServers[0].headers.Authorization).toBe(REDACTED);
    expect(json.settings.mcpServers[0].env.TOKEN).toBe(REDACTED);
    expect(json.settings.remote).toBeUndefined();
    expect(json.assistants.map((a: { id: string }) => a.id)).toEqual(["as1"]);
    expect(text).toContain("data:image/png;base64,");
    // import into a fresh profile
    await resetEnv();
    convStore.set({ byId: {}, loaded: true });
    const counts = await importFile(new File([text], "backup.json"));
    expect(counts).toMatchObject({ conversations: 2, assistants: 1, prompts: 1, projects: 1, skipped: 0 });
    const imported = convStore.get().byId[c.id];
    expect(imported).toBeDefined();
    expect(imported.projectId).toBe("p1");
    const rows = await repo.loadMessages(c.id);
    expect(rows).toHaveLength(3);
    const root = rows.find((r) => r.parentId === null) as ChatMessage;
    expect(rows.filter((r) => r.parentId === root.id)).toHaveLength(2);
    expect(root.attachments?.[0].dataUrl).toMatch(/^rcblob:/);
    expect(libraryStore.get().projects.p1.name).toBe("Thesis");
    expect(libraryStore.get().assistants.as1.emoji).toBe("🦊");
    expect((await repo.loadKnowledge("p1")).length).toBe(1);
    expect((await repo.loadArtifacts())[0].convId).toBe(c.id);
  });

  it("importing the same file twice never overwrites", async () => {
    await seedRich();
    const text = await (await exportAll()).text();
    const before = Object.keys(convStore.get().byId).length;
    const counts = await importFile(new File([text], "b.json"));
    expect(counts.conversations).toBe(2);
    expect(counts.skipped).toBe(3); // project, assistant and prompt already exist
    expect(Object.keys(convStore.get().byId).length).toBe(before + 2);
    const again = await importFile(new File([text], "b.json"));
    expect(again.conversations).toBe(2);
    expect(Object.keys(convStore.get().byId).length).toBe(before + 4);
    const msgs = await getAll<ChatMessage>("messages");
    expect(new Set(msgs.map((m) => m.id)).size).toBe(msgs.length);
  });

  it("compatible export is the linear v0.3 shape and re-imports", async () => {
    const { c } = await seedRich();
    const json = JSON.parse(await (await exportAll({ compatible: true })).text());
    expect(json.version).toBe(1);
    const conv = json.conversations.find((x: { id: string }) => x.id === c.id);
    expect(conv.messages).toHaveLength(2); // current path only
    expect(conv.model).toBe("openai/gpt-4o-mini");
    expect(conv.messages[0].parentId).toBeUndefined();
    await resetEnv();
    convStore.set({ byId: {}, loaded: true });
    const counts = await importFile(new File([JSON.stringify(json)], "old.json"));
    expect(counts.conversations).toBe(2);
    expect(convStore.get().byId[c.id].model).toBe("openrouter:openai/gpt-4o-mini");
  });

  it("per-conversation Markdown and JSON exports; raw backup", async () => {
    const { c } = await seedRich();
    const md = await (await exportConversation(c.id, "markdown")).text();
    expect(md).toContain("# New chat");
    expect(md).toContain("answer two");
    expect(md).not.toContain("answer one"); // other branch
    const js = JSON.parse(await (await exportConversation(c.id, "json")).text());
    expect(js.format).toBe("routerchat-conversation");
    expect(js.conversation.messages).toHaveLength(3);
    const raw = JSON.parse(await (await exportRawBackup()).text());
    expect(raw.format).toBe("routerchat-raw");
    expect(raw.convs.length).toBe(2);
    expect(raw.blobs[0].dataBase64).toBeTruthy();
  });

  it("HTML export is a self-contained document", async () => {
    const { c } = await seedRich();
    const html = await (await exportConversation(c.id, "html")).text();
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).toContain("answer two");
    expect(html).toContain("data:image/png;base64,");
  }, 15_000);
});

describe("bootstrapState", () => {
  it("migrates a v0.3 profile, shows What's new, turns Developer mode on and opens a chat", async () => {
    const ls = installLocalStorage();
    ls.setItem("routerchat.settings.v1", JSON.stringify({ apiKey: "sk-or-1", defaultModel: "openai/gpt-4o", presets: [{ id: "pre", name: "Old preset", systemPrompt: "x", params: { enabled: {}, values: {}, extraBody: "" } }] }));
    const { loadSettings } = await import("../settings");
    settingsStore.set(loadSettings());
    await putLegacy([
      { id: "old1", title: "Old chat", model: "openai/gpt-4o", systemPrompt: "", params: { enabled: {}, values: {}, extraBody: "" }, createdAt: 1, updatedAt: 2, messages: [{ id: "o1", role: "user", content: "hi", createdAt: 1 }] },
    ]);
    convStore.set({ byId: {}, loaded: false });
    const progress: number[] = [];
    await bootstrapState((p) => progress.push(p.done));
    expect(progress[progress.length - 1]).toBe(1);
    expect(convStore.get().loaded).toBe(true);
    expect(convStore.get().byId.old1.model).toBe("openrouter:openai/gpt-4o");
    expect(uiStore.get().notice?.title).toMatch(/What's new/);
    expect(settingsStore.get().developerMode).toBe(true);
    expect(settingsStore.get().onboardingDone).toBe(true);
    expect(uiStore.get().page.kind).toBe("app");
    expect(uiStore.get().activeId).toBe("old1");
    expect(libraryStore.get().assistants.pre.name).toBe("Old preset");
    expect(Object.keys(libraryStore.get().assistants).filter((k) => k.startsWith("builtin:"))).toHaveLength(8);
    await new Promise((r) => setTimeout(r, 0));
    expect(getPath("old1").map((m) => m.content)).toEqual(["hi"]);
  });

  it("fresh profile shows onboarding and a new empty chat", async () => {
    await bootstrapState();
    expect(uiStore.get().page).toEqual({ kind: "onboarding", step: 0 });
    expect(uiStore.get().notice).toBeNull();
    const id = uiStore.get().activeId as string;
    expect(convStore.get().byId[id].messageCount).toBe(0);
  });

  it("restores layout and the last active conversation per startup mode", async () => {
    const a = newConversation({ mode: "workspace", workspace: "C:\\w" });
    appendMessage(a.id, user("x"));
    await flushPersistence();
    __resetActionsState();
    convStore.set({ byId: {}, loaded: false });
    msgStore.set({ byConv: {} });
    uiStore.set((s) => ({ ...s, view: "chat", activeId: null, lastActive: { chat: null, workspace: null }, sidebar: { open: true, width: 1 } }));
    await bootstrapState();
    expect(uiStore.get().view).toBe("workspace");
    expect(uiStore.get().activeId).toBe(a.id);
  });
});
