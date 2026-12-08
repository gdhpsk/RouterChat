/**
 * Tests for Wave 2 chat upgrades:
 * - CompareGroup grouping (groupTurns / compareSiblings) and SSR rendering (streaming + final + error + active/pick)
 * - Live streaming stdout tail in ToolRow via useToolOutput / streamStore
 * - Read-aloud (C12) reactive state, Stop, Speed cycling, and inline controls in AssistantMessage
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatMessage, Conversation, ToolCall } from "../../core/types";
import { convStore, msgStore, runStore, uiStore } from "../../state/stores";
import { __resetStream, streamStore } from "../../state/stream";
import { ChatView, loadMessageList } from "../ChatView";
import { compareSiblings, groupTurns, type ToolStep } from "../model/groupTurns";
import { AssistantMessage } from "../rows/AssistantMessage";
import { CompareGroup } from "../rows/CompareGroup";
import { ToolRow } from "../rows/ToolRow";
import {
  SPEECH_RATES,
  cycleSpeechRate,
  getReadAloudState,
  readAloud,
  readAloudStore,
  setSpeechRate,
  stopReadAloud,
  subscribeReadAloud,
} from "../rows/actions";

const realError = console.error;
beforeAll(() => {
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("useLayoutEffect does nothing on the server")) return;
    realError(...args);
  };
});
afterAll(() => {
  console.error = realError;
});

afterEach(() => {
  __resetStream();
  stopReadAloud();
  readAloudStore.set({ msgId: null, rate: 1 });
});

function makeConv(id: string, leafId: string | null, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    title: "Test conv",
    titleSource: "user",
    mode: "chat",
    model: "openrouter:openai/gpt-5",
    systemPrompt: "",
    params: { enabled: {}, values: {}, extraBody: "" },
    tools: { web: false, connectors: [], computer: false },
    createdAt: 1000,
    updatedAt: 1000,
    currentLeafId: leafId,
    messageCount: 1,
    nextSeq: 10,
    preview: "",
    totalCost: 0,
    totalTokens: 0,
    lastContextTokens: 0,
    ...overrides,
  };
}

function seedConv(messages: Omit<ChatMessage, "convId" | "seq">[], leafId?: string | null, overrides: Partial<Conversation> = {}): Conversation {
  const id = "conv-upgrades";
  const byId: Record<string, ChatMessage> = {};
  messages.forEach((m, i) => {
    byId[m.id] = { ...m, convId: id, seq: i + 1 };
  });
  const conv = makeConv(id, leafId ?? messages[messages.length - 1]?.id ?? null, {
    messageCount: messages.length,
    nextSeq: messages.length + 1,
    ...overrides,
  });
  convStore.set({ byId: { [id]: conv }, loaded: true });
  msgStore.set({ byConv: { [id]: { byId, status: "ready" } } });
  runStore.set({ runs: {}, approvals: {}, queued: {} });
  uiStore.set((s) => ({ ...s, activeId: id, view: conv.mode }));
  return conv;
}

async function renderChat(): Promise<string> {
  renderToStaticMarkup(<ChatView />);
  await loadMessageList();
  await new Promise((r) => setTimeout(r, 0));
  return renderToStaticMarkup(<ChatView />);
}

/* ───────────────────────── CompareGroup grouping & rendering */

