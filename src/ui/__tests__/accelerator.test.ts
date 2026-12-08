import { describe, expect, it } from "vitest";
import { defaultAllowInInput, displayKeyParts, normalizeAccelerator, normalizeAcceleratorString, parseAccelerator, type KeyLike } from "../registry/accelerator";

function ev(p: Partial<KeyLike> & { key: string }): KeyLike {
  return { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...p };
}

describe("normalizeAccelerator", () => {
  it("Ctrl+Shift+K", () => {
    expect(normalizeAccelerator(ev({ key: "K", code: "KeyK", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+K");
    expect(normalizeAccelerator(ev({ key: "k", code: "KeyK", ctrlKey: true }))).toBe("Ctrl+K");
  });

  it("Shift+Tab", () => {
    expect(normalizeAccelerator(ev({ key: "Tab", code: "Tab", shiftKey: true }))).toBe("Shift+Tab");
  });

  it("Ctrl+Shift+[ uses the physical key, not the shifted character", () => {
    expect(normalizeAccelerator(ev({ key: "{", code: "BracketLeft", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+[");
    expect(normalizeAccelerator(ev({ key: "}", code: "BracketRight", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+]");
  });

  it("Ctrl+` (backquote)", () => {
    expect(normalizeAccelerator(ev({ key: "`", code: "Backquote", ctrlKey: true }))).toBe("Ctrl+`");
  });

  it("Alt+3 by physical digit (AZERTY produces a symbol)", () => {
    expect(normalizeAccelerator(ev({ key: "3", code: "Digit3", altKey: true }))).toBe("Alt+3");
    expect(normalizeAccelerator(ev({ key: '"', code: "Digit3", altKey: true }))).toBe("Alt+3");
  });

  it("AltGraph never matches", () => {
    const e = ev({ key: "@", code: "KeyQ", ctrlKey: true, altKey: true, getModifierState: (k: string) => k === "AltGraph" });
    expect(normalizeAccelerator(e)).toBeNull();
  });

  it("IME composition never matches", () => {
    expect(normalizeAccelerator(ev({ key: "a", code: "KeyA", isComposing: true }))).toBeNull();
    expect(normalizeAccelerator(ev({ key: "Process", code: "KeyA", keyCode: 229 }))).toBeNull();
  });

  it("bare modifiers are not accelerators", () => {
    expect(normalizeAccelerator(ev({ key: "Control", code: "ControlLeft", ctrlKey: true }))).toBeNull();
    expect(normalizeAccelerator(ev({ key: "Shift", code: "ShiftLeft", shiftKey: true }))).toBeNull();
  });

  it("named keys", () => {
    expect(normalizeAccelerator(ev({ key: "ArrowLeft", code: "ArrowLeft", altKey: true }))).toBe("Alt+Left");
    expect(normalizeAccelerator(ev({ key: "ArrowUp", code: "ArrowUp" }))).toBe("Up");
    expect(normalizeAccelerator(ev({ key: "Enter", code: "Enter", ctrlKey: true }))).toBe("Ctrl+Enter");
    expect(normalizeAccelerator(ev({ key: "Backspace", code: "Backspace", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+Backspace");
    expect(normalizeAccelerator(ev({ key: "Escape", code: "Escape" }))).toBe("Esc");
    expect(normalizeAccelerator(ev({ key: "F2", code: "F2" }))).toBe("F2");
    expect(normalizeAccelerator(ev({ key: "F3", code: "F3", shiftKey: true }))).toBe("Shift+F3");
  });

  it("punctuation with Ctrl", () => {
    expect(normalizeAccelerator(ev({ key: ",", code: "Comma", ctrlKey: true }))).toBe("Ctrl+,");
    expect(normalizeAccelerator(ev({ key: "/", code: "Slash", ctrlKey: true }))).toBe("Ctrl+/");
    expect(normalizeAccelerator(ev({ key: ".", code: "Period", ctrlKey: true }))).toBe("Ctrl+.");
  });

  it("an unmodified '/' is '/' even when the layout needs Shift for it", () => {
    expect(normalizeAccelerator(ev({ key: "/", code: "Slash" }))).toBe("/");
    expect(normalizeAccelerator(ev({ key: "/", code: "Digit7", shiftKey: true }))).toBe("/");
  });

  it("non-Latin layouts fall back to the physical letter", () => {
    expect(normalizeAccelerator(ev({ key: "л", code: "KeyK", ctrlKey: true }))).toBe("Ctrl+K");
  });
});

describe("normalizeAcceleratorString", () => {
  it("canonicalises case, aliases and modifier order", () => {
    expect(normalizeAcceleratorString("shift+ctrl+k")).toBe("Ctrl+Shift+K");
    expect(normalizeAcceleratorString("Control+Alt+Space")).toBe("Ctrl+Alt+Space");
    expect(normalizeAcceleratorString("CmdOrCtrl+,")).toBe("Ctrl+,");
    expect(normalizeAcceleratorString("Alt+ArrowLeft")).toBe("Alt+Left");
    expect(normalizeAcceleratorString("Ctrl+`")).toBe("Ctrl+`");
    expect(normalizeAcceleratorString("Ctrl++")).toBe("Ctrl++");
    expect(normalizeAcceleratorString("escape")).toBe("Esc");
  });

  it("rejects malformed accelerators", () => {
    expect(normalizeAcceleratorString("")).toBeNull();
    expect(normalizeAcceleratorString("Ctrl+")).toBeNull();
    expect(normalizeAcceleratorString("Hyper+K")).toBeNull();
    expect(normalizeAcceleratorString("Ctrl+Shift")).toBeNull();
  });

  it("parses and displays", () => {
    expect(parseAccelerator("Ctrl++")).toEqual({ ctrl: true, alt: false, shift: false, meta: false, key: "+" });
    expect(displayKeyParts("Alt+Left")).toEqual(["Alt", "←"]);
  });

  it("allowInInput defaults: Ctrl/Alt combos yes, Ctrl+Alt and plain keys no", () => {
    expect(defaultAllowInInput("Ctrl+K")).toBe(true);
    expect(defaultAllowInInput("Alt+1")).toBe(true);
    expect(defaultAllowInInput("Ctrl+Alt+K")).toBe(false);
    expect(defaultAllowInInput("/")).toBe(false);
    expect(defaultAllowInInput("Shift+Tab")).toBe(false);
  });
});
