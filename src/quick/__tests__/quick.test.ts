import { describe, expect, it } from "vitest";
import { modelLabel } from "../protocol";
import { initialQuickState, quoteClipboardText, reduceQuick, type QuickState } from "../state";

const ask = (s: QuickState, q = "What is RouterChat?", convId?: string | null) => reduceQuick(s, { type: "ask", question: q, convId });

describe("quick window state", () => {
  it("adopts the first conversation after asking and streams its text", () => {
    let s = ask(initialQuickState);
    expect(s.phase).toBe("waiting");
    s = reduceQuick(s, { type: "delta", payload: { convId: "c1", content: "A " } });
    s = reduceQuick(s, { type: "delta", payload: { convId: "c1", content: "A desktop app" } });
    expect(s).toMatchObject({ phase: "streaming", convId: "c1", answer: "A desktop app" });
    s = reduceQuick(s, { type: "delta", payload: { convId: "c2", content: "other" } });
    expect(s.answer).toBe("A desktop app");
    s = reduceQuick(s, { type: "done", payload: { convId: "c1" } });
    expect(s).toMatchObject({ phase: "done", convId: "c1", error: null });
  });

  it("shows errors from the turn or from creating the conversation", () => {
    let s = reduceQuick(ask(initialQuickState), { type: "done", payload: { convId: "", error: "Add an API key first" } });
    expect(s).toMatchObject({ phase: "error", error: "Add an API key first", convId: null });
    s = reduceQuick(ask(s), { type: "done", payload: { convId: "c3", error: "Rate limited" } });
    expect(s).toMatchObject({ phase: "error", error: "Rate limited", convId: "c3" });
  });

  it("a fresh ask without convId resets the thread", () => {
    let s = reduceQuick(ask(initialQuickState), { type: "delta", payload: { convId: "c1", content: "x" } });
    s = ask(s, "Next question");
    expect(s).toEqual({ phase: "waiting", question: "Next question", convId: null, answer: "", error: null, turns: [] });
  });

  it("multi-turn follow-ups keep convId and archive prior turns, and reset clears the thread", () => {
    let s = ask(initialQuickState, "First question");
    s = reduceQuick(s, { type: "delta", payload: { convId: "c1", content: "First answer" } });
    s = reduceQuick(s, { type: "done", payload: { convId: "c1" } });
    // follow-up on same convId
    s = ask(s, "Follow-up", s.convId);
    expect(s).toEqual({
      phase: "waiting",
      question: "Follow-up",
      convId: "c1",
      answer: "",
      error: null,
      turns: [{ question: "First question", answer: "First answer" }],
    });
    s = reduceQuick(s, { type: "delta", payload: { convId: "c1", content: "Second answer" } });
    s = reduceQuick(s, { type: "done", payload: { convId: "c1" } });
    expect(s).toMatchObject({ phase: "done", convId: "c1", answer: "Second answer" });
    expect(s.turns).toHaveLength(1);
    // reset starts fresh
    s = reduceQuick(s, { type: "reset" });
    expect(s).toEqual(initialQuickState);
  });

  it("a reloaded window catches up on the current answer", () => {
    let s = reduceQuick(initialQuickState, { type: "delta", payload: { convId: "c1", content: "partial" } });
    expect(s).toMatchObject({ convId: "c1", answer: "partial", phase: "streaming" });
    s = reduceQuick(s, { type: "done", payload: { convId: "c1" } });
    expect(s.phase).toBe("done");
  });

  it("ignores malformed payloads", () => {
    const s = ask(initialQuickState);
    expect(reduceQuick(s, { type: "delta", payload: null as never })).toBe(s);
    expect(reduceQuick(s, { type: "delta", payload: { convId: 1, content: "x" } as never })).toBe(s);
  });
});

describe("quoteClipboardText", () => {
  it("quotes multi-line clipboard content and preserves existing draft text", () => {
    expect(quoteClipboardText("", "line 1\r\nline 2\n")).toBe("> line 1\n> line 2\n\n");
    expect(quoteClipboardText("Explain this:", "const x = 1;")).toBe("Explain this:\n\n> const x = 1;\n\n");
    expect(quoteClipboardText("keep", "   \n  ")).toBe("keep");
  });
});

describe("modelLabel", () => {
  it("prefers catalog names, else the model id tail", () => {
    expect(modelLabel("openrouter:anthropic/claude-sonnet-4.5")).toBe("claude-sonnet-4.5");
    expect(modelLabel("openrouter:meta-llama/llama-3.3-70b:free")).toBe("llama-3.3-70b (free)");
    expect(modelLabel("ollama:qwen2.5")).toBe("qwen2.5");
    expect(modelLabel("x:y", { "x:y": "Nice name" })).toBe("Nice name");
  });
});
