import { describe, expect, it } from "vitest";
import type { EngineEvent } from "../../core/engine";
import { QUICK_DELTA, QUICK_DONE, QUICK_STATE } from "../../quick/protocol";
import { createQuickBridge, QUICK_DELTA_MIN_MS, type QuickBridgeDeps } from "../quickBridge";

function setup(opts?: { ask?: QuickBridgeDeps["ask"]; send?: QuickBridgeDeps["send"] }) {
  const engineListeners = new Set<(e: EngineEvent) => void>();
  const flushListeners = new Set<() => void>();
  const emitted: { event: string; payload: unknown }[] = [];
  const pins: [string, boolean][] = [];
  const opened: string[] = [];
  const sent: { convId: string; text: string; model?: string }[] = [];
  const stopped: string[] = [];
  let now = 0;
  const deps: QuickBridgeDeps = {
    ask: opts?.ask ?? (async () => ({ convId: "q1", messageId: "u1" })),
    send:
      opts?.send ??
      (async (convId, text, model) => {
        sent.push({ convId, text, model });
      }),
    stop: (convId) => stopped.push(convId),
    onEngine: (fn) => {
      engineListeners.add(fn);
      return () => engineListeners.delete(fn);
    },
    onFlush: (fn) => {
      flushListeners.add(fn);
      return () => flushListeners.delete(fn);
    },
    emit: (event, payload) => emitted.push({ event, payload }),
    pin: (convId, pinned) => pins.push([convId, pinned]),
    openInApp: async (convId) => {
      opened.push(convId);
    },
    state: () => ({ model: "openrouter:a/b", models: ["openrouter:a/b"] }),
    now: () => now,
  };
  const bridge = createQuickBridge(deps);
  return {
    bridge,
    emitted,
    pins,
    opened,
    sent,
    stopped,
    fire: (e: EngineEvent) => engineListeners.forEach((l) => l(e)),
    flush: () => flushListeners.forEach((l) => l()),
    advance: (ms: number) => {
      now += ms;
    },
    listenerCount: () => engineListeners.size + flushListeners.size,
  };
}

const delta = (convId: string, msgId: string, content: string): EngineEvent => ({
  type: "delta",
  convId,
  msgId,
  delta: { content },
  offsets: { content: 0, reasoning: 0 },
});

const deltas = (t: ReturnType<typeof setup>) => t.emitted.filter((e) => e.event === QUICK_DELTA).map((e) => e.payload);

