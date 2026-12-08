// Thin wrappers over the Tauri JS API (P01). Every Rust call in v1 goes through `call()`.
import { invoke } from "@tauri-apps/api/core";
import { emitTo as tauriEmitTo, listen as tauriListen } from "@tauri-apps/api/event";

/** True inside the RouterChat desktop webview (false in vitest, the browser dev server and the phone client). */
export const isTauri = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Best-effort human text for anything thrown (Rust commands reject with plain strings). */
export function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string") return (e as { message: string }).message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** Invoke a Tauri command. Rejects with `Error(message)` (Rust errors are strings). */
export async function call<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) throw new Error(`"${cmd}" is only available in the RouterChat desktop app.`);
  try {
    return await invoke<T>(cmd, args ?? {});
  } catch (e) {
    throw e instanceof Error ? e : new Error(errorText(e));
  }
}

/** Listen to a Tauri event; resolves with the unlisten function. Outside Tauri it is a no-op. */
export async function listen<T>(event: string, fn: (payload: T) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const un = await tauriListen<T>(event, (e) => fn(e.payload));
  return () => un();
}

/** Emit an event to one window label ("main", "quick"). Outside Tauri it is a no-op. */
export async function emitTo(target: string, event: string, payload?: unknown): Promise<void> {
  if (!isTauri()) return;
  await tauriEmitTo(target, event, payload);
}
