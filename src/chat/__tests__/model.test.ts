import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolCall } from "../../core/types";
import { foldLabel, foldSteps, groupTurns, isFoldable, turnChanges, type ToolStep, type TurnStep } from "../model/groupTurns";
import { findAll, findInPath, stepHit } from "../model/findInPath";
import { errorRowModel, retrySecondsFromStatus } from "../model/errors";

let seq = 0;
function msg(p: Partial<ChatMessage> & Pick<ChatMessage, "role">): ChatMessage {
  seq++;
  return { id: p.id ?? `m${seq}`, convId: "c1", parentId: null, seq, content: "", createdAt: 1000 * seq, ...p };
}
const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });

describe("groupTurns", () => {
  it("plain chat: user + assistant rows, no group", () => {
    const u = msg({ role: "user", id: "u1", turnId: "u1", content: "hi" });
    const a = msg({ role: "assistant", id: "a1", turnId: "u1", content: "hello", stats: { cost: 0.01 } });
    const m = groupTurns([u, a]);
    expect(m.items.map((i) => i.kind)).toEqual(["user", "assistant"]);
    expect(m.indexOfMsg.get("a1")).toBe(1);
    expect(m.lastAssistantId).toBe("a1");
  });

  it("tool turn: group with steps, final text after it, cost sum and changes footer", () => {
    const u = msg({ role: "user", id: "u1", turnId: "u1", content: "fix", createdAt: 0 });
    const a1 = msg({ role: "assistant", id: "a1", turnId: "u1", content: "Looking", toolCalls: [call("c1", "read_file", { path: "a.ts" }), call("c2", "edit_file", { path: "a.ts" })], stats: { cost: 0.02, costEstimated: true } });
    const t1 = msg({ role: "tool", id: "t1", turnId: "u1", toolCallId: "c1", toolName: "read_file", toolStatus: "ok", content: "..." });
    const t2 = msg({ role: "tool", id: "t2", turnId: "u1", toolCallId: "c2", toolName: "edit_file", toolStatus: "ok", toolMeta: { path: "a.ts", added: 5, removed: 2 } });
    const a2 = msg({ role: "assistant", id: "a2", turnId: "u1", content: "Done", stats: { cost: 0.03, durationMs: 500 } });
    const m = groupTurns([u, a1, t1, t2, a2]);
    expect(m.items.map((i) => i.kind)).toEqual(["user", "group", "assistant", "changes"]);
    const g = m.items[1];
    if (g.kind !== "group") throw new Error("expected group");
    expect(g.turn.toolCount).toBe(2);
    expect(g.turn.cost).toBeCloseTo(0.05);
    expect(g.turn.costEstimated).toBe(true);
    expect(g.turn.final?.id).toBe("a2");
    expect(g.turn.steps.map((s) => s.kind)).toEqual(["text", "tool", "tool"]);
    expect(g.turn.changes).toMatchObject({ files: 1, added: 5, removed: 2, paths: ["a.ts"] });
    expect(g.turn.startedAt).toBe(0);
    expect(g.turn.endedAt).toBe(a2.createdAt + 500);
    expect(m.indexOfMsg.get("t1")).toBe(1);
    expect(m.indexOfMsg.get("a2")).toBe(2);
    expect(m.groupOfMsg.get("a1")).toBe("u1");
  });

  it("changes footer hides once all changes are undone", () => {
    const u = msg({ role: "user", id: "u2", turnId: "u2" });
    const a = msg({ role: "assistant", turnId: "u2", toolCalls: [call("w1", "write_file", { path: "x" })] });
    const t = msg({ role: "tool", turnId: "u2", toolCallId: "w1", toolName: "write_file", toolStatus: "ok", undone: true, toolMeta: { path: "x" } });
    const m = groupTurns([u, a, t]);
    expect(m.items.map((i) => i.kind)).toEqual(["user", "group"]);
  });

  it("changed-files summary counts distinct paths and falls back to hunks", () => {
    const tools = [
      msg({ role: "tool", toolName: "edit_file", toolStatus: "ok", toolMeta: { path: "a.ts", hunks: [{ type: "add", text: "x" }, { type: "del", text: "y" }, { type: "add", text: "z" }] } }),
      msg({ role: "tool", toolName: "edit_file", toolStatus: "ok", toolMeta: { path: "A.ts", added: 1, removed: 0 } }),
      msg({ role: "tool", toolName: "move_path", toolStatus: "ok", toolMeta: { from: "b", to: "c" } }),
      msg({ role: "tool", toolName: "write_file", toolStatus: "error", toolMeta: { path: "d" } }),
      msg({ role: "tool", toolName: "read_file", toolStatus: "ok" }),
    ];
    expect(turnChanges(tools)).toMatchObject({ files: 2, added: 3, removed: 1, paths: ["a.ts", "c"] });
    expect(turnChanges([])).toBeNull();
  });

  it("splits turns by turnId (Continue creates a new turn without a user message)", () => {
    const u = msg({ role: "user", id: "u3", turnId: "u3" });
    const a1 = msg({ role: "assistant", turnId: "u3", content: "part", errorCode: "stream_dropped" });
    const a2 = msg({ role: "assistant", turnId: "t-cont", content: "rest" });
    const m = groupTurns([u, a1, a2]);
    expect(m.items.map((i) => i.kind)).toEqual(["user", "assistant", "assistant"]);
    expect(m.turns.size).toBe(2);
  });

  it("legacy messages without turnId use the preceding user message", () => {
    const u = msg({ role: "user", id: "lu" });
    const a = msg({ role: "assistant", toolCalls: [call("x1", "list_directory")] });
    const t = msg({ role: "tool", toolCallId: "x1", toolName: "list_directory", toolStatus: "ok" });
    const f = msg({ role: "assistant", content: "ok" });
    const m = groupTurns([u, a, t, f]);
    expect(m.items.map((i) => i.kind)).toEqual(["user", "group", "assistant"]);
  });

  it("notices, summaries and system messages are their own rows; notices of a tool turn stay inside", () => {
    const s = msg({ role: "user", summary: true, content: "summary" });
    const n = msg({ role: "system", notice: true, content: "Model switched" });
    const u = msg({ role: "user", id: "u4", turnId: "u4" });
    const a = msg({ role: "assistant", turnId: "u4", toolCalls: [call("k1", "run_command", { command: "npm t" })] });
    const inner = msg({ role: "system", notice: true, turnId: "u4", content: "Connectors left out" });
    const t = msg({ role: "tool", turnId: "u4", toolCallId: "k1", toolName: "run_command", toolStatus: "ok" });
    const m = groupTurns([s, n, u, a, inner, t]);
    expect(m.items.map((i) => i.kind)).toEqual(["summary", "notice", "user", "group"]);
    const g = m.items[3];
    if (g.kind !== "group") throw new Error();
    expect(g.turn.steps.map((x) => x.kind)).toEqual(["tool", "notice"]);
  });

  it("a custom tool reply from a later turn is shown in its call's row, not as a new row", () => {
    const u = msg({ role: "user", id: "u5", turnId: "u5" });
    const a = msg({ role: "assistant", turnId: "u5", toolCalls: [call("cx", "get_weather", { city: "Oslo" })] });
    const reply = msg({ role: "tool", id: "r1", turnId: "r1", toolCallId: "cx", content: "sunny" });
    const a2 = msg({ role: "assistant", turnId: "r1", content: "It's sunny" });
    const m = groupTurns([u, a, reply, a2]);
    expect(m.items.map((i) => i.kind)).toEqual(["user", "group", "assistant"]);
    const g = m.items[1];
    if (g.kind !== "group") throw new Error();
    const step = g.turn.steps[0] as ToolStep;
    expect(step.result?.id).toBe("r1");
  });

  it("row keys are unique even when a turn is interrupted by an unrelated row", () => {
    const u = msg({ role: "user", id: "u6", turnId: "u6" });
    const a = msg({ role: "assistant", turnId: "u6", content: "x" });
    const sys = msg({ role: "system", content: "inserted" });
    const b = msg({ role: "assistant", turnId: "u6", toolCalls: [call("q1", "read_file")] });
    const m = groupTurns([u, a, sys, b]);
    const keys = m.items.map((i) => i.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("read-only fold logic", () => {
  const step = (id: string, name: string, status: "ok" | "error" | undefined): ToolStep => ({
    kind: "tool",
    key: id,
    call: call(id, name),
    assistant: msg({ role: "assistant" }),
    result: status ? msg({ role: "tool", toolStatus: status, toolName: name, toolCallId: id }) : undefined,
  });

  it("folds ≥ 2 consecutive successful read-only steps", () => {
    const steps: TurnStep[] = [step("1", "read_file", "ok"), step("2", "read_file", "ok"), step("3", "search_text", "ok"), step("4", "edit_file", "ok"), step("5", "read_file", "ok")];
    const out = foldSteps(steps);
    expect(out.map((s) => s.kind)).toEqual(["fold", "tool", "tool"]);
    if (out[0].kind !== "fold") throw new Error();
    expect(out[0].steps).toHaveLength(3);
    expect(out[0].label).toBe("Read 2 files, searched 1 time");
  });

  it("never folds errors, running steps or edits", () => {
    expect(isFoldable(step("a", "read_file", "error"))).toBe(false);
    expect(isFoldable(step("b", "read_file", undefined))).toBe(false);
    expect(isFoldable(step("c", "write_file", "ok"))).toBe(false);
    const out = foldSteps([step("1", "read_file", "ok"), step("2", "read_file", "error"), step("3", "read_file", "ok")]);
    expect(out.map((s) => s.kind)).toEqual(["tool", "tool", "tool"]);
  });

  it("labels", () => {
    expect(foldLabel(["read_file", "read_file", "read_file", "read_file"])).toBe("Read 4 files");
    expect(foldLabel(["list_directory", "find_files"])).toBe("Listed 1 folder, searched 1 time");
  });
});

describe("findInPath", () => {
  const path = [
    msg({ role: "user", id: "f1", content: "Find the Bug please" }),
    msg({ role: "assistant", id: "f2", content: "The bug is a BUG.", reasoning: "bug hunting", toolCalls: [call("z", "read_file", { path: "bug.ts" })] }),
    msg({ role: "tool", id: "f3", content: "bug bug bug" }),
  ];
  it("finds case-insensitively in content and tool titles, in document order", () => {
    const hits = findInPath(path, "bug");
    expect(hits.map((h) => [h.msgIndex, h.field, h.start])).toEqual([
      [0, "content", 9],
      [1, "content", 4],
      [1, "content", 13],
      [1, "tool", 5],
    ]);
  });
  it("searches reasoning only when expanded", () => {
    const hits = findInPath(path, "hunting", { reasoningOpen: (id) => id === "f2" });
    expect(hits).toHaveLength(1);
    expect(hits[0].field).toBe("reasoning");
    expect(findInPath(path, "hunting")).toHaveLength(0);
  });
  it("empty query → no hits; stepping wraps", () => {
    expect(findInPath(path, "  ")).toEqual([]);
    expect(stepHit(-1, 3, 1)).toBe(0);
    expect(stepHit(-1, 3, -1)).toBe(2);
    expect(stepHit(2, 3, 1)).toBe(0);
    expect(stepHit(0, 3, -1)).toBe(2);
    expect(stepHit(0, 0, 1)).toBe(-1);
    expect(findAll("aaaa", "aa")).toEqual([0, 2]);
  });
});

describe("ErrorRow mapping by code", () => {
  const base = { provider: "OpenRouter", local: false, online: true, hasDebug: false };
  it("maps the §2.4 table", () => {
    expect(errorRowModel({ ...base, code: "rate_limit" })).toEqual({ tone: "warn", text: "Rate limited by OpenRouter.", actions: ["retry", "switch-model"] });
    expect(errorRowModel({ ...base, code: "rate_limit", retryInSeconds: 12 }).text).toBe("Rate limited by OpenRouter. Retrying in 12s");
    expect(errorRowModel({ ...base, code: "rate_limit", retryInSeconds: 12 }).actions).toEqual(["cancel", "switch-model"]);
    expect(errorRowModel({ ...base, code: "insufficient_credits" })).toMatchObject({ text: "Out of credits on OpenRouter.", actions: ["add-credits", "switch-model"] });
    expect(errorRowModel({ ...base, code: "context_length" }).actions).toEqual(["compact-retry", "switch-model"]);
    expect(errorRowModel({ ...base, code: "auth" })).toMatchObject({ text: "OpenRouter rejected the key.", actions: ["provider-settings"] });
    expect(errorRowModel({ ...base, code: "content_filter" }).actions).toEqual(["retry", "switch-model"]);
    expect(errorRowModel({ ...base, code: "network" })).toMatchObject({ text: "Can't reach OpenRouter. Check your connection.", actions: ["retry"] });
    expect(errorRowModel({ ...base, code: "network", online: false }).text).toBe("You're offline.");
    expect(errorRowModel({ ...base, code: "network", provider: "Ollama", local: true, url: "http://127.0.0.1:11434" })).toMatchObject({
      text: "Ollama isn't running at http://127.0.0.1:11434.",
      actions: ["retry", "provider-settings"],
    });
    expect(errorRowModel({ ...base, code: "stream_dropped" })).toMatchObject({ text: "The reply was cut off.", actions: ["continue", "retry"] });
    expect(errorRowModel({ ...base, code: "interrupted" })).toMatchObject({ text: "Interrupted when RouterChat closed.", actions: ["continue", "retry"] });
  });
  it("other codes show the provider message with Retry · Switch model · View raw", () => {
    expect(errorRowModel({ ...base, code: "server", message: "Upstream 500", hasDebug: true })).toEqual({ tone: "danger", text: "Upstream 500", actions: ["retry", "switch-model", "view-raw"] });
    expect(errorRowModel({ ...base, message: "boom" }).actions).toEqual(["retry", "switch-model"]);
  });
  it("stopped runs are neutral", () => {
    expect(errorRowModel({ ...base, message: "Stopped" }).tone).toBe("neutral");
  });
  it("parses retry countdown from the provider status line", () => {
    expect(retrySecondsFromStatus("Rate limited · retrying in 12s")).toBe(12);
    expect(retrySecondsFromStatus("Searching the web…")).toBeNull();
  });
});
