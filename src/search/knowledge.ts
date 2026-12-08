// Project knowledge retrieval (§3.3 Search, §3.4 system prompt): whole files when within budget, else BM25 chunks.
import type { KnowledgeChunk } from "../core/types";
import { tokenize } from "./match";

/** chars / 4, rounded up */
export function estimateTokens(text: string): number {
  return Math.ceil((text?.length ?? 0) / 4);
}

export interface Bm25Opts {
  k1?: number;
  b?: number;
}

/** BM25 scores for `docs` against `query` (same order as docs). Pure. */
export function bm25Scores(docs: string[], query: string, opts: Bm25Opts = {}): number[] {
  const k1 = opts.k1 ?? 1.2;
  const b = opts.b ?? 0.75;
  const qTerms = [...new Set(tokenize(query))];
  if (!qTerms.length || !docs.length) return docs.map(() => 0);
  const toks = docs.map((d) => tokenize(d));
  const N = docs.length;
  const avgdl = toks.reduce((s, t) => s + t.length, 0) / N || 1;
  const df = new Map<string, number>();
  const tfs = toks.map((t) => {
    const tf = new Map<string, number>();
    for (const w of t) tf.set(w, (tf.get(w) ?? 0) + 1);
    for (const w of tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
    return tf;
  });
  return tfs.map((tf, i) => {
    const dl = toks[i].length;
    let score = 0;
    for (const q of qTerms) {
      const f = tf.get(q);
      if (!f) continue;
      const n = df.get(q) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * dl) / avgdl)));
    }
    return score;
  });
}

const tokensOf = (c: KnowledgeChunk) => (c.tokens > 0 ? c.tokens : estimateTokens(c.text));

/**
 * Selects chunks for the prompt. When every chunk fits in `budgetTokens` the whole knowledge is returned in file/index
 * order (`whole: true`). Otherwise the best BM25 chunks for `query` are taken greedily within the budget, then
 * re-sorted into document order for readability.
 */
export function selectKnowledge(chunks: KnowledgeChunk[], query: string, budgetTokens: number): { chunks: KnowledgeChunk[]; whole: boolean } {
  const ordered = [...chunks].sort((a, b) => (a.fileId === b.fileId ? a.index - b.index : a.fileId < b.fileId ? -1 : 1));
  const total = ordered.reduce((s, c) => s + tokensOf(c), 0);
  if (total <= budgetTokens) return { chunks: ordered, whole: true };
  const scores = bm25Scores(
    ordered.map((c) => (c.heading ? `${c.heading}\n${c.text}` : c.text)),
    query,
  );
  const ranked = ordered.map((c, i) => ({ c, s: scores[i], i })).filter((x) => x.s > 0);
  ranked.sort((a, b) => b.s - a.s || a.i - b.i);
  const picked: { c: KnowledgeChunk; i: number }[] = [];
  let used = 0;
  for (const r of ranked) {
    const t = tokensOf(r.c);
    if (used + t > budgetTokens) continue;
    picked.push(r);
    used += t;
  }
  picked.sort((a, b) => a.i - b.i);
  return { chunks: picked.map((p) => p.c), whole: false };
}
