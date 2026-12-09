// Interactive Decisions Scorecard for OpenRouter /api/alpha/decisions.
import { memo, useEffect, useRef, useState } from "react";
import type { DecisionAnswer, DecisionQuestion, DecisionResult } from "../../core/types";
import { copyText, shortModelName } from "../../core/format";
import { Icon } from "../../ui";
import "./modalities.css";

type Tone = "ok" | "warn" | "danger";

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function semanticTone(ratio: number): Tone {
  if (ratio >= 0.7) return "ok";
  if (ratio >= 0.4) return "warn";
  return "danger";
}

export function formatDecisionKey(key: string): string {
  const spaced = key
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
  if (!spaced) return key;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function fmtConfidence(confidence: number | undefined): string | null {
  if (confidence === undefined || !Number.isFinite(confidence)) return null;
  return `${Math.round(clamp01(confidence) * 100)}%`;
}

function fmtProbPct(p: number): string {
  return `${(clamp01(p) * 100).toFixed(1)}%`;
}

function useCopyFlag(durationMs = 1800): { copied: boolean; copy: (text: string) => void } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  const copy = (text: string) => {
    void copyText(text).then(
      () => {
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), durationMs);
      },
      () => {
        /* ignore clipboard rejection */
      },
    );
  };
  return { copied, copy };
}

function ScoreAnswerView({
  answer,
  question,
}: {
  answer: Extract<DecisionAnswer, { type: "score" }>;
  question?: DecisionQuestion;
}): JSX.Element {
  const criteria = question?.type === "score" ? question.criteria : undefined;
  const legendKeys = Object.keys(answer.legend ?? {})
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const probKeys = Object.keys(answer.probabilities ?? {})
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const allNumericKeys = [...legendKeys, ...probKeys];

  let minIdx = 0;
  let maxIdx: number;
  if (allNumericKeys.length > 0) {
    minIdx = Math.min(...allNumericKeys);
    maxIdx = Math.max(...allNumericKeys, answer.score);
  } else if (criteria && criteria.length > 0) {
    minIdx = answer.score >= criteria.length ? 1 : 0;
    maxIdx = minIdx === 1 ? Math.max(criteria.length, answer.score) : Math.max(criteria.length - 1, answer.score);
  } else {
    maxIdx = Math.max(5, answer.score);
  }

  const legendFor = (idx: number): string | undefined => {
    const fromLegend = answer.legend?.[String(idx)];
    if (fromLegend) return fromLegend;
    if (!criteria?.length) return undefined;
    if (minIdx === 1) return criteria[idx - 1];
    return criteria[idx];
  };

  const activeLabel = legendFor(answer.score);
  const ratio = maxIdx > 0 ? clamp01(answer.score / maxIdx) : 1;
  const tone = semanticTone(ratio);
  const conf = fmtConfidence(answer.confidence);

  const probEntries = answer.probabilities
    ? Object.entries(answer.probabilities)
        .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
        .sort(([a], [b]) => {
          const na = Number(a);
          const nb = Number(b);
          if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
          return a.localeCompare(b);
        })
    : [];

  return (
    <>
      <div className="ch-dec-item-badges">
        <span className={`ch-mod-badge ch-mod-badge--${tone}`} data-score-badge="true">
          {answer.score} / {maxIdx}
        </span>
        {activeLabel && <span className="ch-mod-badge ch-mod-badge--accent">{activeLabel}</span>}
        {conf && (
          <span className="ch-mod-pill" title="Model confidence">
            {conf} conf
          </span>
        )}
      </div>

      <div
        className="ch-dec-bar-track"
        role="progressbar"
        aria-valuenow={answer.score}
        aria-valuemin={minIdx}
        aria-valuemax={maxIdx}
        aria-label={`Score ${answer.score} of ${maxIdx}`}
      >
        <div className={`ch-dec-bar-fill ch-dec-bar-fill--${tone}`} style={{ width: `${(ratio * 100).toFixed(1)}%` }} />
      </div>

      {probEntries.length > 0 && (
        <details className="ch-dec-dist">
          <summary className="ch-dec-dist-summary">
            <Icon name="chevron-right" size={12} className="ch-mod-chev" />
            <span>Probability distribution ({probEntries.length} levels)</span>
          </summary>
          <div className="ch-dec-prob-list" role="list" aria-label="Score probability distribution">
            {probEntries.map(([k, p]) => {
              const num = Number(k);
              const selected = String(answer.score) === k || (Number.isFinite(num) && num === answer.score);
              const desc = Number.isFinite(num) ? legendFor(num) : answer.legend?.[k];
              const pct = fmtProbPct(p);
              return (
                <div
                  key={k}
                  role="listitem"
                  className={`ch-dec-prob-row${selected ? " is-selected" : ""}`}
                  data-selected={selected ? "true" : "false"}
                >
                  <span className="ch-dec-prob-label" title={desc ? `${k}: ${desc}` : k}>
                    <span className="ch-dec-prob-key">{k}</span>
                    {desc && <span className="ch-dec-prob-desc">{desc}</span>}
                  </span>
                  <span className="ch-dec-prob-track" aria-hidden="true">
                    <span className="ch-dec-prob-bar" style={{ display: "block", width: pct }} />
                  </span>
                  <span className="ch-dec-prob-pct">{pct}</span>
                </div>
              );
            })}
          </div>
        </details>
      )}
    </>
  );
}

