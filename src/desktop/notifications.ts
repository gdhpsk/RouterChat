/**
 * Windows notifications, taskbar attention and focus-follows-notification (SPEC §2.16).
 */
import { engine } from "../core/engine";
import { desktopNotify, desktopSetAttention } from "../core/rust";
import { setActive } from "../state/actions";
import { convStore, runStore, settingsStore, uiStore } from "../state/stores";
import { attentionUpdate, focusFollowTarget, notificationFor, type PendingFocus } from "./policy";

const log = (msg: string) => (e: unknown) => console.warn(`RouterChat: ${msg}`, e);

const windowFocused = (): boolean => typeof document !== "undefined" && document.hasFocus();

function titleOf(convId: string): string {
  const t = convStore.get().byId[convId]?.title?.trim();
  return t || "New chat";
}

export interface NotificationOptions {
  /** conversations that never notify (the current quick-ask conversation) */
  silent?: (convId: string) => boolean;
}

export function startNotifications(opts: NotificationOptions = {}): () => void {
  let pending: PendingFocus | null = null;

  const offEngine = engine().on((e) => {
    if (e.type !== "approval:add" && e.type !== "turn:end") return;
    const a = notificationFor(e, {
      focused: windowFocused(),
      settings: settingsStore.get().notifications,
      titleOf,
      silent: opts.silent,
    });
    if (!a) return;
    desktopNotify(a.title, a.body).catch(log("notification failed"));
    pending = { convId: a.convId, at: Date.now(), activeAtNotify: uiStore.get().activeId };
  });

  // overlay dot / tray tooltip / flash follow the number of pending approvals
  let count = 0;
  const syncAttention = (): void => {
    const next = Object.keys(runStore.get().approvals).length;
    const u = attentionUpdate(count, next, windowFocused());
    if (!u) return;
    count = next;
    desktopSetAttention(u.count, u.flash).catch(log("taskbar attention failed"));
  };
  const offRun = runStore.subscribe(syncAttention);
  syncAttention();

  const onFocus = (): void => {
    const target = focusFollowTarget(pending, Date.now(), uiStore.get().activeId);
    pending = null;
    if (target && convStore.get().byId[target]) void setActive(target);
  };
  window.addEventListener("focus", onFocus);

  return () => {
    offEngine();
    offRun();
    window.removeEventListener("focus", onFocus);
    if (count > 0) desktopSetAttention(0, false).catch(() => {});
  };
}
