/**
 * P07 commands (SPEC §4.6.2): desktop.quickAsk (external: the binding is settings.desktop.quickAskHotkey,
 * registered by Rust), app.checkUpdates, app.installUpdate (hidden; the sidebar banner's action),
 * app.openDataFolder.
 */
import { checkUpdate, desktopToggleQuick, openDataDir } from "../core/rust";
import { errorText } from "../core/tauri";
import { registerCommands } from "../ui/registry/commands";
import { toast } from "../ui/registry/toastStore";
import { installUpdateNow, showUpdate } from "./lifecycle";

export function registerDesktopCommands(): () => void {
  return registerCommands([
    {
      id: "desktop.quickAsk",
      title: "Quick ask",
      section: "General",
      icon: "zap",
      keywords: ["hotkey", "global", "popup"],
      external: true,
      hidden: true,
      run: () => desktopToggleQuick(),
    },
    {
      id: "app.checkUpdates",
      title: "Check for updates",
      section: "General",
      icon: "download",
      keywords: ["update", "version", "upgrade"],
      run: async () => {
        try {
          const u = await checkUpdate();
          if (u) {
            showUpdate(u);
            toast.show({ text: `RouterChat ${u.version} is available`, tone: "ok" });
          } else {
            toast.show({ text: "RouterChat is up to date", tone: "ok" });
          }
        } catch (e) {
          toast.show({ text: errorText(e), tone: "warn" });
        }
      },
    },
    {
      id: "app.installUpdate",
      title: "Restart to update",
      section: "General",
      icon: "refresh",
      hidden: true,
      run: () => installUpdateNow(),
    },
    {
      id: "app.openDataFolder",
      title: "Open data folder",
      section: "General",
      icon: "folder-open",
      keywords: ["app data", "files", "explorer", "backup"],
      run: () => openDataDir(),
    },
  ]);
}
