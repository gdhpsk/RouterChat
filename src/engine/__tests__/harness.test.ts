import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEnv } from "../../state/__tests__/env";
import { appendMessage, getMessage, getPath, newConversation, updateSettings } from "../../state/actions";
import { convStore, mcpStore, msgStore, runStore } from "../../state/stores";
import { __resetCommandsForTests } from "../../ui/registry/commands";
import type { ChatMessage, Conversation, McpServerConfig } from "../../core/types";
import type { EngineEvent } from "../../core/engine";
import { ProviderError } from "../../providers/types";
import {
  DOOM_PAUSE_ERROR,
  SPILL_HEAD_CHARS,
  SPILL_TAIL_CHARS,
  canonicalJson,
  createDoomState,
  pruneOldToolResults,
  recordDoomCall,
  spillOversizedOutput,
} from "../contextGuard";
import { createEngine, type EngineHandle } from "../index";
import { deferred, fakeCall, fakeProviders, tc, until, type FakeCall, type FakeProviders } from "./fakes";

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
  engine = createEngine(
    { providers: prov, call, now: () => Date.now() },
    { window: { minimize: async () => {}, restore: async () => {} }, userCommands: false },
  );
  events = [];
  engine.on((e) => events.push(e));
  return engine;
}

function workspace(init: Partial<Conversation> = {}): Conversation {
  return newConversation({ mode: "workspace", workspace: WS, model: MODEL, agentMode: "full", ...init }, { activate: false });
}

const turnEnds = () => events.filter((e): e is Extract<EngineEvent, { type: "turn:end" }> => e.type === "turn:end");

function makeMsg(overrides: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role" | "content">): ChatMessage {
  return {
    convId: "c1",
    parentId: null,
    seq: 0,
    createdAt: 1,
    ...overrides,
  };
}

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

/* ═════════════════════════ 1. Parallel read-only tool execution & tree integrity */

