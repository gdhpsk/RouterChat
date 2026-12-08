/**
 * Fuzzy matching for the palette, menus and pickers (P02).
 * Subsequence match (case-insensitive, whitespace in the query ignored) scored with
 * word-start and consecutive-character bonuses; gaps and late starts cost a little.
 */

export interface FuzzyMatch {
  score: number;
  /** indices into `text` of the matched characters (ascending) */
  positions: number[];
}

const WORD_START = 8;
const FIRST_CHAR = 4;
const CONSECUTIVE = 6;
const BASE = 1;
const GAP = 0.15;
const LEAD = 0.05;
const EXACT_PREFIX = 10;
const EXACT = 20;
/** above this text length the O(n·m) DP is replaced by a greedy scan */
const DP_LIMIT = 512;

function isAlnum(c: string): boolean {
  return /[\p{L}\p{N}]/u.test(c);
}

function isUpper(c: string): boolean {
  return c !== c.toLowerCase() && c === c.toUpperCase();
}

function wordStartBonus(text: string, i: number): number {
  if (i === 0) return WORD_START + FIRST_CHAR;
  const prev = text[i - 1];
  const cur = text[i];
  if (!isAlnum(prev)) return WORD_START;
  // camelCase / PascalCase boundary
  if (isUpper(cur) && !isUpper(prev)) return WORD_START - 1;
  // letter → digit boundary ("gpt4")
  if (/\p{N}/u.test(cur) && !/\p{N}/u.test(prev)) return WORD_START / 2;
  return 0;
}

function normalizeQuery(query: string): string {
  return query.replace(/\s+/g, "").toLowerCase();
}

function greedy(q: string, text: string, lower: string): FuzzyMatch | null {
  const positions: number[] = [];
  let score = 0;
  let from = 0;
  for (let i = 0; i < q.length; i++) {
    // prefer a word-start occurrence within a short window, else the first occurrence
    const first = lower.indexOf(q[i], from);
    if (first < 0) return null;
    let pick = first;
    if (wordStartBonus(text, first) === 0) {
      for (let j = first + 1; j < Math.min(lower.length, first + 24); j++) {
        if (lower[j] === q[i] && wordStartBonus(text, j) > 0) {
          pick = j;
          break;
        }
      }
    }
    const prev = positions.length ? positions[positions.length - 1] : -1;
    score += BASE + wordStartBonus(text, pick);
    if (prev >= 0 && pick === prev + 1) score += CONSECUTIVE;
    else if (prev >= 0) score -= GAP * (pick - prev - 1);
    else score -= LEAD * pick;
    positions.push(pick);
    from = pick + 1;
  }
  return { score, positions };
}

/** Full match with positions; null when `query` is not a subsequence of `text`. */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = normalizeQuery(query);
  if (!q) return { score: 0, positions: [] };
  const lower = text.toLowerCase();
  // lowercase can change length for a few exotic characters; fall back to greedy on the lowered text
  if (lower.length !== text.length || q.length > text.length) {
    if (q.length > lower.length) return null;
    return finish(greedy(q, text, lower), q, lower);
  }
  if (text.length > DP_LIMIT) return finish(greedy(q, text, lower), q, lower);

  const n = text.length;
  const m = q.length;
  const NEG = -Infinity;
  // score[i*n + j]: best score with q[0..i] matched and q[i] at text[j]; from[i*n+j]: previous position
  const score = new Float64Array(m * n).fill(NEG);
  const from = new Int32Array(m * n).fill(-1);

  for (let j = 0; j < n; j++) {
    if (lower[j] === q[0]) score[j] = BASE + wordStartBonus(text, j) - LEAD * j;
  }
  for (let i = 1; i < m; i++) {
    // running best of (score[i-1][k] + GAP*k) for k ≤ j-2, used for non-adjacent predecessors
    let best = NEG;
    let bestK = -1;
    const rowPrev = (i - 1) * n;
    const row = i * n;
    for (let j = 0; j < n; j++) {
      if (j >= 2) {
        const k = j - 2;
        const v = score[rowPrev + k] + GAP * k;
        if (v > best) {
          best = v;
          bestK = k;
        }
      }
      if (lower[j] !== q[i]) continue;
      const bonus = BASE + wordStartBonus(text, j);
      let s = NEG;
      let f = -1;
      if (bestK >= 0 && best > NEG) {
        s = best - GAP * (j - 1) + bonus;
        f = bestK;
      }
      if (j >= 1 && score[rowPrev + j - 1] > NEG) {
        const adj = score[rowPrev + j - 1] + bonus + CONSECUTIVE;
        if (adj >= s) {
          s = adj;
          f = j - 1;
        }
      }
      if (s > NEG) {
        score[row + j] = s;
        from[row + j] = f;
      }
    }
  }
  const last = (m - 1) * n;
  let bestJ = -1;
  let bestS = NEG;
  for (let j = 0; j < n; j++) {
    if (score[last + j] > bestS) {
      bestS = score[last + j];
      bestJ = j;
    }
  }
  if (bestJ < 0) return null;
  const positions = new Array<number>(m);
  let j = bestJ;
  for (let i = m - 1; i >= 0; i--) {
    positions[i] = j;
    j = from[i * n + j];
  }
  return finish({ score: bestS, positions }, q, lower);
}

function finish(m: FuzzyMatch | null, q: string, lower: string): FuzzyMatch | null {
  if (!m) return null;
  let score = m.score;
  const compact = lower.replace(/\s+/g, "");
  if (compact === q || lower === q) score += EXACT;
  else if (lower.startsWith(q) || compact.startsWith(q)) score += EXACT_PREFIX;
  // shorter texts win ties
  score -= lower.length * 0.01;
  return { score, positions: m.positions };
}

/** null = no match; higher = better. Empty query matches everything with score 0. */
export function fuzzyScore(query: string, text: string): number | null {
  const m = fuzzyMatch(query, text);
  return m ? m.score : null;
}

/** Filter and sort `items` by fuzzy score of `getText(item)` (stable for equal scores). */
export function fuzzyFilter<T>(items: readonly T[], query: string, getText: (item: T) => string): T[] {
  if (!normalizeQuery(query)) return items.slice();
  const scored: { item: T; score: number; i: number }[] = [];
  items.forEach((item, i) => {
    const s = fuzzyScore(query, getText(item));
    if (s !== null) scored.push({ item, score: s, i });
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.map((s) => s.item);
}
