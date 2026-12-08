import { describe, expect, it, vi } from "vitest";
import { createLayerStack, dispatchEscape } from "../registry/layerStack";
import { BASE_Z, computeLayerZ } from "../registry/layers";

describe("layer stack", () => {
  it("orders layers bottom → top and exposes the top", () => {
    const s = createLayerStack();
    const a = s.push({ z: "dropdown", trapFocus: false });
    const b = s.push({ z: "dialog", trapFocus: true });
    expect(s.entries().map((e) => e.id)).toEqual([a, b]);
    expect(s.top()?.id).toBe(b);
    expect(s.indexOf(b)).toBeGreaterThan(s.indexOf(a));
    s.remove(b);
    expect(s.top()?.id).toBe(a);
  });

  it("toasts and tooltips are passive: not open layers, never consume Esc", () => {
    const s = createLayerStack();
    s.push({ z: "toast", trapFocus: false });
    const tip = vi.fn();
    s.push({ z: "tooltip", trapFocus: false, onEscape: tip });
    expect(s.isAnyOpen()).toBe(false);
    expect(s.top()).toBeNull();
    expect(s.closeTop()).toBe(false);
    expect(tip).not.toHaveBeenCalled();
  });

  it("Esc closes only the top layer", () => {
    const s = createLayerStack();
    const menu = vi.fn();
    const dialog = vi.fn();
    s.push({ z: "dialog", trapFocus: true, onEscape: dialog });
    const m = s.push({ z: "dropdown", trapFocus: false, onEscape: menu });
    expect(s.closeTop()).toBe(true);
    expect(menu).toHaveBeenCalledTimes(1);
    expect(dialog).not.toHaveBeenCalled();
    s.remove(m);
    expect(s.closeTop()).toBe(true);
    expect(dialog).toHaveBeenCalledTimes(1);
  });

  it("a layer without onEscape still consumes Esc", () => {
    const s = createLayerStack();
    s.push({ z: "dialog", trapFocus: true });
    expect(s.closeTop()).toBe(true);
  });

  it("hasModal reflects focus-trapping layers", () => {
    const s = createLayerStack();
    const d = s.push({ z: "dropdown", trapFocus: false });
    expect(s.hasModal()).toBe(false);
    const m = s.push({ z: "sheet", trapFocus: true });
    expect(s.hasModal()).toBe(true);
    s.remove(m);
    s.update(d, { trapFocus: true });
    expect(s.hasModal()).toBe(true);
  });

  it("notifies subscribers on push/remove", () => {
    const s = createLayerStack();
    const fn = vi.fn();
    const off = s.subscribe(fn);
    const id = s.push({ z: "dropdown", trapFocus: false });
    s.remove(id);
    s.remove(id);
    expect(fn).toHaveBeenCalledTimes(2);
    off();
    s.push({ z: "dropdown", trapFocus: false });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("accepts pre-allocated ids", () => {
    const s = createLayerStack();
    expect(s.push({ id: 42, z: "dropdown", trapFocus: false })).toBe(42);
    expect(s.push({ z: "dropdown", trapFocus: false })).toBe(43);
  });
});

describe("Esc dispatch", () => {
  it("top layer first, then the shell's onEscape", () => {
    const s = createLayerStack();
    const shell = vi.fn(() => true);
    const close = vi.fn();
    const id = s.push({ z: "palette", trapFocus: true, onEscape: close });
    expect(dispatchEscape(s, shell)).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(shell).not.toHaveBeenCalled();
    s.remove(id);
    expect(dispatchEscape(s, shell)).toBe(true);
    expect(shell).toHaveBeenCalledTimes(1);
  });

  it("not consumed when no layer and the shell declines", () => {
    const s = createLayerStack();
    expect(dispatchEscape(s, () => false)).toBe(false);
    expect(dispatchEscape(s)).toBe(false);
  });
});

describe("layer z-index stacking", () => {
  it("uses base z-indices at top level (parentZ = 0)", () => {
    expect(computeLayerZ("dropdown", 0)).toBe(BASE_Z.dropdown);
    expect(computeLayerZ("sheet", 0)).toBe(BASE_Z.sheet);
    expect(computeLayerZ("dialog", 0)).toBe(BASE_Z.dialog);
    expect(computeLayerZ("palette", 0)).toBe(BASE_Z.palette);
    expect(computeLayerZ("toast", 0)).toBe(BASE_Z.toast);
    expect(computeLayerZ("tooltip", 0)).toBe(BASE_Z.tooltip);
  });

  it("stacks dropdowns, menus, and nested layers above their enclosing dialog or sheet", () => {
    const dialogZ = computeLayerZ("dialog", 0);
    const selectInsideDialogZ = computeLayerZ("dropdown", dialogZ);
    const submenuInsideDialogZ = computeLayerZ("dropdown", selectInsideDialogZ);
    expect(selectInsideDialogZ).toBeGreaterThan(dialogZ);
    expect(submenuInsideDialogZ).toBeGreaterThan(selectInsideDialogZ);

    const sheetZ = computeLayerZ("sheet", 0);
    const menuInsideSheetZ = computeLayerZ("dropdown", sheetZ);
    expect(menuInsideSheetZ).toBeGreaterThan(sheetZ);
  });

  it("keeps toasts and tooltips at least 10 above high parent layers", () => {
    expect(computeLayerZ("tooltip", 50)).toBe(80);
    expect(computeLayerZ("tooltip", 75)).toBe(85);
    expect(computeLayerZ("toast", 70)).toBe(80);
  });
});