describe("CompareGroup grouping and rendering", () => {
  const mkMsg = (id: string, seq: number, partial: Partial<ChatMessage>): ChatMessage => ({
    id,
    convId: "c1",
    parentId: null,
    seq,
    role: "assistant",
    content: "",
    createdAt: seq * 1000,
    ...partial,
  });

  it("groups ≥ 2 sibling assistant messages sharing compareGroup and parentId into a compare item", () => {
    const u1 = mkMsg("u1", 1, { role: "user", content: "Compare these", turnId: "u1" });
    const a1 = mkMsg("a1", 2, { parentId: "u1", turnId: "u1", compareGroup: "cg1", content: "Alpha", stats: { ref: "openai:gpt-5" } });
    const a2 = mkMsg("a2", 3, { parentId: "u1", turnId: "u1", compareGroup: "cg1", content: "Beta", stats: { ref: "anthropic:claude-sonnet-4-5" } });
    const a3 = mkMsg("a3", 4, { parentId: "u1", turnId: "u1", compareGroup: "cg1", content: "Gamma", stats: { ref: "google:gemini-2.5-pro" } });
    const otherParent = mkMsg("a4", 5, { parentId: "u2", turnId: "u2", compareGroup: "cg1", content: "Other" });

    const byId = { u1, a1, a2, a3, a4: otherParent };
    expect(compareSiblings(a1, byId)?.map((m) => m.id)).toEqual(["a1", "a2", "a3"]);

    const model1 = groupTurns([u1, a1], byId);
    expect(model1.items.map((i) => i.kind)).toEqual(["user", "compare"]);
    const item1 = model1.items[1];
    if (item1.kind !== "compare") throw new Error("expected compare item");
    expect(item1.activeId).toBe("a1");
    expect(item1.messages.map((m) => m.id)).toEqual(["a1", "a2", "a3"]);
    expect(model1.indexOfMsg.get("a2")).toBe(1);

    // Switching active branch keeps the same stable key while updating activeId
    const model2 = groupTurns([u1, a2], byId);
    const item2 = model2.items[1];
    if (item2.kind !== "compare") throw new Error("expected compare item");
    expect(item2.key).toBe(item1.key);
    expect(item2.activeId).toBe("a2");
  });

  it("falls back to normal assistant row when fewer than 2 siblings share compareGroup", () => {
    const u1 = mkMsg("u1", 1, { role: "user", content: "Hi", turnId: "u1" });
    const solo = mkMsg("a1", 2, { parentId: "u1", turnId: "u1", compareGroup: "cg-solo", content: "Only one" });
    const model = groupTurns([u1, solo], { u1, a1: solo });
    expect(model.items.map((i) => i.kind)).toEqual(["user", "assistant"]);
  });

  it("renders CompareGroup columns with models, live streaming content, metrics, active badge, and Continue button", async () => {
    const conv = seedConv(
      [
        { id: "u1", parentId: null, role: "user", content: "Explain monads", turnId: "u1", createdAt: 1000 },
        {
          id: "a1",
          parentId: "u1",
          role: "assistant",
          content: "A monad is a **monoid** in the category of endofunctors.",
          turnId: "u1",
          compareGroup: "cg-live",
          createdAt: 2000,
          stats: {
            ref: "openai:gpt-5",
            providerId: "openai",
            durationMs: 1420,
            promptTokens: 20,
            completionTokens: 80,
            cost: 0.0042,
          },
        },
        {
          id: "a2",
          parentId: "u1",
          role: "assistant",
          content: "",
          pending: true,
          turnId: "u1",
          compareGroup: "cg-live",
          createdAt: 2001,
          stats: { ref: "anthropic:claude-sonnet-4-5", providerId: "anthropic" },
        },
        {
          id: "a3",
          parentId: "u1",
          role: "assistant",
          content: "",
          error: "Rate limited",
          errorCode: "rate_limit",
          turnId: "u1",
          compareGroup: "cg-live",
          createdAt: 2002,
          stats: { ref: "google:gemini-2.5-pro", providerId: "google" },
        },
      ],
      "a1",
    );

    streamStore.begin(conv.id, "a2");
    streamStore.push("a2", { content: "Live streaming answer from Claude", reasoning: "Thinking carefully" });

    const html = await renderChat();
    expect(html).toContain('data-compare-group="cg-live"');
    expect(html).toContain('data-cols="3"');
    expect(html).toContain("<strong>monoid</strong>");
    expect(html).toContain("Live streaming answer from Claude");
    expect(html).toContain("1.4s");
    expect(html).toContain("100 tok");
    expect(html).toContain("$0.0042");
    expect(html).toContain("Active branch");
    expect(html).toContain("Continue with this");
    expect(html).toContain("Rate limited by");

    // Direct render check for active indicator attributes
    const msgs = Object.values(msgStore.get().byConv[conv.id].byId).filter((m) => m.compareGroup === "cg-live");
    const direct = renderToStaticMarkup(<CompareGroup conv={conv} activeId="a1" messages={msgs} />);
    expect(direct).toContain('data-msg-id="a1" data-compare-active="true"');
    expect(direct).toContain('data-msg-id="a2" data-compare-active="false"');
  });
});

