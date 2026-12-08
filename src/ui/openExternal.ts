/** Open http(s)/mailto links in the system browser (Tauri opener plugin), never inside the app webview. */

export const SAFE_LINK_PROTOCOLS = ["http:", "https:", "mailto:"];

/** the URL if it is an absolute http/https/mailto URL, else null */
export function safeLinkUrl(href: string | null | undefined): string | null {
  if (!href) return null;
  try {
    const u = new URL(href);
    return SAFE_LINK_PROTOCOLS.includes(u.protocol) ? u.toString() : null;
  } catch {
    return null;
  }
}

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function openExternal(href: string): Promise<boolean> {
  const url = safeLinkUrl(href);
  if (!url) return false;
  try {
    if (isTauri()) {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
    return true;
  } catch (e) {
    console.error("[openExternal]", e);
    return false;
  }
}
