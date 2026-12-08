import { beforeEach, describe, expect, it } from "vitest";
import { putLegacy, resetEnv } from "../../state/__tests__/env";
import { convertLegacyConversation, legacyHousekeeping, makeCollectingIngest, runMigration, MigrationError, UPGRADE_NOTICE, type ConvertCtx } from "../migrate";
import { repo, type SchemaMeta } from "../repo";
import { getBlobRecord, readBlobText, type BlobRecord } from "../blobs";
import { getAll } from "../db";
import type { DebugRecord } from "../debug";
import type { ChatMessage } from "../../core/types";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function legacyFixture() {
  return [
    {
      id: "c1",
      title: "Fix the build",
      model: "openai/gpt-4o",
      systemPrompt: "sys",
      params: { enabled: { "plugin.web": true, temperature: true }, values: { temperature: 0.2 }, extraBody: "" },
      createdAt: 1000,
      updatedAt: 5000,
      workspace: "C:\\code\\app",
      agentMode: "ask",
      alwaysAllow: ["run_command", "write_file"],
      todos: [{ content: "a", status: "completed" }],
      computerUse: true,
      messages: [
        { id: "m1", role: "user", content: "please fix", createdAt: 1001, attachments: [{ id: "a1", kind: "image", name: "x.png", mime: "image/png", size: 70, dataUrl: PNG }] },
        {
          id: "m2",
          role: "assistant",
          content: "",
          createdAt: 1002,
          toolCalls: [{ id: "call1", type: "function", function: { name: "write_file", arguments: "{}" } }],
          stats: { cost: 0.01, promptTokens: 100, completionTokens: 10 },
          debug: { request: { model: "openai/gpt-4o", messages: [1, 2], tools: [{ function: { name: "write_file" } }] }, response: { id: "gen1" } },
        },
        { id: "m3", role: "tool", content: "ok", createdAt: 1003, toolCallId: "call1", toolName: "write_file", toolStatus: "ok", toolMeta: { path: "a.txt", created: false, previous: "old\n", after: "new\n" } },
        { role: "assistant", content: "done (no id)", createdAt: 1004, images: ["data:image/png;base64,@@@not-base64@@@", "https://x/y.png"] },
        { id: "m5", role: "assistant", content: "partial", createdAt: 1005, pending: true },
      ],
    },
    {
      id: "c2",
      title: "New chat",
      model: "anthropic/claude-3.5-sonnet",
      systemPrompt: "",
      params: { enabled: {}, values: {}, extraBody: "" },
      createdAt: 2000,
      updatedAt: 3000,
      mcpOff: false,
      messages: [
        { id: "m1", role: "user", content: "duplicate id across conversations", createdAt: 2001 },
        { id: "z2", role: "assistant", content: "hello", createdAt: 2002 },
      ],
    },
  ];
}

function ctxFor(collector = new Map<string, BlobRecord>()): ConvertCtx {
  const taken = new Set<string>();
  const convTaken = new Set<string>();
  let n = 0;
  return {
    now: 9999,
    uid: () => `gen-${++n}`,
    idTaken: (id) => taken.has(id),
    markTaken: (id) => void taken.add(id),
    convIdTaken: (id) => convTaken.has(id),
    markConvTaken: (id) => void convTaken.add(id),
    keepFullDebug: () => true,
    legacySettings: { mcpServers: [{ id: "s", name: "fs", enabled: true, transport: "stdio" }] },
    ...makeCollectingIngest(collector, 9999),
  };
}

