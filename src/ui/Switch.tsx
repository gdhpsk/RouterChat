import type { ReactNode } from "react";
import { useStableId } from "./hooks";

export interface SwitchProps {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  /** visible label; without it, pass ariaLabel or associate via SettingRow */
  label?: string;
  /** accessible label when no visible label should be rendered */
  ariaLabel?: string;
  size?: "sm" | "md";
  id?: string;
}

export function Switch({ checked, onChange, disabled, label, ariaLabel, size = "md", id }: SwitchProps): JSX.Element {
  const auto = useStableId("ui-sw");
  const labelId = `${id ?? auto}-label`;
  const btn = (
    <button
      type="button"
      id={id ?? auto}
      role="switch"
      aria-checked={checked}
      aria-labelledby={label ? labelId : undefined}
      aria-label={!label ? ariaLabel : undefined}
      disabled={disabled}
      className={`ui-switch ui-switch--${size}${checked ? " is-on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="ui-switch-thumb" />
    </button>
  );
  if (!label) return btn;
  return (
    <span className={`ui-switch-row${disabled ? " is-disabled" : ""}`}>
      {btn}
      <span id={labelId} className="ui-switch-label" onClick={() => !disabled && onChange(!checked)}>
        {label}
      </span>
    </span>
  );
}

export function Checkbox(p: { checked: boolean | "mixed"; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean }): JSX.Element {
  const id = useStableId("ui-cb");
  const on = p.checked === true;
  const mixed = p.checked === "mixed";
  return (
    <span className={`ui-checkbox-row${p.disabled ? " is-disabled" : ""}`}>
      <button
        type="button"
        role="checkbox"
        id={id}
        aria-checked={mixed ? "mixed" : on}
        aria-labelledby={p.label ? `${id}-label` : undefined}
        disabled={p.disabled}
        className={`ui-checkbox${on ? " is-on" : ""}${mixed ? " is-mixed" : ""}`}
        onClick={() => p.onChange(!on)}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          {mixed ? <path d="M6 12h12" /> : on ? <path d="M5 12.5l4.5 4.5L19 7.5" /> : null}
        </svg>
      </button>
      {p.label && (
        <span id={`${id}-label`} className="ui-checkbox-label" onClick={() => !p.disabled && p.onChange(!on)}>
          {p.label}
        </span>
      )}
    </span>
  );
}