function NoulAnswerView({ answer }: { answer: Extract<DecisionAnswer, { type: "noul" }> }): JSX.Element {
  const ratio = clamp01(answer.noul);
  const pct = Math.round(ratio * 100);
  const isYes = ratio >= 0.5;
  const tone = semanticTone(ratio);
  const conf = fmtConfidence(answer.confidence);

  return (
    <>
      <div className="ch-dec-item-badges">
        <span className={`ch-mod-badge ch-mod-badge--${tone}`} data-noul-verdict={isYes ? "yes" : "no"}>
          {isYes ? "Yes" : "No"} · {pct}%
        </span>
        {conf && (
          <span className="ch-mod-pill" title="Model confidence">
            {conf} conf
          </span>
        )}
      </div>

      <div
        className="ch-dec-bar-track"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`Probability ${pct}%`}
      >
        <div className={`ch-dec-bar-fill ch-dec-bar-fill--${tone}`} style={{ width: `${(ratio * 100).toFixed(1)}%` }} />
        <span className="ch-dec-bar-mid" aria-hidden="true" />
      </div>
      <div className="ch-dec-noul-scale" aria-hidden="true">
        <span>No (0%)</span>
        <span>50%</span>
        <span>Yes (100%)</span>
      </div>
    </>
  );
}

function ChoiceAnswerView({
  answer,
  question,
}: {
  answer: Extract<DecisionAnswer, { type: "choice" }>;
  question?: DecisionQuestion;
}): JSX.Element {
  const criteria = question?.type === "choice" ? question.criteria : undefined;
  const winningDesc = criteria?.[answer.choice];
  const conf = fmtConfidence(answer.confidence);

  const probEntries = answer.probabilities
    ? Object.entries(answer.probabilities)
        .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
        .sort(([, a], [, b]) => b - a)
    : [];

  return (
    <>
      <div className="ch-dec-item-badges">
        <span className="ch-mod-badge ch-mod-badge--accent" data-choice-winner={answer.choice}>
          {answer.choice}
        </span>
        {conf && (
          <span className="ch-mod-pill" title="Model confidence">
            {conf} conf
          </span>
        )}
      </div>
      {winningDesc && <div className="ch-dec-choice-desc">{winningDesc}</div>}

      {probEntries.length > 0 && (
        <div className="ch-dec-prob-list" role="list" aria-label="Choice probabilities">
          {probEntries.map(([optKey, prob]) => {
            const selected = optKey === answer.choice;
            const desc = criteria?.[optKey];
            const pct = fmtProbPct(prob);
            return (
              <div
                key={optKey}
                role="listitem"
                className={`ch-dec-prob-row${selected ? " is-selected" : ""}`}
                data-selected={selected ? "true" : "false"}
              >
                <span className="ch-dec-prob-label" title={desc ? `${optKey}: ${desc}` : optKey}>
                  <span className="ch-dec-prob-key">{optKey}</span>
                  {desc && <span className="ch-dec-prob-desc">{desc}</span>}
                </span>
                <span className="ch-dec-prob-track" aria-hidden="true">
                  <span className="ch-dec-prob-bar" style={{ display: "block", width: pct }} />
                </span>
                <span className="ch-dec-prob-pct">{pct}</span>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

export interface DecisionCardProps {
  decision: DecisionResult;
}

export const DecisionCard = memo(function DecisionCard({ decision }: DecisionCardProps) {
  const { copied, copy } = useCopyFlag();
  const entries = Object.entries(decision.answers ?? {});
  const modelLabel = decision.model ? shortModelName(decision.model) : undefined;

  return (
    <section className="ch-mod-card ch-dec-card" data-modality="decision" aria-label="Decision Evaluation">
      <header className="ch-mod-head">
        <span className="ch-mod-icon" aria-hidden="true">
          <Icon name="list-check" size={14} />
        </span>
        <span className="ch-mod-title">Decision Evaluation</span>
        <span className="ch-mod-pills">
          {modelLabel && (
            <span className="ch-mod-pill ch-mod-pill--mono" title={decision.model}>
              {modelLabel}
            </span>
          )}
          {decision.provider && <span className="ch-mod-pill">{decision.provider}</span>}
          <span className="ch-mod-badge">
            {entries.length} {entries.length === 1 ? "question" : "questions"}
          </span>
        </span>
        <span className="ch-mod-head-actions">
          <button
            type="button"
            className={`ch-mod-btn${copied ? " is-copied" : ""}`}
            onClick={() => copy(JSON.stringify(decision, null, 2))}
            aria-label="Copy decision JSON"
          >
            <Icon name={copied ? "check" : "copy"} size={12} />
            <span>{copied ? "Copied" : "Copy JSON"}</span>
          </button>
        </span>
      </header>

      {entries.length === 0 ? (
        <div className="ch-mod-empty">No decision answers returned.</div>
      ) : (
        <div className="ch-dec-list">
          {entries.map(([key, answer]) => {
            const question = decision.questions?.[key];
            return (
              <div key={key} className="ch-dec-item" data-decision-key={key} data-decision-type={answer.type}>
                <div className="ch-dec-item-head">
                  <div className="ch-dec-item-title-wrap">
                    <span className="ch-dec-item-title">{formatDecisionKey(key)}</span>
                    {question?.instructions && <span className="ch-dec-item-instr">{question.instructions}</span>}
                  </div>
                </div>
                {answer.type === "score" && <ScoreAnswerView answer={answer} question={question} />}
                {answer.type === "noul" && <NoulAnswerView answer={answer} />}
                {answer.type === "choice" && <ChoiceAnswerView answer={answer} question={question} />}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});

export default DecisionCard;
