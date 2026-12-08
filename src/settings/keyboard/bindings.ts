// Keybinding editing helpers (Settings ▸ Keyboard). `settings.keybindings[id]`: missing = defaults, null = unbound,
// string | string[] = explicit keys (§4.1). Pure.
import { normalizeAcceleratorString } from "../../ui/registry/accelerator";

export type BindingValue = string | string[] | null;
export type Bindings = Record<string, BindingValue>;

function canon(keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const n = normalizeAcceleratorString(k);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((k) => b.includes(k));
}

/**
 * The value to store for a command whose effective keys should become `keys`:
 * undefined (= drop the override) when they equal the defaults, null when empty, else one string or an array.
 */
export function overrideFor(defaults: readonly string[], keys: readonly string[]): BindingValue | undefined {
  const k = canon(keys);
  const d = canon(defaults);
  if (sameSet(k, d)) return undefined;
  if (!k.length) return null;
  return k.length === 1 ? k[0] : k;
}

/** new bindings record with `id` set to `value` (undefined removes the override) */
export function withBinding(b: Bindings, id: string, value: BindingValue | undefined): Bindings {
  const next = { ...b };
  if (value === undefined) delete next[id];
  else next[id] = value;
  return next;
}

/** Replace key `index` of `current` (append when index === current.length); null removes it. */
export function editKeys(current: readonly string[], index: number, accel: string | null): string[] {
  const out = [...current];
  if (accel === null) {
    if (index < out.length) out.splice(index, 1);
    return canon(out);
  }
  if (index >= out.length) out.push(accel);
  else out[index] = accel;
  return canon(out);
}

/** does the user override differ from defaults (for the per-row Reset button) */
export function isCustomized(b: Bindings, id: string): boolean {
  return Object.prototype.hasOwnProperty.call(b, id) && b[id] !== undefined;
}
