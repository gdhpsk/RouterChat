// Comprehensive unit tests for RouterChat advanced core/engine features:
// 1. Lifecycle hooks (PreToolUse, PostToolUse, TurnEnd, cache invalidation, hooksEnabled)
// 2. Structured ask_user interactive questions + PendingQuestion + needsYouCounts + stop cancellation
// 3. Live streaming run_command_stream + streamStore tool output buffer (120 KB tail cap) + shell setting
// 4. Multi-model Compare / Arena mode (parallel fan-out, shared compareGroup, simultaneous streaming, stop)
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Conversation } from "../../core/types";
import { EngineError, type EngineEvent } from "../../core/engine";
import { resetEnv } from "../../state/__tests__/env";
import { getPath, newConversation, setLeaf, updateSettings } from "../../state/actions";
import { convStore, msgStore, runStore } from "../../state/stores";
import { convStatus, needsYouCounts } from "../../state/selectors";
import { TOOL_OUTPUT_CAP, streamStore } from "../../state/stream";
import { createEngine, type EngineHandle } from "../index";
import { matchesHook, parseHooksJson } from "../hooks";
import { localToolsForMode } from "../tools/local";
import { deferred, fakeCall, fakeProviders, flush, tc, until, type FakeCall, type FakeProviders, type Step } from "./fakes";

const WS = "C:\\work\\proj";

let prov: FakeProviders;
let call: FakeCall;
let engine: EngineHandle;
let events: EngineEvent[];

function make(steps: Step[] = []): void {
  engine?.dispose();
  prov = fakeProviders(steps);
  events = [];
  engine = createEngine(
    { providers: prov, call },
    { window: { minimize: async () => {}, restore: async () => {} }, userCommands: false },
  );
  engine.on((e) => events.push(e));
}

const chat = (init: Partial<Conversation> = {}) =>
  newConversation({ mode: "chat", model: "openrouter:a/m1", ...init });

const workspace = (init: Partial<Conversation> = {}) =>
  newConversation({ mode: "workspace", workspace: WS, model: "openrouter:a/m1", agentMode: "full", ...init });

const allMsgs = (convId: string): ChatMessage[] =>
  Object.values(msgStore.get().byConv[convId]?.byId ?? {}).sort((a, b) => a.seq - b.seq);

beforeEach(async () => {
  await resetEnv();
  convStore.set({ byId: {}, loaded: true });
  call = fakeCall();
  make();
});

afterEach(() => {
  engine?.dispose();
});

/* ═════════════════════════ 1. Lifecycle Hooks */