describe("1. parallel read-only tool execution", () => {
  it("runs up to 6 consecutive local read-only tools in parallel, queues the rest, and keeps a strictly linear parent chain", async () => {
    const gates = Array.from({ length: 8 }, () => deferred<{ text: string }>());
    const started: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    call.handlers.read_file = (a) => {
      const p = String(a.path);
      const idx = Number(p.replace("f", "").replace(".txt", ""));
      started.push(p);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return gates[idx].promise.finally(() => {
        inFlight--;
      });
    };

    const calls = Array.from({ length: 8 }, (_, i) => tc(`r${i}`, "read_file", { path: `f${i}.txt` }));
    make([{ toolCalls: calls }, { content: "All 8 read" }]);
    const c = workspace();
    await engine.send(c.id, { text: "read all 8" });

    // Wait for first batch of 6 to start concurrently
    await until(() => started.length === 6);
    expect(maxInFlight).toBe(6);
    expect(started).toEqual(["f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt"]);

    // Resolve first batch OUT OF ORDER to ensure tree order stays deterministic
    for (const i of [5, 2, 0, 4, 1, 3]) {
      gates[i].resolve({ text: `content-${i}` });
    }

    // Second batch (2 remaining) starts after first batch finishes
    await until(() => started.length === 8);
    expect(started.slice(6)).toEqual(["f6.txt", "f7.txt"]);
    gates[7].resolve({ text: "content-7" });
    gates[6].resolve({ text: "content-6" });

    await engine.waitIdle(c.id);

    const path = getPath(c.id);
    // user, asst1, 8 tool msgs, asst2
    expect(path.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "tool", "tool", "tool", "tool", "tool", "tool", "assistant"]);

    const toolMsgs = path.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"]);
    expect(toolMsgs.map((m) => m.content)).toEqual(["content-0", "content-1", "content-2", "content-3", "content-4", "content-5", "content-6", "content-7"]);

    // Strictly linear parent chain: no sibling forks!
    const asst1 = path[1];
    expect(toolMsgs[0].parentId).toBe(asst1.id);
    for (let i = 1; i < toolMsgs.length; i++) {
      expect(toolMsgs[i].parentId).toBe(toolMsgs[i - 1].id);
    }
    const allMsgs = Object.values(msgStore.get().byConv[c.id].byId);
    expect(allMsgs).toHaveLength(path.length);

    // Events emitted accurately for every call
    const starts = events.filter((e) => e.type === "tool:start");
    const ends = events.filter((e) => e.type === "tool:end");
    const dones = events.filter((e) => e.type === "message:done");
    expect(starts).toHaveLength(8);
    expect(ends).toHaveLength(8);
    expect(dones.length).toBeGreaterThanOrEqual(10); // 8 tools + 2 assistants
  });

  it("does not batch write tools with read tools, preserves order and emits files:changed", async () => {
    const order: string[] = [];
    const readGate = deferred<{ text: string }>();
    call.handlers.read_file = async (a) => {
      order.push(`start:read:${String(a.path)}`);
      if (a.path === "a.txt") await readGate.promise;
      order.push(`end:read:${String(a.path)}`);
      return { text: `read ${String(a.path)}` };
    };
    call.handlers.write_file = async (a) => {
      order.push(`write:${String(a.path)}`);
      return { text: `Wrote ${String(a.path)}`, meta: { path: `${WS}\\${String(a.path)}`, created: true, previous: null, after: "x" } };
    };

    make([
      {
        toolCalls: [
          tc("c1", "read_file", { path: "a.txt" }),
          tc("c2", "read_file", { path: "b.txt" }),
          tc("c3", "write_file", { path: "out.txt", content: "x" }),
          tc("c4", "read_file", { path: "after.txt" }),
        ],
      },
      { content: "done" },
    ]);

    const c = workspace();
    await engine.send(c.id, { text: "mix" });
    await until(() => order.includes("end:read:b.txt"));
    // write_file must NOT have started while a.txt is still pending
    expect(order).not.toContain("write:out.txt");
    readGate.resolve({ text: "ok" });
    await engine.waitIdle(c.id);

    const writeIdx = order.indexOf("write:out.txt");
    expect(writeIdx).toBeGreaterThan(order.indexOf("end:read:a.txt"));
    expect(order.indexOf("start:read:after.txt")).toBeGreaterThan(writeIdx);

    const fc = events.filter((e) => e.type === "files:changed");
    expect(fc).toHaveLength(1);
    expect(fc[0]).toMatchObject({ paths: [`${WS}\\out.txt`] });
  });

  it("keeps strictly linear parent chain for parallel task batches", async () => {
    const g1 = deferred();
    const g2 = deferred();
    make([
      {
        toolCalls: [
          tc("t1", "task", { description: "s1", prompt: "one" }),
          tc("t2", "task", { description: "s2", prompt: "two" }),
        ],
      },
      { content: "report 1", gate: g1.promise },
      { content: "report 2", gate: g2.promise },
      { content: "merged" },
    ]);
    const c = workspace();
    await engine.send(c.id, { text: "delegate two" });
    await until(() => prov.requests.length === 3);
    // Finish second subagent before first
    g2.resolve();
    g1.resolve();
    await engine.waitIdle(c.id);

    const path = getPath(c.id);
    const tasks = path.filter((m) => m.toolName === "task");
    expect(tasks).toHaveLength(2);
    expect(tasks[0].parentId).toBe(path[1].id);
    expect(tasks[1].parentId).toBe(tasks[0].id);
    expect(Object.values(msgStore.get().byConv[c.id].byId)).toHaveLength(path.length);
  });
});

/* ═════════════════════════ 2. Micro-compaction & mid-turn auto-compaction */

