// Embeddings vector & cosine-similarity card + Rerank relevance-ranking card.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { EmbeddingItem, EmbeddingResult, RerankItem, RerankResult } from "../../core/types";
import { copyText, shortModelName } from "../../core/format";
import { Icon } from "../../ui";
import "./modalities.css";

/** Pure cosine similarity between two numeric vectors. Returns 0 for empty, mismatched, or zero-norm vectors. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    dot += x * y;
    magA += x * x;
    magB += y * y;
  }
  if (magA === 0 || magB === 0) return 0;
  const sim = dot / (Math.sqrt(magA) * Math.sqrt(magB));
  if (!Number.isFinite(sim)) return 0;
  return Math.max(-1, Math.min(1, sim));
}

function l2Norm(v: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < v.length; i++) {
    const x = v[i];
    if (Number.isFinite(x)) sum += x * x;
  }
  return Math.sqrt(sum);
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function scoreTone(ratio: number): "ok" | "warn" | "danger" {
  if (ratio >= 0.7) return "ok";
  if (ratio >= 0.4) return "warn";
  return "danger";
}

function useCopiedKey(durationMs = 1800): { copiedKey: string | null; copyWithKey: (key: string, text: string) => void } {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  const copyWithKey = (key: string, text: string) => {
    void copyText(text).then(
      () => {
        setCopiedKey(key);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopiedKey(null), durationMs);
      },
      () => {
        /* ignore clipboard rejection */
      },
    );
  };
  return { copiedKey, copyWithKey };
}

const SPARK_DIMS = 24;

function VectorSparkline({ vector }: { vector: readonly number[] }): JSX.Element | null {
  const slice = vector.slice(0, SPARK_DIMS);
  if (!slice.length) return null;
  let maxAbs = 0;
  for (const v of slice) {
    const a = Math.abs(v);
    if (Number.isFinite(a) && a > maxAbs) maxAbs = a;
  }
  const denom = maxAbs > 0 ? maxAbs : 1;
  return (
    <span className="ch-emb-spark" aria-label={`First ${slice.length} vector dimensions`} role="img">
      {slice.map((val, idx) => {
        const pct = Math.max(12, Math.round((Math.abs(val) / denom) * 100));
        return (
          <span
            key={idx}
            className={`ch-emb-bar${val < 0 ? " is-neg" : ""}`}
            style={{ height: `${pct}%` }}
            title={`d[${idx}] = ${Number.isFinite(val) ? val.toFixed(4) : "0"}`}
          />
        );
      })}
    </span>
  );
}

interface SimilarityPair {
  a: EmbeddingItem;
  b: EmbeddingItem;
  score: number;
}