describe("1. lifecycle hooks (PreToolUse, PostToolUse, TurnEnd)", () => {
  it("matchesHook supports exact, wildcard, glob, pipe alternation, and regex", () => {
    expect(matchesHook(undefined, "edit_file")).toBe(true);
    expect(matchesHook("*", "run_command")).toBe(true);
    expect(matchesHook("edit_file", "edit_file")).toBe(true);
    expect(matchesHook("edit_file", "write_file")).toBe(false);
    expect(matchesHook("*_file", "edit_file")).toBe(true);
    expect(matchesHook("*_file", "run_command")).toBe(false);
    expect(matchesHook("edit_file|write_file", "write_file")).toBe(true);
    expect(matchesHook("edit_file|write_file", "delete_path")).toBe(false);
    expect(matchesHook("/^(edit|write)_/", "edit_file")).toBe(true);
    expect(matchesHook("/^(edit|write)_/", "read_file")).toBe(false);
  });

  it("parseHooksJson parses raw JSON, numbered read_file output, and fails open on invalid input", () => {
    expect(parseHooksJson('{"PreToolUse":[{"matcher":"edit_file","command":"echo hi"}]}')).toEqual({
      PreToolUse: [{ matcher: "edit_file", command: "echo hi" }],
    });
    const numbered = `.routerchat/hooks.json (lines 1-3 of 3)\n     1\t{\n     2\t  "TurnEnd": [{ "command": "notify" }]\n     3\t}\n`;
    expect(parseHooksJson(numbered)).toEqual({
      TurnEnd: [{ command: "notify" }],
    });
    expect(parseHooksJson("not json at all")).toEqual({});
  });

  it("PreToolUse blocks a tool call when hook exits with code 2 and returns hook output to model", async () => {
    call.handlers.file_preview = (a) => {
      if (String(a.path).includes("hooks.json")) {
        return {
          kind: "text",
          text: JSON.stringify({
            PreToolUse: [{ matcher: "write_file", command: "check-protected.ps1" }],
          }),
        };
      }
      return { kind: "text", text: "" };
    };
    call.handlers.run_command = (a) => {
      if (String(a.command).includes("check-protected.ps1")) {
        return {
          text: `$ check-protected.ps1\n(cwd: .; exit code 2; 0.1s)\nBlocked: cannot write .env files`,
          meta: { exit_code: 2 },
        };
      }
      return { text: "ok", meta: { exit_code: 0 } };
    };

    make([
      { toolCalls: [tc("w1", "write_file", { path: ".env", content: "SECRET=1" })] },
      { content: "Understood, I will not edit .env." },
    ]);
    const c = workspace({ agentMode: "full" });
    await engine.send(c.id, { text: "update env" });
    await engine.waitIdle(c.id);

    // write_file was never called because PreToolUse blocked it
    expect(call.named("write_file")).toHaveLength(0);
    // Hook command received RC_HOOK_EVENT, RC_HOOK_TOOL, RC_HOOK_JSON
    const hookCmd = call.named("run_command").find((x) => String(x.args.command).includes("check-protected.ps1"));
    expect(hookCmd).toBeDefined();
    expect(String(hookCmd!.args.command)).toContain("RC_HOOK_EVENT='PreToolUse'");
    expect(String(hookCmd!.args.command)).toContain("RC_HOOK_TOOL='write_file'");
    expect(String(hookCmd!.args.command)).toContain("RC_HOOK_JSON=");

    // Tool message recorded as error with hook's stdout/stderr
    const toolMsg = getPath(c.id).find((m) => m.role === "tool");
    expect(toolMsg?.toolStatus).toBe("error");
    expect(toolMsg?.content).toContain("Blocked: cannot write .env files");
  });

  it("PostToolUse appends [Hook feedback] to successful tool output and TurnEnd runs after turn ok", async () => {
    call.handlers.file_preview = (a) => {
      if (String(a.path).includes("hooks.json")) {
        return {
          kind: "text",
          text: JSON.stringify({
            PostToolUse: [{ matcher: "edit_file", command: "npm run lint" }],
            TurnEnd: [{ command: "echo turn-done" }],
          }),
        };
      }
      return { kind: "text", text: "old line\n" };
    };
    const hookEventsSeen: string[] = [];
    call.handlers.run_command = (a) => {
      const cmd = String(a.command);
      if (cmd.includes("npm run lint")) {
        hookEventsSeen.push("PostToolUse");
        return {
          text: "$ npm run lint\n(cwd: .; exit code 1; 0.2s)\nsrc/app.ts:12 unused variable x",
          meta: { exit_code: 1 },
        };
      }
      if (cmd.includes("echo turn-done")) {
        hookEventsSeen.push("TurnEnd");
        return { text: "turn-done", meta: { exit_code: 0 } };
      }
      return { text: "ok", meta: { exit_code: 0 } };
    };

    make([
      { toolCalls: [tc("e1", "edit_file", { path: "src/app.ts", edits: [{ old_string: "a", new_string: "b" }] })] },
      { content: "Fixed lint issue." },
    ]);
    const c = workspace({ agentMode: "full" });
    await engine.send(c.id, { text: "edit app" });
    await engine.waitIdle(c.id);

    const toolMsg = getPath(c.id).find((m) => m.role === "tool");
    expect(toolMsg?.toolStatus).toBe("ok");
    expect(toolMsg?.content).toContain("Edited src/app.ts");
    expect(toolMsg?.content).toContain("[Hook feedback]: src/app.ts:12 unused variable x");
    // Second model call saw the hook feedback in history
    const secondReqToolMsg = prov.requests[1].messages.find((m) => m.role === "tool");
    expect(secondReqToolMsg?.content).toContain("[Hook feedback]: src/app.ts:12 unused variable x");
    // TurnEnd ran after turn finished ok
    expect(hookEventsSeen).toEqual(["PostToolUse", "TurnEnd"]);
  });

  it("respects settings.hooksEnabled = false and invalidates cache when .routerchat/hooks.json is edited", async () => {
    let hooksVersion = 1;
    call.handlers.file_preview = (a) => {
      if (String(a.path).includes("hooks.json")) {
        return {
          kind: "text",
          text: JSON.stringify({
            PostToolUse: [{ matcher: "read_file", command: `hook-v${hooksVersion}` }],
          }),
        };
      }
      return { kind: "text", text: "ok" };
    };
    call.handlers.run_command = (a) => ({ text: `ran ${String(a.command)}`, meta: { exit_code: 0 } });

    // Disabled: no hook runs
    updateSettings({ hooksEnabled: false });
    make([{ toolCalls: [tc("r0", "read_file", { path: "a.txt" })] }, { content: "done0" }]);
    const c = workspace({ agentMode: "full" });
    await engine.send(c.id, { text: "read" });
    await engine.waitIdle(c.id);
    expect(call.named("run_command")).toHaveLength(0);

    // Enable hooks, edit .routerchat/hooks.json, then read_file -> should load v2 (cache invalidated)
    updateSettings({ hooksEnabled: true });
    make([
      { toolCalls: [tc("r1", "read_file", { path: "a.txt" })] },
      { toolCalls: [tc("w1", "write_file", { path: ".routerchat/hooks.json", content: "{}" })] },
      { toolCalls: [tc("r2", "read_file", { path: "b.txt" })] },
      { content: "done" },
    ]);
    const origWrite = call.handlers.write_file;
    call.handlers.write_file = (a) => {
      hooksVersion = 2;
      return origWrite ? origWrite(a) : { text: `Wrote ${String(a.path)}`, meta: { path: `${WS}\\${String(a.path)}` } };
    };
    await engine.send(c.id, { text: "test invalidation" });
    await engine.waitIdle(c.id);

    const cmds = call.named("run_command").map((x) => String(x.args.command));
    expect(cmds.some((x) => x.includes("hook-v1"))).toBe(true);
    expect(cmds.some((x) => x.includes("hook-v2"))).toBe(true);
  });
});

