// Content-addressed blob store (performance.md §2.3): data: URLs → SHA-256 → `blobs` → "rcblob:<hash>".
// Data URLs are decoded manually (base64 → bytes), never with fetch(dataUrl).
import type { BlobRef, ChatMessage, DiffLine, ToolMeta } from "../core/types";
import { capHunks, diffStats, lineDiff } from "../core/diff";
import { getOne, openDB, reqP, txDone, withTx } from "./db";

export interface BlobRecord {
  hash: string;
  mime: string;
  size: number;
  data: Blob;
  width?: number;
  height?: number;
  thumbHash?: string;
  gzip?: boolean;
  createdAt: number;
}

export const BLOB_PREFIX = "rcblob:";
export const THUMB_THRESHOLD = 300 * 1024;
export const THUMB_SIZE = 320;
const HASH_RE = /rcblob:([0-9a-f]{64})/g;

export const isBlobRef = (s: unknown): s is BlobRef => typeof s === "string" && s.startsWith(BLOB_PREFIX);
export const refOf = (hash: string): BlobRef => `${BLOB_PREFIX}${hash}`;
export const hashOf = (ref: BlobRef): string => ref.slice(BLOB_PREFIX.length);

/** Every blob hash mentioned anywhere in a JSON-serialisable value (rows, artifacts, knowledge). */
export function collectBlobHashes(value: unknown, into: Set<string> = new Set()): Set<string> {
  let s: string;
  try {
    s = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  } catch {
    return into;
  }
  if (!s.includes(BLOB_PREFIX)) return into;
  for (const m of s.matchAll(HASH_RE)) into.add(m[1]);
  return into;
}

function addBlobRefHash(ref: unknown, into: Set<string>): void {
  if (isBlobRef(ref)) {
    const h = hashOf(ref);
    if (h) into.add(h);
  }
}

/** Every blob hash referenced by a ChatMessage (attachments incl. video, images, audio, videos + posters, toolImages, toolMeta snapshots). */
export function collectMessageBlobHashes(msg: ChatMessage, into: Set<string> = new Set()): Set<string> {
  if (msg.attachments) {
    for (const a of msg.attachments) {
      addBlobRefHash(a.dataUrl, into);
      addBlobRefHash(a.thumbRef, into);
    }
  }
  if (msg.images) for (const img of msg.images) addBlobRefHash(img, into);
  if (msg.toolImages) for (const img of msg.toolImages) addBlobRefHash(img, into);
  if (msg.audio) for (const a of msg.audio) addBlobRefHash(a.ref, into);
  if (msg.videos) {
    for (const v of msg.videos) {
      addBlobRefHash(v.ref, into);
      addBlobRefHash(v.posterRef, into);
    }
  }
  if (msg.toolMeta) {
    addBlobRefHash(msg.toolMeta.previousRef, into);
    addBlobRefHash(msg.toolMeta.afterRef, into);
  }
  return collectBlobHashes(msg, into);
}

/* ───────────────────────── encoding helpers */

/** Parses a data: URL into bytes + mime. Throws on malformed input. */
export function decodeDataUrl(url: string): { mime: string; bytes: Uint8Array } {
  if (!url.startsWith("data:")) throw new Error("Not a data: URL");
  const comma = url.indexOf(",");
  if (comma < 0) throw new Error("Malformed data: URL (no comma)");
  const header = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  const parts = header.split(";");
  const mime = (parts[0] || "text/plain").trim().toLowerCase();
  const isB64 = parts.slice(1).some((p) => p.trim().toLowerCase() === "base64");
  if (isB64) {
    const clean = payload.replace(/[\s]/g, "");
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) throw new Error("Malformed base64 in data: URL");
    return { mime, bytes: base64ToBytes(clean.replace(/-/g, "+").replace(/_/g, "/")) };
  }
  let text: string;
  try {
    text = decodeURIComponent(payload);
  } catch {
    throw new Error("Malformed percent-encoding in data: URL");
  }
  return { mime, bytes: new TextEncoder().encode(text) };
}

