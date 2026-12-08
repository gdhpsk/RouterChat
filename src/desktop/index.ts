/**
 * Desktop integration, webview side (P07, SPEC §2.16, §3.9, §3.12, §4.7).
 * P99 calls `startDesktopIntegration()` once in bootstrap, after `setEngine(...)`.
 */
import { engine, hasEngine } from "../core/engine";
import type { ModelRef } from "../core/types";
import { desktopShowMain, desktopToggleQuick } from "../core/rust";
import { emitTo, isTauri, listen } from "../core/tauri";
import { catalogStore } from "../providers/catalog";
import { pinMessages, setActive } from "../state/actions";
import { streamStore } from "../state/stream";
import { settingsStore } from "../state/stores";
import {
  QUICK_ASK,
  QUICK_HELLO,
  QUICK_OPEN,
  QUICK_STOP,
  type QuickAskPayload,
  type QuickOpenPayload,
  type QuickStatePayload,
  type QuickStopPayload,
} from "../quick/protocol";
import { registerDesktopCommands } from "./commands";
import { startLifecycle } from "./lifecycle";
import { startNotifications } from "./notifications";
import { createQuickBridge, type QuickBridge } from "./quickBridge";
import { startSettingsSync } from "./settingsSync";

export { quitApp, installUpdateNow } from "./lifecycle";
export {
  notificationFor,
  attentionUpdate,
  focusFollowTarget,
  desktopSyncOf,
  runQuitSequence,
  formatDuration,
  FOCUS_FOLLOW_MS,
} from "./policy";

const log = (msg: string) => (e: unknown) => console.warn(`RouterChat: ${msg}`, e);

/** default chat model + favorites, with names from the catalog when known */
function quickState(): QuickStatePayload {
  const s = settingsStore.get();
  const model = s.defaultModels.chat;
  const models: ModelRef[] = [];
  for (const m of [model, ...s.favorites]) if (m && !models.includes(m)) models.push(m);
  const byRef = catalogStore.get().byRef;
  const labels: Record<ModelRef, string> = {};
  for (const m of models) {
    const name = byRef[m]?.name;
    if (name) labels[m] = name;
  }
  return { model, models, labels };
}

function startQuickBridge(): { bridge: QuickBridge; stop: () => void } {
  const bridge = createQuickBridge({
    ask: (text, model) => engine().ask(text, model ? { model } : undefined),
    send: (convId, text, model) => engine().send(convId, model ? { text, model } : { text }),
    stop: (convId) => engine().stop(convId),
    onEngine: (fn) => engine().on(fn),
    onFlush: (fn) => streamStore.onFlush(fn),
    emit: (event, payload) => {
      emitTo("quick", event, payload).catch(() => {});
    },
    pin: (convId, pinned) => pinMessages(convId, "quick", pinned),
    openInApp: async (convId) => {
      await setActive(convId);
      await desktopShowMain();
      await desktopToggleQuick(false).catch(() => {});
    },
    state: quickState,
    now: () => performance.now(),
    log: (m, e) => log(m)(e),
  });

  const unlisteners = [
    listen<QuickAskPayload>(QUICK_ASK, (p) => {
      if (!p || typeof p.text !== "string") return;
      void bridge.handleAsk({
        text: p.text,
        model: typeof p.model === "string" && p.model ? p.model : undefined,
        convId: typeof p.convId === "string" && p.convId ? p.convId : undefined,
      });
    }),
    listen<QuickStopPayload>(QUICK_STOP, (p) => {
      bridge.handleStop(p ?? {});
    }),
    listen<QuickOpenPayload>(QUICK_OPEN, (p) => {
      if (p && typeof p.convId === "string") bridge.handleOpen(p).catch(log("open in app failed"));
    }),
    listen<Record<string, never>>(QUICK_HELLO, () => bridge.handleHello()),
  ];

  // keep the quick window's model list current
  const key = (): string => {
    const s = settingsStore.get();
    return JSON.stringify([s.defaultModels.chat, s.favorites]);
  };
  let lastKey = key();
  const offSettings = settingsStore.subscribe(() => {
    const k = key();
    if (k === lastKey) return;
    lastKey = k;
    bridge.pushState();
  });
  let wasReady = catalogStore.get().ready;
  const offCatalog = catalogStore.subscribe(() => {
    const ready = catalogStore.get().ready;
    if (ready && !wasReady) bridge.pushState();
    wasReady = ready;
  });

  return {
    bridge,
    stop: () => {
      offSettings();
      offCatalog();
      for (const u of unlisteners) void u.then((off) => off()).catch(() => {});
      bridge.dispose();
    },
  };
}

/** Notifications policy, attention, tray/quick/update/close listeners, settings → Rust sync, P07 commands. */
export function startDesktopIntegration(): () => void {
  const cleanups: (() => void)[] = [registerDesktopCommands()];
  if (isTauri()) {
    cleanups.push(startSettingsSync());
    cleanups.push(startLifecycle());
    if (hasEngine()) {
      const quick = startQuickBridge();
      cleanups.push(quick.stop);
      cleanups.push(startNotifications({ silent: (convId) => convId === quick.bridge.currentConvId() }));
    } else {
      console.warn("RouterChat: startDesktopIntegration() ran before setEngine(); notifications and quick ask are off");
    }
  }
  return () => {
    for (const c of cleanups.reverse()) {
      try {
        c();
      } catch (e) {
        log("desktop cleanup failed")(e);
      }
    }
  };
}