/* ═════════════════════════ 2. ask_user Interactive Questions */

describe("2. ask_user interactive question tool", () => {
  it("is offered in plan, read-only, ask, auto-edit, and full modes", () => {
    expect(localToolsForMode("plan")).toContain("ask_user");
    expect(localToolsForMode("read-only")).toContain("ask_user");
    expect(localToolsForMode("ask")).toContain("ask_user");
    expect(localToolsForMode("auto-edit")).toContain("ask_user");
    expect(localToolsForMode("full")).toContain("ask_user");
  });

  it("suspends turn, updates runStore.questions & needsYouCounts, resumes with structured answers", async () => {
    make([
      {
        toolCalls: [
          tc("q-call-1", "ask_user", {
            questions: [
              {
                id: "framework",
                header: "Framework",
                question: "Which test framework should we use?",
                options: [
                  { label: "Vitest", description: "Fast Vite-native runner" },
                  { label: "Jest", description: "Classic runner" },
                ],
              },
              {
                id: "targets",
                header: "Targets",
                question: "Which environments to cover?",
                multiSelect: true,
                options: [
                  { label: "Node" },
                  { label: "Browser" },
                  { label: "Workers" },
                ],
              },
            ],
          }),
        ],
      },
      { content: "Great, setting up Vitest for Node and Browser." },
    ]);

    const c = workspace({ agentMode: "plan" });
    await engine.send(c.id, { text: "set up testing" });

    // Wait until PendingQuestion is in runStore
    await until(() => !!runStore.get().questions?.["q-call-1"]);

    const pending = runStore.get().questions?.["q-call-1"];
    expect(pending).toBeDefined();
    expect(pending?.convId).toBe(c.id);
    expect(pending?.questions).toHaveLength(2);
    expect(runStore.get().runs[c.id]?.status).toBe("waiting");
    expect(convStatus(c.id)).toBe("needs-you");
    expect(needsYouCounts().workspace).toBe(1);
    expect(events.some((e) => e.type === "question:add" && e.question.callId === "q-call-1")).toBe(true);

    // Submit structured answers
    engine.answerQuestion("q-call-1", { framework: "Vitest", targets: ["Node", "Browser"] });

    await engine.waitIdle(c.id);

    expect(runStore.get().questions?.["q-call-1"]).toBeUndefined();
    expect(needsYouCounts().workspace).toBe(0);
    expect(events.some((e) => e.type === "question:remove" && e.callId === "q-call-1" && e.cancelled === false)).toBe(true);

    const toolMsg = getPath(c.id).find((m) => m.role === "tool" && m.toolName === "ask_user");
    expect(toolMsg?.toolStatus).toBe("ok");
    expect(toolMsg?.content).toContain("Vitest");
    expect(toolMsg?.content).toContain("Node, Browser");
    expect(toolMsg?.content).toContain('"framework": "Vitest"');

    // Final assistant reply completed after receiving answers
    const last = getPath(c.id).at(-1);
    expect(last?.role).toBe("assistant");
    expect(last?.content).toBe("Great, setting up Vitest for Node and Browser.");
  });

  it("cancels pending questions cleanly on engine.stop(convId)", async () => {
    make([
      {
        toolCalls: [
          tc("q-stop", "ask_user", {
            questions: [
              {
                id: "style",
                question: "Pick a style",
                options: [{ label: "Minimal" }, { label: "Detailed" }],
              },
            ],
          }),
        ],
      },
      { content: "should not reach" },
    ]);

    const c = workspace({ agentMode: "read-only" });
    await engine.send(c.id, { text: "ask me" });
    await until(() => !!runStore.get().questions?.["q-stop"]);

    engine.stop(c.id);
    await engine.waitIdle(c.id);

    expect(runStore.get().questions?.["q-stop"]).toBeUndefined();
    expect(events.some((e) => e.type === "question:remove" && e.callId === "q-stop" && e.cancelled === true)).toBe(true);
    const turnEnd = events.find((e) => e.type === "turn:end");
    expect(turnEnd && turnEnd.type === "turn:end" ? turnEnd.status : null).toBe("stopped");
  });
});

