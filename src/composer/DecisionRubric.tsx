// Collapsible Decisions API rubric builder (lazy-loaded chunk).
import { useMemo, useState } from "react";
import type { DecisionQuestion, DecisionRubric as DecisionRubricData } from "../core/types";
import { copyText } from "../core/format";
import { setDecisionRubric } from "../state/actions";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { toast } from "../ui/registry/toast";
import { DECISION_PRESETS, cloneDecisionPreset, parseRubricJson } from "./logic/modality";

export interface DecisionRubricProps {
  convId: string;
  rubric: DecisionRubricData | undefined;
  isNativeDecisions: boolean;
  onCollapse: () => void;
}

function defaultQuestionForType(type: DecisionQuestion["type"]): DecisionQuestion {
  if (type === "noul") return { type: "noul", instructions: "Does this pass?" };
  if (type === "choice") {
    return {
      type: "choice",
      instructions: "Pick the best matching category.",
      criteria: { option_a: "Option A", option_b: "Option B" },
    };
  }
  return {
    type: "score",
    instructions: "Rate quality on a 0–3 scale.",
    criteria: ["0 — Poor", "1 — Fair", "2 — Good", "3 — Excellent"],
  };
}

function uniqueKey(existing: Record<string, DecisionQuestion>, base: string): string {
  if (!existing[base]) return base;
  let i = 2;
  while (existing[`${base}_${i}`]) i++;
  return `${base}_${i}`;
}