describe("quick bridge", () => {
  it("asks, pins and streams full text at most once per flush", async () => {
    const t = setup();
    await t.bridge.handleAsk({ text: "  What is 2+2?  ", model: "openrouter:a/b" });
    expect(t.pins).toEqual([["q1", true]]);
    t.fire(delta("q1", "a1", "It "));
    t.fire(delta("q1", "a1", "is "));
    expect(deltas(t)).toEqual([]);
    t.flush();
    expect(deltas(t)).toEqual([{ convId: "q1", content: "It is " }]);
    t.flush(); // nothing new
    expect(deltas(t)).toHaveLength(1);
    t.fire(delta("q1", "a1", "4."));
    t.flush(); // too soon after the last emit
    expect(deltas(t)).toHaveLength(1);
    t.advance(QUICK_DELTA_MIN_MS);
    t.flush();
    expect(deltas(t)).toEqual([
      { convId: "q1", content: "It is " },
      { convId: "q1", content: "It is 4." },
    ]);
  });

  it("ignores other conversations and sends the final text with quick:done", async () => {
    const t = setup();
    await t.bridge.handleAsk({ text: "hi" });
    t.fire(delta("other", "x1", "noise"));
    t.fire(delta("q1", "a1", "Hello"));
    t.fire({ type: "turn:end", convId: "other", turnId: "t0", status: "ok", durationMs: 1 });
    t.fire({ type: "turn:end", convId: "q1", turnId: "t1", status: "ok", durationMs: 1 });
    expect(t.emitted.map((e) => e.event)).toEqual([QUICK_DELTA, QUICK_DONE]);
    expect(t.emitted[0].payload).toEqual({ convId: "q1", content: "Hello" });
    expect(t.emitted[1].payload).toEqual({ convId: "q1" });
  });

  it("reports turn errors", async () => {
    const t = setup();
    await t.bridge.handleAsk({ text: "hi" });
    t.fire({ type: "turn:end", convId: "q1", turnId: "t1", status: "error", error: "402 Insufficient credits", durationMs: 1 });
    expect(t.emitted.at(-1)).toEqual({ event: QUICK_DONE, payload: { convId: "q1", error: "402 Insufficient credits" } });
  });

  it("reports a failed ask with an empty convId", async () => {
    const t = setup({
      ask: async () => {
        throw new Error("Add an API key first");
      },
    });
    await t.bridge.handleAsk({ text: "hi" });
    expect(t.emitted).toEqual([{ event: QUICK_DONE, payload: { convId: "", error: "Add an API key first" } }]);
    expect(t.pins).toEqual([]);
  });

  it("keeps deltas that arrive before ask() resolves", async () => {
    let resolve!: (v: { convId: string; messageId: string }) => void;
    const t = setup({ ask: () => new Promise((r) => (resolve = r)) });
    const p = t.bridge.handleAsk({ text: "hi" });
    t.fire(delta("q9", "a1", "Early "));
    t.fire(delta("q9", "a1", "bird"));
    t.fire({ type: "turn:end", convId: "q9", turnId: "t", status: "ok", durationMs: 1 });
    resolve({ convId: "q9", messageId: "u" });
    await p;
    expect(t.emitted).toEqual([
      { event: QUICK_DELTA, payload: { convId: "q9", content: "Early bird" } },
      { event: QUICK_DONE, payload: { convId: "q9" } },
    ]);
  });

  it("a new ask unpins the previous conversation and ignores its events", async () => {
    let n = 0;
    const t = setup({ ask: async () => ({ convId: `q${++n}`, messageId: "u" }) });
    await t.bridge.handleAsk({ text: "one" });
    await t.bridge.handleAsk({ text: "two" });
    expect(t.pins).toEqual([
      ["q1", true],
      ["q1", false],
      ["q2", true],
    ]);
    t.fire(delta("q1", "a", "old"));
    t.flush();
    expect(deltas(t)).toEqual([]);
    expect(t.bridge.currentConvId()).toBe("q2");
  });

  it("ignores empty questions", async () => {
    const t = setup();
    await t.bridge.handleAsk({ text: "   " });
    expect(t.pins).toEqual([]);
    expect(t.bridge.currentConvId()).toBeNull();
  });

  it("open in app activates and unpins", async () => {
    const t = setup();
    await t.bridge.handleAsk({ text: "hi" });
    await t.bridge.handleOpen({ convId: "q1" });
    expect(t.opened).toEqual(["q1"]);
    expect(t.pins.at(-1)).toEqual(["q1", false]);
  });

  it("hello replies with state and replays the current answer", async () => {
    const t = setup();
    t.bridge.handleHello();
    expect(t.emitted).toEqual([{ event: QUICK_STATE, payload: { model: "openrouter:a/b", models: ["openrouter:a/b"] } }]);
    await t.bridge.handleAsk({ text: "hi" });
    t.fire(delta("q1", "a1", "Answer"));
    t.fire({ type: "turn:end", convId: "q1", turnId: "t", status: "ok", durationMs: 1 });
    t.emitted.length = 0;
    t.bridge.handleHello();
    expect(t.emitted.map((e) => e.event)).toEqual([QUICK_STATE, QUICK_DELTA, QUICK_DONE]);
  });

  it("supports multi-turn follow-ups on the same convId without re-pinning", async () => {
    const t = setup();
    await t.bridge.handleAsk({ text: "first" });
    t.fire(delta("q1", "a1", "One"));
    t.fire({ type: "turn:end", convId: "q1", turnId: "t1", status: "ok", durationMs: 1 });
    t.emitted.length = 0;

    await t.bridge.handleAsk({ text: "follow up", convId: "q1", model: "openrouter:a/b" });
    expect(t.sent).toEqual([{ convId: "q1", text: "follow up", model: "openrouter:a/b" }]);
    expect(t.pins).toEqual([["q1", true]]);
    t.fire(delta("q1", "a2", "Two"));
    t.fire({ type: "turn:end", convId: "q1", turnId: "t2", status: "ok", durationMs: 1 });
    expect(t.emitted).toEqual([
      { event: QUICK_DELTA, payload: { convId: "q1", content: "Two" } },
      { event: QUICK_DONE, payload: { convId: "q1" } },
    ]);
  });

  it("reports follow-up send errors against the same convId", async () => {
    const t = setup({
      send: async () => {
        throw new Error("Conversation busy");
      },
    });
    await t.bridge.handleAsk({ text: "first" });
    t.emitted.length = 0;
    await t.bridge.handleAsk({ text: "second", convId: "q1" });
    expect(t.emitted).toEqual([{ event: QUICK_DONE, payload: { convId: "q1", error: "Conversation busy" } }]);
  });

  it("handleStop stops the active or requested conversation", async () => {
    const t = setup();
    await t.bridge.handleAsk({ text: "streaming" });
    t.bridge.handleStop();
    t.bridge.handleStop({ convId: "q2" });
    expect(t.stopped).toEqual(["q1", "q2"]);
  });

  it("dispose removes listeners and unpins", async () => {
    const t = setup();
    await t.bridge.handleAsk({ text: "hi" });
    t.bridge.dispose();
    expect(t.listenerCount()).toBe(0);
    expect(t.pins.at(-1)).toEqual(["q1", false]);
  });
});
