import { describe, expect, it } from "vitest";
import { anchoredScrollTop, buildOffsets, computeRange, findIndex, firstVisible, fixedRange, isNearBottom, scrollTargetFor } from "../virtualMath";

describe("prefix sums", () => {
  it("builds offsets with the total at the end", () => {
    expect(Array.from(buildOffsets([10, 20, 30]))).toEqual([0, 10, 30, 60]);
    expect(Array.from(buildOffsets([]))).toEqual([0]);
    expect(Array.from(buildOffsets([5, -3, NaN]))).toEqual([0, 5, 5, 5]);
  });
});

describe("findIndex (binary search)", () => {
  const off = buildOffsets([10, 20, 30, 40]); // 0 10 30 60 100

  it("finds the row containing y", () => {
    expect(findIndex(off, 0)).toBe(0);
    expect(findIndex(off, 9.9)).toBe(0);
    expect(findIndex(off, 10)).toBe(1);
    expect(findIndex(off, 29)).toBe(1);
    expect(findIndex(off, 30)).toBe(2);
    expect(findIndex(off, 99)).toBe(3);
  });

  it("clamps out-of-range values", () => {
    expect(findIndex(off, -50)).toBe(0);
    expect(findIndex(off, 1000)).toBe(3);
    expect(findIndex(buildOffsets([]), 10)).toBe(-1);
  });

  it("agrees with a linear scan on random heights", () => {
    const hs = Array.from({ length: 500 }, (_, i) => 20 + ((i * 7919) % 200));
    const o = buildOffsets(hs);
    for (let y = 0; y < o[o.length - 1]; y += 97) {
      let lin = 0;
      while (lin + 1 < hs.length && o[lin + 1] <= y) lin++;
      expect(findIndex(o, y)).toBe(lin);
    }
  });
});

describe("computeRange", () => {
  const off = buildOffsets(new Array(1000).fill(50)); // 50 000 px

  it("covers the viewport plus overscan", () => {
    // scrollTop 10 000, viewport 500: top = 10000 - 750 = 9250 → row 185; bottom = 10000 + 500 + 1250 = 11750 → row 235
    expect(computeRange(off, 10_000, 500)).toEqual({ start: 185, end: 236 });
  });

  it("clamps at the edges", () => {
    expect(computeRange(off, 0, 500).start).toBe(0);
    expect(computeRange(off, 49_500, 500).end).toBe(1000);
    expect(computeRange(buildOffsets([]), 0, 500)).toEqual({ start: 0, end: 0 });
  });

  it("custom overscan", () => {
    expect(computeRange(off, 10_000, 500, 0, 0)).toEqual({ start: 200, end: 211 });
  });

  it("matches the fixed-row fast path", () => {
    for (const st of [0, 1234, 25_000, 49_000]) {
      const a = computeRange(off, st, 600);
      const b = fixedRange(1000, 50, st, 600);
      expect(Math.abs(a.start - b.start)).toBeLessThanOrEqual(1);
      expect(Math.abs(a.end - b.end)).toBeLessThanOrEqual(1);
    }
    expect(fixedRange(0, 50, 0, 600)).toEqual({ start: 0, end: 0 });
  });
});

describe("scroll helpers", () => {
  const off = buildOffsets([100, 100, 100, 100, 100]); // total 500

  it("scrollTargetFor aligns start / center / end and clamps", () => {
    expect(scrollTargetFor(off, 2, 200, "start")).toBe(200);
    expect(scrollTargetFor(off, 2, 200, "center")).toBe(150);
    expect(scrollTargetFor(off, 2, 200, "end")).toBe(100);
    expect(scrollTargetFor(off, 4, 200, "start")).toBe(300); // max scroll
    expect(scrollTargetFor(off, 0, 200, "end")).toBe(0);
    expect(scrollTargetFor(off, 99, 200, "start")).toBe(300);
  });

  it("isNearBottom uses an 80 px threshold", () => {
    expect(isNearBottom(420, 500, 1000)).toBe(true);
    expect(isNearBottom(419, 500, 1000)).toBe(false);
  });

  it("anchoring keeps a row in place when rows above grow", () => {
    expect(anchoredScrollTop(1000, 1200, 1350)).toBe(1150);
    expect(anchoredScrollTop(10, 50, 0)).toBe(0);
  });

  it("firstVisible", () => {
    expect(firstVisible(off, 250)).toBe(2);
  });
});
