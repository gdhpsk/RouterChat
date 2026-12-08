// Find in chat (Ctrl+F) over the loaded path (pure; §2.4 "Find in chat").
import type { ChatMessage } from "../../core/types";
import { parseArgs, toolTitle } from "../../core/toolinfo";

export type FindField = "reasoning" | "content" | "tool";

export interface FindHit {
  /** index of the message in the path */
  msgIndex: number;
  msgId: string;
  field: FindField;
  /** for field "tool": index of the tool call in the message */
  part: number;
  /** offset of the match inside the field text */
  start: number;
  length: number;
}

export interface FindOptions {
  /** reasoning is searched only for messages whose reasoning is expanded */
  reasoningOpen?: (msgId: string) => boolean;
  /** tool titles of a message (default: "Verb target" of each tool call) */
  toolTitles?: (m: ChatMessage) => string[];
  caseSensitive?: boolean;
  /** stop after this many hits (default 5000) */
  maxHits?: number;
}

export function defaultToolTitles(m: ChatMessage): string[] {
  if (!m.toolCalls?.length) return [];
  return m.toolCalls.map((c) => {
    const { verb, target } = toolTitle(c.function.name, parseArgs(c.function.arguments).args);
    return target ? `${verb} ${target}` : verb;
  });
}

/** All occurrences of `needle` in `hay` (non-overlapping), case-folded unless caseSensitive. */
export function findAll(hay: string, needle: string, caseSensitive = false): number[] {
  if (!needle || !hay) return [];
  const h = caseSensitive ? hay : hay.toLowerCase();
  const n = caseSensitive ? needle : needle.toLowerCase();
  // toLowerCase may change length for a few code points; fall back to exact search then
  const sameLen = h.length === hay.length;
  const src = sameLen ? h : hay;
  const pat = sameLen ? n : needle;
  const out: number[] = [];
  let i = src.indexOf(pat);
  while (i !== -1) {
    out.push(i);
    i = src.indexOf(pat, i + pat.length);
  }
  return out;
}

/** Hits in document order: per message reasoning (if expanded) → content → tool titles. */
export function findInPath(path: ChatMessage[], query: string, opts: FindOptions = {}): FindHit[] {
  const q = query.trim() ? query : "";
  if (!q) return [];
  const max = opts.maxHits ?? 5000;
  const titles = opts.toolTitles ?? defaultToolTitles;
  const hits: FindHit[] = [];
  const add = (msgIndex: number, msgId: string, field: FindField, part: number, text: string | undefined) => {
    if (!text) return;
    for (const start of findAll(text, q, opts.caseSensitive)) {
      if (hits.length >= max) return;
      hits.push({ msgIndex, msgId, field, part, start, length: q.length });
    }
  };
  for (let i = 0; i < path.length && hits.length < max; i++) {
    const m = path[i];
    if (m.role === "tool") continue; // tool output is not searched; its title lives on the call
    if (m.reasoning && opts.reasoningOpen?.(m.id)) add(i, m.id, "reasoning", 0, m.reasoning);
    add(i, m.id, "content", 0, m.content);
    if (m.role === "assistant" && m.toolCalls?.length) {
      const t = titles(m);
      for (let k = 0; k < t.length; k++) add(i, m.id, "tool", k, t[k]);
    }
  }
  return hits;
}

/** Next index for Enter / Shift+Enter (wraps). */
export function stepHit(current: number, count: number, dir: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0) return dir === 1 ? 0 : count - 1;
  return (current + dir + count) % count;
}
