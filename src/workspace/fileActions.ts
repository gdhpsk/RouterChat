// Row actions shared by the Files and Changes panes: mention, open externally, reveal, copy path.
import { copyText } from "../core/format";
import { errorText, isTauri } from "../core/tauri";
import { runCommand } from "../ui/registry/commands";
import { toast } from "../ui/registry/toastStore";
import { joinPath, normRel } from "./paths";

/** Inserts "@path " (or "@folder/ ") into the composer. */
export function mentionPath(rel: string, isDir = false): void {
  const p = normRel(rel);
  void runCommand("composer.insert", `@${p}${isDir && p !== "." ? "/" : ""} `).then((ok) => {
    if (!ok) toast.show({ text: "Open a conversation to mention files", tone: "warn" });
  });
}

function desktopOnly(): boolean {
  if (isTauri()) return true;
  toast.show({ text: "This works in the RouterChat desktop app", tone: "warn" });
  return false;
}

/** Opens a file or folder with its default app (double-click in the tree). */
export async function openExternally(root: string, rel: string): Promise<void> {
  if (!desktopOnly()) return;
  try {
    const { openPath } = await import("@tauri-apps/plugin-opener");
    await openPath(joinPath(root, rel));
  } catch (e) {
    toast.show({ text: `Couldn't open: ${errorText(e)}`, tone: "danger" });
  }
}

/** Shows the item selected in File Explorer. */
export async function revealInExplorer(root: string, rel: string): Promise<void> {
  if (!desktopOnly()) return;
  try {
    const { revealItemInDir, openPath } = await import("@tauri-apps/plugin-opener");
    const abs = joinPath(root, rel);
    if (normRel(rel) === ".") await openPath(abs);
    else await revealItemInDir(abs);
  } catch (e) {
    toast.show({ text: `Couldn't reveal: ${errorText(e)}`, tone: "danger" });
  }
}

export async function copyPath(root: string, rel: string, relative = false): Promise<void> {
  const text = relative ? normRel(rel) : joinPath(root, rel);
  try {
    await copyText(text);
    toast.show({ text: relative ? "Copied relative path" : "Copied path", tone: "ok", durationMs: 2000 });
  } catch (e) {
    toast.show({ text: `Couldn't copy: ${errorText(e)}`, tone: "danger" });
  }
}
