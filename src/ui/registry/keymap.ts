/**
 * Keymap (§4.6.2, §2.12): one window keydown listener that maps accelerators to registry commands,
 * with modifier hygiene (IME, AltGraph, Ctrl+Alt in fields, single keys only outside fields) and the
 * Esc rule (top layer first, then the shell's onEscape).
 */
import { defaultAllowInInput, normalizeAccelerator as normalizeKey, normalizeAcceleratorString, parseAccelerator, type KeyLike } from "./accelerator";
import { defaultKeys, getCommand, getCommandContext, getCommands, isEditable, runCommand, type CommandContext, type CommandDef } from "./commands";
import { dispatchEscape, layerStack, setKeymapOwnsEscape } from "./layerStack";

export { normalizeAcceleratorString, parseAccelerator, displayKeyParts, isPlainKey } from "./accelerator";

type Bindings = Record<string, string | string[] | null>;

let getBindings: (() => Bindings) | null = null;

/** "Ctrl+Shift+K"; null for IME composition or AltGraph */
export function normalizeAccelerator(e: KeyboardEvent | KeyLike): string | null {
  return normalizeKey(e);
}

/** Let Settings ▸ Keyboard read user overrides before/without installKeymap (optional). */
export function setBindingsSource(fn: (() => Bindings) | null): void {
  getBindings = fn;
}

function keysFromBinding(v: string | string[] | null): string[] {
  if (v === null) return [];
  const arr = Array.isArray(v) ? v : [v];
  const out: string[] = [];
  for (const k of arr) {
    const n = normalizeAcceleratorString(k);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/** effective accelerators of a command: user override (null = unbound) or defaults; [] = unbound */
export function effectiveKeys(id: string): string[] {
  const b = getBindings?.();
  if (b && Object.prototype.hasOwnProperty.call(b, id)) {
    const v = b[id];
    if (v !== undefined) return keysFromBinding(v);
  }
  const def = getCommand(id);
  return def ? defaultKeys(def) : [];
}

/** accelerator → commands bound to it; ignores `external` commands */
export function findConflicts(): { keys: string; ids: string[] }[] {
  const byKey = new Map<string, string[]>();
  for (const def of getCommands()) {
    if (def.external) continue;
    for (const k of effectiveKeys(def.id)) {
      const ids = byKey.get(k) ?? [];
      if (!ids.includes(def.id)) ids.push(def.id);
      byKey.set(k, ids);
    }
  }
  const out: { keys: string; ids: string[] }[] = [];
  for (const [keys, ids] of byKey) if (ids.length > 1) out.push({ keys, ids });
  return out;
}

/** commands (other than `exceptId`) already bound to `accel` — for the KeyRecorder conflict warning */
export function commandsBoundTo(accel: string, exceptId?: string): CommandDef[] {
  const n = normalizeAcceleratorString(accel);
  if (!n) return [];
  return getCommands().filter((d) => !d.external && d.id !== exceptId && effectiveKeys(d.id).includes(n));
}

/**
 * Pure matching: the first command bound to `accel` that may fire given focus and `when`.
 * `editable` = focus is in an input, textarea, select or contenteditable.
 */
export function matchCommand(accel: string, ctx: CommandContext, editable: boolean, defs: CommandDef[] = getCommands()): CommandDef | null {
  const p = parseAccelerator(accel);
  if (!p) return null;
  for (const def of defs) {
    if (def.external) continue;
    if (!effectiveKeys(def.id).includes(accel)) continue;
    if (editable) {
      // (c) Ctrl+Alt never fires in editable fields
      if (p.ctrl && p.alt) continue;
      const plain = !p.ctrl && !p.alt && !p.meta;
      // (d) single printable keys ("/") only fire outside fields
      if (plain && !p.shift && p.key.length === 1) continue;
      const allow = def.allowInInput ?? defaultAllowInInput(accel);
      if (!allow) continue;
    }
    if (def.when && !def.when(ctx)) continue;
    return def;
  }
  return null;
}

let installed: ((e: KeyboardEvent) => void) | null = null;

/** Called once by P99. Returns uninstall. */
export function installKeymap(opts: { getBindings: () => Bindings; onEscape: (ctx: CommandContext) => boolean }): () => void {
  if (installed) window.removeEventListener("keydown", installed);
  getBindings = opts.getBindings;
  const handler = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    const target = e.target instanceof Element ? e.target : null;
    // KeyRecorder and similar widgets capture every key while active
    if (target?.closest("[data-rc-keycapture]")) return;
    const accel = normalizeKey(e);
    if (!accel) return;
    if (accel === "Esc") {
      const consumed = dispatchEscape(layerStack, () => opts.onEscape(getCommandContext()));
      if (consumed) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    // global shortcuts never act behind a modal dialog / sheet / palette
    if (layerStack.hasModal()) return;
    const focused = document.activeElement;
    const editable = isEditable(target) || isEditable(focused);
    const ctx = getCommandContext();
    const def = matchCommand(accel, ctx, editable);
    if (!def) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    void runCommand(def.id);
  };
  installed = handler;
  window.addEventListener("keydown", handler);
  setKeymapOwnsEscape(true);
  return () => {
    window.removeEventListener("keydown", handler);
    if (installed === handler) {
      installed = null;
      setKeymapOwnsEscape(false);
    }
  };
}
