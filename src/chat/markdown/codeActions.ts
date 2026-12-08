// Code block / artifact file actions (§1.3 C7): save as, open in browser, file names by language.
import { call, errorText, isTauri } from "../../core/tauri";
import { downloadBlob, safeFilename } from "../../core/format";
import { writeTemp } from "../../core/rust";
import { toast } from "../../ui";
import { baseOf, dirOf } from "../helpers";

const EXT: Record<string, string> = {
  typescript: "ts", ts: "ts", tsx: "tsx", javascript: "js", js: "js", jsx: "jsx", mjs: "mjs", cjs: "cjs", json: "json",
  python: "py", py: "py", rust: "rs", rs: "rs", go: "go", golang: "go", java: "java", kotlin: "kt", kt: "kt", swift: "swift",
  c: "c", h: "h", cpp: "cpp", "c++": "cpp", hpp: "hpp", csharp: "cs", cs: "cs", ruby: "rb", rb: "rb", php: "php",
  bash: "sh", sh: "sh", shell: "sh", zsh: "sh", powershell: "ps1", ps1: "ps1", pwsh: "ps1", bat: "bat", cmd: "cmd",
  html: "html", htm: "html", xml: "xml", svg: "svg", css: "css", scss: "scss", sql: "sql", yaml: "yaml", yml: "yml",
  toml: "toml", ini: "ini", markdown: "md", md: "md", mermaid: "mmd", dockerfile: "Dockerfile", lua: "lua", r: "r",
  dart: "dart", vue: "vue", svelte: "svelte", graphql: "graphql", diff: "diff", tex: "tex", latex: "tex",
};

const SHELL_LANGS = new Set(["bash", "sh", "shell", "zsh", "powershell", "ps1", "pwsh", "ps", "cmd", "bat", "batch", "console", "shellsession"]);

export function isShellLang(lang: string | undefined): boolean {
  return !!lang && SHELL_LANGS.has(lang.toLowerCase());
}

export function extFor(lang: string | undefined): string {
  return (lang && EXT[lang.toLowerCase()]) || "txt";
}

/** "src/App.tsx" → "App.tsx"; otherwise "snippet.<ext>". */
export function suggestedFileName(title: string | null | undefined, lang: string | undefined, fallbackBase = "snippet"): string {
  if (title && /\.[A-Za-z0-9]{1,8}$/.test(title)) return safeFilename(baseOf(title.replace(/\\/g, "/")));
  const base = title ? safeFilename(title).replace(/\s+/g, "-").toLowerCase() : fallbackBase;
  const ext = extFor(lang);
  return ext === "Dockerfile" ? "Dockerfile" : `${base}.${ext}`;
}

/** Save dialog → write_file into the chosen folder. Falls back to a browser download outside Tauri. */
export async function saveTextAs(content: string, suggested: string): Promise<string | null> {
  if (!isTauri()) {
    downloadBlob(suggested, new Blob([content], { type: "text/plain;charset=utf-8" }));
    return null;
  }
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({ defaultPath: suggested, title: "Save as" });
    if (!path) return null;
    await call("write_file", { root: dirOf(path), path: baseOf(path), content });
    toast.show({ text: `Saved ${baseOf(path)}`, tone: "ok" });
    return path;
  } catch (e) {
    toast.show({ text: `Couldn't save: ${errorText(e)}`, tone: "danger" });
    return null;
  }
}

/** Writes `content` to %TEMP%\RouterChat\<name> and opens it with the default app (browser for .html/.svg). */
export async function openInBrowser(name: string, content: string): Promise<void> {
  if (!isTauri()) {
    const url = URL.createObjectURL(new Blob([content], { type: name.endsWith(".svg") ? "image/svg+xml" : "text/html" }));
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return;
  }
  try {
    const path = await writeTemp(name, content);
    const { openPath } = await import("@tauri-apps/plugin-opener");
    await openPath(path);
  } catch (e) {
    toast.show({ text: `Couldn't open: ${errorText(e)}`, tone: "danger" });
  }
}

/** Writes code into the workspace (after the caller confirmed). */
export async function writeWorkspaceFile(root: string, path: string, content: string): Promise<boolean> {
  try {
    await call("write_file", { root, path, content });
    toast.show({ text: `Wrote ${path}`, tone: "ok" });
    return true;
  } catch (e) {
    toast.show({ text: `Couldn't write ${path}: ${errorText(e)}`, tone: "danger" });
    return false;
  }
}
