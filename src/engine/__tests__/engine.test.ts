import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEnv } from "../../state/__tests__/env";
import { appendMessage, getMessage, getPath, newConversation, queryUsage, siblingsOf, updateConversation, updateSettings } from "../../state/actions";
import { upsertMemory, upsertProject } from "../../state/library";
import { convStore, mcpStore, runStore, uiStore } from "../../state/stores";
import { streamStore } from "../../state/stream";
import { __resetCommandsForTests } from "../../ui/registry/commands";
import { localDay } from "../../core/format";
import type { Conversation, McpServerConfig } from "../../core/types";
import { EngineError, type EngineEvent } from "../../core/engine";
import { ProviderError } from "../../providers/types";
import { createEngine, type EngineHandle } from "../index";
import { deferred, fakeCall, fakeProviders, flush, tc, until, type FakeCall, type FakeProviders } from "./fakes";

const MODEL = "openrouter:test/model";
const WS = "C:\\ws";

let engine: EngineHandle;
let prov: FakeProviders;
let call: FakeCall;
let events: EngineEvent[];

function make(steps = prov?.steps ?? []): EngineHandle {
  engine?.dispose();
  prov = fakeProviders(steps);
  call = call ?? fakeCall();
  engine = createEngine({ providers: prov, call, now: () => Date.now() }, { window: { minimize: async () => {}, restore: async () => {} }, userCommands: false });
  events = [];
  engine.on((e) => events.push(e));
  return engine;
}

function chat(init: Partial<Conversation> = {}): Conversation {
  return newConversation({ mode: "chat", model: MODEL, ...init }, { activate: false });
}

function workspace(init: Partial<Conversation> = {}): Conversation {
  return newConversation({ mode: "workspace", workspace: WS, model: MODEL, agentMode: "full", ...init }, { activate: false });
}

const conv = (id: string) => convStore.get().byId[id];
const turnEnds = () => events.filter((e): e is Extract<EngineEvent, { type: "turn:end" }> => e.type === "turn:end");

beforeEach(async () => {
  await resetEnv();
  convStore.set({ byId: {}, loaded: true });
  __resetCommandsForTests();
  call = fakeCall();
  prov = fakeProviders([]);
  make([]);
});

afterEach(() => {
  engine.dispose();
  __resetCommandsForTests();
});

describe("(a) single turn", () => {
  it("streams into streamStore, finalises the message with stats and records a usage row", async () => {
    make([{ content: "Hello world", meta: { promptTokens: 12, completionTokens: 3, cost: 0.002 } }]);
    const c = chat();
    const seen: string[] = [];
    engine.on((e) => {
      if (e.type === "delta" && e.delta.content) seen.push(streamStore.get(e.msgId)?.content ?? "");
    });
    const r = await engine.send(c.id, { text: "Hi" });
    expect("messageId" in r && r.messageId).toBeTruthy();
    expect(engine.isRunning(c.id)).toBe(true);
    await engine.waitIdle(c.id);
    const path = getPath(c.id);
    expect(path.map((m) => m.role)).toEqual(["user", "assistant"]);
    const a = path[1];
    expect(a.content).toBe("Hello world");
    expect(a.pending).toBeUndefined();
    expect(a.turnId).toBe(path[0].id);
    expect(a.stats).toMatchObject({ promptTokens: 12, completionTokens: 3, cost: 0.002, ref: MODEL });
    expect(a.stats?.durationMs).toBeGreaterThanOrEqual(0);
    expect(a.hasDebug).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1]).toBe("Hello world");
    expect(streamStore.get(a.id)).toBeUndefined();
    expect(turnEnds()).toHaveLength(1);
    expect(turnEnds()[0].status).toBe("ok");
    expect(runStore.get().runs[c.id]).toBeUndefined();
    const rows = await queryUsage(localDay(), localDay());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ref: MODEL, requests: 1, promptTokens: 12, cost: 0.002 });
    expect(conv(c.id).title).not.toBe("New chat");
    // plain chat: no tools offered, one step only
    expect(prov.requests[0].tools).toEqual([]);
  });

  it("rejects a second send while running (busy) and refuses providers without a key", async () => {
    const gate = deferred();
    make([{ content: "x", gate: gate.promise }]);
    const c = chat();
    await engine.send(c.id, { text: "one" });
    await expect(engine.send(c.id, { text: "two" })).rejects.toMatchObject({ code: "busy" });
    gate.resolve();
    await engine.waitIdle(c.id);
    prov.hasKey.openrouter = false;
    await expect(engine.send(c.id, { text: "three" })).rejects.toBeInstanceOf(EngineError);
    await expect(engine.send(c.id, { text: "three" })).rejects.toMatchObject({ code: "no_key" });
  });

  it("rejects a Workspace send when the folder is missing", async () => {
    call.handlers.paths_exist = () => [false];
    const c = workspace();
    await expect(engine.send(c.id, { text: "hi" })).rejects.toMatchObject({ code: "unavailable", message: "Folder not found" });
  });
});

