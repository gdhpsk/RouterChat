// Project knowledge files: read from disk (text, PDF, Word, PowerPoint, Excel through Rust) or pasted text,
// chunk, store with putKnowledgeChunks and record the KnowledgeFile on the project. No React here.
import type { KnowledgeFile, Project } from "../core/types";
import { uid } from "../core/format";
import { errorText, isTauri } from "../core/tauri";
import { filePreview, type FilePreview } from "../core/rust";
import { deleteKnowledgeFile, putKnowledgeChunks, upsertProject } from "../state/library";
import { libraryStore } from "../state/stores";
import { buildChunks } from "./chunk";

/** Text kept per knowledge file (characters). */
export const MAX_KNOWLEDGE_CHARS = 2_000_000;
/** PDFs: Rust extracts the first 30 pages unless a range is given; we ask for at most this many. */
const MAX_PDF_PAGES = 2000;

export const KNOWLEDGE_EXTENSIONS = [
  "txt", "md", "markdown", "mdx", "rst", "adoc", "org", "tex", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "xml", "html", "htm",
  "log", "ini", "cfg", "conf", "sql", "py", "js", "jsx", "ts", "tsx", "rs", "go", "java", "kt", "c", "h", "cpp", "hpp", "cs", "rb", "php",
  "swift", "sh", "ps1", "bat", "css", "scss", "vue", "svelte", "ipynb",
  "pdf", "docx", "docm", "dotx", "pptx", "pptm", "xlsx", "xlsm", "xlsb", "xls", "ods",
];

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  docm: "application/vnd.ms-word.document.macroEnabled.12",
  dotx: "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pptm: "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  xlsb: "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
  xls: "application/vnd.ms-excel",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
};

