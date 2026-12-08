/** Searchable single/multi select with custom values (port of legacy components/Combo.tsx). */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import type { Size } from "./Button";
import { useDismiss, useStableId } from "./hooks";
import { Icon } from "./icons";
import { rectOf, useFloating } from "./Popover";
import type { Placement } from "./position";
import { Layer } from "./registry/layers";

export interface ComboOption {
  value: string;
  label?: string;
  hint?: string;
  group?: string;
  badge?: string;
  /** shown but de-emphasised (e.g. not available for this model) — P02 extension carried over from v0.3 */
  dim?: boolean;
}

export interface ComboProps {
  value: string | string[];
  onChange: (v: string | string[]) => void;
  options: ComboOption[];
  multiple?: boolean;
  /** multi: numbered and reorderable */
  ordered?: boolean;
  allowCustom?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  size?: Size;
  ariaLabel: string;
  placement?: Placement;
}

/** whitespace-separated terms, every term must appear in value/label/hint/group (legacy semantics) */
export function filterComboOptions(options: ComboOption[], q: string): ComboOption[] {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return options;
  return options.filter((o) => {
    const hay = `${o.value} ${o.label ?? ""} ${o.hint ?? ""} ${o.group ?? ""}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

export function Combo({ value, onChange, options, multiple, ordered, allowCustom, placeholder, searchPlaceholder, size = "md", ariaLabel, placement = "bottom-start" }: ComboProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useStableId("ui-combo");
  const selected: string[] = multiple ? (Array.isArray(value) ? value : value ? [value] : []) : [];
  const single = !multiple ? (Array.isArray(value) ? (value[0] ?? "") : (value ?? "")) : "";
  const byValue = useMemo(() => new Map(options.map((o) => [o.value, o])), [options]);
  const labelOf = (v: string) => byValue.get(v)?.label ?? v;

  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= selected.length) return;
    const next = [...selected];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };

  return (
    <div ref={anchorRef} className={`ui-combo ui-combo--${size}${open ? " is-open" : ""}${multiple ? " ui-combo--multi" : ""}`}>
      {multiple ? (
        <div
          className="ui-combo-multi"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(true);
          }}
        >
          {selected.map((v, i) => (
            <span key={v} className={`ui-combo-chip${byValue.get(v)?.dim ? " is-dim" : ""}`} title={byValue.get(v)?.hint ?? v}>
              {ordered && selected.length > 1 && <span className="ui-combo-chip-n">{i + 1}</span>}
              <span className="ui-combo-chip-label">{labelOf(v)}</span>
              {ordered && selected.length > 1 && (
                <>
                  <button type="button" className="ui-combo-chip-btn" aria-label={`Move ${labelOf(v)} earlier`} disabled={i === 0} onClick={() => move(i, -1)}>
                    <Icon name="chevron-left" size={12} />
                  </button>
                  <button type="button" className="ui-combo-chip-btn" aria-label={`Move ${labelOf(v)} later`} disabled={i === selected.length - 1} onClick={() => move(i, 1)}>
                    <Icon name="chevron-right" size={12} />
                  </button>
                </>
              )}
              <button type="button" className="ui-combo-chip-btn" aria-label={`Remove ${labelOf(v)}`} onClick={() => onChange(selected.filter((x) => x !== v))}>
                <Icon name="x" size={12} />
              </button>
            </span>
          ))}
          <button
            ref={triggerRef}
            type="button"
            className="ui-combo-add"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            aria-label={`${ariaLabel}: add`}
            onClick={() => setOpen((o) => !o)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setOpen(true);
              }
            }}
          >
            <Icon name="plus" size={12} /> {selected.length ? "Add" : (placeholder ?? "Add")}
          </button>
        </div>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className="ui-combo-trigger"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-label={ariaLabel}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setOpen(true);
            }
          }}
        >
          <span className={`ui-combo-value${single ? "" : " is-placeholder"}`}>
            {single ? labelOf(single) : (placeholder ?? "Select…")}
            {single && byValue.get(single)?.hint && <span className="ui-combo-value-hint">{byValue.get(single)!.hint}</span>}
          </span>
          <Icon name="chevron-down" size={14} className="ui-combo-caret" />
        </button>
      )}
      {open && (
        <Layer zIndex="dropdown" onEscape={() => setOpen(false)}>
          <ComboPop
            id={listId}
            anchorRef={anchorRef}
            ignoreRef={anchorRef}
            options={options}
            multiple={!!multiple}
            selected={selected}
            single={single}
            allowCustom={!!allowCustom}
            searchPlaceholder={searchPlaceholder}
            ariaLabel={ariaLabel}
            placement={placement}
            onPick={(v) => {
              if (multiple) {
                onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v]);
              } else {
                onChange(v);
                setOpen(false);
              }
            }}
            onBackspaceEmpty={() => {
              if (multiple && selected.length) onChange(selected.slice(0, -1));
            }}
            onClose={() => setOpen(false)}
          />
        </Layer>
      )}
    </div>
  );
}

function ComboPop(p: {
  id: string;
  anchorRef: RefObject<HTMLElement>;
  ignoreRef: RefObject<HTMLElement>;
  options: ComboOption[];
  multiple: boolean;
  selected: string[];
  single: string;
  allowCustom: boolean;
  searchPlaceholder?: string;
  ariaLabel: string;
  placement: Placement;
  onPick: (v: string) => void;
  onBackspaceEmpty: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState("");
  const [cursor, setCursor] = useState(0);
  const showSearch = p.options.length > 8 || p.allowCustom;
  const f = useFloating(ref, () => rectOf(p.anchorRef.current), p.placement);
  useDismiss(ref, p.onClose, { ignoreRefs: [p.ignoreRef] });

  const filtered = useMemo(() => filterComboOptions(p.options, q), [p.options, q]);
  const custom = p.allowCustom && q.trim() && !p.options.some((o) => o.value === q.trim()) ? q.trim() : null;
  const flat = useMemo(() => [...(custom ? [custom] : []), ...filtered.map((o) => o.value)], [custom, filtered]);

  useEffect(() => {
    if (showSearch) inputRef.current?.focus({ preventScroll: true });
    else ref.current?.focus({ preventScroll: true });
  }, [showSearch]);
  useEffect(() => {
    // start on the selected value when opening without a query
    if (q) setCursor(0);
    else {
      const i = flat.indexOf(p.multiple ? (p.selected[0] ?? "") : p.single);
      setCursor(i >= 0 ? i : 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${cursor}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!flat.length) return;
      setCursor((c) => Math.max(0, Math.min(c + 1, flat.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!flat.length) return;
      setCursor((c) => Math.max(0, Math.min(c - 1, flat.length - 1)));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (flat[cursor] !== undefined) {
        p.onPick(flat[cursor]);
        if (p.multiple) setQ("");
      }
    } else if (e.key === "Backspace" && !q && p.multiple) {
      p.onBackspaceEmpty();
    } else if (e.key === "Tab") {
      p.onClose();
    }
  };

  let lastGroup: string | undefined;
  let idx = custom ? 1 : 0;
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className={`ui-combo-pop ui-float${f.placed ? " is-placed" : ""} ui-float--${f.placement.split("-")[0]}`}
      style={{ ...f.style, minWidth: Math.max(240, p.anchorRef.current?.offsetWidth ?? 0) }}
      onKeyDown={onKeyDown}
    >
      {showSearch && (
        <div className="ui-combo-search">
          <Icon name="search" size={14} />
          <input
            ref={inputRef}
            value={q}
            role="combobox"
            aria-expanded="true"
            aria-controls={p.id}
            aria-activedescendant={flat.length ? `${p.id}-${cursor}` : undefined}
            aria-label={p.ariaLabel}
            placeholder={p.searchPlaceholder ?? (p.allowCustom ? "Search or type a custom value…" : "Search…")}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
      )}
      <div ref={listRef} id={p.id} role="listbox" aria-label={p.ariaLabel} aria-multiselectable={p.multiple || undefined} className="ui-combo-list">
        {custom && (
          <div
            id={`${p.id}-0`}
            data-i={0}
            role="option"
            aria-selected={false}
            className={`ui-option ui-option--custom${cursor === 0 ? " is-active" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              p.onPick(custom);
              if (p.multiple) setQ("");
            }}
            onMouseEnter={() => setCursor(0)}
          >
            <span className="ui-option-check">
              <Icon name="plus" size={12} />
            </span>
            <span className="ui-option-main">
              <span className="ui-option-label">Use “{custom}”</span>
            </span>
          </div>
        )}
        {filtered.map((o) => {
          const i = idx++;
          const heading = o.group && o.group !== lastGroup ? o.group : null;
          lastGroup = o.group;
          const isSel = p.multiple ? p.selected.includes(o.value) : p.single === o.value;
          return (
            <div key={o.value} role="presentation">
              {heading && (
                <div className="ui-listbox-group" role="presentation">
                  {heading}
                </div>
              )}
              <div
                id={`${p.id}-${i}`}
                data-i={i}
                role="option"
                aria-selected={isSel}
                className={`ui-option${i === cursor ? " is-active" : ""}${isSel ? " is-selected" : ""}${o.dim ? " is-dim" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  p.onPick(o.value);
                  if (p.multiple) {
                    setQ("");
                    inputRef.current?.focus();
                  }
                }}
                onMouseEnter={() => setCursor(i)}
              >
                <span className="ui-option-check">{isSel && <Icon name="check" size={14} />}</span>
                <span className="ui-option-main">
                  <span className="ui-option-label">{o.label ?? o.value}</span>
                  {o.hint && <span className="ui-option-hint">{o.hint}</span>}
                </span>
                {o.badge && <span className="ui-badge ui-tone-neutral">{o.badge}</span>}
              </div>
            </div>
          );
        })}
        {!flat.length && <div className="ui-combo-empty">{p.allowCustom ? "Type to add a value" : "No matches"}</div>}
      </div>
    </div>
  );
}
