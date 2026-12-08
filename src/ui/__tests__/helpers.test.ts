import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAppearance, sanitizeFont } from "../appearance";
import { diffCounts, toSplitRows } from "../diffRows";
import { hueFromId, monogram } from "../ModelBadge";
import { clampNumber, parseNumberInput } from "../NumberField";
import { safeLinkUrl } from "../openExternal";
import { computePosition, computeTooltipPosition } from "../position";
import { MAX_TOASTS, toast } from "../registry/toastStore";
import { filterComboOptions } from "../Combo";
import type { DiffLine } from "../../core/types";

const VP = { width: 1000, height: 800 };

describe("computePosition", () => {
  it("places below-start by default", () => {
    const p = computePosition({ x: 100, y: 100, width: 80, height: 30 }, { width: 200, height: 150 }, VP);
    expect(p).toMatchObject({ top: 134, left: 100, placement: "bottom-start" });
  });

  it("flips to the top when there is no room below", () => {
    const p = computePosition({ x: 100, y: 700, width: 80, height: 30 }, { width: 200, height: 150 }, VP);
    expect(p.placement).toBe("top-start");
    expect(p.top).toBe(700 - 4 - 150);
  });

  it("does not flip when the other side is even smaller", () => {
    const p = computePosition({ x: 10, y: 300, width: 80, height: 30 }, { width: 200, height: 600 }, VP);
    expect(p.placement).toBe("bottom-start");
    expect(p.maxHeight).toBe(800 - 334 - 8);
  });

  it("clamps horizontally into the viewport", () => {
    const p = computePosition({ x: 950, y: 100, width: 40, height: 20 }, { width: 200, height: 100 }, VP);
    expect(p.left).toBe(1000 - 8 - 200);
    const q = computePosition({ x: 2, y: 100, width: 40, height: 20 }, { width: 200, height: 100 }, VP, "bottom-end");
    expect(q.left).toBe(8);
  });

  it("flips right-start submenus to the left near the edge", () => {
    const p = computePosition({ x: 850, y: 100, width: 120, height: 28 }, { width: 200, height: 100 }, VP, "right-start");
    expect(p.placement).toBe("left-start");
    expect(p.left).toBe(850 - 4 - 200);
  });

  it("centers tooltips", () => {
    const p = computeTooltipPosition({ x: 100, y: 100, width: 40, height: 20 }, { width: 60, height: 20 }, VP, "bottom");
    expect(p.left).toBe(90);
    expect(p.side).toBe("bottom");
  });
});

describe("diff rows", () => {
  const lines: DiffLine[] = [
    { type: "ctx", text: "a", a: 1, b: 1 },
    { type: "del", text: "b", a: 2 },
    { type: "del", text: "c", a: 3 },
    { type: "add", text: "B", b: 2 },
    { type: "gap", text: "@@" },
    { type: "add", text: "D", b: 10 },
  ];
  it("pairs deletions with following additions", () => {
    const rows = toSplitRows(lines);
    expect(rows.map((r) => [r.kind, r.left?.text ?? null, r.right?.text ?? null])).toEqual([
      ["ctx", "a", "a"],
      ["change", "b", "B"],
      ["change", "c", null],
      ["gap", "@@", "@@"],
      ["change", null, "D"],
    ]);
  });
  it("counts", () => {
    expect(diffCounts(lines)).toEqual({ added: 2, removed: 2 });
  });
});

describe("appearance", () => {
  const base = { theme: "system", accent: "teal", density: "compact", fontScale: 2, codeFont: "", reduceMotion: "system" } as const;
  it("resolves system theme and motion", () => {
    expect(resolveAppearance(base, true, false)).toMatchObject({ theme: "dark", accent: "teal", density: "compact", motion: "full", fontScale: 1.25, mono: null });
    expect(resolveAppearance({ ...base, theme: "light", reduceMotion: "system" }, true, true)).toMatchObject({ theme: "light", motion: "reduce" });
    expect(resolveAppearance({ ...base, reduceMotion: "on" }, false, false).motion).toBe("reduce");
    expect(resolveAppearance({ ...base, reduceMotion: "off" }, false, true).motion).toBe("full");
    expect(resolveAppearance({ ...base, fontScale: 0.5 }, false, false).fontScale).toBe(0.875);
  });
  it("sanitises the code font", () => {
    expect(sanitizeFont("Fira Code")).toMatch(/^"Fira Code", "Cascadia Code"/);
    expect(sanitizeFont('x"; } body { color: red')).not.toMatch(/[;{}]/);
    expect(sanitizeFont("  ")).toBeNull();
  });
});

describe("misc helpers", () => {
  it("parses number input", () => {
    expect(parseNumberInput("")).toBeNull();
    expect(parseNumberInput(" 0.7 ")).toBe(0.7);
    expect(parseNumberInput("1,000")).toBe(1000);
    expect(parseNumberInput("8k")).toBe(8000);
    expect(parseNumberInput("abc")).toBeNaN();
    expect(clampNumber(5, 0, 2)).toBe(2);
    expect(clampNumber(-1, 0)).toBe(0);
  });

  it("allows only http/https/mailto links", () => {
    expect(safeLinkUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeLinkUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
    expect(safeLinkUrl("javascript:alert(1)")).toBeNull();
    expect(safeLinkUrl("file:///C:/x")).toBeNull();
    expect(safeLinkUrl("/relative")).toBeNull();
    expect(safeLinkUrl(undefined)).toBeNull();
  });

  it("model badge monogram and hue", () => {
    expect(monogram("openrouter")).toBe("O");
    expect(monogram("lm-studio")).toBe("LS");
    expect(hueFromId("anthropic")).toBe(hueFromId("anthropic"));
    expect(hueFromId("anthropic")).toBeGreaterThanOrEqual(0);
    expect(hueFromId("anthropic")).toBeLessThan(360);
  });

  it("combo filter requires every term", () => {
    const opts = [{ value: "openai/gpt-5", hint: "OpenAI" }, { value: "anthropic/claude" }];
    expect(filterComboOptions(opts, "gpt open").map((o) => o.value)).toEqual(["openai/gpt-5"]);
    expect(filterComboOptions(opts, "").length).toBe(2);
  });
});

describe("toast queue", () => {
  afterEach(() => {
    for (const t of toast.list()) toast.dismiss(t.id);
    vi.useRealTimers();
  });

  it("keeps at most 3, drops the oldest", () => {
    const ids = ["a", "b", "c", "d"].map((t) => toast.show({ text: t, durationMs: 0 }));
    expect(toast.list().map((t) => t.text)).toEqual(["b", "c", "d"]);
    expect(toast.list().length).toBe(MAX_TOASTS);
    toast.dismiss(ids[3]);
    expect(toast.list().map((t) => t.text)).toEqual(["b", "c"]);
  });

  it("auto-dismisses after the duration; same id replaces", () => {
    vi.useFakeTimers();
    const id = toast.show("hello");
    toast.show({ id, text: "hello again" });
    expect(toast.list().map((t) => t.text)).toEqual(["hello again"]);
    vi.advanceTimersByTime(3999);
    expect(toast.list().length).toBe(1);
    vi.advanceTimersByTime(2);
    expect(toast.list().length).toBe(0);
  });

  it("notifies subscribers", () => {
    const fn = vi.fn();
    const off = toast.subscribe(fn);
    const id = toast.show({ text: "x", durationMs: 0 });
    toast.dismiss(id);
    off();
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
