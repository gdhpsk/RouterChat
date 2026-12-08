import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolMeta } from "../../core/types";
import { aggregateSessionChanges, changeEntryOf, fileHunks, fileUndoOrder, sessionChangesFor, turnsToUndo, EMPTY_SESSION } from "../sessionChanges";

let seq = 0;
function user(id: string, content: string): ChatMessage {
  return { id, convId: "c", parentId: null, seq: ++seq, role: "user", content, createdAt: seq * 1000, turnId: id };
}
function tool(id: string, turnId: string, toolName: string, meta: ToolMeta, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, convId: "c", parentId: null, seq: ++seq, role: "tool", content: "ok", createdAt: seq * 1000, turnId, toolName, toolStatus: "ok", toolMeta: meta, ...extra };
}
const byId = (...ms: ChatMessage[]) => Object.fromEntries(ms.map((m) => [m.id, m]));

describe("session changes aggregation", () => {
  seq = 0;
  const msgs = byId(
    user("u1", "Fix the reconnect bug\nplease"),
    tool("t1", "u1", "edit_file", { path: "src/mcp.ts", added: 31, removed: 6, hunks: [{ type: "add", text: "x", b: 1 }] }),
    tool("t2", "u1", "write_file", { path: "src/new.ts", created: true, previousRef: null, added: 10, removed: 0, hunks: [] }),
    user("u2", "Also update the app"),
    tool("t3", "u2", "edit_file", { path: "src/App.tsx", added: 15, removed: 6 }),
    tool("t4", "u2", "edit_file", { path: "SRC/mcp.ts", added: 2, removed: 1 }), // same file, different case
    tool("t5", "u2", "delete_path", { path: "old.txt", backup: "C:\\bk\\old.txt" }),
    tool("t6", "u2", "run_command", { command: "npm test" }), // not a file change
    tool("t7", "u2", "edit_file", { path: "src/fail.ts" }, { toolStatus: "error" }), // failed: ignored
    tool("t8", "u2", "make_directory", { path: "assets" }),
    tool("t9", "u2", "move_path", { from: "a.txt", to: "b/a.txt" }),
  );

  const s = aggregateSessionChanges(msgs);

  it("groups by file (case-insensitive) and sums +/−", () => {
    const mcp = s.files.find((f) => f.key === "src/mcp.ts");
    expect(mcp?.entries.map((e) => e.msgId)).toEqual(["t1", "t4"]);
    expect(mcp?.added).toBe(33);
    expect(mcp?.removed).toBe(7);
    expect(s.files.some((f) => f.path === "src/fail.ts")).toBe(false);
    expect(s.files.some((f) => f.path === "npm test")).toBe(false);
    expect(s.fileCount).toBe(6);
    expect(s.added).toBe(31 + 10 + 15 + 2);
    expect(s.removed).toBe(6 + 6 + 1);
  });

  it("classifies kinds and undoability", () => {
    const kinds = Object.fromEntries(s.files.map((f) => [f.path, f.kind]));
    expect(kinds).toMatchObject({ "src/new.ts": "create", "old.txt": "delete", assets: "mkdir", "b/a.txt": "move", "src/App.tsx": "edit" });
    expect(s.files.find((f) => f.path === "assets")?.undoable).toBe(0); // make_directory has no undo
    expect(s.undoable).toBe(6);
    expect(s.files.find((f) => f.path === "b/a.txt")?.entries[0].from).toBe("a.txt");
  });

  it("orders files newest first and turns chronologically with titles", () => {
    expect(s.files[0].path).toBe("b/a.txt");
    expect(s.turns.map((t) => t.turnId)).toEqual(["u1", "u2"]);
    expect(s.turns[0].title).toBe("Fix the reconnect bug");
    expect(s.turns[0].userMsgId).toBe("u1");
    expect(s.turns[0].files).toBe(2);
    expect(s.turns[1].files).toBe(5);
    expect(turnsToUndo(s)).toEqual(["u2", "u1"]);
  });

  it("excludes undone changes from totals and marks fully undone files", () => {
    const undone = { ...msgs, t1: { ...msgs.t1, undone: true }, t4: { ...msgs.t4, undone: true }, t2: { ...msgs.t2, undone: true } };
    const u = aggregateSessionChanges(undone);
    const mcp = u.files.find((f) => f.key === "src/mcp.ts");
    expect(mcp?.undone).toBe(true);
    expect(mcp?.added).toBe(0);
    expect(mcp?.undoable).toBe(0);
    expect(u.fileCount).toBe(4);
    expect(u.added).toBe(15);
    const t1 = u.turns.find((t) => t.turnId === "u1");
    expect(t1?.undone).toBe(true);
    expect(t1?.files).toBe(0);
    expect(turnsToUndo(u)).toEqual(["u2"]);
  });

  it("orders per-file undo newest first and skips undone entries", () => {
    const mcp = s.files.find((f) => f.key === "src/mcp.ts");
    expect(mcp && fileUndoOrder(mcp)).toEqual(["t4", "t1"]);
    const partly = aggregateSessionChanges({ ...msgs, t4: { ...msgs.t4, undone: true } }).files.find((f) => f.key === "src/mcp.ts");
    expect(partly && fileUndoOrder(partly)).toEqual(["t1"]);
    expect(partly?.added).toBe(31);
  });

  it("concatenates hunks of several changes with separators", () => {
    const mcp = s.files.find((f) => f.key === "src/mcp.ts");
    const lines = mcp ? fileHunks(mcp) : [];
    expect(lines[0]).toEqual({ type: "gap", text: "Change 1 of 2" });
    expect(lines.filter((l) => l.type === "gap")).toHaveLength(2);
  });

  it("falls back to diffStats and legacy inline snapshots", () => {
    const e = changeEntryOf(tool("x", "u", "write_file", { path: "a.txt", previous: "a\nb\n", after: "a\nc\n" } as ToolMeta));
    expect(e?.added).toBe(1);
    expect(e?.removed).toBe(1);
    expect(e?.hunks.some((l) => l.type === "add" && l.text === "c")).toBe(true);
  });

  it("memoizes per message-map identity and handles empty conversations", () => {
    expect(sessionChangesFor(msgs)).toBe(sessionChangesFor(msgs));
    expect(sessionChangesFor(undefined)).toBe(EMPTY_SESSION);
    expect(aggregateSessionChanges(byId(user("only", "hi")))).toBe(EMPTY_SESSION);
  });

  it("groups v0.3 rows without a turn id under one legacy turn", () => {
    const legacy = byId(tool("l1", "", "edit_file", { path: "x.ts", added: 1, removed: 0 }, { turnId: undefined }));
    const r = aggregateSessionChanges(legacy);
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0].turnId).toBe("");
    expect(r.turns[0].title).toBe("Earlier changes");
    expect(turnsToUndo(r)).toEqual([""]);
  });
});