describe("(b) agent loop", () => {
  it("runs tool → result → second generation", async () => {
    make([{ toolCalls: [tc("c1", "read_file", { path: "a.txt" })] }, { content: "Done" }]);
    const c = workspace();
    await engine.send(c.id, { text: "read it" });
    await engine.waitIdle(c.id);
    const path = getPath(c.id);
    expect(path.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(path[2]).toMatchObject({ toolName: "read_file", toolStatus: "ok", toolCallId: "c1", content: "1: contents of a.txt" });
    expect(prov.requests).toHaveLength(2);
    expect(prov.requests[1].messages.some((m) => m.role === "tool" && m.toolCallId === "c1")).toBe(true);
    expect(prov.requests[0].tools.map((t) => t.name)).toContain("write_file");
    expect(prov.requests[0].system).toContain("Workspace folder: C:\\ws");
    expect(path[3].content).toBe("Done");
    expect(turnEnds()[0].status).toBe("ok");
  });

  it("pauses at the step limit", async () => {
    updateSettings({ maxAgentSteps: 2 });
    make([{ toolCalls: [tc("c1", "list_directory", {})] }, { toolCalls: [tc("c2", "list_directory", {})] }, { content: "never" }]);
    const c = workspace();
    await engine.send(c.id, { text: "go" });
    await engine.waitIdle(c.id);
    expect(turnEnds()[0].status).toBe("paused");
    expect(runStore.get().runs[c.id]).toMatchObject({ status: "paused", pausedReason: "max-steps" });
    // continue clears the pause and runs again
    await engine.continue(c.id);
    await engine.waitIdle(c.id);
    expect(getPath(c.id).at(-1)?.content).toBe("never");
    expect(runStore.get().runs[c.id]).toBeUndefined();
  });

  it("pauses for user-defined tools (custom tool reply)", async () => {
    make([{ toolCalls: [tc("u1", "get_weather", { city: "Oslo" })] }, { content: "It's sunny" }]);
    const c = workspace();
    await engine.send(c.id, { text: "weather?" });
    await engine.waitIdle(c.id);
    expect(prov.requests).toHaveLength(1);
    await engine.send(c.id, { text: "sunny", role: "tool", toolCallId: "u1" });
    await engine.waitIdle(c.id);
    const path = getPath(c.id);
    expect(path[2]).toMatchObject({ role: "tool", toolCallId: "u1", toolName: "get_weather" });
    expect(path.at(-1)?.content).toBe("It's sunny");
  });
});

describe("(c) approvals", () => {
  async function runWith(decision: "once" | "always" | "deny", alwaysAllow?: string[], command = "npm test") {
    make([{ toolCalls: [tc("r1", "run_command", { command })] }, { content: "after" }]);
    const c = workspace({ agentMode: "ask" });
    if (alwaysAllow) updateConversation(c.id, (x) => ({ ...x, alwaysAllow }));
    engine.on((e) => {
      if (e.type === "approval:add") setTimeout(() => engine.decide(e.approval.callId, decision), 0);
    });
    await engine.send(c.id, { text: "test" });
    await engine.waitIdle(c.id);
    return c;
  }

  it("asks with a command preview and continues after decide(once)", async () => {
    const c = await runWith("once");
    const add = events.find((e) => e.type === "approval:add") as Extract<EngineEvent, { type: "approval:add" }>;
    expect(add.approval).toMatchObject({ toolName: "run_command", alwaysKey: "run_command:npm", canAlways: true, risk: "exec", title: "Run command: npm test" });
    expect(add.approval.preview).toEqual({ kind: "command", command: "npm test" });
    expect(call.named("run_command")).toHaveLength(1);
    expect(getPath(c.id)[2].toolStatus).toBe("ok");
    expect(events.find((e) => e.type === "approval:remove")).toMatchObject({ outcome: "once" });
    expect(runStore.get().approvals).toEqual({});
  });

  it("deny records denied and does not run the command", async () => {
    const c = await runWith("deny");
    expect(call.named("run_command")).toHaveLength(0);
    expect(getPath(c.id)[2].toolStatus).toBe("denied");
  });

  it("always adds the alwaysKey and later calls skip approval", async () => {
    const c = await runWith("always");
    expect(conv(c.id).alwaysAllow).toEqual(["run_command:npm"]);
    const before = events.filter((e) => e.type === "approval:add").length;
    prov.steps.push({ toolCalls: [tc("r2", "run_command", { command: "npm run build" })] }, { content: "built" });
    await engine.send(c.id, { text: "build" });
    await engine.waitIdle(c.id);
    expect(events.filter((e) => e.type === "approval:add").length).toBe(before);
    expect(call.named("run_command")).toHaveLength(2);
  });

  it("the legacy \"run_command\" key allows any command", async () => {
    await runWith("deny", ["run_command"], "rm -rf build && echo hi");
    expect(events.some((e) => e.type === "approval:add")).toBe(false);
    expect(call.named("run_command")).toHaveLength(1);
  });

  it("commandAllow prefixes skip approval in ask mode, but never for chained commands", async () => {
    updateSettings({ commandAllow: ["git status"] });
    await runWith("deny", undefined, "git status --short");
    expect(events.some((e) => e.type === "approval:add")).toBe(false);
    await runWith("deny", undefined, "git status; rm x");
    expect(events.some((e) => e.type === "approval:add")).toBe(true);
  });

  it("edit_file approvals carry a diff preview", async () => {
    make([{ toolCalls: [tc("e1", "edit_file", { path: "a.txt", edits: [{ old_string: "old line", new_string: "new line" }] })] }, { content: "ok" }]);
    const c = workspace({ agentMode: "ask" });
    engine.on((e) => {
      if (e.type === "approval:add") setTimeout(() => engine.decide(e.approval.callId, "once"), 0);
    });
    await engine.send(c.id, { text: "edit" });
    await engine.waitIdle(c.id);
    const add = events.find((e) => e.type === "approval:add") as Extract<EngineEvent, { type: "approval:add" }>;
    expect(add.approval.preview).toMatchObject({ kind: "diff", path: "a.txt", added: 1, removed: 1 });
  });

  it("outside-workspace paths ask even in auto-edit, without always-allow", async () => {
    make([{ toolCalls: [tc("o1", "read_file", { path: "D:\\secret.txt" })] }, { content: "ok" }]);
    const c = workspace({ agentMode: "auto-edit" });
    engine.on((e) => {
      if (e.type === "approval:add") setTimeout(() => engine.decide(e.approval.callId, "once"), 0);
    });
    await engine.send(c.id, { text: "read" });
    await engine.waitIdle(c.id);
    const add = events.find((e) => e.type === "approval:add") as Extract<EngineEvent, { type: "approval:add" }>;
    expect(add.approval.outside).toEqual(["D:\\secret.txt"]);
    expect(add.approval.canAlways).toBe(false);
    expect(call.named("read_file")[0].args.allowOutside).toBe(true);
  });
});

describe("(d) stop", () => {
  it("aborts the generation", async () => {
    make([{ content: "", hang: true }]);
    const c = chat();
    await engine.send(c.id, { text: "hi" });
    await until(() => prov.requests.length === 1);
    engine.stop(c.id);
    await engine.waitIdle(c.id);
    expect(turnEnds()[0].status).toBe("stopped");
    const a = getPath(c.id)[1];
    expect(a.error).toBe("Stopped");
    expect(a.pending).toBeUndefined();
    expect(a.stats?.finishReason).toBe("stopped");
  });

  it("cancels pending approvals", async () => {
    make([{ toolCalls: [tc("r1", "run_command", { command: "npm test" })] }]);
    const c = workspace({ agentMode: "ask" });
    engine.on((e) => {
      if (e.type === "approval:add") setTimeout(() => engine.stop(c.id), 0);
    });
    await engine.send(c.id, { text: "test" });
    await engine.waitIdle(c.id);
    expect(events.find((e) => e.type === "approval:remove")).toMatchObject({ outcome: "cancelled" });
    expect(getPath(c.id)[2].toolStatus).toBe("cancelled");
    expect(turnEnds()[0].status).toBe("stopped");
    expect(runStore.get().approvals).toEqual({});
    expect(call.named("run_command")).toHaveLength(0);
  });
});

describe("(e) versions", () => {
  it("regenerate creates an assistant sibling; edit-and-resend creates a user sibling", async () => {
    make([{ content: "first" }, { content: "second" }, { content: "third" }]);
    const c = chat();
    await engine.send(c.id, { text: "q" });
    await engine.waitIdle(c.id);
    const [u, a1] = getPath(c.id);
    await engine.regenerate(c.id, a1.id);
    await engine.waitIdle(c.id);
    const p2 = getPath(c.id);
    expect(p2[1].content).toBe("second");
    expect(p2[1].id).not.toBe(a1.id);
    expect(siblingsOf(c.id, p2[1].id)).toMatchObject({ count: 2, index: 1 });
    expect(p2[1].turnId).toBe(u.id);
    await engine.editMessage(c.id, u.id, "q edited", true);
    await engine.waitIdle(c.id);
    const p3 = getPath(c.id);
    expect(p3[0].content).toBe("q edited");
    expect(siblingsOf(c.id, p3[0].id)).toMatchObject({ count: 2, index: 1 });
    expect(p3[1].content).toBe("third");
    // edit without resend patches in place
    await engine.editMessage(c.id, p3[1].id, "patched", false);
    expect(getMessage(c.id, p3[1].id)?.content).toBe("patched");
  });
});

describe("(f) compaction", () => {
  it("creates a summary root and makes it the leaf", async () => {
    make([{ content: "a1" }, { content: "a2" }]);
    const c = chat();
    await engine.send(c.id, { text: "u1" });
    await engine.waitIdle(c.id);
    await engine.send(c.id, { text: "u2" });
    await engine.waitIdle(c.id);
    await engine.compact(c.id, "decisions");
    const path = getPath(c.id);
    expect(path).toHaveLength(1);
    expect(path[0]).toMatchObject({ role: "user", summary: true, parentId: null, content: "Summary of the conversation" });
    expect(conv(c.id).currentLeafId).toBe(path[0].id);
    expect(prov.utility.at(-1)?.content).toContain("u2");
    expect(prov.utility.at(-1)?.content).toContain("Pay special attention to: decisions");
    expect(runStore.get().runs[c.id]).toBeUndefined();
  });

  it("compact and retry re-sends the last user message after a context_length error", async () => {
    make([{ content: "a1" }, { error: new ProviderError("too long", 400, "context_length", false, null) }, { content: "fits now" }]);
    const c = chat();
    await engine.send(c.id, { text: "u1" });
    await engine.waitIdle(c.id);
    await engine.send(c.id, { text: "big question" });
    await engine.waitIdle(c.id);
    expect(getPath(c.id).at(-1)?.errorCode).toBe("context_length");
    await engine.compact(c.id);
    await engine.waitIdle(c.id);
    const path = getPath(c.id);
    expect(path.map((m) => [m.role, m.summary ?? false])).toEqual([
      ["user", true],
      ["user", false],
      ["assistant", false],
    ]);
    expect(path[1].content).toBe("big question");
    expect(path[2].content).toBe("fits now");
  });
});

describe("(g) rewind", () => {
  it("restores code by calling the undo commands in reverse order", async () => {
    make([{ toolCalls: [tc("w1", "write_file", { path: "a.txt", content: "x" }), tc("e1", "edit_file", { path: "b.txt", edits: [{ old_string: "old line", new_string: "new line" }] })] }, { content: "done" }]);
    const c = workspace();
    await engine.send(c.id, { text: "change" });
    await engine.waitIdle(c.id);
    const path = getPath(c.id);
    const tools = path.filter((m) => m.role === "tool");
    expect(tools[1].toolMeta?.previousRef).toMatch(/^rcblob:/);
    expect(tools[1].toolMeta).not.toHaveProperty("previous");
    const r = await engine.rewind(c.id, path[0].id, "both");
    expect(r).toEqual({ reverted: 2, failed: [] });
    const undo = call.named("undo_write");
    expect(undo.map((u) => u.args.path)).toEqual([`${WS}\\b.txt`, `${WS}\\a.txt`]);
    expect(undo[0].args.previous).toBe("old line\n");
    expect(undo[1].args.previous).toBeNull();
    expect(getMessage(c.id, tools[0].id)?.undone).toBe(true);
    expect(conv(c.id).currentLeafId).toBeNull();
    // undoTurn on an already reverted turn does nothing
    expect(await engine.undoTurn(c.id, path[0].id)).toEqual({ reverted: 0, failed: [] });
  });

  it("undoChange reverts one change", async () => {
    make([{ toolCalls: [tc("e1", "edit_file", { path: "b.txt", edits: [{ old_string: "old line", new_string: "new line" }] })] }, { content: "done" }]);
    const c = workspace();
    await engine.send(c.id, { text: "change" });
    await engine.waitIdle(c.id);
    const t = getPath(c.id).find((m) => m.role === "tool")!;
    await engine.undoChange(c.id, t.id);
    expect(call.named("undo_write")[0].args).toEqual({ path: `${WS}\\b.txt`, previous: "old line\n" });
    expect(getMessage(c.id, t.id)?.undone).toBe(true);
  });
});

describe("(h) plan mode and MCP policy", () => {
  const server = (approval: McpServerConfig["approval"]): McpServerConfig => ({ id: "s1", name: "srv", enabled: true, transport: "stdio", command: "srv", approval });

  async function connect(approval: McpServerConfig["approval"]) {
    call.handlers.mcp_connect = () => ({ tools: [{ name: "read_thing", annotations: { readOnlyHint: true } }, { name: "write_thing" }] });
    updateSettings({ mcpServers: [server(approval)] });
    await until(() => mcpStore.get().states.s1?.status === "connected");
  }

  it("offers only read-only tools, readOnlyHint MCP tools and propose_plan", async () => {
    await connect("ask");
    make([{ toolCalls: [tc("p1", "propose_plan", { markdown: "1. do it" })] }]);
    const c = workspace({ agentMode: "plan", tools: { web: false, connectors: "all", computer: false } });
    await engine.send(c.id, { text: "plan it" });
    await engine.waitIdle(c.id);
    const names = prov.requests[0].tools.map((t) => t.name).sort();
    expect(names).toEqual(["ask_user", "fetch_url", "file_info", "find_files", "list_directory", "mcp__srv__read_thing", "propose_plan", "read_file", "search_text", "todo_write", "view_image"].sort());
    expect(prov.requests[0].system).toContain("<plan_mode>");
    expect(conv(c.id).plan).toMatchObject({ markdown: "1. do it", status: "pending" });
    expect(prov.requests).toHaveLength(1); // the turn ended at propose_plan
  });

  it("a readOnlyHint tool still asks when the server policy is ask", async () => {
    await connect("ask");
    make([{ toolCalls: [tc("m1", "mcp__srv__read_thing", {})] }, { content: "ok" }]);
    call.handlers.mcp_call = () => ({ content: [{ type: "text", text: "thing" }] });
    const c = workspace({ agentMode: "plan", tools: { web: false, connectors: "all", computer: false } });
    engine.on((e) => {
      if (e.type === "approval:add") setTimeout(() => engine.decide(e.approval.callId, "once"), 0);
    });
    await engine.send(c.id, { text: "look" });
    await engine.waitIdle(c.id);
    const add = events.find((e) => e.type === "approval:add") as Extract<EngineEvent, { type: "approval:add" }>;
    expect(add.approval.source).toEqual({ kind: "mcp", serverId: "s1", serverName: "srv" });
    expect(add.approval.canAlways).toBe(false);
    expect(getPath(c.id)[2]).toMatchObject({ toolStatus: "ok", content: "thing" });
  });

  it("all-free is treated as read-free in plan mode; full mode skips approvals for non-ask servers", async () => {
    await connect("all-free");
    make([{ toolCalls: [tc("m1", "mcp__srv__read_thing", {})] }, { content: "ok" }]);
    call.handlers.mcp_call = () => ({ content: [{ type: "text", text: "thing" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] });
    const c = workspace({ agentMode: "plan", tools: { web: false, connectors: "all", computer: false } });
    await engine.send(c.id, { text: "look" });
    await engine.waitIdle(c.id);
    expect(events.some((e) => e.type === "approval:add")).toBe(false);
    expect(getPath(c.id)[2].toolImages?.[0]).toMatch(/^rcblob:/);
  });

  it("approvePlan switches the mode and sends the approval", async () => {
    make([{ toolCalls: [tc("p1", "propose_plan", { markdown: "1. do it" })] }, { content: "executing" }]);
    const c = workspace({ agentMode: "plan" });
    await engine.send(c.id, { text: "plan it" });
    await engine.waitIdle(c.id);
    await engine.approvePlan(c.id, "auto-edit", "line 1: keep tests");
    await engine.waitIdle(c.id);
    expect(conv(c.id).agentMode).toBe("auto-edit");
    expect(conv(c.id).plan?.status).toBe("approved");
    const u = getPath(c.id).filter((m) => m.role === "user").at(-1);
    expect(u?.content).toBe("Approved. Execute the plan.\n\nline 1: keep tests");
    expect(prov.requests[1].tools.map((t) => t.name)).toContain("write_file");
  });
});

describe("(i) slash commands", () => {
  it("runSlash acts on the given conversation, not the desktop's active one; remote refuses non-remoteSafe", async () => {
    make([{ content: "b1" }]);
    const a = chat();
    const b = chat();
    uiStore.set((s) => ({ ...s, activeId: a.id }));
    await engine.send(b.id, { text: "hello" });
    await engine.waitIdle(b.id);
    expect(await engine.runSlash(b.id, "/compact", "remote")).toBe(true);
    expect(getPath(b.id)[0].summary).toBe(true);
    expect(conv(a.id).messageCount).toBe(0);
    expect(await engine.runSlash(b.id, "/remember the sky is blue", "remote")).toBe(false);
    expect(await engine.runSlash(b.id, "/nonexistent", "desktop")).toBe(false);
    expect(await engine.runSlash(b.id, "just text", "desktop")).toBe(false);
  });

  it("/mode refuses full access from a remote device without allowEscalation", async () => {
    const c = workspace({ agentMode: "ask" });
    expect(await engine.runSlash(c.id, "/mode full", "remote")).toBe(false);
    expect(conv(c.id).agentMode).toBe("ask");
    expect(await engine.runSlash(c.id, "/mode read-only", "remote")).toBe(true);
    expect(conv(c.id).agentMode).toBe("read-only");
    expect(await engine.runSlash(c.id, "/plan", "desktop")).toBe(true);
    expect(conv(c.id).agentMode).toBe("plan");
  });

  it("/init sends the AGENTS.md prompt in Workspace mode", async () => {
    make([{ content: "written" }]);
    const c = workspace();
    expect(await engine.runSlash(c.id, "/init")).toBe(true);
    await engine.waitIdle(c.id);
    expect(getPath(c.id)[0].content).toContain("AGENTS.md");
  });
});

describe("(j) budget", () => {
  it("blocks sends once the daily budget is spent", async () => {
    updateSettings({ budget: { dailyUsd: 0.005, monthlyUsd: null, action: "block" } });
    make([{ content: "a", meta: { cost: 0.01 } }]);
    const c = chat();
    await engine.send(c.id, { text: "spend" });
    await engine.waitIdle(c.id);
    await expect(engine.send(c.id, { text: "more" })).rejects.toMatchObject({ code: "budget" });
    expect(runStore.get().runs[c.id]).toMatchObject({ status: "paused", pausedReason: "budget" });
  });
});

describe("(k) queue", () => {
  it("sends queued input after turn:end ok, keeps it after stop", async () => {
    const gate = deferred();
    make([{ content: "first", gate: gate.promise }, { content: "second" }]);
    const c = chat();
    await engine.send(c.id, { text: "one" });
    const q = await engine.send(c.id, { text: "two" }, { whenBusy: "queue" });
    expect(q).toMatchObject({ queued: true });
    expect(runStore.get().queued[c.id]).toHaveLength(1);
    expect(events.some((e) => e.type === "queue:changed")).toBe(true);
    gate.resolve();
    await until(() => prov.requests.length === 2);
    await engine.waitIdle(c.id);
    expect(runStore.get().queued[c.id]).toBeUndefined();
    expect(getPath(c.id).map((m) => m.content)).toEqual(["one", "first", "two", "second"]);

    prov.steps.push({ hang: true });
    await engine.send(c.id, { text: "three" });
    await engine.send(c.id, { text: "four" }, { whenBusy: "queue" });
    await until(() => prov.requests.length === 3);
    engine.stop(c.id);
    await engine.waitIdle(c.id);
    await flush();
    expect(runStore.get().queued[c.id]?.map((x) => x.text)).toEqual(["four"]);
    const id = runStore.get().queued[c.id][0].id;
    engine.cancelQueued(c.id, id);
    expect(runStore.get().queued[c.id]).toBeUndefined();
  });

  it("interrupt stops the run, then sends", async () => {
    make([{ hang: true }, { content: "now" }]);
    const c = chat();
    await engine.send(c.id, { text: "slow" });
    await until(() => prov.requests.length === 1);
    await engine.send(c.id, { text: "urgent" }, { whenBusy: "interrupt" });
    await engine.waitIdle(c.id);
    expect(turnEnds().map((e) => e.status)).toEqual(["stopped", "ok"]);
    expect(getPath(c.id).at(-1)?.content).toBe("now");
  });
});

describe("(l) connectors", () => {
  it("harness is on for a chat whose only connector is configured+enabled but connecting; the turn waits", async () => {
    const connected = deferred<unknown>();
    call.handlers.mcp_connect = () => connected.promise;
    updateSettings({ mcpServers: [{ id: "s1", name: "github", enabled: true, transport: "http", url: "https://x.test/mcp", approval: "all-free" }] });
    await until(() => mcpStore.get().states.s1?.status === "connecting");
    make([{ content: "with tools" }]);
    // the new engine reconnects; keep that one pending too
    await until(() => mcpStore.get().states.s1?.status === "connecting");
    const c = chat({ tools: { web: false, connectors: ["s1"], computer: false } });
    await engine.send(c.id, { text: "hi" });
    await flush();
    await flush();
    expect(prov.requests).toHaveLength(0);
    expect(runStore.get().runs[c.id]?.activity).toContain("Connectors starting");
    connected.resolve({ tools: [{ name: "search" }] });
    await engine.waitIdle(c.id);
    expect(prov.requests).toHaveLength(1);
    expect(prov.requests[0].tools.map((t) => t.name)).toContain("mcp__github__search");
    expect(prov.requests[0].tools.map((t) => t.name)).not.toContain("read_file");
    expect(prov.requests[0].system).toContain("<mcp_servers>");
  });

  it("skipConnectorWait starts without them and leaves a notice", async () => {
    call.handlers.mcp_connect = () => new Promise(() => {});
    updateSettings({ mcpServers: [{ id: "s1", name: "github", enabled: true, transport: "http", url: "https://x.test/mcp", approval: "ask" }] });
    make([{ content: "without" }]);
    await until(() => mcpStore.get().states.s1?.status === "connecting");
    const c = chat({ tools: { web: false, connectors: ["s1"], computer: false } });
    await engine.send(c.id, { text: "hi" });
    await flush();
    engine.skipConnectorWait(c.id);
    await engine.waitIdle(c.id);
    expect(prov.requests).toHaveLength(1);
    expect(getPath(c.id).some((m) => m.notice && m.content.includes("github"))).toBe(true);
  });

  it("a chat with no configured connector has no harness", async () => {
    make([{ content: "plain" }]);
    const c = chat({ tools: { web: false, connectors: ["missing"], computer: false } });
    await engine.send(c.id, { text: "hi" });
    await engine.waitIdle(c.id);
    expect(prov.requests[0].tools).toEqual([]);
    expect(prov.requests[0].system).toBe("");
  });
});

describe("(m) files:changed", () => {
  it("carries convId and turnId", async () => {
    make([{ toolCalls: [tc("w1", "write_file", { path: "a.txt", content: "x" })] }, { content: "done" }]);
    const c = workspace();
    await engine.send(c.id, { text: "write" });
    await engine.waitIdle(c.id);
    const fc = events.find((e) => e.type === "files:changed") as Extract<EngineEvent, { type: "files:changed" }>;
    expect(fc).toMatchObject({ convId: c.id, turnId: getPath(c.id)[0].id, root: WS, paths: [`${WS}\\a.txt`] });
  });
});

describe("(n) errors", () => {
  it("an error after a delta is stream_dropped and keeps the partial content", async () => {
    make([{ content: "partial", error: new ProviderError("connection reset", null, "network", true, null) }]);
    const c = chat();
    await engine.send(c.id, { text: "hi" });
    await engine.waitIdle(c.id);
    const a = getPath(c.id)[1];
    expect(a).toMatchObject({ content: "partial", errorCode: "stream_dropped", error: "connection reset" });
    expect(turnEnds()[0]).toMatchObject({ status: "error", error: "connection reset" });
    expect(conv(c.id).lastError).toBe("connection reset");
  });

  it("an error before any delta keeps the provider code", async () => {
    make([{ error: new ProviderError("Out of credits", 402, "insufficient_credits", false, null) }]);
    const c = chat();
    await engine.send(c.id, { text: "hi" });
    await engine.waitIdle(c.id);
    expect(getPath(c.id)[1]).toMatchObject({ errorCode: "insufficient_credits", content: "" });
  });
});

describe("(o) contextBreakdown", () => {
  it("lists system prompt parts in §3.4 order", async () => {
    updateSettings((s) => ({
      ...s,
      agentInstructions: "Be careful",
      memoryEnabled: true,
      workspaces: [{ path: WS, name: "ws", lastUsedAt: 1, instructions: "Folder rules" }],
    }));
    call.handlers.project_instructions = () => "# From AGENTS.md\nRepo rules";
    upsertProject({ id: "p1", name: "Proj", instructions: "Project rules", knowledge: [], createdAt: 1, updatedAt: 1 });
    upsertMemory({ id: "m1", text: "User likes tabs", scope: "global", source: "user", createdAt: 1, updatedAt: 1 });
    const c = workspace({ agentMode: "plan", systemPrompt: "My prompt", projectId: "p1", assistantId: "builtin:code-reviewer" });
    appendMessage(c.id, { id: "", role: "user", content: "hello there", createdAt: Date.now() });
    const b = await engine.contextBreakdown(c.id);
    const order = b.parts.map((p) => p.source);
    expect(order).toEqual(["agent", "global", "agents-md", "workspace", "project", "memory", "assistant", "conversation", "plan"]);
    expect(b.parts.find((p) => p.source === "agents-md")?.editTarget).toEqual({ kind: "file", path: `${WS}\\AGENTS.md` });
    expect(b.parts.find((p) => p.source === "conversation")?.editTarget).toEqual({ kind: "conversation" });
    expect(b.toolsTokens).toBeGreaterThan(0);
    expect(b.messagesTokens).toBeGreaterThan(0);
    expect(b.totalTokens).toBe(b.parts.reduce((s, p) => s + p.tokens, 0) + b.toolsTokens + b.messagesTokens);
  });
});

describe("misc", () => {
  it("previewRequest returns the wire preview", async () => {
    const c = chat();
    const p = await engine.previewRequest(c.id);
    expect(p).toMatchObject({ url: "https://fake.test/v1/chat/completions", providerId: "openrouter", dialect: "openai-chat", dropped: [] });
  });

  it("ask() creates a non-activated chat and sends", async () => {
    make([{ content: "quick answer" }]);
    const r = await engine.ask("what time is it");
    await engine.waitIdle(r.convId);
    expect(uiStore.get().activeId).not.toBe(r.convId);
    expect(getPath(r.convId).at(-1)?.content).toBe("quick answer");
  });

  it("incognito: blobs memory-only, no debug, no memory tools", async () => {
    updateSettings({ memoryEnabled: true });
    make([{ content: "hi" }]);
    const c = workspace({ incognito: true });
    await engine.send(c.id, { text: "hello", attachments: [{ id: "a1", kind: "image", name: "x.png", mime: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgo=", size: 8 }] });
    await engine.waitIdle(c.id);
    const [u, a] = getPath(c.id);
    expect(u.attachments?.[0].dataUrl).toMatch(/^rcblob:/);
    expect(a.hasDebug).toBeUndefined();
    expect(prov.requests[0].tools.map((t) => t.name)).not.toContain("memory_add");
  });

  it("memory tools are offered when enabled and add facts", async () => {
    updateSettings({ memoryEnabled: true });
    make([{ toolCalls: [tc("m1", "memory_add", { text: "Prefers PowerShell" })] }, { content: "noted" }]);
    const c = workspace({ agentMode: "full" });
    await engine.send(c.id, { text: "remember that" });
    await engine.waitIdle(c.id);
    expect(prov.requests[0].tools.map((t) => t.name)).toContain("memory_add");
    expect(prov.requests[1].system).toContain("Prefers PowerShell");
  });

  it("subagent task returns the final report", async () => {
    make([
      { toolCalls: [tc("t1", "task", { description: "look around", prompt: "List the files" })] },
      { toolCalls: [tc("s1", "list_directory", {})] },
      { content: "Found a.txt and b.txt" },
      { content: "All done" },
    ]);
    const c = workspace();
    await engine.send(c.id, { text: "delegate" });
    await engine.waitIdle(c.id);
    const t = getPath(c.id).find((m) => m.toolName === "task");
    expect(t).toMatchObject({ toolStatus: "ok", content: "Found a.txt and b.txt" });
    expect(t?.stats?.cost).toBeCloseTo(0.02);
    expect(prov.requests[1].tools.map((x) => x.name)).not.toContain("write_file");
    expect(getPath(c.id).at(-1)?.content).toBe("All done");
  });

  it("create_artifact stores an artifact and links it to the message", async () => {
    make([{ toolCalls: [tc("x1", "create_artifact", { type: "html", title: "Page", content: "<h1>hi</h1>" })] }, { content: "see pane" }]);
    const c = workspace();
    await engine.send(c.id, { text: "make a page" });
    await engine.waitIdle(c.id);
    const asst = getPath(c.id)[1];
    expect(asst.artifactIds).toHaveLength(1);
  });

  it("recent models are maintained", async () => {
    make([{ content: "x" }]);
    const c = chat();
    await engine.send(c.id, { text: "hi" });
    await engine.waitIdle(c.id);
    const { settingsStore } = await import("../../state/stores");
    expect(settingsStore.get().recentModels[0]).toBe(MODEL);
  });

  it("before-quit hook records running background commands", async () => {
    call.handlers.list_processes = () => [
      { id: "1", command: "npm run dev", running: true, background: true, seconds: 3 },
      { id: "2", command: "npm test", running: true, background: false, seconds: 1 },
    ];
    const { runBeforeQuitHooks, kvGet } = await import("../../state/actions");
    await runBeforeQuitHooks();
    expect(await kvGet<string[]>("interrupted")).toEqual(["npm run dev"]);
  });
});