export function extOf(name: string): string {
  const m = /\.([^.\\/]+)$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

export function mimeFor(name: string): string {
  return MIME[extOf(name)] ?? "text/plain";
}

/** "C:\\docs\\spec.pdf" → { dir: "C:\\docs", name: "spec.pdf" } */
export function splitPath(path: string): { dir: string; name: string } {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  if (i < 0) return { dir: ".", name: path };
  const dir = path.slice(0, i) || path.slice(0, 1);
  return { dir: /^[A-Za-z]:$/.test(dir) ? `${dir}\\` : dir, name: path.slice(i + 1) };
}

export interface ExtractedText {
  text: string;
  size: number;
  truncated: boolean;
}

function fromPreview(p: FilePreview, name: string): ExtractedText {
  switch (p.kind) {
    case "text":
    case "document": {
      const text = p.text ?? "";
      if (!text.trim()) throw new Error(`${name} has no extractable text`);
      return { text, size: p.size, truncated: p.truncated };
    }
    case "image":
      throw new Error(`${name} is an image; knowledge files must contain text`);
    case "binary":
      throw new Error(`${name} isn't a text file`);
    case "too-large":
      throw new Error(`${name} is too large to read`);
    default:
      throw new Error(`${name} couldn't be read`);
  }
}

/** Reads a file's text through Rust (`file_preview`: text decoding plus PDF/Office extraction). */
export async function readKnowledgeText(path: string): Promise<ExtractedText> {
  const { dir, name } = splitPath(path);
  let p = await filePreview(dir, name, { maxBytes: MAX_KNOWLEDGE_CHARS });
  // PDFs: the first call extracts 30 pages; ask for all of them when there are more
  if (p.kind === "document" && extOf(name) === "pdf" && p.pages && p.pages > 30 && p.truncated) {
    p = await filePreview(dir, name, { maxBytes: MAX_KNOWLEDGE_CHARS, pages: `1-${Math.min(p.pages, MAX_PDF_PAGES)}` });
  }
  const out = fromPreview(p, name);
  if (out.text.length > MAX_KNOWLEDGE_CHARS) return { ...out, text: out.text.slice(0, MAX_KNOWLEDGE_CHARS), truncated: true };
  return out;
}

/** Opens the system file dialog (multiple files). Returns [] when cancelled or outside Tauri. */
export async function pickKnowledgeFiles(): Promise<string[]> {
  if (!isTauri()) return [];
  const { open } = await import("@tauri-apps/plugin-dialog");
  const r = await open({
    multiple: true,
    directory: false,
    title: "Add knowledge files",
    filters: [
      { name: "Documents and text", extensions: KNOWLEDGE_EXTENSIONS },
      { name: "All files", extensions: ["*"] },
    ],
  });
  if (!r) return [];
  return (Array.isArray(r) ? r : [r]).filter((x): x is string => typeof x === "string");
}

/** Chunks `text`, stores the chunks and returns the KnowledgeFile record (the project is not touched). */
export async function storeKnowledge(projectId: string, input: { name: string; text: string; path?: string; size?: number; mime?: string }): Promise<KnowledgeFile> {
  const fileId = uid();
  const chunks = buildChunks(projectId, fileId, input.text);
  if (!chunks.length) throw new Error(`${input.name} has no text`);
  await putKnowledgeChunks(projectId, fileId, chunks);
  const file: KnowledgeFile = {
    id: fileId,
    name: input.name,
    mime: input.mime ?? mimeFor(input.name),
    size: input.size ?? new Blob([input.text]).size,
    tokens: chunks.reduce((s, c) => s + c.tokens, 0),
    chunkCount: chunks.length,
    addedAt: Date.now(),
  };
  if (input.path) file.path = input.path;
  return file;
}

export interface AddResult {
  files: KnowledgeFile[];
  errors: string[];
  /** names of files whose text was cut to MAX_KNOWLEDGE_CHARS (or PDF page cap) */
  truncated: string[];
}

/** Reads and stores several files; failures are collected per file, never thrown. */
export async function addKnowledgeFromPaths(projectId: string, paths: string[], onProgress?: (done: number, total: number, name: string) => void): Promise<AddResult> {
  const res: AddResult = { files: [], errors: [], truncated: [] };
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const { name } = splitPath(path);
    onProgress?.(i, paths.length, name);
    try {
      const t = await readKnowledgeText(path);
      const f = await storeKnowledge(projectId, { name, text: t.text, path, size: t.size });
      res.files.push(f);
      if (t.truncated) res.truncated.push(name);
    } catch (e) {
      res.errors.push(`${name}: ${errorText(e)}`);
    }
  }
  onProgress?.(paths.length, paths.length, "");
  return res;
}

/** Appends files to a saved project (no-op for an unsaved draft: the caller keeps them in its draft). */
export function attachFilesToProject(projectId: string, files: KnowledgeFile[]): Project | undefined {
  const p = libraryStore.get().projects[projectId];
  if (!p || !files.length) return p;
  const next: Project = { ...p, knowledge: [...p.knowledge, ...files], updatedAt: Date.now() };
  upsertProject(next);
  return next;
}

/** Removes a file's chunks (and the file from a saved project). */
export function removeKnowledgeFile(projectId: string, fileId: string): Promise<void> {
  return deleteKnowledgeFile(projectId, fileId);
}

/** Drops chunks of files added to a project draft that was never saved. */
export async function discardDraftKnowledge(projectId: string, fileIds: string[]): Promise<void> {
  for (const id of fileIds) {
    try {
      await deleteKnowledgeFile(projectId, id);
    } catch (e) {
      console.error("RouterChat: couldn't discard knowledge chunks", e);
    }
  }
}

export function knowledgeTotals(files: KnowledgeFile[]): { tokens: number; chunks: number; size: number } {
  let tokens = 0;
  let chunks = 0;
  let size = 0;
  for (const f of files) {
    tokens += f.tokens;
    chunks += f.chunkCount;
    size += f.size;
  }
  return { tokens, chunks, size };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n.toLocaleString()} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} KB`;
  return `${(n / 1024 / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} MB`;
}
