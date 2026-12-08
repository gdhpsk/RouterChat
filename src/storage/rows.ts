// Small row helpers shared by state actions and the (lazily loaded) migration/import code.
import type { ChatMessage, Conversation } from "../core/types";

export const INTERRUPTED_TEXT = "Interrupted when RouterChat closed.";
export const UPGRADE_NOTICE = "Some attachments couldn't be upgraded";

export class MigrationError extends Error {
  constructor(
    message: string,
    public paused: boolean,
    public cause?: unknown,
  ) {
    super(message);
    this.name = "MigrationError";
  }
}

export function previewOf(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 140 ? t.slice(0, 139) + "…" : t;
}

/** messageCount, nextSeq, preview (from the visible path), totals (all rows) and last context size. */
export function deriveStats(rows: ChatMessage[], path: ChatMessage[]): Pick<Conversation, "messageCount" | "nextSeq" | "preview" | "totalCost" | "totalTokens" | "lastContextTokens"> {
  let totalCost = 0;
  let totalTokens = 0;
  let maxSeq = -1;
  for (const m of rows) {
    if (m.seq > maxSeq) maxSeq = m.seq;
    const s = m.stats;
    if (!s) continue;
    totalCost += s.cost ?? 0;
    totalTokens += (s.promptTokens ?? 0) + (s.completionTokens ?? 0);
  }
  let preview = "";
  for (let i = path.length - 1; i >= 0; i--) {
    const m = path[i];
    if ((m.role === "user" || m.role === "assistant") && !m.notice && m.content.trim()) {
      preview = previewOf(m.content);
      break;
    }
  }
  let lastContextTokens = 0;
  for (let i = path.length - 1; i >= 0; i--) {
    const s = path[i].stats;
    if (s?.promptTokens) {
      lastContextTokens = (s.promptTokens ?? 0) + (s.completionTokens ?? 0);
      break;
    }
  }
  return { messageCount: rows.length, nextSeq: maxSeq + 1, preview, totalCost, totalTokens, lastContextTokens };
}
