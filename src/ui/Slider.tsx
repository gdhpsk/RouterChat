import type { CSSProperties } from "react";

export function Slider(p: { value: number; onChange: (v: number) => void; min: number; max: number; step?: number; ariaLabel: string; format?: (v: number) => string; marks?: number[] }): JSX.Element {
  const span = p.max - p.min || 1;
  const pct = Math.min(100, Math.max(0, ((p.value - p.min) / span) * 100));
  const text = p.format ? p.format(p.value) : p.value.toLocaleString();
  return (
    <span className="ui-slider">
      <span className="ui-slider-track-wrap">
        <input
          type="range"
          className="ui-slider-input"
          min={p.min}
          max={p.max}
          step={p.step ?? "any"}
          value={p.value}
          aria-label={p.ariaLabel}
          aria-valuetext={text}
          style={{ ["--ui-slider-pct" as string]: `${pct}%` } as CSSProperties}
          onChange={(e) => p.onChange(Number(e.target.value))}
        />
        {p.marks && p.marks.length > 0 && (
          <span className="ui-slider-marks" aria-hidden="true">
            {p.marks
              .filter((m) => m >= p.min && m <= p.max)
              .map((m) => (
                <span key={m} className="ui-slider-mark" style={{ left: `${((m - p.min) / span) * 100}%` }} />
              ))}
          </span>
        )}
      </span>
      <output className="ui-slider-value" aria-hidden="true">
        {text}
      </output>
    </span>
  );
}