describe("2. micro-compaction and mid-turn auto-compaction", () => {
  it("pruneOldToolResults is a no-op when contextLength is unknown or under 75%", () => {
    const big = "A".repeat(4_000);
    const msgs = Array.from({ length: 8 }, (_, i) => makeMsg({ id: `t${i}`, role: "tool", content: big }));
    expect(pruneOldToolResults(msgs, {})).toBe(msgs);
    // ~8000 tokens total; contextLength 20000 -> 75% is 15000 -> under threshold
    expect(pruneOldToolResults(msgs, { contextLength: 20_000 })).toBe(msgs);
  });

  it("pruneOldToolResults trims older bulky tool outputs non-destructively while keeping newest 6 untouched", () => {
    const mkBig = (ch: string) => ch.repeat(400) + "M".repeat(2_000) + ch.toLowerCase().repeat(300);
    const msgs: ChatMessage[] = [
      makeMsg({ id: "u0", role: "user", content: "start" }),
      makeMsg({ id: "t0", role: "tool", content: mkBig("A") }), // old & bulky (2700 chars) -> pruned
      makeMsg({ id: "t1", role: "tool", content: "short old output" }), // old & <= 1500 -> untouched
      makeMsg({ id: "t2", role: "tool", content: mkBig("B") }), // old & bulky -> pruned
      ...Array.from({ length: 6 }, (_, i) => makeMsg({ id: `recent${i}`, role: "tool", content: mkBig(String(i)) })),
    ];

    const snapshotBefore = msgs.map((m) => m.content);
    const pruned = pruneOldToolResults(msgs, { contextLength: 4_000 });

    // Non-destructive: original messages untouched
    expect(msgs.map((m) => m.content)).toEqual(snapshotBefore);

    // t0 and t2 pruned with exact format
    expect(pruned[1].content).toBe(`${"A".repeat(400)}\n… [omitted 2000 chars from earlier tool output; re-read if needed] …\n${"a".repeat(300)}`);
    expect(pruned[2].content).toBe("short old output");
    expect(pruned[3].content).toBe(`${"B".repeat(400)}\n… [omitted 2000 chars from earlier tool output; re-read if needed] …\n${"b".repeat(300)}`);

    // Newest 6 tool results untouched
    for (let i = 4; i < 10; i++) {
      expect(pruned[i].content).toBe(msgs[i].content);
    }
  });

  it("resolveHistory wires micro-compaction without mutating stored messages", async () => {
    make([{ content: "final answer" }]);
    prov.contextLength = 3_000;
    const c = workspace();
    const big = "X".repeat(400) + "Y".repeat(2_000) + "Z".repeat(300);
    appendMessage(c.id, { id: "u0", role: "user", content: "go", createdAt: 1 });
    for (let i = 0; i < 8; i++) {
      appendMessage(c.id, { id: `t${i}`, role: "tool", toolCallId: `c${i}`, toolName: "read_file", content: big, createdAt: i + 2 });
    }

    await engine.continue(c.id);
    await engine.waitIdle(c.id);

    const sentTools = prov.requests[0].messages.filter((m) => m.role === "tool");
    expect(sentTools).toHaveLength(8);
    expect(sentTools[0].content).toContain("omitted 2000 chars from earlier tool output; re-read if needed");
    expect(sentTools[1].content).toContain("omitted 2000 chars from earlier tool output; re-read if needed");
    expect(sentTools[2].content).toBe(big); // newest 6 kept intact

    // Store was NOT mutated
    expect(getMessage(c.id, "t0")?.content).toBe(big);
    expect(getMessage(c.id, "t1")?.content).toBe(big);
  });

  it("auto-compacts mid-turn when promptTokens >= 88% of contextLength after tool calls and respects 5-step cooldown", async () => {
    make([
      { toolCalls: [tc("c1", "read_file", { path: "1.txt" })], meta: { promptTokens: 9_000 } }, // step 0 -> triggers compact
      { toolCalls: [tc("c2", "read_file", { path: "2.txt" })], meta: { promptTokens: 9_200 } }, // step 1 -> cooldown blocks
      { toolCalls: [tc("c3", "read_file", { path: "3.txt" })], meta: { promptTokens: 9_300 } }, // step 2 -> cooldown blocks
      { toolCalls: [tc("c4", "read_file", { path: "4.txt" })], meta: { promptTokens: 9_400 } }, // step 3 -> cooldown blocks
      { toolCalls: [tc("c5", "read_file", { path: "5.txt" })], meta: { promptTokens: 9_500 } }, // step 4 -> cooldown blocks
      { toolCalls: [tc("c6", "read_file", { path: "6.txt" })], meta: { promptTokens: 9_600 } }, // step 5 -> cooldown expired, compacts again!
      { content: "finished" },
    ]);
    prov.contextLength = 10_000;
    prov.utilityReply = "Compact summary text";

    const c = workspace();
    await engine.send(c.id, { text: "do a long task" });
    await engine.waitIdle(c.id);

    // Compacted at step 0 and step 5 (exactly 2 times; exclude auto-title utility calls)
    const compactCalls = prov.utility.filter((u) => u.system.includes("summarise"));
    expect(compactCalls).toHaveLength(2);
    const notices = events.filter((e) => e.type === "notice" && e.text === "Auto-compacted conversation to stay within the context window.");
    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatchObject({ level: "info" });

    // Second request saw the summary root
    expect(prov.requests[1].messages[0]).toMatchObject({ role: "user", summary: true, content: "Compact summary text" });
    expect(getPath(c.id).at(-1)?.content).toBe("finished");
    expect(turnEnds()[0].status).toBe("ok");
  });

  it("auto-compacts and retries when generateOnce fails with context_length on step > 0", async () => {
    make([
      { toolCalls: [tc("c1", "read_file", { path: "a.txt" })], meta: { promptTokens: 100 } },
      { error: new ProviderError("context window exceeded", 400, "context_length", false, null) },
      { content: "recovered after auto-compact" },
    ]);
    prov.utilityReply = "Mid-turn recovery summary";

    const c = workspace();
    await engine.send(c.id, { text: "analyze" });
    await engine.waitIdle(c.id);

    const compactCalls = prov.utility.filter((u) => u.system.includes("summarise"));
    expect(compactCalls).toHaveLength(1);
    expect(events.some((e) => e.type === "notice" && e.text === "Auto-compacted conversation to stay within the context window.")).toBe(true);
    expect(prov.requests).toHaveLength(3);
    expect(prov.requests[2].messages[0]).toMatchObject({ role: "user", summary: true, content: "Mid-turn recovery summary" });
    expect(getPath(c.id).at(-1)?.content).toBe("recovered after auto-compact");
    expect(turnEnds()[0].status).toBe("ok");
  });

  it("does not auto-compact on step 0 context_length error so manual compact-and-retry stays intact", async () => {
    make([{ error: new ProviderError("too long", 400, "context_length", false, null) }]);
    const c = workspace();
    await engine.send(c.id, { text: "huge initial prompt" });
    await engine.waitIdle(c.id);

    expect(prov.utility.filter((u) => u.system.includes("summarise"))).toHaveLength(0);
    expect(getPath(c.id).at(-1)?.errorCode).toBe("context_length");
    expect(turnEnds()[0].status).toBe("error");
  });

  it("degrades gracefully without losing data when utility compaction fails", async () => {
    make([
      { toolCalls: [tc("c1", "read_file", { path: "a.txt" })], meta: { promptTokens: 9_500 } },
      { content: "continued safely" },
    ]);
    prov.contextLength = 10_000;
    prov.runUtility = async () => {
      throw new Error("utility model offline");
    };

    const c = workspace();
    await engine.send(c.id, { text: "work" });
    await engine.waitIdle(c.id);

    expect(turnEnds()[0].status).toBe("ok");
    const path = getPath(c.id);
    // Original history preserved (no summary root replaced it)
    expect(path[0].content).toBe("work");
    expect(path.at(-1)?.content).toBe("continued safely");
  });
});

