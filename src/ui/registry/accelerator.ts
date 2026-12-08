/**
 * Accelerator normalisation (pure; §2.12 modifier hygiene).
 * Canonical form: modifiers in the order Ctrl, Alt, Shift, Meta, then the key: "Ctrl+Shift+K", "Alt+3", "Ctrl+`".
 */

/** the subset of KeyboardEvent the keymap reads (lets tests pass plain objects) */
export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
  getModifierState?: (k: string) => boolean;
}

const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph", "OS", "Super", "Hyper", "CapsLock", "NumLock", "ScrollLock", "Fn", "FnLock"]);

/** physical punctuation keys (US positions) → canonical character */
const CODE_PUNCT: Record<string, string> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  IntlBackslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  NumpadDivide: "/",
  NumpadMultiply: "*",
  NumpadSubtract: "-",
  NumpadAdd: "+",
  NumpadDecimal: ".",
};

const NAMED: Record<string, string> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Up: "Up",
  Down: "Down",
  Left: "Left",
  Right: "Right",
  Enter: "Enter",
  Return: "Enter",
  Backspace: "Backspace",
  Tab: "Tab",
  Escape: "Esc",
  Esc: "Esc",
  Delete: "Delete",
  Del: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  " ": "Space",
  Space: "Space",
  Spacebar: "Space",
  ContextMenu: "ContextMenu",
  Pause: "Pause",
  PrintScreen: "PrintScreen",
};

function keyFromEvent(e: KeyLike): string | null {
  const key = e.key;
  const code = e.code ?? "";
  if (MODIFIER_KEYS.has(key)) return null;
  if (NAMED[key]) return NAMED[key];
  if (/^F([1-9]|1\d|2[0-4])$/.test(key)) return key;
  // letters: layout-aware when Latin, else physical key
  if (/^[a-z]$/i.test(key)) return key.toUpperCase();
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  // digits: physical (Alt+3 works on AZERTY too)
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return code.slice(6);
  if (code === "NumpadEnter") return "Enter";
  if (CODE_PUNCT[code]) return CODE_PUNCT[code];
  if (/^\d$/.test(key)) return key;
  if (key.length === 1 && key !== "Dead" && key.trim()) return key;
  return null;
}

/**
 * KeyboardEvent → canonical accelerator. null for IME composition, AltGraph (AltGr = Ctrl+Alt on many
 * European layouts) and bare modifier presses.
 */
export function normalizeAccelerator(e: KeyLike): string | null {
  if (e.isComposing || e.keyCode === 229 || e.key === "Process") return null;
  if (e.getModifierState?.("AltGraph")) return null;
  // unmodified punctuation uses the produced character, so "/" works on layouts where it needs Shift (German Shift+7)
  if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1 && /[^\p{L}\p{N}\s]/u.test(e.key)) return e.key;
  const k = keyFromEvent(e);
  if (!k) return null;
  return compose(e.ctrlKey, e.altKey, e.shiftKey, !!e.metaKey, k);
}

function compose(ctrl: boolean, alt: boolean, shift: boolean, meta: boolean, key: string): string {
  const parts: string[] = [];
  if (ctrl) parts.push("Ctrl");
  if (alt) parts.push("Alt");
  if (shift) parts.push("Shift");
  if (meta) parts.push("Meta");
  parts.push(key);
  return parts.join("+");
}

const MOD_ALIASES: Record<string, "Ctrl" | "Alt" | "Shift" | "Meta"> = {
  ctrl: "Ctrl",
  control: "Ctrl",
  cmdorctrl: "Ctrl",
  commandorcontrol: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  meta: "Meta",
  win: "Meta",
  super: "Meta",
  cmd: "Meta",
  command: "Meta",
};

/** Canonicalise a user/registry accelerator string ("ctrl+shift+k" → "Ctrl+Shift+K"); null if malformed. */
export function normalizeAcceleratorString(s: string): string | null {
  const raw = s.trim();
  if (!raw) return null;
  // split on "+" but keep a literal "+" key ("Ctrl++")
  const tokens: string[] = [];
  let cur = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "+" && cur !== "") {
      tokens.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  if (cur !== "") tokens.push(cur);
  if (!tokens.length) return null;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  const keyTok = tokens[tokens.length - 1].trim();
  for (const t of tokens.slice(0, -1)) {
    const m = MOD_ALIASES[t.trim().toLowerCase()];
    if (!m) return null;
    if (m === "Ctrl") ctrl = true;
    else if (m === "Alt") alt = true;
    else if (m === "Shift") shift = true;
    else meta = true;
  }
  const key = canonicalKeyName(keyTok);
  if (!key) return null;
  return compose(ctrl, alt, shift, meta, key);
}

function canonicalKeyName(k: string): string | null {
  if (!k) return null;
  if (MOD_ALIASES[k.toLowerCase()]) return null;
  if (NAMED[k]) return NAMED[k];
  const lower = k.toLowerCase();
  for (const [name, canon] of Object.entries(NAMED)) {
    if (name.toLowerCase() === lower) return canon;
  }
  if (/^f([1-9]|1\d|2[0-4])$/i.test(k)) return k.toUpperCase();
  if (/^[a-z]$/i.test(k)) return k.toUpperCase();
  if (/^Key[A-Z]$/.test(k)) return k.slice(3);
  if (/^Digit\d$/.test(k)) return k.slice(5);
  if (CODE_PUNCT[k]) return CODE_PUNCT[k];
  if (k.length === 1) return k;
  return null;
}

export interface ParsedAccelerator {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}

export function parseAccelerator(accel: string): ParsedAccelerator | null {
  const n = normalizeAcceleratorString(accel);
  if (!n) return null;
  const parts = n === "+" ? ["+"] : n.endsWith("++") ? [...n.slice(0, -2).split("+"), "+"] : n.split("+");
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  return { ctrl: mods.has("Ctrl"), alt: mods.has("Alt"), shift: mods.has("Shift"), meta: mods.has("Meta"), key };
}

/** true when the accelerator has no Ctrl/Alt/Meta (single keys and Shift+key) */
export function isPlainKey(accel: string): boolean {
  const p = parseAccelerator(accel);
  return !!p && !p.ctrl && !p.alt && !p.meta;
}

/** display form for UI: arrows as glyphs, "Ctrl" spelled out */
export function displayKeyParts(accel: string): string[] {
  const p = parseAccelerator(accel);
  if (!p) return accel ? [accel] : [];
  const glyph: Record<string, string> = { Up: "↑", Down: "↓", Left: "←", Right: "→" };
  const out: string[] = [];
  if (p.ctrl) out.push("Ctrl");
  if (p.alt) out.push("Alt");
  if (p.shift) out.push("Shift");
  if (p.meta) out.push("Win");
  out.push(glyph[p.key] ?? p.key);
  return out;
}

/** Default for CommandDef.allowInInput: true for Ctrl/Alt combos except Ctrl+Alt, false otherwise. */
export function defaultAllowInInput(accel: string): boolean {
  const p = parseAccelerator(accel);
  if (!p) return false;
  if (p.ctrl && p.alt) return false;
  return p.ctrl || p.alt;
}