export default function DecisionRubric({ convId, rubric, isNativeDecisions, onCollapse }: DecisionRubricProps): JSX.Element {
  const effective: DecisionRubricData = useMemo(
    () => (rubric && Object.keys(rubric.questions).length ? rubric : cloneDecisionPreset("audio-mix")),
    [rubric],
  );
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);

  const commit = (next: DecisionRubricData) => {
    setDecisionRubric(convId, next);
  };

  const updateQuestions = (fn: (qs: Record<string, DecisionQuestion>) => Record<string, DecisionQuestion>) => {
    commit({
      presetId: undefined,
      name: effective.name === undefined ? undefined : "Custom rubric",
      questions: fn({ ...effective.questions }),
    });
  };

  const openJson = () => {
    setJsonText(JSON.stringify(effective.questions, null, 2));
    setJsonError(null);
    setJsonMode(true);
  };

  const applyJson = () => {
    const res = parseRubricJson(jsonText);
    if (!res.ok) {
      setJsonError(res.error);
      return;
    }
    setJsonError(null);
    commit({ name: "Custom rubric", questions: res.questions });
    setJsonMode(false);
  };

  const copyJson = () => {
    void copyText(JSON.stringify(effective.questions, null, 2))
      .then(() => toast.show({ text: "Rubric JSON copied", tone: "ok", durationMs: 1600 }))
      .catch(() => toast.show({ text: "Couldn't copy JSON", tone: "warn" }));
  };

  const entries = Object.entries(effective.questions);

  const renameKey = (oldKey: string, nextRaw: string) => {
    const clean = nextRaw.replace(/\s+/g, "_").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!clean || clean === oldKey || effective.questions[clean]) return;
    const rebuilt: Record<string, DecisionQuestion> = {};
    for (const [k, v] of Object.entries(effective.questions)) {
      rebuilt[k === oldKey ? clean : k] = v;
    }
    commit({ name: "Custom rubric", questions: rebuilt });
  };

  const changeType = (key: string, type: DecisionQuestion["type"]) => {
    updateQuestions((qs) => {
      const cur = qs[key];
      if (!cur || cur.type === type) return qs;
      const base = defaultQuestionForType(type);
      qs[key] = { ...base, instructions: cur.instructions || base.instructions } as DecisionQuestion;
      return qs;
    });
  };

  const removeQuestion = (key: string) => {
    updateQuestions((qs) => {
      delete qs[key];
      return qs;
    });
  };

  const addQuestion = (type: DecisionQuestion["type"]) => {
    updateQuestions((qs) => {
      const k = uniqueKey(qs, type === "noul" ? "check" : type === "choice" ? "category" : "rating");
      qs[k] = defaultQuestionForType(type);
      return qs;
    });
  };

  return (
    <div className="cp-panel" role="region" aria-label="Decisions rubric builder">
      <div className="cp-panel-head">
        <Icon name="list-check" size={14} className="cp-panel-icon" />
        <span className="cp-panel-title">Decisions Rubric</span>
        <span className="cp-panel-meta">
          {entries.length} {entries.length === 1 ? "question" : "questions"}
        </span>
        <span className="cp-grow" />
        <button type="button" className="cp-mini-chip" onClick={copyJson} title="Copy rubric JSON">
          <Icon name="copy" size={12} /> Copy JSON
        </button>
        <button
          type="button"
          className={`cp-mini-chip${jsonMode ? " is-active" : ""}`}
          onClick={() => (jsonMode ? setJsonMode(false) : openJson())}
        >
          <Icon name="code" size={12} /> {jsonMode ? "Editor" : "JSON"}
        </button>
        {!isNativeDecisions && (
          <button
            type="button"
            className="cp-mini-chip"
            onClick={() => {
              setDecisionRubric(convId, undefined);
              onCollapse();
            }}
            title="Disable Decisions rubric for this conversation"
          >
            Disable
          </button>
        )}
        <IconButton icon="x" size="xs" label="Collapse rubric builder" onClick={onCollapse} />
      </div>

      <div className="cp-preset-bar" role="group" aria-label="Rubric presets">
        {DECISION_PRESETS.map((preset) => {
          const active = rubric?.presetId === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              className={`cp-preset-btn${active ? " is-active" : ""}`}
              title={preset.description}
              onClick={() => {
                setJsonMode(false);
                commit(cloneDecisionPreset(preset.id));
              }}
            >
              {preset.name}
            </button>
          );
        })}
      </div>

      {jsonMode ? (
        <div className="cp-panel-json">
          <textarea
            className="cp-panel-textarea"
            rows={8}
            value={jsonText}
            onChange={(e) => {
              setJsonText(e.target.value);
              if (jsonError) setJsonError(null);
            }}
            spellCheck={false}
            aria-label="Rubric JSON"
          />
          {jsonError && <div className="cp-panel-error">{jsonError}</div>}
          <div className="cp-panel-foot">
            <Button size="sm" variant="primary" onClick={applyJson}>
              Apply JSON
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setJsonMode(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="cp-rubric-list">
          {entries.map(([key, q]) => (
            <div key={key} className="cp-rubric-card">
              <div className="cp-rubric-row">
                <input
                  className="cp-panel-input cp-rubric-key"
                  defaultValue={key}
                  aria-label="Question key"
                  placeholder="question_key"
                  onBlur={(e) => renameKey(key, e.target.value)}
                />
                <select
                  className="cp-panel-select"
                  value={q.type}
                  aria-label={`Type for ${key}`}
                  onChange={(e) => changeType(key, e.target.value as DecisionQuestion["type"])}
                >
                  <option value="score">Score</option>
                  <option value="noul">Yes / No (noul)</option>
                  <option value="choice">Choice</option>
                </select>
                <IconButton
                  icon="trash"
                  size="xs"
                  label={`Remove ${key}`}
                  disabled={entries.length <= 1}
                  onClick={() => removeQuestion(key)}
                />
              </div>

              <input
                className="cp-panel-input"
                value={q.instructions}
                placeholder="Instructions for evaluating this question…"
                aria-label={`Instructions for ${key}`}
                onChange={(e) => {
                  const val = e.target.value;
                  updateQuestions((qs) => {
                    qs[key] = { ...q, instructions: val };
                    return qs;
                  });
                }}
              />

              {q.type === "score" && (
                <div className="cp-rubric-criteria">
                  {q.criteria.map((c, idx) => (
                    <div key={idx} className="cp-rubric-crit-row">
                      <span className="cp-rubric-idx">{idx}</span>
                      <input
                        className="cp-panel-input"
                        value={c}
                        aria-label={`Score ${idx} description for ${key}`}
                        onChange={(e) => {
                          const next = [...q.criteria];
                          next[idx] = e.target.value;
                          updateQuestions((qs) => {
                            qs[key] = { ...q, criteria: next };
                            return qs;
                          });
                        }}
                      />
                      <IconButton
                        icon="x"
                        size="xs"
                        label={`Remove score ${idx}`}
                        disabled={q.criteria.length <= 2}
                        onClick={() => {
                          const next = q.criteria.filter((_, j) => j !== idx);
                          updateQuestions((qs) => {
                            qs[key] = { ...q, criteria: next };
                            return qs;
                          });
                        }}
                      />
                    </div>
                  ))}
                  <button
                    type="button"
                    className="cp-mini-chip cp-rubric-add-sub"
                    onClick={() => {
                      const next = [...q.criteria, `${q.criteria.length} — Level ${q.criteria.length}`];
                      updateQuestions((qs) => {
                        qs[key] = { ...q, criteria: next };
                        return qs;
                      });
                    }}
                  >
                    <Icon name="plus" size={12} /> Add score level
                  </button>
                </div>
              )}

              {q.type === "choice" && (
                <div className="cp-rubric-criteria">
                  {Object.entries(q.criteria).map(([optKey, optDesc]) => (
                    <div key={optKey} className="cp-rubric-crit-row">
                      <input
                        className="cp-panel-input cp-rubric-opt-key"
                        defaultValue={optKey}
                        aria-label={`Choice option key for ${key}`}
                        onBlur={(e) => {
                          const clean = e.target.value.trim().replace(/\s+/g, "_");
                          if (!clean || clean === optKey || q.criteria[clean] !== undefined) return;
                          const next: Record<string, string> = {};
                          for (const [ck, cv] of Object.entries(q.criteria)) next[ck === optKey ? clean : ck] = cv;
                          updateQuestions((qs) => {
                            qs[key] = { ...q, criteria: next };
                            return qs;
                          });
                        }}
                      />
                      <input
                        className="cp-panel-input"
                        value={optDesc}
                        aria-label={`Description for option ${optKey}`}
                        onChange={(e) => {
                          const next = { ...q.criteria, [optKey]: e.target.value };
                          updateQuestions((qs) => {
                            qs[key] = { ...q, criteria: next };
                            return qs;
                          });
                        }}
                      />
                      <IconButton
                        icon="x"
                        size="xs"
                        label={`Remove option ${optKey}`}
                        disabled={Object.keys(q.criteria).length <= 2}
                        onClick={() => {
                          const next = { ...q.criteria };
                          delete next[optKey];
                          updateQuestions((qs) => {
                            qs[key] = { ...q, criteria: next };
                            return qs;
                          });
                        }}
                      />
                    </div>
                  ))}
                  <button
                    type="button"
                    className="cp-mini-chip cp-rubric-add-sub"
                    onClick={() => {
                      let n = Object.keys(q.criteria).length + 1;
                      while (q.criteria[`option_${n}`] !== undefined) n++;
                      const next = { ...q.criteria, [`option_${n}`]: `Option ${n}` };
                      updateQuestions((qs) => {
                        qs[key] = { ...q, criteria: next };
                        return qs;
                      });
                    }}
                  >
                    <Icon name="plus" size={12} /> Add choice
                  </button>
                </div>
              )}
            </div>
          ))}

          <div className="cp-panel-foot">
            <button type="button" className="cp-mini-chip" onClick={() => addQuestion("score")}>
              <Icon name="plus" size={12} /> Score
            </button>
            <button type="button" className="cp-mini-chip" onClick={() => addQuestion("noul")}>
              <Icon name="plus" size={12} /> Yes / No
            </button>
            <button type="button" className="cp-mini-chip" onClick={() => addQuestion("choice")}>
              <Icon name="plus" size={12} /> Choice
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