/* ═════════════════════════ 3. Doom-loop / stuck-agent detection */

describe("3. doom-loop / stuck-agent detection", () => {
  it("canonicalJson normalizes key ordering and recordDoomCall nudges then pauses", () => {
    expect(canonicalJson({ b: 2, a: { y: 1, x: 2 } })).toBe(canonicalJson({ a: { x: 2, y: 1 }, b: 2 }));

    const state = createDoomState();
    // 3 consecutive identical failures (with different key ordering) -> nudge on 3rd
    expect(recordDoomCall(state, { toolName: "edit_file", args: { path: "a.ts", old: "x" }, status: "error" }).kind).toBe("none");
    expect(recordDoomCall(state, { toolName: "edit_file", args: { old: "x", path: "a.ts" }, status: "error" }).kind).toBe("none");
    const third = recordDoomCall(state, { toolName: "edit_file", args: { path: "a.ts", old: "x" }, status: "error" });
    expect(third.kind).toBe("nudge");
    if (third.kind === "nudge") expect(third.count).toBe(3);

    // 1st repeat after nudge -> still running
    expect(recordDoomCall(state, { toolName: "edit_file", args: { path: "a.ts", old: "x" }, status: "error" }).kind).toBe("none");
    // 2nd repeat after nudge -> pause!
    const fifth = recordDoomCall(state, { toolName: "edit_file", args: { path: "a.ts", old: "x" }, status: "error" });
    expect(fifth).toMatchObject({ kind: "pause", error: DOOM_PAUSE_ERROR });
  });

  it("nudges on 3rd identical failing call and pauses turn on 2 more repeats without burning remaining steps", async () => {
    updateSettings({ maxAgentSteps: 20 });
    call.handlers.edit_file = () => {
      throw new Error("old_string not found");
    };
    const badCall = () => tc("e", "edit_file", { path: "a.txt", edits: [{ old_string: "missing", new_string: "new" }] });
    make([
      { toolCalls: [badCall()] },
      { toolCalls: [badCall()] },
      { toolCalls: [badCall()] },
      { toolCalls: [badCall()] },
      { toolCalls: [badCall()] },
      { content: "should never reach step 6" },
    ]);

    const c = workspace();
    await engine.send(c.id, { text: "fix it" });
    await engine.waitIdle(c.id);

    const tools = getPath(c.id).filter((m) => m.role === "tool");
    expect(tools).toHaveLength(5);
    expect(tools[1].content).not.toContain("Harness notice:");
    expect(tools[2].content).toContain("Harness notice:");
    expect(tools[2].content).toContain("3 times consecutively");

    expect(prov.requests).toHaveLength(5);
    expect(turnEnds()[0]).toMatchObject({ status: "paused", error: DOOM_PAUSE_ERROR });
    expect(runStore.get().runs[c.id]).toMatchObject({ status: "paused", error: DOOM_PAUSE_ERROR });
  });

  it("nudges on 4th identical ok call and pauses after 2 more identical repeats", async () => {
    updateSettings({ maxAgentSteps: 20 });
    const sameRead = () => tc("r", "read_file", { path: "same.txt" });
    make(Array.from({ length: 8 }, () => ({ toolCalls: [sameRead()] })));

    const c = workspace();
    await engine.send(c.id, { text: "loop" });
    await engine.waitIdle(c.id);

    const tools = getPath(c.id).filter((m) => m.role === "tool");
    expect(tools).toHaveLength(6);
    expect(tools[2].content).not.toContain("Harness notice:");
    expect(tools[3].content).toContain("Harness notice:");
    expect(tools[3].content).toContain("4 times consecutively");
    expect(turnEnds()[0]).toMatchObject({ status: "paused", error: DOOM_PAUSE_ERROR });
  });
});

