// Formatting and small browser helpers (P01). Pure except copyText/downloadBlob/fileToAttachment.
import type { Attachment } from "./types";

/** crypto.randomUUID() (with a fallback for very old runtimes). */
export function uid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const trimZeros = (s: string) => (s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);

/** "$0.012", "~$0.01", "$12.40"; "" for undefined. */
export function fmtCost(n?: number, estimated?: boolean): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return "";
  const pre = estimated ? "~" : "";
  if (n === 0) return `${pre}$0`;
  const neg = n < 0 ? "-" : "";
  const a = Math.abs(n);
  let body: string;
  if (a < 0.000001) return `${pre}<$0.000001`;
  if (a >= 0.1) body = a.toFixed(2);
  else if (a >= 0.01) body = trimZeros(a.toFixed(3));
  else body = trimZeros(a.toPrecision(2));
  // toPrecision may produce exponent notation for tiny values; fall back to fixed
  if (body.includes("e")) body = trimZeros(a.toFixed(6));
  return `${pre}${neg}$${body}`;
}

/** "950", "1.2k", "3.4M"; "—" for null/undefined. */
export function fmtTokens(n?: number | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1_000_000) return trimZeros((n / 1_000_000).toFixed(1)) + "M";
  if (a >= 1000) return trimZeros((n / 1000).toFixed(1)) + "k";
  return String(Math.round(n));
}

/** "now", "5m", "3h", "2d", then a short date. */
export function relativeTime(ts: number): string {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
}

/** Last path segment ("C:\\code\\app\\" → "app"; "C:\\" → "C:"). */
export function folderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) return path;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

/** "openrouter:anthropic/claude-sonnet-4.5" → "claude-sonnet-4.5"; with a catalog name, strips the "Vendor: " prefix. */
export function shortModelName(refOrId: string, name?: string): string {
  if (name && name.trim()) {
    const i = name.indexOf(": ");
    return i > 0 && i < 30 ? name.slice(i + 2) : name;
  }
  let id = refOrId;
  const m = /^[a-z0-9-]{1,32}:/.exec(id);
  if (m) id = id.slice(m[0].length);
  const last = id.split("/").pop() ?? id;
  return last || refOrId;
}

/** USD per 1M tokens → "$3/M", "$0.15/M", "free", "—". */
export function perMillion(price?: number): string {
  if (price === undefined || price === null || !Number.isFinite(price)) return "—";
  if (price < 0) return "varies";
  if (price === 0) return "free";
  const body = price >= 100 ? price.toFixed(0) : price >= 1 ? trimZeros(price.toFixed(2)) : trimZeros(price.toFixed(3));
  return `$${body}/M`;
}

export function safeFilename(s: string): string {
  // eslint-disable-next-line no-control-regex
  const out = s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 80);
  return out.replace(/[. ]+$/, "") || "chat";
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    if (typeof document === "undefined") throw new Error("Clipboard unavailable");
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

export function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const TEXT_EXT =
  /\.(txt|md|markdown|json|jsonl|csv|tsv|xml|html?|css|scss|less|js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|bash|ps1|psm1|bat|cmd|yaml|yml|toml|ini|cfg|conf|sql|log|swift|lua|r|m|scala|dart|vue|svelte|tex|env|gitignore|dockerfile)$/i;

function readAs(file: File, how: "dataUrl" | "text"): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    if (how === "dataUrl") r.readAsDataURL(file);
    else r.readAsText(file);
  });
}

/** File → Attachment with a transient data: URL (the engine ingests it into the blob store on send). */
export async function fileToAttachment(file: File): Promise<Attachment> {
  const mime = file.type || "application/octet-stream";
  const base = { id: uid(), name: file.name || "pasted", mime, size: file.size };
  if (mime.startsWith("image/")) return { ...base, kind: "image", dataUrl: await readAs(file, "dataUrl") };
  if (mime === "application/pdf" || /\.pdf$/i.test(file.name)) return { ...base, kind: "pdf", mime: "application/pdf", dataUrl: await readAs(file, "dataUrl") };
  if (mime.startsWith("audio/")) return { ...base, kind: "audio", dataUrl: await readAs(file, "dataUrl") };
  if (mime.startsWith("text/") || TEXT_EXT.test(file.name) || mime === "application/json") return { ...base, kind: "text", text: await readAs(file, "text") };
  throw new Error(`Unsupported file type: ${file.name} (${mime}). Supported: images, PDF, audio, text/code files.`);
}

/** Local calendar day "YYYY-MM-DD". */
export function localDay(ts: number = Date.now()): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
