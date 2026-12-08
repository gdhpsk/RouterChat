import { describe, expect, it, vi } from "vitest";
import type { Attachment } from "../../core/types";
import {
  COMPARE_MAX_MODELS,
  COMPARE_MIN_MODELS,
  COMPARE_OFF,
  addCompareModel,
  canCompare,
  enterCompare,
  exitCompare,
  removeCompareModel,
  shouldSubmitCompare,
  submitNormalMessage,
  toggleCompare,
} from "../logic/compare";

describe("composer compare mode state", () => {
  it("allows compare in Chat mode or when no acting tool harness is active", () => {
    expect(canCompare("chat", false)).toBe(true);
    expect(canCompare("chat", true)).toBe(true);
    expect(canCompare("workspace", false)).toBe(true);
    expect(canCompare("workspace", true)).toBe(false);
  });

  it("initializes with the current model, toggles on/off, and exits cleanly", () => {
    const on = enterCompare("openai:gpt-5");
    expect(on).toEqual({ active: true, models: ["openai:gpt-5"] });
    expect(shouldSubmitCompare(on)).toBe(false);

    expect(toggleCompare(COMPARE_OFF, "openai:gpt-5")).toEqual(on);
    expect(toggleCompare(on, "openai:gpt-5")).toEqual(COMPARE_OFF);
    expect(exitCompare()).toEqual(COMPARE_OFF);
  });

  it("adds distinct models up to 4 and exits compare mode when removing down to 0", () => {
    let s = enterCompare("openai:gpt-5");
    s = addCompareModel(s, "openai:gpt-5"); // duplicate ignored
    expect(s.models).toEqual(["openai:gpt-5"]);

    s = addCompareModel(s, "anthropic:claude-sonnet-4-5");
    expect(s.models).toHaveLength(COMPARE_MIN_MODELS);
    expect(shouldSubmitCompare(s)).toBe(true);

    s = addCompareModel(s, "google:gemini-2.5-pro");
    s = addCompareModel(s, "deepseek:deepseek-r1");
    expect(s.models).toHaveLength(COMPARE_MAX_MODELS);
    expect(shouldSubmitCompare(s)).toBe(true);

    // 5th model ignored
    s = addCompareModel(s, "xai:grok-3");
    expect(s.models).toHaveLength(4);

    // Removing down to 1 stays in compare mode; removing last exits compare mode
    s = removeCompareModel(s, "deepseek:deepseek-r1");
    s = removeCompareModel(s, "google:gemini-2.5-pro");
    s = removeCompareModel(s, "anthropic:claude-sonnet-4-5");
    expect(s).toEqual({ active: true, models: ["openai:gpt-5"] });
    expect(shouldSubmitCompare(s)).toBe(false);

    s = removeCompareModel(s, "openai:gpt-5");
    expect(s).toEqual(COMPARE_OFF);
  });

  it("routes submitNormalMessage to engine.compare when ≥ 2 models are active, and engine.send otherwise", async () => {
    const send = vi.fn().mockResolvedValue({ messageId: "m-send" });
    const compare = vi.fn().mockResolvedValue({ messageId: "m-cmp", compareGroup: "cg-1" });
    const eng = { send, compare };
    const attachments: Attachment[] = [
      { id: "a1", kind: "text", name: "note.txt", mime: "text/plain", text: "hi", size: 2 },
    ];

    // Off → send
    await submitNormalMessage(eng, "c1", { text: "hello", attachments }, COMPARE_OFF, "reject");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("c1", { text: "hello", attachments }, { whenBusy: "reject" });
    expect(compare).not.toHaveBeenCalled();

    // Only 1 model → send
    await submitNormalMessage(eng, "c1", { text: "hello", attachments }, enterCompare("openai:gpt-5"), "queue");
    expect(send).toHaveBeenCalledTimes(2);
    expect(compare).not.toHaveBeenCalled();

    // 2+ models → compare
    const cmpState = addCompareModel(enterCompare("openai:gpt-5"), "anthropic:claude-sonnet-4-5");
    const res = await submitNormalMessage(eng, "c1", { text: "compare this", attachments }, cmpState, "reject");
    expect(res).toEqual({ messageId: "m-cmp", compareGroup: "cg-1" });
    expect(compare).toHaveBeenCalledTimes(1);
    expect(compare).toHaveBeenCalledWith(
      "c1",
      { text: "compare this", attachments },
      ["openai:gpt-5", "anthropic:claude-sonnet-4-5"],
    );
  });
});
