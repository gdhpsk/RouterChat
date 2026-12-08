import { beforeEach, describe, expect, it, vi } from "vitest";
import { setEngine, type EngineApi } from "../../core/engine";
import { toast } from "../../ui/registry/toastStore";
import { countDiffComments, formatDiffComments, sendDiffComments } from "../changesActions";
import { addDiffComment, clearDiffComments, deleteDiffComment, diffCommentScope, getDiffComments } from "../store";

const SCOPE = diffCommentScope("conv-1", "C:\\repo\\app");

beforeEach(() => {
  clearDiffComments(SCOPE);
  for (const t of toast.list()) toast.dismiss(t.id);
});

describe("diff review comments store & formatting", () => {
  it("stores, counts, deletes, and clears comments scoped by conv + root", () => {
    const other = diffCommentScope("conv-2", "C:\\repo\\app");
    clearDiffComments(other);

    expect(countDiffComments(getDiffComments(SCOPE))).toBe(0);
    expect(addDiffComment(SCOPE, "src/a.ts", { line: 10, side: "new", text: "   " })).toBeNull();

    const c1 = addDiffComment(SCOPE, "src/b.ts", { line: 4, side: "new", text: "Check edge case" })!;
    const c2 = addDiffComment(SCOPE, "src/a.ts", { line: 12, side: "old", text: "Why remove this?" })!;
    addDiffComment(other, "src/a.ts", { line: 1, side: "new", text: "Other conv" });

    expect(countDiffComments(getDiffComments(SCOPE))).toBe(2);
    expect(countDiffComments(getDiffComments(other))).toBe(1);

    deleteDiffComment(SCOPE, "src/b.ts", c1.id);
    expect(countDiffComments(getDiffComments(SCOPE))).toBe(1);
    expect(getDiffComments(SCOPE)["src/b.ts"]).toBeUndefined();
    expect(getDiffComments(SCOPE)["src/a.ts"]).toEqual([c2]);

    clearDiffComments(SCOPE);
    expect(countDiffComments(getDiffComments(SCOPE))).toBe(0);
    expect(countDiffComments(getDiffComments(other))).toBe(1);
    clearDiffComments(other);
  });

  it("formats comments grouped by file and sorted by line and side", () => {
    expect(formatDiffComments({})).toBe("");

    const out = formatDiffComments({
      "src/z.ts": [{ id: "1", line: 20, side: "new", text: "Add error handling" }],
      "src/a.ts": [
        { id: "2", line: 15, side: "new", text: "Rename variable" },
        { id: "3", line: 5, side: "new", text: "Use const" },
        { id: "4", line: 5, side: "old", text: "Keep fallback" },
      ],
    });

    expect(out).toContain("### src/a.ts");
    expect(out).toContain("### src/z.ts");
    expect(out.indexOf("### src/a.ts")).toBeLessThan(out.indexOf("### src/z.ts"));
    expect(out).toContain("- src/a.ts:5 (old): Keep fallback");
    expect(out).toContain("- src/a.ts:5 (new): Use const");
    expect(out).toContain("- src/a.ts:15 (new): Rename variable");
    expect(out).toContain("- src/z.ts:20 (new): Add error handling");
    expect(out.indexOf("src/a.ts:5 (old)")).toBeLessThan(out.indexOf("src/a.ts:5 (new)"));
    expect(out.indexOf("src/a.ts:5 (new)")).toBeLessThan(out.indexOf("src/a.ts:15 (new)"));
  });

  it("sends formatted comments to the active conversation and clears drafts on success", async () => {
    const send = vi.fn().mockResolvedValue({ messageId: "m1" });
    setEngine({ send } as unknown as EngineApi);

    addDiffComment(SCOPE, "src/index.ts", { line: 8, side: "new", text: "Guard against null" });

    const ok = await sendDiffComments("conv-1", SCOPE);
    expect(ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("conv-1", {
      text: expect.stringContaining("- src/index.ts:8 (new): Guard against null"),
    });
    expect(countDiffComments(getDiffComments(SCOPE))).toBe(0);
  });

  it("keeps draft comments and shows an error toast when sending fails", async () => {
    const send = vi.fn().mockRejectedValue(new Error("conversation is busy"));
    setEngine({ send } as unknown as EngineApi);

    addDiffComment(SCOPE, "src/index.ts", { line: 3, side: "old", text: "Do not delete" });

    const ok = await sendDiffComments("conv-1", SCOPE);
    expect(ok).toBe(false);
    expect(countDiffComments(getDiffComments(SCOPE))).toBe(1);
    const items = toast.list();
    expect(items).toHaveLength(1);
    expect(items[0].tone).toBe("danger");
    expect(items[0].text).toContain("conversation is busy");
  });

  it("returns false without sending when there are no comments", async () => {
    const send = vi.fn();
    setEngine({ send } as unknown as EngineApi);
    expect(await sendDiffComments("conv-1", SCOPE)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
