import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import type { Size } from "./Button";
import { useDismiss, useStableId } from "./hooks";
import { Icon, type IconName } from "./icons";
import { rectOf, useFloating } from "./Popover";
import { Layer } from "./registry/layers";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
  icon?: IconName;
  disabled?: boolean;
  group?: string;
}

export interface SelectProps<T extends string = string> {
  value: T;
  options: SelectOption<T>[];
  onChange: (v: T) => void;
  size?: Size;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel: string;
  width?: number | "full";
}

export function Select<T extends string = string>({ value, options, onChange, size = "md", placeholder, disabled, ariaLabel, width }: SelectProps<T>): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useStableId("ui-select");
  const current = options.find((o) => o.value === value);
  const typeahead = useRef({ buf: "", at: 0 });

  const pickByTypeahead = (key: string) => {
    const now = Date.now();
    const t = typeahead.current;
    t.buf = now - t.at > 600 ? key.toLowerCase() : t.buf + key.toLowerCase();
    t.at = now;
    const hit = options.find((o) => !o.disabled && o.label.toLowerCase().startsWith(t.buf));
    if (hit && hit.value !== value) onChange(hit.value);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " " || (e.altKey && e.key === "ArrowDown")) {
      e.preventDefault();
      setOpen(true);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
      pickByTypeahead(e.key);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`ui-select ui-select--${size}${width === "full" ? " ui-select--full" : ""}${open ? " is-open" : ""}`}
        style={typeof width === "number" ? { width } : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onKeyDown}
      >
        {current?.icon && <Icon name={current.icon} size={14} />}
        <span className={`ui-select-value${current ? "" : " is-placeholder"}`}>{current ? current.label : (placeholder ?? "Select…")}</span>
        <Icon name="chevron-down" size={14} className="ui-select-caret" />
      </button>
      {open && (
        <Layer zIndex="dropdown" onEscape={() => setOpen(false)}>
          <SelectList
            id={listId}
            value={value}
            options={options}
            anchorRef={triggerRef}
            ariaLabel={ariaLabel}
            onPick={(v) => {
              setOpen(false);
              if (v !== value) onChange(v);
            }}
            onClose={() => setOpen(false)}
          />
        </Layer>
      )}
    </>
  );
}

function SelectList<T extends string>({
  id,
  value,
  options,
  anchorRef,
  ariaLabel,
  onPick,
  onClose,
}: {
  id: string;
  value: T;
  options: SelectOption<T>[];
  anchorRef: RefObject<HTMLButtonElement>;
  ariaLabel: string;
  onPick: (v: T) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const f = useFloating(ref, () => rectOf(anchorRef.current), "bottom-start");
  const enabled = useMemo(() => options.filter((o) => !o.disabled), [options]);
  const [active, setActive] = useState<T | null>(() => (options.some((o) => o.value === value && !o.disabled) ? value : (enabled[0]?.value ?? null)));
  const typeahead = useRef({ buf: "", at: 0 });
  useDismiss(ref, onClose, { ignoreRefs: [anchorRef as RefObject<HTMLElement>] });
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (active === null) return;
    ref.current?.querySelector(`[data-value="${CSS.escape(active)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const minWidth = anchorRef.current?.offsetWidth;

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const i = enabled.findIndex((o) => o.value === active);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(enabled[Math.min(enabled.length - 1, i + 1)]?.value ?? null);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(enabled[Math.max(0, i - 1)]?.value ?? null);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(enabled[0]?.value ?? null);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(enabled[enabled.length - 1]?.value ?? null);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (active !== null) onPick(active);
    } else if (e.key === "Tab") {
      e.preventDefault();
      onClose();
    } else if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const now = Date.now();
      const t = typeahead.current;
      t.buf = now - t.at > 600 ? e.key.toLowerCase() : t.buf + e.key.toLowerCase();
      t.at = now;
      const hit = enabled.find((o) => o.label.toLowerCase().startsWith(t.buf));
      if (hit) setActive(hit.value);
    }
  };

  let lastGroup: string | undefined;
  return (
    <div
      ref={ref}
      id={id}
      role="listbox"
      tabIndex={-1}
      aria-label={ariaLabel}
      aria-activedescendant={active !== null ? `${id}-${options.findIndex((o) => o.value === active)}` : undefined}
      className={`ui-listbox ui-float${f.placed ? " is-placed" : ""} ui-float--${f.placement.split("-")[0]}`}
      style={{ ...f.style, minWidth }}
      onKeyDown={onKeyDown}
    >
      {options.map((o, i) => {
        const heading = o.group && o.group !== lastGroup ? o.group : null;
        lastGroup = o.group;
        const selected = o.value === value;
        return (
          <div key={o.value} role="presentation">
            {heading && (
              <div className="ui-listbox-group" role="presentation">
                {heading}
              </div>
            )}
            <div
              id={`${id}-${i}`}
              data-value={o.value}
              role="option"
              aria-selected={selected}
              aria-disabled={o.disabled || undefined}
              className={`ui-option${o.value === active ? " is-active" : ""}${selected ? " is-selected" : ""}${o.disabled ? " is-disabled" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => !o.disabled && setActive(o.value)}
              onClick={() => !o.disabled && onPick(o.value)}
            >
              <span className="ui-option-check">{selected && <Icon name="check" size={14} />}</span>
              {o.icon && <Icon name={o.icon} size={14} />}
              <span className="ui-option-main">
                <span className="ui-option-label">{o.label}</span>
                {o.hint && <span className="ui-option-hint">{o.hint}</span>}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
