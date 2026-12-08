// Message search scan over IndexedDB (runs in search.worker.ts, or on the main thread as a fallback).
import type { ChatMessage, Role, SearchHit } from "../core/types";
import { convRange, openDB } from "../storage/db";
import { findMatch, makeMatcher, makeSnippet } from "./match";

export interface ScanRequest {
  query: string;
  /** conversations to scan, in order (newest first by updatedAt) */
  convIds: string[];
  role?: Role;
  limit?: number;
}

/** Searchable text of a row: content, reasoning, and attachment names; notices and system rows are skipped. */
export function textOf(m: ChatMessage): string {
  const parts: string[] = [];
  if (m.content) parts.push(m.content);
  if (m.reasoning) parts.push(m.reasoning);
  if (m.attachments?.length) {
    const names = m.attachments.map((a) => a.name).filter(Boolean);
    if (names.length) parts.push(names.join(" "));
  }
  return parts.join("\n");
}

/**
 * Streams hits in batches of 20 via `onHits`. Stops when `cancelled()` returns true or `limit` is reached.
 * Messages are scanned newest first inside each conversation. Resolves with the number of hits sent.
 */
export async function scanMessages(req: ScanRequest, onHits: (hits: SearchHit[]) => void, cancelled: () => boolean): Promise<number> {
  const matcher = makeMatcher(req.query);
  if (!matcher) return 0;
  const limit = req.limit ?? 500;
  const db = await openDB();
  let sent = 0;
  let batch: SearchHit[] = [];
  const emit = () => {
    if (!batch.length) return;
    onHits(batch);
    sent += batch.length;
    batch = [];
  };
  for (const convId of req.convIds) {
    if (cancelled() || sent + batch.length >= limit) break;
    const rows = await new Promise<ChatMessage[]>((resolve, reject) => {
      const r = db.transaction("messages", "readonly").objectStore("messages").index("byConv").getAll(convRange(convId));
      r.onsuccess = () => resolve(r.result as ChatMessage[]);
      r.onerror = () => reject(r.error);
    });
    for (let i = rows.length - 1; i >= 0; i--) {
      const m = rows[i];
      if (m.notice || m.role === "system") continue;
      if (req.role && m.role !== req.role) continue;
      const text = textOf(m);
      const hit = findMatch(text, matcher);
      if (!hit) continue;
      const s = makeSnippet(text, hit);
      batch.push({ convId, msgId: m.id, role: m.role, snippet: s.snippet, matchStart: s.matchStart, matchLength: s.matchLength, createdAt: m.createdAt });
      if (batch.length >= 20) emit();
      if (sent + batch.length >= limit) break;
    }
    if (cancelled()) break;
  }
  if (!cancelled()) emit();
  return sent;
}