export function base64ToBytes(b64: string): Uint8Array {
  const pad = b64.length % 4;
  const s = pad ? b64 + "=".repeat(4 - pad) : b64;
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CH)));
  return btoa(bin);
}

export async function sha256Hex(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const d = await crypto.subtle.digest("SHA-256", buf as unknown as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function blobBytes(b: Blob): Promise<Uint8Array> {
  return new Uint8Array(await b.arrayBuffer());
}

export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const CS = (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream;
  if (!CS) throw new Error("CompressionStream unavailable");
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new CS("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const DS = (globalThis as { DecompressionStream?: typeof DecompressionStream }).DecompressionStream;
  if (!DS) throw new Error("DecompressionStream unavailable");
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new DS("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** 320 px JPEG thumbnail via createImageBitmap + OffscreenCanvas; null when unavailable (tests) or undecodable. */
export async function makeThumbnail(data: Blob): Promise<{ blob: Blob; width: number; height: number; srcWidth: number; srcHeight: number } | null> {
  const g = globalThis as { createImageBitmap?: typeof createImageBitmap; OffscreenCanvas?: typeof OffscreenCanvas };
  if (typeof g.createImageBitmap !== "function" || typeof g.OffscreenCanvas !== "function") return null;
  try {
    const bmp = await g.createImageBitmap(data);
    const scale = Math.min(1, THUMB_SIZE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new g.OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const out = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
    const res = { blob: out, width: w, height: h, srcWidth: bmp.width, srcHeight: bmp.height };
    bmp.close?.();
    return res;
  } catch {
    return null;
  }
}

/* ───────────────────────── preparing records (no DB) */

export interface PrepareOpts {
  /** undefined = thumbnail for images over 300 KB; true = always for images; false = never */
  thumb?: boolean;
  /** store gzip-compressed (text snapshots) */
  gzip?: boolean;
}

export interface Prepared {
  ref: BlobRef;
  /** main record first, thumbnail record second (if any) */
  records: BlobRecord[];
  thumbRef?: BlobRef;
}

/** Hash, (optionally) gzip and thumbnail bytes into blob records without touching the DB. */
export async function prepareBlob(bytes: Uint8Array, mime: string, opts: PrepareOpts = {}, now = Date.now()): Promise<Prepared> {
  // dedupe on the original bytes; gzip only changes the stored representation
  const hash = await sha256Hex(bytes);
  let stored = bytes;
  let gzip = false;
  if (opts.gzip) {
    try {
      stored = await gzipBytes(bytes);
      gzip = true;
    } catch {
      stored = bytes;
    }
  }
  const data = new Blob([stored as unknown as BlobPart], { type: gzip ? "application/gzip" : mime });
  const rec: BlobRecord = { hash, mime, size: bytes.length, data, createdAt: now };
  if (gzip) rec.gzip = true;
  const records: BlobRecord[] = [rec];
  let thumbRef: BlobRef | undefined;
  const isImage = mime.startsWith("image/") && mime !== "image/svg+xml";
  const wantThumb = isImage && opts.thumb !== false && (opts.thumb === true || bytes.length > THUMB_THRESHOLD);
  if (wantThumb) {
    const t = await makeThumbnail(new Blob([bytes as unknown as BlobPart], { type: mime }));
    if (t) {
      const tb = await blobBytes(t.blob);
      const th = await sha256Hex(tb);
      rec.width = t.srcWidth;
      rec.height = t.srcHeight;
      rec.thumbHash = th;
      thumbRef = refOf(th);
      records.push({ hash: th, mime: "image/jpeg", size: tb.length, data: t.blob, width: t.width, height: t.height, createdAt: now });
    }
  }
  return { ref: refOf(hash), records, thumbRef };
}

/* ───────────────────────── memory-only (incognito) map + read caches */

const memoryOnly = new Map<string, BlobRecord>();

export function memoryOnlyHashes(): string[] {
  return [...memoryOnly.keys()];
}

/** Drop memory-only blobs that nothing references anymore (GC). */
export function pruneMemoryOnly(referenced: Set<string>): void {
  for (const h of memoryOnly.keys()) if (!referenced.has(h)) memoryOnly.delete(h);
}

/** Writes prepared records (skipping hashes that already exist). */
export async function putBlobRecords(records: BlobRecord[]): Promise<void> {
  if (!records.length) return;
  const db = await openDB();
  const tx = db.transaction("blobs", "readwrite");
  const done = txDone(tx);
  const os = tx.objectStore("blobs");
  for (const r of records) {
    const g = os.getKey(r.hash);
    g.onsuccess = () => {
      if (g.result === undefined) os.put(r);
    };
  }
  await done;
}

/** Ingest bytes. memoryOnly keeps them out of IndexedDB (incognito) unless the hash is already persisted. */
export async function ingestBytesFull(input: ArrayBuffer | Blob | Uint8Array, mime: string, opts: PrepareOpts & { memoryOnly?: boolean } = {}): Promise<Prepared> {
  const bytes = input instanceof Uint8Array ? input : input instanceof Blob ? await blobBytes(input) : new Uint8Array(input);
  const prepared = await prepareBlob(bytes, mime || "application/octet-stream", opts);
  if (opts.memoryOnly) {
    for (const r of prepared.records) if (!memoryOnly.has(r.hash)) memoryOnly.set(r.hash, r);
  } else {
    await putBlobRecords(prepared.records);
  }
  return prepared;
}

export async function ingestDataUrlFull(dataUrl: string, opts: PrepareOpts & { memoryOnly?: boolean } = {}): Promise<Prepared> {
  const { mime, bytes } = decodeDataUrl(dataUrl);
  return ingestBytesFull(bytes, mime, opts);
}

export async function getBlobRecord(ref: BlobRef): Promise<BlobRecord | null> {
  if (!isBlobRef(ref)) return null;
  const h = hashOf(ref);
  const mem = memoryOnly.get(h);
  if (mem) return mem;
  try {
    return (await getOne<BlobRecord>("blobs", h)) ?? null;
  } catch {
    return null;
  }
}

/** Raw bytes of a blob, un-gzipped. */
export async function readBlobBytes(ref: BlobRef): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const rec = await getBlobRecord(ref);
  if (!rec) return null;
  let bytes = await blobBytes(rec.data);
  if (rec.gzip) bytes = await gunzipBytes(bytes);
  return { bytes, mime: rec.mime };
}

/** Blob with the original mime (un-gzipped), for display and export. */
export async function getBlob(ref: BlobRef): Promise<Blob | null> {
  const rec = await getBlobRecord(ref);
  if (!rec) return null;
  if (!rec.gzip) return rec.data.type === rec.mime ? rec.data : new Blob([rec.data], { type: rec.mime });
  const r = await readBlobBytes(ref);
  return r ? new Blob([r.bytes as unknown as BlobPart], { type: r.mime }) : null;
}

export async function readBlobText(ref: BlobRef): Promise<string | null> {
  const r = await readBlobBytes(ref);
  return r ? new TextDecoder().decode(r.bytes) : null;
}

class Lru<V> {
  private m = new Map<string, V>();
  constructor(
    private cap: number,
    private onEvict?: (k: string, v: V) => void,
  ) {}
  get(k: string): V | undefined {
    const v = this.m.get(k);
    if (v !== undefined) {
      this.m.delete(k);
      this.m.set(k, v);
    }
    return v;
  }
  set(k: string, v: V): void {
    if (this.m.has(k)) this.m.delete(k);
    this.m.set(k, v);
    while (this.m.size > this.cap) {
      const first = this.m.keys().next().value as string;
      const fv = this.m.get(first) as V;
      this.m.delete(first);
      this.onEvict?.(first, fv);
    }
  }
  delete(k: string): void {
    const v = this.m.get(k);
    if (v !== undefined) {
      this.m.delete(k);
      this.onEvict?.(k, v);
    }
  }
  clear(): void {
    for (const [k, v] of this.m) this.onEvict?.(k, v);
    this.m.clear();
  }
}

const apiCache = new Lru<string>(12);

/** BlobRef → data: URL for request building (LRU 12); https/data/other strings pass through. */
export async function resolveBlobForApi(ref: string): Promise<string> {
  if (!isBlobRef(ref)) return ref;
  const hit = apiCache.get(ref);
  if (hit) return hit;
  const r = await readBlobBytes(ref);
  if (!r) throw new Error("Attachment data is missing (it may have been cleaned up).");
  const url = `data:${r.mime};base64,${bytesToBase64(r.bytes)}`;
  apiCache.set(ref, url);
  return url;
}

/* ───────────────────────── object URLs for display (LRU 200, revoked on eviction) */

const urlCache = new Lru<string>(200, (_k, url) => {
  try {
    URL.revokeObjectURL(url);
  } catch {
    /* ignore */
  }
});
const urlInflight = new Map<string, Promise<string | undefined>>();

export function peekObjectUrl(ref: string): string | undefined {
  return urlCache.get(ref);
}

/** Object URL for a BlobRef (cached). Non-blob strings are returned unchanged. */
export function blobObjectUrl(ref: string): Promise<string | undefined> {
  if (!isBlobRef(ref)) return Promise.resolve(ref);
  const hit = urlCache.get(ref);
  if (hit) return Promise.resolve(hit);
  const inflight = urlInflight.get(ref);
  if (inflight) return inflight;
  const p = getBlob(ref)
    .then((b) => {
      if (!b) return undefined;
      const url = URL.createObjectURL(b);
      urlCache.set(ref, url);
      return url;
    })
    .catch(() => undefined)
    .finally(() => urlInflight.delete(ref));
  urlInflight.set(ref, p);
  return p;
}

/* ───────────────────────── tool snapshots */

/**
 * Moves `toolMeta.previous/after` text snapshots into gzip blobs and precomputes ≤ 600 display hunks.
 * Returns a new meta (without previous/after). Leaves metas without snapshots unchanged.
 */
export async function snapshotToolMeta(
  meta: ToolMeta | undefined,
  ingestText: (text: string) => Promise<BlobRef>,
): Promise<ToolMeta | undefined> {
  if (!meta || typeof meta !== "object") return meta;
  const m = meta as ToolMeta & { previous?: unknown; after?: unknown };
  if (!("previous" in m) && !("after" in m)) return meta;
  const { previous, after, ...rest } = m;
  const out: ToolMeta = { ...rest };
  const prevText = typeof previous === "string" ? previous : null;
  if (previous !== undefined) out.previousRef = prevText === null ? null : await ingestText(prevText);
  if (typeof after === "string") {
    out.afterRef = await ingestText(after);
    if (!out.hunks) {
      const full: DiffLine[] = lineDiff(prevText ?? "", after);
      const st = diffStats(full);
      out.hunks = capHunks(full, 600);
      out.added = st.added;
      out.removed = st.removed;
    }
  }
  return out;
}

/* ───────────────────────── garbage collection */

/**
 * Mark-and-sweep: `referenced` = hashes still in use (from messages, artifacts, knowledge and memory).
 * Thumbnails of referenced blobs are kept. Unreferenced blobs older than `graceMs` are deleted.
 */
export async function sweepBlobs(referenced: Set<string>, graceMs = 3600_000, now = Date.now()): Promise<number> {
  const keep = new Set(referenced);
  // first pass: thumbnails of kept blobs
  const all = await withTx("blobs", "readonly", (tx) => reqP(tx.objectStore("blobs").getAll() as IDBRequest<BlobRecord[]>));
  for (const r of all) if (keep.has(r.hash) && r.thumbHash) keep.add(r.thumbHash);
  const doomed = all.filter((r) => !keep.has(r.hash) && now - (r.createdAt ?? 0) > graceMs).map((r) => r.hash);
  if (!doomed.length) return 0;
  await withTx("blobs", "readwrite", (tx) => {
    const os = tx.objectStore("blobs");
    for (const h of doomed) os.delete(h);
  });
  for (const h of doomed) {
    apiCache.delete(refOf(h));
    urlCache.delete(refOf(h));
  }
  return doomed.length;
}

/** Test helper: forget caches and memory-only blobs. */
export function __resetBlobCaches(): void {
  memoryOnly.clear();
  apiCache.clear();
  urlCache.clear();
  urlInflight.clear();
}