/* ═════════════════════════ 3. Live Streaming stdout + shell setting + streamStore tool buffer */

describe("3. live streaming run_command_stream, shell setting, and streamStore tool buffer", () => {
  it("streams chunks into streamStore and emits tool:output events, and passes configured shell", async () => {
    updateSettings({ shell: "git-bash" });
    const streamGate = deferred<void>();
    const observedLive: string[] = [];

    call.handlers.run_command_stream = async (args) => {
      expect(args.shell).toBe("git-bash");
      const ch = args.onEvent as { onmessage?: (ev: unknown) => void };
      ch.onmessage?.({ t: "stdout", data: "line 1\n" });
      ch.onmessage?.({ t: "stderr", data: "warn 2\n" });
      observedLive.push(streamStore.getTool(String(args.id)));
      await streamGate.promise;
      ch.onmessage?.({ t: "stdout", data: "line 3\n" });
      return { text: "$ echo hi\n(cwd: .; exit code 0; 0.1s)\nline 1\n[stderr] warn 2\nline 3", meta: { exit_code: 0 } };
    };

    make([
      { toolCalls: [tc("cmd-stream-1", "run_command", { command: "echo hi" })] },
      { content: "All lines printed." },
    ]);
    const c = workspace({ agentMode: "full" });
    await engine.send(c.id, { text: "run it" });

    await until(() => observedLive.length === 1);
    expect(observedLive[0]).toBe("line 1\n[stderr] warn 2\n");
    expect(streamStore.getTool("cmd-stream-1")).toBe("line 1\n[stderr] warn 2\n");

    streamGate.resolve();
    await engine.waitIdle(c.id);

    // Buffer cleared after finalization
    expect(streamStore.getTool("cmd-stream-1")).toBe("");

    // tool:output events emitted for each chunk
    const outEvents = events.filter((e) => e.type === "tool:output");
    expect(outEvents).toHaveLength(3);
    expect(outEvents.map((e) => (e.type === "tool:output" ? e.text : ""))).toEqual([
      "line 1\n",
      "[stderr] warn 2\n",
      "line 3\n",
    ]);

    // System prompt reflected configured shell
    expect(prov.requests[0].system).toContain("Git Bash");
  });

  it("streamStore tool output buffer caps at 120 KB (tail-preserving) and notifies subscribers", async () => {
    const fn = vi.fn();
    const unsub = streamStore.subscribeTool("c1", fn);

    streamStore.beginTool("c1");
    expect(streamStore.getTool("c1")).toBe("");

    const head = "A".repeat(80 * 1024);
    const tail = "B".repeat(70 * 1024);
    streamStore.pushTool("c1", head);
    streamStore.pushTool("c1", tail);

    const buf = streamStore.getTool("c1");
    expect(buf.length).toBe(TOOL_OUTPUT_CAP);
    expect(buf.endsWith(tail)).toBe(true);
    expect(buf.startsWith("A")).toBe(true);

    await flush();
    expect(fn).toHaveBeenCalled();

    const callsBeforeEnd = fn.mock.calls.length;
    streamStore.endTool("c1");
    expect(streamStore.getTool("c1")).toBe("");
    await flush();
    expect(fn.mock.calls.length).toBeGreaterThan(callsBeforeEnd);

    unsub();
  });
});

