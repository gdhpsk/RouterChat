import { useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Icon, type IconName } from "./icons";

export interface SegmentedProps<T extends string> {
  options: { value: T; label: string; icon?: IconName; title?: string; badge?: ReactNode }[];
  value: T;
  onChange: (v: T) => void;
  size?: "sm" | "md";
  fullWidth?: boolean;
  ariaLabel: string;
}

/** radio group: arrows move and select (roving tabindex on the selected option) */
export function Segmented<T extends string>({ options, value, onChange, size = "md", fullWidth, ariaLabel }: SegmentedProps<T>): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(e.key) || !options.length) return;
    e.preventDefault();
    const i = Math.max(0, options.findIndex((o) => o.value === value));
    let next = i;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = options.length - 1;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i - 1 + options.length) % options.length;
    else next = (i + 1) % options.length;
    onChange(options[next].value);
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(`[data-i="${next}"]`)?.focus());
  };
  const hasSelected = options.some((o) => o.value === value);
  return (
    <div ref={ref} role="radiogroup" aria-label={ariaLabel} className={`ui-seg ui-seg--${size}${fullWidth ? " ui-seg--full" : ""}`} onKeyDown={onKeyDown}>
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            data-i={i}
            aria-checked={on}
            tabIndex={on || (!hasSelected && i === 0) ? 0 : -1}
            title={o.title}
            className={`ui-seg-item${on ? " is-on" : ""}`}
            onClick={() => onChange(o.value)}
          >
            {o.icon && <Icon name={o.icon} size={14} />}
            <span className="ui-seg-label">{o.label}</span>
            {o.badge !== undefined && o.badge !== null && o.badge !== false && <span className="ui-seg-badge">{o.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}
