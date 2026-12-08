/**
 * Pure desktop-integration rules (P07, SPEC §2.16, §3.12). No Tauri, no stores: everything here is unit-tested.
 */
import type { EngineEvent } from "../core/engine";
import type { Settings } from "../core/types";

/* ───────────────────────── notifications */

export type NotifySettings = Settings["notifications"];

export interface NotifyContext {
  /** main window has focus (document.hasFocus()) */
  focused: boolean;
  settings: NotifySettings;
  /** conversation title for bodies ("New chat" when unknown) */
  titleOf: (convId: string) => string;
  /** conversations that never notify (the current quick-ask conversation: its answer streams into the quick window) */
  silent?: (convId: string) => boolean;
}

export interface NotifyAction {
  title: string;
  body: string;
  convId: string;
}

/** "45s", "2m 14s", "1h 5m" */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * Engine event → Windows notification (or null). Only while the main window is unfocused:
 * - `approval:add` → "Approval needed" · "<conversation>: <action>" (settings.notifications.approvals)
 * - `turn:end` lasting ≥ minRunSeconds → "Done" / "Run failed" / "Paused" · "<conversation> (2m 14s)"
 *   (settings.notifications.runFinished; a run the user stopped never notifies)
 */
export function notificationFor(e: EngineEvent, ctx: NotifyContext): NotifyAction | null {
  if (ctx.focused) return null;
  if (e.type === "approval:add") {
    const a = e.approval;
    if (!ctx.settings.approvals || ctx.silent?.(a.convId)) return null;
    return { title: "Approval needed", body: `${ctx.titleOf(a.convId)}: ${a.title}`, convId: a.convId };
  }
  if (e.type === "turn:end") {
    if (!ctx.settings.runFinished || ctx.silent?.(e.convId)) return null;
    if (e.status === "stopped") return null;
    const minMs = Math.max(0, ctx.settings.minRunSeconds) * 1000;
    if (e.durationMs < minMs) return null;
    const title = e.status === "ok" ? "Done" : e.status === "error" ? "Run failed" : "Paused";
    return { title, body: `${ctx.titleOf(e.convId)} (${formatDuration(e.durationMs)})`, convId: e.convId };
  }
  return null;
}

/**
 * Taskbar attention after the number of pending approvals changed: the overlay dot follows the count; the
 * taskbar button flashes only when a new approval arrived while the window is unfocused. null = no change.
 */
export function attentionUpdate(prevCount: number, count: number, focused: boolean): { count: number; flash: boolean } | null {
  if (prevCount === count) return null;
  return { count, flash: count > prevCount && !focused };
}

/* ───────────────────────── focus-follows-notification (§2.16) */

export const FOCUS_FOLLOW_MS = 60_000;

export interface PendingFocus {
  convId: string;
  /** when the notification was shown */
  at: number;
  /** uiStore.activeId when it was shown */
  activeAtNotify: string | null;
}

/**
 * When the main window gains focus: the conversation to open, or null. The most recent notification wins
 * (callers keep only the latest), it must be < 60 s old and the user must not have switched conversations
 * since it was shown.
 */
export function focusFollowTarget(p: PendingFocus | null, now: number, activeId: string | null): string | null {
  if (!p) return null;
  if (now - p.at > FOCUS_FOLLOW_MS || now < p.at) return null;
  if (activeId !== p.activeAtNotify) return null;
  if (p.convId === activeId) return null;
  return p.convId;
}

/* ───────────────────────── settings → Rust */

export interface DesktopSync {
  /** forced on while remote control is enabled (§2.16) */
  closeToTray: boolean;
  quickAskHotkey: string | null;
  launchAtLogin: boolean;
  remoteEnabled: boolean;
}

export function desktopSyncOf(s: Pick<Settings, "desktop" | "remote">): DesktopSync {
  const hk = s.desktop.quickAskHotkey;
  return {
    closeToTray: s.desktop.closeToTray || s.remote.enabled,
    quickAskHotkey: hk && hk.trim() ? hk.trim() : null,
    launchAtLogin: s.desktop.launchAtLogin,
    remoteEnabled: s.remote.enabled,
  };
}

/** Keys whose value changed (all keys when `prev` is null). */
export function changedKeys(prev: DesktopSync | null, next: DesktopSync): (keyof DesktopSync)[] {
  const keys: (keyof DesktopSync)[] = ["closeToTray", "quickAskHotkey", "launchAtLogin", "remoteEnabled"];
  return prev ? keys.filter((k) => prev[k] !== next[k]) : keys;
}

/* ───────────────────────── quit / update sequence (§3.12) */

export interface QuitDeps {
  runHooks: () => Promise<void>;
  flush: () => Promise<void>;
  /** desktop_quit or desktop_install_update */
  finish: () => Promise<void>;
  /** flush is capped so a stuck IndexedDB can't block quitting (Rust's 5 s fallback covers close, not update) */
  flushTimeoutMs?: number;
  log?: (msg: string, e: unknown) => void;
}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * before-quit hooks → flushPersistence → finish. Hook and flush failures are logged and never block the
 * final step; a failure of the final step is re-thrown.
 */
export async function runQuitSequence(deps: QuitDeps): Promise<void> {
  const log = deps.log ?? ((m, e) => console.error(`RouterChat: ${m}`, e));
  try {
    await deps.runHooks();
  } catch (e) {
    log("before-quit hooks failed", e);
  }
  try {
    await withTimeout(deps.flush(), deps.flushTimeoutMs ?? 3000);
  } catch (e) {
    log("flush before quit failed", e);
  }
  await deps.finish();
}

/** One sequence at a time: a second request while one runs joins it. */
export function singleFlight(fn: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  return () => {
    if (!running) {
      running = fn().finally(() => {
        running = null;
      });
    }
    return running;
  };
}

/* ───────────────────────── quick-ask text accumulation */

/**
 * Collects the assistant text of one conversation across the messages of its turn(s), in arrival order.
 * The quick window shows the concatenation (messages separated by a blank line).
 */
export class AnswerText {
  private order: string[] = [];
  private parts = new Map<string, string>();

  append(msgId: string, text: string): void {
    if (!text) return;
    if (!this.parts.has(msgId)) {
      this.order.push(msgId);
      this.parts.set(msgId, "");
    }
    this.parts.set(msgId, (this.parts.get(msgId) ?? "") + text);
  }

  get text(): string {
    return this.order
      .map((id) => this.parts.get(id) ?? "")
      .filter((t) => t.trim() !== "")
      .join("\n\n");
  }

  get empty(): boolean {
    return this.order.length === 0;
  }
}
