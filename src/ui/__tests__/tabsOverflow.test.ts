import { describe, expect, it } from "vitest";
import { partitionTabs } from "../tabsOverflow";

describe("partitionTabs", () => {
  const w = [60, 80, 60, 80, 60, 80, 50];

  it("keeps everything when it fits", () => {
    expect(partitionTabs(w, 1000, 0, 32)).toEqual({ visible: [0, 1, 2, 3, 4, 5, 6], overflow: [] });
    expect(partitionTabs([], 10, 0, 32)).toEqual({ visible: [], overflow: [] });
  });

  it("moves trailing tabs into the menu, reserving room for the more button", () => {
    // 300 - 32 = 268 → 60 + 80 + 60 = 200 fits, + 80 = 280 doesn't
    expect(partitionTabs(w, 300, 0, 32)).toEqual({ visible: [0, 1, 2], overflow: [3, 4, 5, 6] });
  });

  it("keeps the selected tab visible by dropping trailing visible tabs", () => {
    const r = partitionTabs(w, 300, 5, 32);
    expect(r.visible).toContain(5);
    expect(r.visible).toEqual([0, 1, 5]);
    expect(r.overflow).toEqual([2, 3, 4, 6]);
  });

  it("accounts for gaps", () => {
    const r = partitionTabs([100, 100, 100], 250, 0, 30, 10);
    // budget 250 - 30 - 10 = 210 → 100 + (10 + 100) = 210 fits
    expect(r).toEqual({ visible: [0, 1], overflow: [2] });
  });

  it("shows the selected tab even when it alone barely fits", () => {
    const r = partitionTabs([100, 100, 100], 120, 2, 30);
    expect(r.visible).toEqual([2]);
    expect(r.overflow).toEqual([0, 1]);
  });

  it("visible and overflow partition all indices in order", () => {
    for (let avail = 0; avail < 600; avail += 37) {
      for (let sel = 0; sel < w.length; sel++) {
        const r = partitionTabs(w, avail, sel, 32);
        expect([...r.visible, ...r.overflow].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
        expect(r.visible).toContain(sel);
        expect([...r.visible].sort((a, b) => a - b)).toEqual(r.visible);
      }
    }
  });
});
