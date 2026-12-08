import { describe, expect, it, vi } from "vitest";
import type { ChatMessage, Conversation, PendingApproval, PendingQuestion, RunState, Settings } from "../../core/types";
import type { EngineApi } from "../../core/engine";
import { DEFAULT_SETTINGS } from "../../storage/settings";
import { clampForDevice, modeAllowed, needsClamp, planApprovalMode } from "../clamp";
import {
  createDiffMemory,
  currentRev,
  diffState,
  publicSettings,
  sanitizeMessage,
  streamOnlyChange,
  summarize,
  WIRE,
  type RemoteSnapshot,
  type SummaryContext,
} from "../diff";
import { createHandlers, type BridgeDeps } from "../handlers";
import { RemoteFault } from "../protocol";
import { isPublicHost, parseHosts } from "../RemotePanel";
import { dataUrlBytes, safeRelPath, validateRequest } from "../validate";

const CTX: SummaryContext = {
  assistants: { a1: { name: "Coder", emoji: "💻" } },
  projects: { p1: { name: "Alpha" } },
  mcpEnabled: ["gh", "fs"],
  defaultAgentMode: "ask",
};

function makeConv(over: Partial<Conversation> = {}): Conversation {
  return {
    id: "c1",
    title: "Test chat",
    titleSource: "user",
    mode: "chat",
    model: "openrouter:anthropic/claude-sonnet-4",
    systemPrompt: "",
    params: { values: {}, enabled: {}, extraBody: "" },
    tools: { web: false, connectors: [], computer: false },
    createdAt: 1000,
    updatedAt: 2000,
    currentLeafId: null,
    messageCount: 0,
    nextSeq: 1,
    preview: "",
    totalCost: 0,
    totalTokens: 0,
    lastContextTokens: 0,
    ...over,
  };
}

function makeMsg(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "m1",
    convId: "c1",
    parentId: null,
    seq: 1,
    role: "user",
    content: "hello",
    createdAt: 1000,
    ...over,
  };
}

function snap(over: Partial<RemoteSnapshot> = {}): RemoteSnapshot {
  return {
    convs: {},
    msgs: {},
    runs: {},
    approvals: {},
    ctx: CTX,
    ...over,
  };
}

