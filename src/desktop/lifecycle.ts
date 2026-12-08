/**
 * Close / quit / update lifecycle (SPEC §3.12) and the Rust → main events of §3.9.
 * There is no JS `onCloseRequested` handler: Rust decides on close and asks us through `app:close-requested`.
 */
import { checkUpdate, desktopNotify, desktopQuit, desktopToggleQuick, installUpdate, type UpdateInfo } from "../core/rust";
import { errorText, listen } from "../core/tauri";
import { flushPersistence, runBeforeQuitHooks, updateSettings } from "../state/actions";
import { settingsStore } from "../state/stores";
import { setUpdateAvailable } from "../state/ui";
import { runCommand } from "../ui/registry/commands";
import { toast } from "../ui/registry/toastStore";
import { runQuitSequence, singleFlight } from "./policy";

/** dismissedTips id of the one-time "still running in the tray" notice */
export const TRAY_TIP = "close-to-tray";
/** delay of the startup update check (keeps it off the cold-start path) */
export const STARTUP_UPDATE_DELAY_MS = 10_000;

const log = (msg: string) => (e: unknown) => console.warn(`RouterChat: ${msg}`, e);

/** hooks → flush → desktop_quit (app.exit(0) closes every window, the hidden quick window included) */
export const quitApp: () => Promise<void> = singleFlight(() =>
  runQuitSequence({ runHooks: runBeforeQuitHooks, flush: flushPersistence, finish: desktopQuit }),
);

/** "Restart to update": hooks → flush → desktop_install_update (the installer ends the process) */
export const installUpdateNow: () => Promise<void> = singleFlight(async () => {
  try {
    await runQuitSequence({ runHooks: runBeforeQuitHooks, flush: flushPersistence, finish: installUpdate });
  } catch (e) {
    toast.show({ text: errorText(e), tone: "danger" });
  }
});

export function showUpdate(u: Pick<UpdateInfo, "version" | "notes">): void {
  setUpdateAvailable(u.notes ? { version: u.version, notes: u.notes } : { version: u.version });
}

/** Silent startup check (when `settings.desktop.checkUpdates`); "not configured" builds stay quiet. */
async function startupUpdateCheck(): Promise<void> {
  if (!settingsStore.get().desktop.checkUpdates) return;
  try {
    const u = await checkUpdate();
    if (u) showUpdate(u);
  } catch (e) {
    log("update check failed")(e);
  }
}

async function hiddenToTray(): Promise<void> {
  if (settingsStore.get().dismissedTips.includes(TRAY_TIP)) return;
  updateSettings((s) => (s.dismissedTips.includes(TRAY_TIP) ? s : { ...s, dismissedTips: [...s.dismissedTips, TRAY_TIP] }));
  await desktopNotify(
    "RouterChat is still running",
    "It keeps working in the system tray. To quit, right-click the tray icon and choose Quit.",
  ).catch(log("tray notice failed"));
}

type TrayActionName = "new-chat" | "quick-ask" | "show" | "remote-toggle" | "quit-requested";

export function handleTrayAction(action: TrayActionName | string): void {
  switch (action) {
    case "new-chat":
      void runCommand("app.newChat");
      break;
    case "quick-ask":
      desktopToggleQuick(true).catch(log("quick ask failed"));
      break;
    case "remote-toggle":
      void runCommand("remote.toggle");
      break;
    case "quit-requested":
      void quitApp();
      break;
    // "show": Rust already showed and focused the main window
  }
}

/** Registers the §3.9 listeners; returns the cleanup. */
export function startLifecycle(): () => void {
  const unlisteners = [
    listen<Record<string, never>>("app:close-requested", () => void quitApp()),
    listen<{ action: string }>("tray:action", (p) => handleTrayAction(p?.action)),
    // Rust has already shown and focused the main window; deep links are a v1.x item
    listen<{ args: string[]; cwd: string }>("app:second-instance", () => {}),
    listen<UpdateInfo>("update:available", (u) => u?.version && showUpdate(u)),
    listen<Record<string, never>>("app:hidden-to-tray", () => void hiddenToTray()),
  ];
  const timer = setTimeout(() => void startupUpdateCheck(), STARTUP_UPDATE_DELAY_MS);
  return () => {
    clearTimeout(timer);
    for (const u of unlisteners) void u.then((off) => off()).catch(() => {});
  };
}