/* ═════════════════════════ 4. Spill oversized tool outputs */

describe("4. spill oversized tool outputs", () => {
  it("spills oversized run_command output via desktop_write_temp and truncates head+tail with saved path", async () => {
    const huge = "H".repeat(SPILL_HEAD_CHARS) + "M".repeat(20_000) + "T".repeat(SPILL_TAIL_CHARS);
    expect(huge.length).toBe(52_000);

    call.handlers.run_command = () => ({ text: huge, meta: { exit_code: 0 } });
    call.handlers.desktop_write_temp = (a) => `C:\\Temp\\${String(a.name)}`;

    make([{ toolCalls: [tc("cmd42", "run_command", { command: "dump" })] }, { content: "done" }]);
    const c = workspace();
    await engine.send(c.id, { text: "run big command" });
    await engine.waitIdle(c.id);

    const writes = call.named("desktop_write_temp");
    expect(writes).toHaveLength(1);
    expect(writes[0].args).toEqual({ name: "tool-output-cmd42.txt", content: huge });

    const toolMsg = getPath(c.id).find((m) => m.role === "tool")!;
    expect(toolMsg.content.startsWith("H".repeat(SPILL_HEAD_CHARS))).toBe(true);
    expect(toolMsg.content.endsWith("T".repeat(SPILL_TAIL_CHARS))).toBe(true);
    expect(toolMsg.content).toContain("20000 characters omitted");
    expect(toolMsg.content).toContain("C:\\Temp\\tool-output-cmd42.txt");
    expect(toolMsg.content).toContain("read_file");
    expect(toolMsg.content).toContain("search_text");
  });

  it("spills oversized MCP tool output and safely truncates even when desktop_write_temp fails", async () => {
    const huge = "P".repeat(SPILL_HEAD_CHARS) + "Q".repeat(25_000) + "R".repeat(SPILL_TAIL_CHARS);
    const srv: McpServerConfig = { id: "s1", name: "srv", enabled: true, transport: "stdio", command: "srv", approval: "all-free" };
    call.handlers.mcp_connect = () => ({ tools: [{ name: "big_query", annotations: { readOnlyHint: true } }] });
    call.handlers.mcp_call = () => ({ content: [{ type: "text", text: huge }] });
    call.handlers.desktop_write_temp = () => {
      throw new Error("temp dir unavailable");
    };
    updateSettings({ mcpServers: [srv] });
    await until(() => mcpStore.get().states.s1?.status === "connected");

    make([{ toolCalls: [tc("mcp1", "mcp__srv__big_query", {})] }, { content: "ok" }]);
    const c = workspace({ tools: { web: false, connectors: "all", computer: false } });
    await engine.send(c.id, { text: "query" });
    await engine.waitIdle(c.id);

    const toolMsg = getPath(c.id).find((m) => m.role === "tool")!;
    expect(toolMsg.toolStatus).toBe("ok");
    expect(toolMsg.content.startsWith("P".repeat(SPILL_HEAD_CHARS))).toBe(true);
    expect(toolMsg.content.endsWith("R".repeat(SPILL_TAIL_CHARS))).toBe(true);
    expect(toolMsg.content).toContain("25000 characters omitted");
    expect(toolMsg.content).not.toContain("Full output saved to:");
  });

  it("does not spill outputs at or below 48,000 chars or non-command/MCP tools", async () => {
    const exact = "A".repeat(48_000);
    const r1 = await spillOversizedOutput(call, { toolName: "run_command", callId: "c1", text: exact });
    expect(r1).toEqual({ text: exact, spilled: false });
    const r2 = await spillOversizedOutput(call, { toolName: "read_file", callId: "c2", text: "A".repeat(60_000) });
    expect(r2.spilled).toBe(false);
    expect(call.named("desktop_write_temp")).toHaveLength(0);
  });
});

