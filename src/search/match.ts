// Pure text matching for search (shared by the worker and the main-thread fallback).

export interface Matcher {
  /** lowercased full query */
  phrase: string;
  /** lowercased words (≥ 1 char) */
  words: string[];
}

export function makeMatcher(query: string): Matcher | null {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (!phrase) return null;
  const words = [...new Set(phrase.split(" ").filter((w) => w.length > 0))];
  return { phrase, words };
}

/** Case-insensitive: the whole phrase as a substring, or all words present. Returns the first match position. */
export function findMatch(text: string, m: Matcher): { start: number; length: number } | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  const i = lower.indexOf(m.phrase);
  if (i >= 0) return { start: i, length: m.phrase.length };
  if (m.words.length < 2) return null;
  let first: { start: number; length: number } | null = null;
  for (const w of m.words) {
    const j = lower.indexOf(w);
    if (j < 0) return null;
    if (!first || j < first.start) first = { start: j, length: w.length };
  }
  return first;
}

/** A ~`width`-char window around the match, cut at word boundaries, with "…" markers; offsets are inside the snippet. */
export function makeSnippet(text: string, match: { start: number; length: number }, width = 160): { snippet: string; matchStart: number; matchLength: number } {
  const flat = text.replace(/\s+/g, " ");
  // map the match position from `text` into the whitespace-collapsed string
  const before = text.slice(0, match.start).replace(/\s+/g, " ");
  const matched = text.slice(match.start, match.start + match.length).replace(/\s+/g, " ");
  const start = before.length;
  const length = matched.length;
  if (flat.length <= width) return { snippet: flat, matchStart: start, matchLength: length };
  const ctx = Math.max(0, Math.floor((width - length) / 2));
  let a = Math.max(0, start - ctx);
  let b = Math.min(flat.length, start + length + ctx);
  if (a > 0) {
    const sp = flat.indexOf(" ", a);
    if (sp >= 0 && sp < start) a = sp + 1;
  }
  if (b < flat.length) {
    const sp = flat.lastIndexOf(" ", b);
    if (sp > start + length) b = sp;
  }
  const pre = a > 0 ? "…" : "";
  const post = b < flat.length ? "…" : "";
  return { snippet: pre + flat.slice(a, b) + post, matchStart: start - a + pre.length, matchLength: length };
}

/** Tokenizer for BM25 (lowercase alphanumeric runs, ≥ 2 chars, simple stop words removed). */
const STOP = new Set(["the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "was", "our", "out", "has", "have", "this", "that", "with", "from", "they", "what", "when", "how", "its", "into", "than", "then", "there", "these", "those", "of", "to", "in", "is", "it", "on", "or", "an", "as", "at", "be", "by", "if", "so", "we", "do", "no", "my", "me", "a", "i"]);

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}_]+/gu)) {
    const t = m[0];
    if (t.length < 2 || STOP.has(t)) continue;
    out.push(t);
  }
  return out;
}
