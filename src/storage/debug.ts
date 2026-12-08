// Debug records (§3.3): newest 200 full records / 25 MB, older ones downgraded to summaries (cap 20,000),
// plus a 20-entry in-memory ring for instant "View raw".
import { iterate, openDB, reqP, txDone, withTx } from "./db";

export interface DebugRecord {
  msgId: string;
  convId: string;
  createdAt: number;
  full: boolean;
  request: unknown;
  response?: unknown;
  /** approximate JSON size of request + response */
  size?: number;
}

export const FULL_CAP = 200;
export const FULL_BYTES = 25 * 1024 * 1024;
export const SUMMARY_CAP = 20_000;
const RING = 20;

const ring = new Map<string, { request: unknown; response?: unknown }>();

function approxSize(v: unknown): number {
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

const CONTENT_KEYS = new Set(["messages", "input", "contents", "system", "systemInstruction", "tools", "prompt", "instructions"]);

/** Request summary: url, provider, model, params (no messages/tools content), tool names, message count. */
export function summarizeRequest(request: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObj(request)) return { note: "no request recorded" };
  const body = parseMaybeJson(request.body ?? request);
  for (const k of ["url", "method", "provider", "providerId", "dialect"]) if (k in request && typeof request[k] !== "object") out[k] = request[k];
  if (isObj(body)) {
    const params: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) {
      if (CONTENT_KEYS.has(k)) continue;
      if (typeof v === "string" && v.length > 500) params[k] = `${v.slice(0, 120)}…[${v.length} chars]`;
      else params[k] = v;
    }
    out.params = params;
    if (typeof body.model === "string") out.model = body.model;
    const msgs = body.messages ?? body.input ?? body.contents;
    if (Array.isArray(msgs)) out.messageCount = msgs.length;
    if (Array.isArray(body.tools)) {
      out.toolNames = body.tools
        .map((t) => (isObj(t) ? ((isObj(t.function) ? t.function.name : undefined) ?? t.name ?? (Array.isArray(t.functionDeclarations) ? "functionDeclarations" : undefined)) : undefined))
        .filter((x): x is string => typeof x === "string");
    }
  }
  return out;
}

/** Response metadata without content (ids, model, usage, finish reasons, provider). */
export function summarizeResponse(response: unknown): unknown {
  if (!isObj(response)) return response === undefined ? undefined : typeof response === "string" ? `[${response.length} chars]` : response;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(response)) {
    if (k === "choices" && Array.isArray(v)) {
      out.choices = v.map((c) => (isObj(c) ? { index: c.index, finish_reason: c.finish_reason, native_finish_reason: c.native_finish_reason } : null));
    } else if (k === "content" || k === "output" || k === "candidates" || k === "message" || k === "messages") {
      out[k] = Array.isArray(v) ? `[${v.length} items omitted]` : "[omitted]";
    } else if (typeof v === "string" && v.length > 500) {
      out[k] = `[${v.length} chars]`;
    } else out[k] = v;
  }
  return out;
}

export function summaryRecord(r: Pick<DebugRecord, "msgId" | "convId" | "createdAt" | "request" | "response">): DebugRecord {
  const request = summarizeRequest(r.request);
  const response = summarizeResponse(r.response);
  return { msgId: r.msgId, convId: r.convId, createdAt: r.createdAt, full: false, request, response, size: approxSize(request) + approxSize(response) };
}

export function ringPut(msgId: string, request: unknown, response?: unknown): void {
  ring.delete(msgId);
  ring.set(msgId, { request, response });
  while (ring.size > RING) ring.delete(ring.keys().next().value as string);
}

export function ringClear(): void {
  ring.clear();
}

export async function writeDebug(rec: Omit<DebugRecord, "full" | "size">): Promise<void> {
  const full: DebugRecord = { ...rec, full: true, size: approxSize(rec.request) + approxSize(rec.response) };
  await withTx("debug", "readwrite", (tx) => {
    tx.objectStore("debug").put(full);
  });
}

export async function readDebug(msgId: string): Promise<{ full: boolean; request: unknown; response?: unknown } | null> {
  const r = ring.get(msgId);
  if (r) return { full: true, request: r.request, response: r.response };
  const rec = await withTx("debug", "readonly", (tx) => reqP(tx.objectStore("debug").get(msgId) as IDBRequest<DebugRecord | undefined>));
  return rec ? { full: rec.full, request: rec.request, response: rec.response } : null;
}

/** Downgrade full records beyond the newest 200 / 25 MB to summaries; delete the oldest summaries beyond 20,000. */
export async function pruneDebug(): Promise<{ downgraded: number; deleted: number }> {
  const db = await openDB();
  // pass 1: find full records to downgrade (newest first)
  const toDowngrade: DebugRecord[] = [];
  {
    const tx = db.transaction("debug", "readonly");
    const done = txDone(tx);
    let count = 0;
    let bytes = 0;
    await iterate(tx.objectStore("debug").index("createdAt"), null, "prev", (c) => {
      const v = c.value as DebugRecord;
      if (!v.full) return;
      count++;
      bytes += v.size ?? approxSize(v.request) + approxSize(v.response);
      if (count > FULL_CAP || bytes > FULL_BYTES) toDowngrade.push(v);
    });
    await done;
  }
  if (toDowngrade.length) {
    await withTx("debug", "readwrite", (tx) => {
      const os = tx.objectStore("debug");
      for (const v of toDowngrade) os.put(summaryRecord(v));
    });
  }
  // pass 2: cap the total number of records
  let deleted = 0;
  const total = await withTx("debug", "readonly", (tx) => reqP(tx.objectStore("debug").count()));
  if (total > SUMMARY_CAP) {
    let excess = total - SUMMARY_CAP;
    await withTx("debug", "readwrite", async (tx) => {
      await iterate(tx.objectStore("debug").index("createdAt"), null, "next", (c) => {
        if (excess <= 0) return false;
        const v = c.value as DebugRecord;
        if (!v.full) {
          c.delete();
          excess--;
          deleted++;
        }
      });
    });
  }
  return { downgraded: toDowngrade.length, deleted };
}

export async function clearDebugStore(): Promise<void> {
  ringClear();
  await withTx("debug", "readwrite", (tx) => {
    tx.objectStore("debug").clear();
  });
}
