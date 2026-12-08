import { useEffect, useState } from "react";
import type { Size } from "./Button";

/** parse user input ("1,000", " 0.7 ", "8k") → number | null (empty) | NaN (invalid) */
export function parseNumberInput(s: string): number | null {
  const t = s.trim().replace(/[,_\s]/g, "");
  if (!t) return null;
  const m = /^(-?\d*\.?\d+(?:e[+-]?\d+)?)([km])?$/i.exec(t);
  if (!m) return NaN;
  let v = Number(m[1]);
  if (m[2]) v *= m[2].toLowerCase() === "k" ? 1_000 : 1_000_000;
  return v;
}

export function clampNumber(v: number, min?: number, max?: number): number {
  let x = v;
  if (min !== undefined && x < min) x = min;
  if (max !== undefined && x > max) x = max;
  return x;
}

function fmt(v: number | null): string {
  return v === null || !Number.isFinite(v) ? "" : String(v);
}

export function NumberField(p: { value: number | null; onChange: (v: number | null) => void; min?: number; max?: number; step?: number; placeholder?: string; size?: Size; ariaLabel: string }): JSX.Element {
  const [draft, setDraft] = useState(fmt(p.value));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(fmt(p.value));
  }, [p.value, focused]);
  const parsed = parseNumberInput(draft);
  const invalid = parsed !== null && Number.isNaN(parsed);
  const commit = () => {
    const v = parseNumberInput(draft);
    if (v === null) {
      if (p.value !== null) p.onChange(null);
      setDraft("");
      return;
    }
    if (Number.isNaN(v)) {
      setDraft(fmt(p.value));
      return;
    }
    const c = clampNumber(v, p.min, p.max);
    if (c !== p.value) p.onChange(c);
    setDraft(fmt(c));
  };
  const stepBy = (dir: 1 | -1, mult: number) => {
    const step = (p.step ?? 1) * mult;
    const base = parsed !== null && !Number.isNaN(parsed) ? parsed : (p.value ?? p.min ?? 0);
    // round to the step's precision to avoid 0.30000000000000004
    const decimals = (String(p.step ?? 1).split(".")[1] ?? "").length;
    const next = clampNumber(Number((base + dir * step).toFixed(decimals)), p.min, p.max);
    setDraft(fmt(next));
    p.onChange(next);
  };
  return (
    <span className={`ui-field ui-field--${p.size ?? "md"} ui-number${invalid ? " is-invalid" : ""}`}>
      <input
        className="ui-field-input"
        inputMode="decimal"
        role="spinbutton"
        aria-label={p.ariaLabel}
        aria-valuemin={p.min}
        aria-valuemax={p.max}
        aria-valuenow={p.value ?? undefined}
        aria-invalid={invalid || undefined}
        placeholder={p.placeholder}
        value={draft}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          commit();
        }}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            stepBy(e.key === "ArrowUp" ? 1 : -1, e.shiftKey ? 10 : 1);
          } else if (e.key === "Escape" && draft !== fmt(p.value)) {
            e.preventDefault();
            setDraft(fmt(p.value));
          }
        }}
      />
    </span>
  );
}