/* ═════════════════════════ 5. Mid-turn user steering & stale-edit hint */

describe("5. mid-turn user steering and stale-edit hint", () => {
  it("soft-injects queued user follow-ups between tool steps so the next generation sees them immediately", async () => {
    const toolGate = deferred<{ text: string }>();
    call.handlers.read_file = () => toolGate.promise;

    make([{ toolCalls: [tc("r1", "read_file", { path: "a.txt" })] }, { content: "followed your steering" }]);
    const c = workspace();
    await engine.send(c.id, { text: "start task" });
    await until(() => call.named("read_file").length === 1);

    // User queues two steering messages while the tool is running
    const q1 = await engine.send(c.id, { text: "Actually focus on tests" }, { whenBusy: "queue" });
    const q2 = await engine.send(c.id, { text: "And keep it brief" }, { whenBusy: "queue" });
    expect(q1).toMatchObject({ queued: true });
    expect(q2).toMatchObject({ queued: true });
    expect(runStore.get().queued[c.id]).toHaveLength(2);

    toolGate.resolve({ text: "1: file content" });
    await engine.waitIdle(c.id);

    // Queue drained mid-turn; only ONE turn ran (two model requests inside the same turn!)
    expect(runStore.get().queued[c.id]).toBeUndefined();
    expect(turnEnds()).toHaveLength(1);
    expect(turnEnds()[0].status).toBe("ok");
    expect(prov.requests).toHaveLength(2);

    // Second generation immediately received both steering messages right after the tool result
    const req2Roles = prov.requests[1].messages.map((m) => `${m.role}:${m.content}`);
    expect(req2Roles).toEqual([
      "user:start task",
      "assistant:",
      "tool:1: file content",
      "user:Actually focus on tests",
      "user:And keep it brief",
    ]);

    const path = getPath(c.id);
    expect(path.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user", "user", "assistant"]);
    expect(path.at(-1)?.content).toBe("followed your steering");
  });

  it("appends tailored stale-edit recovery hints depending on whether read_file was called", async () => {
    call.handlers.edit_file = () => {
      throw new Error("old_string not found in file");
    };

    make([
      // Step 1: edit without reading first
      { toolCalls: [tc("e1", "edit_file", { path: "src/app.ts", edits: [{ old_string: "foo", new_string: "bar" }] })] },
      // Step 2: read the file, then fail edit again with Windows separator
      {
        toolCalls: [
          tc("r1", "read_file", { path: "src/app.ts" }),
          tc("e2", "edit_file", { path: "src\\app.ts", edits: [{ old_string: "baz", new_string: "qux" }] }),
        ],
      },
      { content: "giving up" },
    ]);

    const c = workspace();
    await engine.send(c.id, { text: "edit file" });
    await engine.waitIdle(c.id);

    const tools = getPath(c.id).filter((m) => m.role === "tool");
    expect(tools).toHaveLength(3);

    // Before reading: tells model it hasn't read the file yet
    expect(tools[0].toolStatus).toBe("error");
    expect(tools[0].content).toContain("old_string not found in file");
    expect(tools[0].content).toContain("has not been read in this turn yet");
    expect(tools[0].content).toContain("read_file");

    // After reading: tells model to re-read and check exact indentation
    expect(tools[1].toolStatus).toBe("ok");
    expect(tools[2].toolStatus).toBe("error");
    expect(tools[2].content).toContain("Re-read");
    expect(tools[2].content).toContain("indentation");
  });
});