describe("conversation migration mapping (pure)", () => {
  it("maps mode, tools, refs, turnId, tree and denormalised fields", async () => {
    const collector = new Map<string, BlobRecord>();
    const ctx = ctxFor(collector);
    const [l1, l2] = legacyFixture();
    const r1 = await convertLegacyConversation(l1, ctx);
    const r2 = await convertLegacyConversation(l2, ctx);
    const c = r1.conv;
    expect(c.id).toBe("c1");
    expect(c.mode).toBe("workspace");
    expect(c.tools).toEqual({ web: true, connectors: "all", computer: true });
    expect(c.params.enabled["plugin.web"]).toBe(false);
    expect(c.model).toBe("openrouter:openai/gpt-4o");
    expect(c.titleSource).toBe("auto");
    expect(c.alwaysAllow).toEqual(["run_command", "write_file"]); // legacy run_command = all commands, kept as-is
    const ms = r1.messages;
    // 5 legacy rows + 1 notice row for the malformed data URL
    expect(ms).toHaveLength(6);
    expect(ms.map((m) => m.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(ms[0].parentId).toBeNull();
    for (let i = 1; i < ms.length; i++) expect(ms[i].parentId).toBe(ms[i - 1].id);
    expect(c.currentLeafId).toBe(ms[5].id);
    expect(ms[5]).toMatchObject({ role: "system", notice: true, content: UPGRADE_NOTICE });
    expect(ms[0].turnId).toBe("m1");
    expect(ms[1].turnId).toBe("m1");
    expect(ms[2].turnId).toBe("m1");
    // missing id filled
    expect(ms[3].id).toMatch(/^gen-/);
    // attachments → blob refs; malformed data URL kept inline; https passes through
    expect(ms[0].attachments?.[0].dataUrl).toMatch(/^rcblob:[0-9a-f]{64}$/);
    expect(ms[3].images?.[0]).toBe("data:image/png;base64,@@@not-base64@@@");
    expect(ms[3].images?.[1]).toBe("https://x/y.png");
    // snapshots → gzip blobs + hunks
    const meta = ms[2].toolMeta as Record<string, unknown>;
    expect(meta.previous).toBeUndefined();
    expect(meta.after).toBeUndefined();
    expect(String(meta.previousRef)).toMatch(/^rcblob:/);
    expect(String(meta.afterRef)).toMatch(/^rcblob:/);
    expect(meta.added).toBe(1);
    expect(meta.removed).toBe(1);
    const prevRec = collector.get(String(meta.previousRef).slice(7));
    expect(prevRec?.gzip).toBe(true);
    // pending → interrupted
    expect(ms[4]).toMatchObject({ errorCode: "interrupted", content: "partial" });
    expect(ms[4].pending).toBeUndefined();
    // debug
    expect(ms[1].hasDebug).toBe(true);
    expect(r1.debug).toHaveLength(1);
    expect(r1.debug[0].full).toBe(true);
    // denormalised
    expect(c.messageCount).toBe(6);
    expect(c.nextSeq).toBe(6);
    expect(c.totalCost).toBeCloseTo(0.01);
    expect(c.totalTokens).toBe(110);
    expect(c.lastContextTokens).toBe(110);
    expect(c.preview).toBe("partial");
    // second conversation: duplicate message id re-id'd, chat mode, title "New chat" → default
    expect(r2.conv.mode).toBe("chat");
    expect(r2.conv.titleSource).toBe("default");
    expect(r2.conv.tools.connectors).toBe("all");
    expect(r2.messages[0].id).not.toBe("m1");
    expect(r2.messages[1].parentId).toBe(r2.messages[0].id);
    expect(r2.messages[1].turnId).toBe(r2.messages[0].id);
  });

  it("summary records for debug beyond the newest 20", async () => {
    const ctx = { ...ctxFor(), keepFullDebug: () => false };
    const r = await convertLegacyConversation(legacyFixture()[0], ctx);
    const d = r.debug[0] as DebugRecord;
    expect(d.full).toBe(false);
    expect(d.request).toMatchObject({ model: "openai/gpt-4o", messageCount: 2, toolNames: ["write_file"] });
  });

  it("connectors stay off when mcpOff or no enabled servers", async () => {
    const ctx = { ...ctxFor(), legacySettings: { mcpServers: [{ id: "s", name: "fs", enabled: false, transport: "stdio" as const }] } };
    const r = await convertLegacyConversation(legacyFixture()[1], ctx);
    expect(r.conv.tools.connectors).toEqual([]);
    const r2 = await convertLegacyConversation({ ...legacyFixture()[1], id: "c9", mcpOff: true }, ctxFor());
    expect(r2.conv.tools.connectors).toEqual([]);
  });
});

describe("migration runner (IndexedDB)", () => {
  beforeEach(async () => {
    await resetEnv();
  });

  it("migrates, is idempotent after an interrupted run, and dedupes blobs", async () => {
    const legacy = legacyFixture();
    // 12 extra conversations so there are two batches; all share the same image
    for (let i = 0; i < 12; i++)
      legacy.push({ ...legacyFixture()[1], id: `x${i}`, title: `Extra ${i}`, updatedAt: 100 + i, messages: [{ id: `xm${i}`, role: "user", content: "img", createdAt: 1, attachments: [{ id: "a", kind: "image", name: "p", mime: "image/png", size: 70, dataUrl: PNG }] }] } as never);
    await putLegacy(legacy);
    let calls = 0;
    await expect(
      runMigration({
        legacySettings: {},
        yieldFn: async () => {
          if (++calls === 1) throw new Error("app closed");
        },
      }),
    ).rejects.toBeInstanceOf(MigrationError);
    const mid = await repo.meta<SchemaMeta>("schema");
    expect(mid?.migrating).toBe(true);
    expect(mid?.migrationAttempts).toBe(1);
    const firstBatch = await repo.loadConversations();
    expect(firstBatch).toHaveLength(10);
    const progress: number[] = [];
    const res = await runMigration({ legacySettings: {}, onProgress: (p) => progress.push(p.done) });
    expect(res.migrated).toBe(true);
    expect(progress[0]).toBe(10);
    expect(progress[progress.length - 1]).toBe(14);
    const convs = await repo.loadConversations();
    expect(convs).toHaveLength(14);
    expect(new Set(convs.map((c) => c.id)).size).toBe(14);
    const schema = await repo.meta<SchemaMeta>("schema");
    expect(schema).toMatchObject({ version: 2, migrationAttempts: 2 });
    expect(schema?.migrating).toBeFalsy();
    expect(schema?.legacyDeleteAfter).toBeGreaterThan(Date.now());
    const blobs = await getAll<BlobRecord>("blobs");
    const pngs = blobs.filter((b) => b.mime === "image/png");
    expect(pngs).toHaveLength(1);
    // the snapshot blob decompresses
    const rows = await repo.loadMessages("c1");
    const tool = rows.find((m: ChatMessage) => m.toolName === "write_file") as ChatMessage;
    expect(await readBlobText(String(tool.toolMeta?.afterRef))).toBe("new\n");
    expect(await getBlobRecord(String(rows[0].attachments?.[0].dataUrl))).not.toBeNull();
    // a third run is a no-op
    expect((await runMigration({ legacySettings: {} })).migrated).toBe(false);
  });

  it("stops auto-retrying after 2 failed attempts", async () => {
    await putLegacy(legacyFixture());
    const failing = { legacySettings: {}, loadLegacy: () => Promise.reject(new Error("out of memory")) };
    await expect(runMigration(failing)).rejects.toMatchObject({ paused: false });
    await expect(runMigration(failing)).rejects.toMatchObject({ paused: false });
    await expect(runMigration(failing)).rejects.toMatchObject({ paused: true });
    expect((await repo.meta<SchemaMeta>("schema"))?.migrationAttempts).toBe(2);
    const res = await runMigration({ legacySettings: {}, force: true });
    expect(res.migrated).toBe(true);
  });

  it("fresh install writes schema v2 without migrating", async () => {
    const res = await runMigration({});
    expect(res.migrated).toBe(false);
    expect((await repo.meta<SchemaMeta>("schema"))?.version).toBe(2);
  });

  it("keeps the legacy key unless the id map is complete, a backup exists and 14 days passed", async () => {
    const legacy = legacyFixture();
    await putLegacy(legacy);
    const t0 = Date.now();
    await runMigration({ legacySettings: {}, now: t0 });
    let deleted = false;
    const deps = { loadLegacy: async () => legacyFixture(), deleteLegacy: async () => void (deleted = true) };
    // no backup writer available → postponed
    expect(await legacyHousekeeping({ ...deps, now: t0 + 15 * 86_400_000 })).toBe("postponed");
    // backup written, but < 14 days
    expect(await legacyHousekeeping({ ...deps, now: t0 + 86_400_000, backupWrite: async (name) => `C:\\backups\\${name}` })).toBe("postponed");
    expect((await repo.meta<{ key: string; path?: string }>("legacyBackup"))?.path).toMatch(/v0\.3-conversations-/);
    // a migrated conversation was deleted later → id map no longer complete → kept
    await repo.bulk([{ store: "convs", del: ["c2"] }]);
    expect(await legacyHousekeeping({ ...deps, now: t0 + 15 * 86_400_000 })).toBe("kept");
    expect(deleted).toBe(false);
    // rechecked only weekly; restore and check again later
    const r = await convertLegacyConversation(legacyFixture()[1], ctxFor());
    await repo.bulk([{ store: "convs", put: [r.conv] }]);
    expect(await legacyHousekeeping({ ...deps, now: t0 + 16 * 86_400_000 })).toBe("kept");
    expect(await legacyHousekeeping({ ...deps, now: t0 + 23 * 86_400_000 })).toBe("deleted");
    expect(deleted).toBe(true);
  });

  it("legacy key is never deleted when the migration was skipped", async () => {
    await putLegacy(legacyFixture());
    const t0 = Date.now();
    await runMigration({ legacySettings: {}, now: t0 });
    const s = (await repo.meta<SchemaMeta>("schema")) as SchemaMeta;
    await repo.putMeta({ ...s, migrationSkipped: true });
    let deleted = false;
    const res = await legacyHousekeeping({ now: t0 + 30 * 86_400_000, loadLegacy: async () => legacyFixture(), deleteLegacy: async () => void (deleted = true), backupWrite: async () => "C:\\b.json" });
    expect(res).toBe("kept");
    expect(deleted).toBe(false);
  });
});