describe("remote diff.ts", () => {
  it("appends emit msg.upsert with afterId; branch/clear emit msg.reset", () => {
    const m1 = makeMsg({ id: "m1", role: "user", content: "hi" });
    const m2 = makeMsg({ id: "m2", parentId: "m1", role: "assistant", content: "hello" });
    const c1 = makeConv({ currentLeafId: "m1", messageCount: 1 });
    const mem = createDiffMemory(100);
    const subs = new Set(["c1"]);

    // Baseline seed
    const s0 = snap({ convs: { c1 }, msgs: { c1: { status: "ready", byId: { m1 } } } });
    diffState(snap(), s0, subs, mem);

    // Append m2 → msg.upsert with afterId = m1
    const c1b = { ...c1, currentLeafId: "m2", messageCount: 2, updatedAt: 3000 };
    const s1 = snap({ convs: { c1: c1b }, msgs: { c1: { status: "ready", byId: { m1, m2 } } } });
    const ev1 = diffState(s0, s1, subs, mem);
    const up = ev1.find((e) => e.type === "msg.upsert");
    expect(up).toBeDefined();
    if (up && up.type === "msg.upsert") {
      expect(up.message.id).toBe("m2");
      expect(up.afterId).toBe("m1");
      expect(up.message.rev).toBe(101);
    }

    // Branch switch to sibling m2b → msg.reset
    const m2b = makeMsg({ id: "m2b", parentId: "m1", role: "assistant", content: "alt" });
    const c1c = { ...c1b, currentLeafId: "m2b", updatedAt: 4000 };
    const s2 = snap({ convs: { c1: c1c }, msgs: { c1: { status: "ready", byId: { m1, m2, m2b } } } });
    const ev2 = diffState(s1, s2, subs, mem);
    expect(ev2.some((e) => e.type === "msg.reset" && e.convId === "c1")).toBe(true);

    // Clear conversation → msg.reset
    const c1d = { ...c1c, currentLeafId: null, messageCount: 0, updatedAt: 5000 };
    const s3 = snap({ convs: { c1: c1d }, msgs: { c1: { status: "ready", byId: {} } } });
    const ev3 = diffState(s2, s3, subs, mem);
    expect(ev3.some((e) => e.type === "msg.reset" && e.convId === "c1")).toBe(true);
  });

  it("suppresses pending content-only changes and bumps rev on completion", () => {
    const m1 = makeMsg({ id: "m1", role: "user", content: "go" });
    const m2a = makeMsg({ id: "m2", parentId: "m1", role: "assistant", content: "hel", pending: true });
    const m2b = { ...m2a, content: "hello world", reasoning: "thinking..." };
    const m2done = { ...m2b, pending: false, stats: { cost: 0.01, completionTokens: 10 } };
    expect(streamOnlyChange(m2a, m2b)).toBe(true);
    expect(streamOnlyChange(m2b, m2done)).toBe(false);

    const c1 = makeConv({ currentLeafId: "m2", messageCount: 2 });
    const mem = createDiffMemory(500);
    const subs = new Set(["c1"]);
    const s0 = snap({ convs: { c1 }, msgs: { c1: { status: "ready", byId: { m1, m2: m2a } } } });
    diffState(snap(), s0, subs, mem);

    // Streamed content change only → no msg.upsert
    const s1 = snap({ convs: { c1 }, msgs: { c1: { status: "ready", byId: { m1, m2: m2b } } } });
    const ev1 = diffState(s0, s1, subs, mem);
    expect(ev1.filter((e) => e.type === "msg.upsert")).toHaveLength(0);
    expect(currentRev(mem, "m2")).toBe(500);

    // Completion → msg.upsert with rev+1
    const s2 = snap({ convs: { c1 }, msgs: { c1: { status: "ready", byId: { m1, m2: m2done } } } });
    const ev2 = diffState(s1, s2, subs, mem);
    const up = ev2.find((e) => e.type === "msg.upsert");
    expect(up).toBeDefined();
    if (up && up.type === "msg.upsert") {
      expect(up.message.id).toBe("m2");
      expect(up.message.pending).toBeUndefined();
      expect(up.message.rev).toBe(501);
    }
  });

  it("hides incognito conversations and emits approval outcomes & todos", () => {
    const inc = makeConv({ id: "inc1", incognito: true });
    const c1 = makeConv({ id: "c1", todos: [] });
    const run: RunState = { convId: "c1", turnId: "t1", status: "running", startedAt: 1000, step: 1, maxSteps: 25 };
    const appr: PendingApproval = {
      callId: "call-1",
      convId: "c1",
      msgId: "m1",
      toolName: "run_command",
      title: "Run npm test",
      reason: "Ask mode",
      risk: "exec",
      source: { kind: "agent" },
      outside: [],
      args: '{"cmd":"npm test"}',
      canAlways: true,
      alwaysKey: "run_command:npm",
      createdAt: 1000,
    };
    const mem = createDiffMemory(10);
    const subs = new Set(["c1", "inc1"]);
    const s0 = snap({ convs: { c1, inc1: inc }, runs: { c1: run }, approvals: { "call-1": appr } });
    const ev0 = diffState(snap(), s0, subs, mem);
    expect(ev0.some((e) => "convId" in e && e.convId === "inc1")).toBe(false);
    expect(ev0.some((e) => e.type === "conv.upsert" && e.conv.id === "inc1")).toBe(false);
    expect(ev0.some((e) => e.type === "approval.add" && e.approval.callId === "call-1")).toBe(true);

    // Resolve approval → emits approval.remove and conv.detail (since pendingApprovals changed)
    mem.outcomes.set("call-1", { outcome: "once", by: "Pixel 8" });
    const s1 = snap({ convs: { c1, inc1: inc }, runs: { c1: run }, approvals: {} });
    const ev1 = diffState(s0, s1, subs, mem);
    const rem = ev1.find((e) => e.type === "approval.remove");
    expect(rem).toEqual({ type: "approval.remove", callId: "call-1", convId: "c1", outcome: "once", by: "Pixel 8" });
    expect(ev1.some((e) => e.type === "conv.detail" && e.convId === "c1")).toBe(true);

    // Update todos only → emits todos event
    const c1t = { ...c1, todos: [{ content: "Write tests", status: "in_progress" as const }] };
    const s2 = snap({ convs: { c1: c1t, inc1: inc }, runs: { c1: run }, approvals: {} });
    const ev2 = diffState(s1, s2, subs, mem);
    expect(ev2.some((e) => e.type === "todos" && e.convId === "c1")).toBe(true);
  });

  it("sanitizeMessage strips debug/logprobs/base64 and caps large tool output", () => {
    const longOut = "x".repeat(WIRE.toolContent + 500);
    const longArgs = "a".repeat(WIRE.toolArgs + 200);
    const msg: ChatMessage = {
      id: "m9",
      convId: "c1",
      parentId: "m8",
      seq: 9,
      role: "tool",
      content: longOut,
      createdAt: 1000,
      reasoningDetails: [{ type: "reasoning.text", text: "secret", signature: "secret-sig", format: "anthropic-claude-v1" }],
      logprobs: [{ token: "a", logprob: -0.1 }],
      toolCalls: [{ id: "tc1", type: "function", function: { name: "edit_file", arguments: longArgs } }],
      images: ["data:image/png;base64,AAAA", "https://evil.example/track.png"],
      toolImages: ["rcblob:sha256:abc123"],
      attachments: [
        { id: "a1", kind: "image", name: "shot.png", mime: "image/png", size: 42, dataUrl: "data:image/png;base64,BBBB" },
        { id: "a2", kind: "text", name: "note.txt", mime: "text/plain", size: 10, text: "hello note" },
      ],
      toolMeta: { path: "src/a.ts", hunks: [{ type: "add", text: "x" }] },
    };
    const wire = sanitizeMessage(msg, 7);
    const json = JSON.stringify(wire);
    expect(json).not.toContain("base64");
    expect(json).not.toContain("secret-sig");
    expect(json).not.toContain("logprobs");
    expect(json).not.toContain("evil.example");
    expect(wire.truncated).toBe(true);
    expect(wire.content.length).toBe(WIRE.toolContent);
    expect(wire.toolCalls?.[0].truncated).toBe(true);
    expect(wire.images).toEqual(["/api/blob/c1/m9/img/0"]);
    expect(wire.toolImages).toEqual(["/api/blob/c1/m9/tool/0"]);
    expect(wire.attachments?.[0].blob).toBe("/api/blob/c1/m9/att/0");
    expect(wire.attachments?.[1].preview).toBe("hello note");

    const fullWire = sanitizeMessage(msg, 7, { full: true });
    expect(fullWire.content.length).toBe(longOut.length);
    expect(fullWire.truncated).toBeUndefined();
  });

  it("publicSettings never leaks provider secrets, headers, MCP env, or remote config (property test)", () => {
    for (let i = 0; i < 25; i++) {
      const secretA = `sk-secret-provider-${i}-${Math.random().toString(36).slice(2)}`;
      const secretB = `ghp_mcp_token_${i}_${Math.random().toString(36).slice(2)}`;
      const secretC = `Bearer custom-header-${i}-${Math.random().toString(36).slice(2)}`;
      const s: Settings = {
        ...DEFAULT_SETTINGS,
        providers: [
          { id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true, headers: { Authorization: secretA, "X-Custom": secretC } },
          { id: "custom1", kind: "openai-compatible", label: "Custom", enabled: true, baseUrl: "https://internal.example", headers: { "X-Key": secretA } },
        ],
        mcpServers: [
          {
            id: "s1",
            name: "github",
            enabled: true,
            transport: "stdio",
            command: "npx",
            args: ["-y", "@mcp/server"],
            env: { GITHUB_TOKEN: secretB },
            headers: { Authorization: secretC },
            approval: "ask",
          },
        ],
        remote: { ...DEFAULT_SETTINGS.remote, enabled: true, extraHosts: ["secret-host.example.com"] },
      };
      const out = publicSettings(s, { assistants: [{ id: "a1", name: "Helper", emoji: "✨" }], dark: i % 2 === 0 });
      const raw = JSON.stringify(out);
      expect(raw).not.toContain(secretA);
      expect(raw).not.toContain(secretB);
      expect(raw).not.toContain(secretC);
      expect(raw).not.toContain("secret-host.example.com");
      expect(raw).not.toContain("GITHUB_TOKEN");
    }
  });

  it("summarize counts enabled connectors accurately", () => {
    const c = makeConv({ tools: { web: true, connectors: ["gh", "disabled-one"], computer: false } });
    const s = summarize(c, CTX);
    expect(s.tools).toEqual({ web: true, computer: false, connectors: 1 });
  });

  it("diffs pending questions into question.add / question.remove and sets status needs-you", () => {
    const c1 = makeConv({ id: "c1", title: "Setup" });
    const inc = makeConv({ id: "inc", incognito: true });
    const q1: PendingQuestion = {
      callId: "q1",
      convId: "c1",
      msgId: "m1",
      questions: [{ id: "env", header: "Env", question: "Target env?", options: [{ label: "Dev" }, { label: "Prod" }] }],
      createdAt: 1000,
    };
    const qInc: PendingQuestion = { ...q1, callId: "q-inc", convId: "inc" };
    const mem = createDiffMemory(1);
    const subs = new Set(["c1"]);
    const s0 = snap({ convs: { c1, inc }, questions: {} });
    diffState(snap(), s0, subs, mem);

    const s1 = snap({ convs: { c1, inc }, questions: { q1, "q-inc": qInc } });
    const ev1 = diffState(s0, s1, subs, mem);
    expect(ev1.some((e) => e.type === "question.add" && e.question.callId === "q1" && e.question.convTitle === "Setup")).toBe(true);
    expect(ev1.some((e) => e.type === "question.add" && e.question.callId === "q-inc")).toBe(false);
    const up = ev1.find((e) => e.type === "conv.upsert" && e.conv.id === "c1");
    expect(up && up.type === "conv.upsert" && up.conv.status).toBe("needs-you");

    mem.questionOutcomes.set("q1", { cancelled: true });
    const s2 = snap({ convs: { c1, inc }, questions: {} });
    const ev2 = diffState(s1, s2, subs, mem);
    expect(ev2.find((e) => e.type === "question.remove")).toEqual({
      type: "question.remove",
      callId: "q1",
      convId: "c1",
      cancelled: true,
    });
  });
});