/* ───────────────────────── Live ToolRow streaming output */

describe("ToolRow live streaming stdout tail", () => {
  const call: ToolCall = {
    id: "call-cmd-1",
    type: "function",
    function: { name: "run_command", arguments: JSON.stringify({ command: "npm test" }) },
  };

  it("renders compact live streaming stdout tail and Stop button while run_command is running", () => {
    const asst: ChatMessage = {
      id: "a1",
      convId: "c-tool",
      parentId: null,
      seq: 1,
      role: "assistant",
      content: "",
      createdAt: 1000,
      toolCalls: [call],
    };
    const result: ChatMessage = {
      id: "t1",
      convId: "c-tool",
      parentId: "a1",
      seq: 2,
      role: "tool",
      content: "",
      createdAt: 1050,
      toolCallId: call.id,
      toolName: "run_command",
      toolStatus: "running",
    };
    const step: ToolStep = { kind: "tool", key: "c:call-cmd-1", call, assistant: asst, result };

    streamStore.beginTool(call.id);
    streamStore.pushTool(call.id, "line 1: compiling...\nline 2: all tests green\n");

    const html = renderToStaticMarkup(<ToolRow step={step} convId="c-tool" runActive />);
    expect(html).toContain('data-live-tail="true"');
    expect(html).toContain("line 1: compiling...");
    expect(html).toContain("line 2: all tests green");
    expect(html).toContain("Stop");
  });

  it("does not render live tail once the command has finished", () => {
    const asst: ChatMessage = {
      id: "a1",
      convId: "c-tool",
      parentId: null,
      seq: 1,
      role: "assistant",
      content: "",
      createdAt: 1000,
      toolCalls: [call],
    };
    const done: ChatMessage = {
      id: "t1",
      convId: "c-tool",
      parentId: "a1",
      seq: 2,
      role: "tool",
      content: "done output",
      createdAt: 1050,
      toolCallId: call.id,
      toolName: "run_command",
      toolStatus: "ok",
    };
    const step: ToolStep = { kind: "tool", key: "c:call-cmd-1", call, assistant: asst, result: done };

    streamStore.beginTool(call.id);
    streamStore.pushTool(call.id, "stale chunk");

    const html = renderToStaticMarkup(<ToolRow step={step} convId="c-tool" runActive={false} />);
    expect(html).not.toContain('data-live-tail="true"');
    expect(html).not.toContain("stale chunk");
  });
});

/* ───────────────────────── Read-aloud (C12) state, stop & speed */