function EmbeddingSimilarity({ items }: { items: EmbeddingItem[] }): JSX.Element | null {
  const { matrix, pairs } = useMemo(() => {
    const n = items.length;
    const mat: number[][] = [];
    const list: SimilarityPair[] = [];
    for (let i = 0; i < n; i++) {
      const row: number[] = [];
      for (let j = 0; j < n; j++) {
        if (i === j) {
          row.push(1);
        } else if (j < i) {
          row.push(mat[j][i]);
        } else {
          const sim = cosineSimilarity(items[i].vector, items[j].vector);
          row.push(sim);
          list.push({ a: items[i], b: items[j], score: sim });
        }
      }
      mat.push(row);
    }
    list.sort((x, y) => y.score - x.score);
    return { matrix: mat, pairs: list };
  }, [items]);

  if (items.length < 2) return null;
  const showMatrix = items.length >= 3 && items.length <= 6;
  const visiblePairs = pairs.slice(0, showMatrix ? 6 : 15);

  return (
    <div className="ch-emb-sim" data-similarity-section="true">
      <div className="ch-emb-sim-title">Cosine Similarity</div>

      {showMatrix && (
        <div className="ch-emb-matrix-wrap">
          <table className="ch-emb-matrix" aria-label="Pairwise cosine similarity matrix">
            <thead>
              <tr>
                <th aria-label="Vector index" />
                {items.map((it) => (
                  <th key={it.index} scope="col">
                    #{it.index + 1}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map((rowItem, i) => (
                <tr key={rowItem.index}>
                  <th scope="row">#{rowItem.index + 1}</th>
                  {items.map((colItem, j) => {
                    const sim = matrix[i][j];
                    const isDiag = i === j;
                    const strength = Math.round(clamp01(Math.max(0, sim)) * 38);
                    return (
                      <td
                        key={colItem.index}
                        className={isDiag ? "is-diag" : undefined}
                        style={isDiag ? undefined : { background: `color-mix(in srgb, var(--accent) ${strength}%, transparent)` }}
                        title={`#${rowItem.index + 1} ↔ #${colItem.index + 1}: ${(sim * 100).toFixed(1)}%`}
                      >
                        {isDiag ? "1.00" : sim.toFixed(2)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="ch-emb-pairs" role="list" aria-label="Ranked cosine similarity pairs">
        {visiblePairs.map((pair) => {
          const barPct = clamp01(Math.max(0, pair.score));
          const tone = scoreTone(barPct);
          return (
            <div key={`${pair.a.index}-${pair.b.index}`} className="ch-emb-pair" role="listitem">
              <span
                className="ch-emb-pair-label"
                title={`#${pair.a.index + 1}: ${pair.a.input}\n#${pair.b.index + 1}: ${pair.b.input}`}
              >
                #{pair.a.index + 1} ↔ #{pair.b.index + 1}
              </span>
              <span className="ch-emb-pair-track" aria-hidden="true">
                <span className={`ch-emb-pair-fill ch-emb-pair-fill--${tone}`} style={{ display: "block", width: `${(barPct * 100).toFixed(1)}%` }} />
              </span>
              <span className="ch-emb-pair-val">{(pair.score * 100).toFixed(1)}%</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface EmbeddingCardProps {
  embedding: EmbeddingResult;
}

export const EmbeddingCard = memo(function EmbeddingCard({ embedding }: EmbeddingCardProps) {
  const { copiedKey, copyWithKey } = useCopiedKey();
  const modelLabel = embedding.model ? shortModelName(embedding.model) : undefined;
  const dims = embedding.dimensions || embedding.items[0]?.vector.length || 0;
  const count = embedding.items.length;

  return (
    <section className="ch-mod-card ch-emb-card" data-modality="embedding" aria-label="Embeddings">
      <header className="ch-mod-head">
        <span className="ch-mod-icon" aria-hidden="true">
          <Icon name="database" size={14} />
        </span>
        <span className="ch-mod-title">Embeddings</span>
        <span className="ch-mod-pills">
          {modelLabel && (
            <span className="ch-mod-pill ch-mod-pill--mono" title={embedding.model}>
              {modelLabel}
            </span>
          )}
          {embedding.provider && <span className="ch-mod-pill">{embedding.provider}</span>}
          <span className="ch-mod-badge ch-mod-badge--accent">{dims}d</span>
          <span className="ch-mod-badge">
            {count} {count === 1 ? "vector" : "vectors"}
          </span>
        </span>
        <span className="ch-mod-head-actions">
          <button
            type="button"
            className={`ch-mod-btn${copiedKey === "json" ? " is-copied" : ""}`}
            onClick={() => copyWithKey("json", JSON.stringify(embedding, null, 2))}
            aria-label="Copy embeddings JSON"
          >
            <Icon name={copiedKey === "json" ? "check" : "copy"} size={12} />
            <span>{copiedKey === "json" ? "Copied" : "Copy JSON"}</span>
          </button>
        </span>
      </header>

      {count === 0 ? (
        <div className="ch-mod-empty">No embedding vectors returned.</div>
      ) : (
        <div className="ch-emb-list" role="list" aria-label="Embedding vectors">
          {embedding.items.map((item) => {
            const norm = l2Norm(item.vector);
            const rowKey = `vec:${item.index}`;
            const isCopied = copiedKey === rowKey;
            return (
              <div key={item.index} className="ch-emb-row" role="listitem" data-embedding-index={item.index}>
                <span className="ch-emb-idx">#{item.index + 1}</span>
                <span className="ch-emb-input" title={item.input || undefined}>
                  {item.input || "(empty input)"}
                </span>
                <span className="ch-emb-norm" title={`L2 norm of ${item.vector.length}-dim vector`}>
                  ‖v‖ {norm.toFixed(3)}
                </span>
                <VectorSparkline vector={item.vector} />
                <button
                  type="button"
                  className={`ch-mod-btn${isCopied ? " is-copied" : ""}`}
                  onClick={() => copyWithKey(rowKey, JSON.stringify(item.vector))}
                  aria-label={`Copy vector #${item.index + 1}`}
                >
                  <Icon name={isCopied ? "check" : "copy"} size={12} />
                  <span>{isCopied ? "Copied" : "Copy vector"}</span>
                </button>
              </div>
            );
          })}
        </div>
      )}

      {count >= 2 && <EmbeddingSimilarity items={embedding.items} />}
    </section>
  );
});

const RERANK_CLAMP_CHARS = 220;

function RerankDocumentRow({
  item,
  rank,
  maxAbsScore,
  isNormalized,
}: {
  item: RerankItem;
  rank: number;
  maxAbsScore: number;
  isNormalized: boolean;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const longDoc = item.document.length > RERANK_CLAMP_CHARS || item.document.split("\n").length > 3;
  const barRatio = isNormalized ? clamp01(item.relevanceScore) : clamp01(maxAbsScore > 0 ? Math.max(0, item.relevanceScore) / maxAbsScore : 0);
  const scoreLabel = isNormalized ? `${(clamp01(item.relevanceScore) * 100).toFixed(1)}%` : item.relevanceScore.toFixed(3);
  const tone = scoreTone(barRatio);

  return (
    <article className="ch-rerank-item" data-rank={rank + 1} data-orig-index={item.index}>
      <div className="ch-rerank-item-head">
        <span className={`ch-rerank-rank${rank === 0 ? " is-top" : ""}`}>#{rank + 1}</span>
        <span className="ch-mod-pill ch-mod-pill--mono">orig #{item.index + 1}</span>
        <span className="ch-rerank-bar-wrap" aria-hidden="true">
          <span className={`ch-rerank-bar-fill ch-rerank-bar-fill--${tone}`} style={{ display: "block", width: `${(barRatio * 100).toFixed(1)}%` }} />
        </span>
        <span className={`ch-mod-badge ch-mod-badge--${tone}`} data-relevance-score="true">
          {scoreLabel}
        </span>
      </div>
      <div className={`ch-rerank-doc${longDoc && !expanded ? " is-clamped" : ""}`}>{item.document || "(empty document)"}</div>
      {longDoc && (
        <button type="button" className="ch-mod-link" aria-expanded={expanded} onClick={() => setExpanded((e) => !e)}>
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </article>
  );
}

export interface RerankCardProps {
  rerank: RerankResult;
}

export const RerankCard = memo(function RerankCard({ rerank }: RerankCardProps) {
  const { copiedKey, copyWithKey } = useCopiedKey();
  const modelLabel = rerank.model ? shortModelName(rerank.model) : undefined;
  const count = rerank.results.length;

  const isNormalized = rerank.results.every((r) => r.relevanceScore >= 0 && r.relevanceScore <= 1);
  const maxAbsScore = rerank.results.reduce((acc, r) => Math.max(acc, Math.abs(r.relevanceScore)), 0);

  return (
    <section className="ch-mod-card ch-rerank-card" data-modality="rerank" aria-label="Reranked Results">
      <header className="ch-mod-head">
        <span className="ch-mod-icon" aria-hidden="true">
          <Icon name="sort" size={14} />
        </span>
        <span className="ch-mod-title">Reranked Results</span>
        <span className="ch-mod-pills">
          {modelLabel && (
            <span className="ch-mod-pill ch-mod-pill--mono" title={rerank.model}>
              {modelLabel}
            </span>
          )}
          {rerank.provider && <span className="ch-mod-pill">{rerank.provider}</span>}
          <span className="ch-mod-badge">
            {count} {count === 1 ? "result" : "results"}
          </span>
        </span>
        <span className="ch-mod-head-actions">
          <button
            type="button"
            className={`ch-mod-btn${copiedKey === "json" ? " is-copied" : ""}`}
            onClick={() => copyWithKey("json", JSON.stringify(rerank, null, 2))}
            aria-label="Copy rerank JSON"
          >
            <Icon name={copiedKey === "json" ? "check" : "copy"} size={12} />
            <span>{copiedKey === "json" ? "Copied" : "Copy JSON"}</span>
          </button>
        </span>
      </header>

      {rerank.query && (
        <div className="ch-rerank-query">
          <span className="ch-rerank-query-label">Query</span>
          <span className="ch-rerank-query-text" title={rerank.query}>
            {rerank.query}
          </span>
        </div>
      )}

      {count === 0 ? (
        <div className="ch-mod-empty">No reranked documents returned.</div>
      ) : (
        <div className="ch-rerank-list">
          {rerank.results.map((item, rank) => (
            <RerankDocumentRow
              key={`${rank}:${item.index}`}
              item={item}
              rank={rank}
              maxAbsScore={maxAbsScore}
              isNormalized={isNormalized}
            />
          ))}
        </div>
      )}
    </section>
  );
});
