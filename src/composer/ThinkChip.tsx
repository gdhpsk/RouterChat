// Think chip (§2.6): only when the model has caps.reasoning. Auto (not sent) / Off / efforts / budget slider.
import { memo, useRef, useState } from "react";
import type { ParamState, ReasoningCaps } from "../core/types";
import { Icon } from "../ui/icons";
import { Popover } from "../ui/Popover";
import { Slider } from "../ui/Slider";
import { setThink } from "./actions";
import { readThink, sameThink, thinkChipLabel, thinkOptions, budgetPresets, type ThinkValue } from "./logic/think";

export const ThinkChip = memo(function ThinkChip({ convId, caps, params }: { convId: string; caps: ReasoningCaps; params: ParamState }): JSX.Element {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const value = readThink(params);
  const options = thinkOptions(caps);
  const set = (v: ThinkValue, close = true) => {
    setThink(convId, v);
    if (close) setOpen(false);
  };
  const label = thinkChipLabel(value, caps);
  const budget = caps.control === "budget" ? { min: caps.budget?.min ?? 1024, max: caps.budget?.max ?? 32_768 } : null;
  const budgetValue = value.kind === "budget" ? value.tokens : budgetPresets(caps.budget)[Math.min(1, budgetPresets(caps.budget).length - 1)];
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`cp-chip cp-think${value.kind !== "auto" ? " is-set" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Thinking (reasoning effort)"
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="brain" size={14} />
        <span className="cp-chip-label">Think · {label}</span>
        <Icon name="chevron-down" size={12} className="cp-chip-caret" />
      </button>
      <Popover open={open} onOpenChange={setOpen} anchorRef={btnRef} placement="top-start" width={260} label="Thinking" className="cp-think-pop">
        <div className="cp-think-list" role="radiogroup" aria-label="Thinking">
          {options.map((o) => {
            const checked = sameThink(o.value, value);
            return (
              <button key={`${o.value.kind}:${o.label}`} type="button" role="radio" aria-checked={checked} className={`cp-think-opt${checked ? " is-on" : ""}`} onClick={() => set(o.value)}>
                <span className="cp-think-check">{checked ? <Icon name="check" size={14} /> : null}</span>
                <span className="cp-think-label">{o.label}</span>
                {o.hint && <span className="cp-think-hint">{o.hint}</span>}
              </button>
            );
          })}
          {caps.control === "fixed" && <div className="cp-think-note">This model always thinks; it can't be adjusted.</div>}
        </div>
        {budget && (
          <div className="cp-think-budget">
            <div className="cp-think-budget-head">
              <span>Thinking budget</span>
              <span className="cp-think-budget-val">{value.kind === "budget" ? `${value.tokens.toLocaleString()} tokens` : "not set"}</span>
            </div>
            <Slider
              value={budgetValue}
              min={budget.min}
              max={budget.max}
              step={512}
              ariaLabel="Thinking budget in tokens"
              format={(v) => `${v.toLocaleString()}`}
              onChange={(v) => set({ kind: "budget", tokens: v }, false)}
            />
          </div>
        )}
      </Popover>
    </>
  );
});