describe("readAloud state, stop and speed controls", () => {
  class FakeUtterance {
    text: string;
    rate = 1;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  function installSpeechMock() {
    const spoken: FakeUtterance[] = [];
    const synth = {
      speaking: false,
      cancel: vi.fn(() => {
        synth.speaking = false;
      }),
      speak: vi.fn((u: FakeUtterance) => {
        synth.speaking = true;
        spoken.push(u);
      }),
    };
    const g = globalThis as Record<string, unknown>;
    const prevSynth = g.speechSynthesis;
    const prevUtt = g.SpeechSynthesisUtterance;
    g.speechSynthesis = synth;
    g.SpeechSynthesisUtterance = FakeUtterance;
    return {
      synth,
      spoken,
      restore: () => {
        if (prevSynth === undefined) delete g.speechSynthesis;
        else g.speechSynthesis = prevSynth;
        if (prevUtt === undefined) delete g.SpeechSynthesisUtterance;
        else g.SpeechSynthesisUtterance = prevUtt;
      },
    };
  }

  it("tracks speaking msgId reactively, cycles speeds, restarts utterance on rate change, and stops cleanly", () => {
    const mock = installSpeechMock();
    try {
      const updates: Array<{ msgId: string | null; rate: number }> = [];
      const unsub = subscribeReadAloud(() => updates.push(getReadAloudState()));

      expect(getReadAloudState()).toEqual({ msgId: null, rate: 1 });
      expect([...SPEECH_RATES]).toEqual([0.85, 1, 1.25, 1.5, 2]);

      readAloud("m1", "Hello **world** `code`");
      expect(getReadAloudState()).toEqual({ msgId: "m1", rate: 1 });
      expect(mock.spoken).toHaveLength(1);
      expect(mock.spoken[0].text).toBe("Hello world code");
      expect(mock.spoken[0].rate).toBe(1);

      // Cycling rate while speaking restarts utterance with new rate and ignores stale onend
      const firstUtt = mock.spoken[0];
      expect(cycleSpeechRate()).toBe(1.25);
      expect(getReadAloudState()).toEqual({ msgId: "m1", rate: 1.25 });
      expect(mock.spoken).toHaveLength(2);
      expect(mock.spoken[1].rate).toBe(1.25);

      // Stale onend from cancelled utterance must not clear active msgId
      firstUtt.onend?.();
      expect(getReadAloudState().msgId).toBe("m1");

      // Continue cycling around full ring: 1.25 -> 1.5 -> 2 -> 0.85 -> 1
      expect(cycleSpeechRate()).toBe(1.5);
      expect(cycleSpeechRate()).toBe(2);
      expect(cycleSpeechRate()).toBe(0.85);
      expect(cycleSpeechRate()).toBe(1);

      // Stop clears msgId and cancels synthesis
      stopReadAloud();
      expect(getReadAloudState()).toEqual({ msgId: null, rate: 1 });
      expect(mock.synth.cancel).toHaveBeenCalled();

      // Setting rate while idle persists for next readAloud
      setSpeechRate(1.5);
      readAloud("m2", "Second message");
      expect(getReadAloudState()).toEqual({ msgId: "m2", rate: 1.5 });
      expect(mock.spoken[mock.spoken.length - 1].rate).toBe(1.5);

      // Calling readAloud on same active msgId toggles off
      readAloud("m2", "Second message");
      expect(getReadAloudState().msgId).toBeNull();

      unsub();
      expect(updates.length).toBeGreaterThan(0);
    } finally {
      mock.restore();
    }
  });

  it("renders inline Stop and speed chip in AssistantMessage action bar while speaking", () => {
    const conv = seedConv([
      { id: "u1", parentId: null, role: "user", content: "Hi", createdAt: 1000, turnId: "u1" },
      { id: "m-speak", parentId: "u1", role: "assistant", content: "Hello listener", createdAt: 2000, turnId: "u1" },
    ]);
    const msg = msgStore.get().byConv[conv.id].byId["m-speak"];

    const idleHtml = renderToStaticMarkup(<AssistantMessage msg={msg} isLast />);
    expect(idleHtml).not.toContain("ch-read-controls");

    readAloudStore.set({ msgId: "m-speak", rate: 1.25 });
    const activeHtml = renderToStaticMarkup(<AssistantMessage msg={msg} isLast />);
    expect(activeHtml).toContain("ch-read-controls");
    expect(activeHtml).toContain("Stop reading aloud");
    expect(activeHtml).toContain("1.25x");
  });
});