describe("remote validate.ts", () => {
  it("accepts valid requests and rejects invalid payloads and forbidden patch keys", () => {
    expect(validateRequest("chat.send", { convId: "c1", text: "hi" })).toEqual({ convId: "c1", text: "hi" });
    expect(() => validateRequest("chat.send", { convId: "c1", text: "   " })).toThrow(RemoteFault);
    expect(validateRequest("chat.version", { convId: "c1", msgId: "m1", dir: "prev" })).toEqual({ convId: "c1", msgId: "m1", dir: "prev" });
    expect(validateRequest("plan.decide", { convId: "c1", decision: "approve-auto" })).toEqual({ convId: "c1", decision: "approve-auto" });
    expect(validateRequest("blob.get", { convId: "c1", msgId: "m1", slot: "img", index: 0 })).toEqual({
      convId: "c1",
      msgId: "m1",
      slot: "img",
      index: 0,
    });
    expect(() => validateRequest("conv.update", { convId: "c1", patch: { systemPrompt: "hacked" } })).toThrow(RemoteFault);
    expect(() => validateRequest("unknown.op", {})).toThrow(RemoteFault);
    expect(() =>
      validateRequest("chat.send", {
        convId: "c1",
        attachments: [{ kind: "image", name: "x.svg", mime: "image/svg+xml", dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" }],
      }),
    ).toThrow(RemoteFault);
    expect(dataUrlBytes("data:image/png;base64,AAAA")).toBe(3);
  });

  it("validates question.answer payloads", () => {
    expect(validateRequest("question.answer", { callId: "q1", answers: { env: "Dev", tags: ["a", "b"] } })).toEqual({
      callId: "q1",
      answers: { env: "Dev", tags: ["a", "b"] },
    });
    expect(validateRequest("question.answer", { callId: "q1", answers: null })).toEqual({ callId: "q1", answers: null });
    expect(() => validateRequest("question.answer", { callId: "", answers: null })).toThrow(RemoteFault);
    expect(() => validateRequest("question.answer", { callId: "q1", answers: "bad" })).toThrow(RemoteFault);
    expect(() => validateRequest("question.answer", { callId: "q1", answers: { env: 123 } })).toThrow(RemoteFault);
    expect(() => validateRequest("question.answer", { callId: "q1", answers: { env: [1] } })).toThrow(RemoteFault);
  });

  it("safeRelPath blocks traversal and absolute paths", () => {
    expect(safeRelPath("src\\app.ts", false)).toBe("src/app.ts");
    expect(safeRelPath("", true)).toBe("");
    expect(() => safeRelPath("", false)).toThrow(RemoteFault);
    expect(() => safeRelPath("../secret.txt", false)).toThrow(RemoteFault);
    expect(() => safeRelPath("C:\\Windows\\win.ini", false)).toThrow(RemoteFault);
    expect(() => safeRelPath("/etc/passwd", false)).toThrow(RemoteFault);
  });
});

describe("remote clamp.ts", () => {
  it("clamps full access and computer use when allowEscalation is false, leaves untouched when true", () => {
    const danger = { agentMode: "full" as const, tools: { web: true, connectors: [] as string[], computer: true } };
    expect(needsClamp(danger, { allowEscalation: false })).toBe(true);
    expect(needsClamp(danger, { allowEscalation: true })).toBe(false);

    const clamped = clampForDevice(danger, { allowEscalation: false });
    expect(clamped.agentMode).toBe("ask");
    expect(clamped.tools.computer).toBe(false);
    expect(clamped.tools.web).toBe(true);

    const kept = clampForDevice(danger, { allowEscalation: true });
    expect(kept).toBe(danger);

    expect(planApprovalMode("approve-auto", { allowEscalation: false })).toBe("ask");
    expect(planApprovalMode("approve-auto", { allowEscalation: true })).toBe("auto-edit");
    expect(modeAllowed("full", { allowEscalation: false })).toBe(false);
    expect(modeAllowed("full", { allowEscalation: true })).toBe(true);
  });
});

describe("remote host helpers", () => {
  it("classifies public vs LAN/Tailscale hosts and normalises host lists", () => {
    expect(isPublicHost("localhost")).toBe(false);
    expect(isPublicHost("192.168.1.10")).toBe(false);
    expect(isPublicHost("100.80.1.2")).toBe(false);
    expect(isPublicHost("pc.tailnet.ts.net")).toBe(false);
    expect(isPublicHost("chat.example.com")).toBe(true);
    expect(parseHosts("https://chat.example.com/path, 192.168.1.5\nchat.example.com")).toEqual(["chat.example.com", "192.168.1.5"]);
  });
});

describe("remote handlers (queued send & ask_user)", () => {
  it("queues chat.send when busy and answers/syncs pending questions", async () => {
    const c1 = makeConv({ id: "c1", title: "Work" });
    const q1: PendingQuestion = {
      callId: "q-call",
      convId: "c1",
      msgId: "m1",
      questions: [{ id: "q1", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
      createdAt: 500,
    };
    const sendSpy = vi.fn(async () => ({ queued: true as const, queuedId: "q-42" }));
    const answerSpy = vi.fn();
    const notifySpy = vi.fn();
    const fakeEngine = {
      isRunning: () => true,
      send: sendSpy,
      answerQuestion: answerSpy,
    } as unknown as EngineApi;
    const deps: BridgeDeps = {
      engine: () => fakeEngine,
      convs: () => ({ c1 }),
      messages: () => undefined,
      ensureMessages: async () => {},
      runs: () => ({ c1: { convId: "c1", turnId: "t1", status: "running", startedAt: 1, step: 1, maxSteps: 10 } }),
      approvals: () => ({}),
      questions: () => ({ [q1.callId]: q1 }),
      settings: () => DEFAULT_SETTINGS,
      summaryContext: () => CTX,
      assistants: () => [],
      projectExists: () => false,
      live: () => undefined,
      resolveNewConversation: () => c1,
      newConversation: () => c1,
      updateConversation: () => {},
      setArchived: () => {},
      selectSibling: () => {},
      resolveBlob: async () => "",
      call: async () => ({}) as never,
      models: () => ({ list: [], byRef: {} }),
      slash: () => undefined,
      notifyDesktop: notifySpy,
      emit: () => {},
      mem: createDiffMemory(1),
      darkTheme: () => true,
      uid: () => "u1",
      now: () => 1000,
    };
    const { handle } = createHandlers(deps);
    const phone = { id: "d1", name: "Pixel 9", readOnly: false };
    const roPhone = { id: "d2", name: "iPad", readOnly: true };

    // chat.send while running queues cleanly instead of throwing busy
    const sendRes = await handle({ kind: "chat.send", payload: { convId: "c1", text: "follow up" }, device: phone });
    expect(sendRes).toEqual({ ok: true, data: { queued: true, queuedId: "q-42" } });
    expect(sendSpy).toHaveBeenCalledWith("c1", expect.objectContaining({ text: "follow up" }), { whenBusy: "queue" });

    // sync includes pending questions
    const syncRes = await handle({ kind: "sync", payload: {}, device: phone });
    expect(syncRes.ok).toBe(true);
    if (syncRes.ok) {
      const data = syncRes.data as { questions: { callId: string }[] };
      expect(data.questions).toHaveLength(1);
      expect(data.questions[0].callId).toBe("q-call");
    }

    // read-only device cannot answer questions
    const roRes = await handle({ kind: "question.answer", payload: { callId: "q-call", answers: { q1: "Yes" } }, device: roPhone });
    expect(roRes).toEqual({ ok: false, error: { code: "read_only", message: "This device is view-only" } });

    // writable device answers question and notifies desktop
    const ansRes = await handle({ kind: "question.answer", payload: { callId: "q-call", answers: { q1: "Yes" } }, device: phone });
    expect(ansRes).toEqual({ ok: true, data: { applied: true } });
    expect(answerSpy).toHaveBeenCalledWith("q-call", { q1: "Yes" }, "Pixel 9");
    expect(notifySpy).toHaveBeenCalled();
  });
});