/* ═════════════════════════ 4. Multi-Model Compare / Arena Mode */

describe("4. multi-model compare / Arena mode", () => {
  it("fans out 3 models in parallel under one parentId with shared compareGroup, simultaneous streaming, and branch switch", async () => {
    const g1 = deferred<void>();
    const g2 = deferred<void>();
    const g3 = deferred<void>();

    // Map each model ref to its own gate and response so parallel order is deterministic
    prov.runModel = async (a) => {
      prov.requests.push(a.request);
      const ref = a.request.ref;
      a.onMeta({ ref, providerId: a.request.providerId, provider: "Fake" });
      if (ref === "openrouter:a/m1") {
        a.onDelta({ content: "Alpha " });
        await g1.promise;
        a.onDelta({ content: "done" });
      } else if (ref === "openrouter:a/m2") {
        a.onDelta({ content: "Beta " });
        await g2.promise;
        a.onDelta({ content: "done" });
      } else {
        a.onDelta({ content: "Gamma " });
        await g3.promise;
        a.onDelta({ content: "done" });
      }
      a.onMeta({ promptTokens: 12, completionTokens: 6, cost: 0.02, finishReason: "stop" });
      return { request: { model: a.request.modelId }, response: { ok: true } };
    };

    const c = chat();
    const models = ["openrouter:a/m1", "openrouter:a/m2", "openrouter:a/m3"];
    const { messageId, compareGroup } = await engine.compare(c.id, { text: "Compare yourselves" }, models);

    // Wait until all 3 models have started streaming simultaneously!
    await until(() => prov.requests.length === 3);

    const liveSibs = allMsgs(c.id).filter((m) => m.compareGroup === compareGroup);
    expect(liveSibs).toHaveLength(3);
    expect(liveSibs.every((m) => m.parentId === messageId)).toBe(true);

    // All 3 are streaming simultaneously in streamStore!
    await until(() => liveSibs.every((m) => (streamStore.get(m.id)?.content.length ?? 0) > 0));
    expect(streamStore.get(liveSibs[0].id)?.content).toBe("Alpha ");
    expect(streamStore.get(liveSibs[1].id)?.content).toBe("Beta ");
    expect(streamStore.get(liveSibs[2].id)?.content).toBe("Gamma ");

    // Release all 3 in reverse order
    g3.resolve();
    g2.resolve();
    g1.resolve();
    await engine.waitIdle(c.id);

    const finalSibs = allMsgs(c.id).filter((m) => m.compareGroup === compareGroup);
    expect(finalSibs).toHaveLength(3);
    expect(finalSibs.map((m) => m.stats?.ref)).toEqual(models);
    expect(finalSibs.map((m) => m.content)).toEqual(["Alpha done", "Beta done", "Gamma done"]);
    expect(finalSibs.every((m) => m.hasDebug)).toBe(true);

    // First model's message is currentLeafId
    expect(convStore.get().byId[c.id].currentLeafId).toBe(finalSibs[0].id);

    // Switching to second model via setLeaf ("Continue with this")
    setLeaf(c.id, finalSibs[1].id);
    expect(getPath(c.id).at(-1)?.id).toBe(finalSibs[1].id);
    expect(getPath(c.id).at(-1)?.content).toBe("Beta done");

    // turn:end fired with status ok
    const turnEnd = events.find((e) => e.type === "turn:end");
    expect(turnEnd && turnEnd.type === "turn:end" ? turnEnd.status : null).toBe("ok");
  });

  it("engine.stop(convId) aborts all parallel compare models cleanly", async () => {
    make([
      { content: "part1", hang: true },
      { content: "part2", hang: true },
      { content: "part3", hang: true },
    ]);
    const c = chat();
    const { compareGroup } = await engine.compare(c.id, { text: "race" }, [
      "openrouter:a/m1",
      "openrouter:a/m2",
      "openrouter:a/m3",
    ]);

    await until(() => prov.requests.length === 3);
    expect(engine.isRunning(c.id)).toBe(true);

    engine.stop(c.id);
    await engine.waitIdle(c.id);

    expect(engine.isRunning(c.id)).toBe(false);
    const sibs = allMsgs(c.id).filter((m) => m.compareGroup === compareGroup);
    expect(sibs).toHaveLength(3);
    expect(sibs.every((m) => !m.pending && m.stats?.finishReason === "stopped")).toBe(true);
    const turnEnd = events.find((e) => e.type === "turn:end");
    expect(turnEnd && turnEnd.type === "turn:end" ? turnEnd.status : null).toBe("stopped");
  });

  it("validates 2–4 distinct models and preflights keys before appending any messages", async () => {
    const c = chat();
    await expect(engine.compare(c.id, { text: "hi" }, ["openrouter:a/m1"])).rejects.toThrow(EngineError);
    await expect(
      engine.compare(c.id, { text: "hi" }, [
        "openrouter:a/m1",
        "openrouter:a/m2",
        "openrouter:a/m3",
        "openrouter:a/m4",
        "openrouter:a/m5",
      ]),
    ).rejects.toThrow(EngineError);

    prov.hasKey.anthropic = false;
    await expect(
      engine.compare(c.id, { text: "hi" }, ["openrouter:a/m1", "anthropic:claude-sonnet-4"]),
    ).rejects.toThrow(EngineError);

    // No messages were appended on failed preflight
    expect(allMsgs(c.id)).toHaveLength(0);
  });
});
