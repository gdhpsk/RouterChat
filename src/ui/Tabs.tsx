import { useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useResizeObserver, useStableId } from "./hooks";
import { Icon, type IconName } from "./icons";
import { Menu, type MenuItem } from "./Menu";
import { partitionTabs } from "./tabsOverflow";
import { Tooltip } from "./Tooltip";

export interface TabItem {
  id: string;
  label: string;
  icon?: IconName;
  badge?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps {
  items: TabItem[];
  value: string;
  onChange: (id: string) => void;
  variant?: "underline" | "pill";
  size?: "sm" | "md";
  /** show icons only below this container width */
  collapseAt?: number;
  /** move tabs that don't fit into a trailing "⋯ more" menu (selected tab always stays visible) */
  overflowMenu?: boolean;
  ariaLabel: string;
}

const MORE_WIDTH = 32;
const GAP = 2;

function sameArray(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function Tabs({ items, value, onChange, variant = "underline", size = "md", collapseAt, overflowMenu, ariaLabel }: TabsProps): JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const baseId = useStableId("ui-tabs");
  const [width, setWidth] = useState(0);
  const [widths, setWidths] = useState<number[]>([]);
  useResizeObserver(wrapRef, (r) => setWidth(Math.floor(r.width)));

  const iconsOnly = collapseAt !== undefined && width > 0 && width < collapseAt && items.every((t) => !!t.icon);

  // measure natural tab widths (in the current label mode) from a hidden copy
  useLayoutEffect(() => {
    const m = measureRef.current;
    if (!m) return;
    const next = Array.from(m.children).map((c) => Math.ceil((c as HTMLElement).getBoundingClientRect().width));
    setWidths((prev) => (sameArray(prev, next) ? prev : next));
  });

  const selectedIndex = items.findIndex((t) => t.id === value);
  const part =
    overflowMenu && width > 0 && widths.length === items.length
      ? partitionTabs(widths, width, selectedIndex, MORE_WIDTH, GAP)
      : { visible: items.map((_, i) => i), overflow: [] as number[] };
  const visible = part.visible.map((i) => items[i]);
  const overflow = part.overflow.map((i) => items[i]);

  const focusTab = (id: string) => {
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(id)}"]`)?.focus());
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const enabled = visible.filter((t) => !t.disabled);
    if (!enabled.length) return;
    const current = e.target instanceof HTMLElement ? e.target.dataset.tabId : undefined;
    const i = Math.max(0, enabled.findIndex((t) => t.id === current));
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (i + 1) % enabled.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + enabled.length) % enabled.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = enabled.length - 1;
    if (next === null) return;
    e.preventDefault();
    onChange(enabled[next].id);
    focusTab(enabled[next].id);
  };

  const renderTab = (t: TabItem, measure: boolean) => {
    const on = t.id === value;
    const hasBadge = t.badge !== undefined && t.badge !== null && t.badge !== false && t.badge !== "";
    const body = (
      <button
        key={t.id}
        type="button"
        role={measure ? undefined : "tab"}
        id={measure ? undefined : `${baseId}-${t.id}`}
        data-tab-id={measure ? undefined : t.id}
        aria-selected={measure ? undefined : on}
        aria-label={iconsOnly ? t.label : undefined}
        tabIndex={measure ? -1 : on ? 0 : -1}
        disabled={t.disabled}
        className={`ui-tab${on ? " is-on" : ""}${iconsOnly ? " ui-tab--icon" : ""}${hasBadge ? " ui-tab--badged" : ""}`}
        onClick={measure ? undefined : () => onChange(t.id)}
      >
        {t.icon && <Icon name={t.icon} size={14} />}
        {!iconsOnly && <span className="ui-tab-label">{t.label}</span>}
        {hasBadge && <span className="ui-tab-badge">{t.badge}</span>}
      </button>
    );
    if (measure || !iconsOnly) return body;
    return (
      <Tooltip key={t.id} content={t.label} side="bottom">
        {body}
      </Tooltip>
    );
  };

  const moreItems: MenuItem[] = overflow.map((t) => ({
    id: t.id,
    type: "radio",
    group: "tabs",
    label: t.label,
    icon: t.icon,
    checked: t.id === value,
    disabled: t.disabled,
    badge: t.badge,
    onSelect: () => onChange(t.id),
  }));

  return (
    <div ref={wrapRef} className={`ui-tabs ui-tabs--${variant} ui-tabs--${size}`}>
      <div ref={listRef} role="tablist" aria-label={ariaLabel} className="ui-tabs-list" onKeyDown={onKeyDown}>
        {visible.map((t) => renderTab(t, false))}
      </div>
      {overflow.length > 0 && (
        <Menu
          items={moreItems}
          placement="bottom-end"
          trigger={
            <button type="button" className="ui-tab ui-tab--more" aria-label={`More tabs (${overflow.length})`}>
              <Icon name="more-horizontal" size={14} />
            </button>
          }
        />
      )}
      {overflowMenu && (
        <div ref={measureRef} className="ui-tabs-measure" aria-hidden="true">
          {items.map((t) => renderTab(t, true))}
        </div>
      )}
    </div>
  );
}
