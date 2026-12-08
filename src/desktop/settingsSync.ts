/**
 * Settings → Rust sync (SPEC §2.16, §5 P07): close-to-tray (forced on while remote control is enabled),
 * the quick-ask global hotkey (errors surface as uiStore.desktop.quickAskError), launch at login and the
 * tray's "Remote control: On/Off" label.
 */
import { errorText } from "../core/tauri";
import { desktopSetAutostart, desktopSetCloseToTray, desktopSetQuickHotkey, desktopSetTrayState } from "../core/rust";
import { settingsStore } from "../state/stores";
import { setDesktopStatus } from "../state/ui";
import { toast } from "../ui/registry/toastStore";
import { changedKeys, desktopSyncOf, type DesktopSync } from "./policy";

const log = (msg: string) => (e: unknown) => console.warn(`RouterChat: ${msg}`, e);

export function startSettingsSync(): () => void {
  let applied: DesktopSync | null = null;
  let hotkeySeq = 0;
  let hotkeyChain: Promise<void> = Promise.resolve();

  const setHotkey = (accel: string | null): void => {
    const mine = ++hotkeySeq;
    // serialised so the last setting wins even if Windows answers out of order
    hotkeyChain = hotkeyChain.then(async () => {
      try {
        await desktopSetQuickHotkey(accel);
        if (mine === hotkeySeq) setDesktopStatus({ quickAskError: null });
      } catch (e) {
        if (mine === hotkeySeq) setDesktopStatus({ quickAskError: errorText(e) });
      }
    });
  };

  const apply = (): void => {
    const next = desktopSyncOf(settingsStore.get());
    const first = applied === null;
    const keys = changedKeys(applied, next);
    applied = next;
    for (const k of keys) {
      switch (k) {
        case "closeToTray":
          desktopSetCloseToTray(next.closeToTray).catch(log("close-to-tray sync failed"));
          break;
        case "remoteEnabled":
          desktopSetTrayState(next.remoteEnabled).catch(log("tray state sync failed"));
          break;
        case "quickAskHotkey":
          // nothing is registered at startup when the hotkey is off
          if (!first || next.quickAskHotkey) setHotkey(next.quickAskHotkey);
          break;
        case "launchAtLogin":
          // at startup only re-assert "on" (a user who never enabled it needs no registry write)
          if (first && !next.launchAtLogin) break;
          desktopSetAutostart(next.launchAtLogin).catch((e: unknown) => {
            if (first) log("launch at login sync failed")(e);
            else toast.show({ text: errorText(e), tone: "danger" });
          });
          break;
      }
    }
  };

  apply();
  return settingsStore.subscribe(apply);
}
