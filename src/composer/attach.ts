// Attachments from files, paste/drop and "Add folder context…" (Chat mode). Ingest into blobs happens in engine.send.
import type { Attachment } from "../core/types";
import { fileToAttachment, folderName, uid } from "../core/format";
import { call } from "../core/tauri";
import { filePreview } from "../core/rust";
import type { PendingAttachment } from "./TokensRow";

export async function filesToPending(files: Iterable<File>, onError: (msg: string) => void): Promise<PendingAttachment[]> {
  const out: PendingAttachment[] = [];
  for (const f of files) {
    try {
      const att = await fileToAttachment(f);
      const p: PendingAttachment = { att };
      if (att.kind === "image" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") p.url = URL.createObjectURL(f);
      out.push(p);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  }
  return out;
}

export function revokePending(list: PendingAttachment[]): void {
  for (const p of list) if (p.url) URL.revokeObjectURL(p.url);
}

/** Relative path of `abs` inside `root` (case-insensitive, either slash), or null. */
export function relativeTo(root: string, abs: string): string | null {
  const norm = (s: string) => s.replace(/[\\/]+/g, "\\").replace(/\\$/, "");
  const r = norm(root);
  const a = norm(abs);
  if (a.toLowerCase() === r.toLowerCase()) return "";
  if (!a.toLowerCase().startsWith(r.toLowerCase() + "\\")) return null;
  return a.slice(r.length + 1).replace(/\\/g, "/");
}

/** The folder listing attachment ("routerchat (file list).txt"). */
export function folderListingAttachment(root: string, files: string[], limit: number): Attachment {
  const head = `Folder: ${root}\n${files.length.toLocaleString()} file${files.length === 1 ? "" : "s"}${files.length >= limit ? ` (first ${limit})` : ""}:\n`;
  const text = head + files.join("\n");
  return { id: uid(), kind: "text", name: `${folderName(root)} (file list).txt`, mime: "text/plain", text, size: text.length };
}

const LIST_LIMIT = 500;

/**
 * Chat-mode "Add folder context…": pick a folder, attach its file list, then optionally pick files from it whose
 * text (or extracted document text / image) is attached read-only.
 */
export async function pickFolderContext(onError: (msg: string) => void): Promise<PendingAttachment[]> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const dir = await open({ directory: true, multiple: false, title: "Add folder context" });
  if (!dir || Array.isArray(dir)) return [];
  const out: PendingAttachment[] = [];
  try {
    const files = await call<string[]>("list_files_json", { root: dir, query: "", limit: LIST_LIMIT });
    out.push({ att: folderListingAttachment(dir, files, LIST_LIMIT) });
  } catch (e) {
    onError(`Couldn't list ${folderName(dir)}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const picked = await open({ directory: false, multiple: true, defaultPath: dir, title: `Choose files from ${folderName(dir)} to include (optional)` });
  const paths = !picked ? [] : Array.isArray(picked) ? picked : [picked];
  for (const abs of paths) {
    const rel = relativeTo(dir, abs);
    const root = rel === null ? abs.replace(/[\\/][^\\/]*$/, "") : dir;
    const path = rel === null ? abs.slice(root.length + 1) : rel;
    try {
      const pv = await filePreview(root, path, { maxBytes: 512 * 1024 });
      const name = path.split(/[\\/]/).pop() || path;
      if (pv.kind === "image" && pv.dataUrl) {
        const mime = /^data:([^;,]+)/.exec(pv.dataUrl)?.[1] ?? "image/png";
        out.push({ att: { id: uid(), kind: "image", name, mime, dataUrl: pv.dataUrl, size: pv.size, path } });
      } else if ((pv.kind === "text" || pv.kind === "document") && pv.text !== null) {
        const text = pv.truncated ? `${pv.text}\n\n[truncated]` : pv.text;
        out.push({ att: { id: uid(), kind: "text", name, mime: "text/plain", text, size: text.length, path } });
      } else onError(`${name}: ${pv.kind === "too-large" ? "too large to attach" : "binary files can't be attached"}`);
    } catch (e) {
      onError(`${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}
