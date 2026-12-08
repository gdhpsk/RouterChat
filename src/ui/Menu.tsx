import { Children, cloneElement, isValidElement, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactElement, type ReactNode, type Ref, type RefObject } from "react";
import { fuzzyScore } from "./fuzzy";
import { mergeRefs, useControllable, useDismiss, useStableId } from "./hooks";
import { Icon, type IconName } from "./icons";
import { Kbd } from "./Kbd";
import { rectOf, useFloating } from "./Popover";
import type { Placement, Rect } from "./position";
import { Layer } from "./registry/layers";

export interface MenuItem {
  id: string;
  type?: "item" | "toggle" | "radio" | "separator" | "header" | "submenu";
  label?: string;
  hint?: string;
  icon?: IconName;
  kbd?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  /** radio group name */
  group?: string;
  badge?: ReactNode;
  /** submenu */
  items?: MenuItem[];
  onSelect?: () => void;
  /** keep the menu open after selecting (toggles) */
  keepOpen?: boolean;
}

export interface MenuProps {
  items: MenuItem[];
  /** element that toggles the menu; receives aria-haspopup/expanded */
  trigger: ReactElement;
  placement?: Placement;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** typeahead filter input at the top */
  searchable?: boolean;
  width?: number;
}

type TriggerProps = {
  onClick?: (e: MouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLElement>) => void;
};

export function Menu({ items, trigger, placement = "bottom-start", open, onOpenChange, searchable, width }: MenuProps): JSX.Element {
  const [isOpen, setOpen] = useControllable(open, false, onOpenChange);
  const [initial, setInitial] = useState<"first" | "last">("first");
  const triggerRef = useRef<HTMLElement | null>(null);
  const menuId = useStableId("ui-menu");
  const child = Children.only(trigger);
  if (!isValidElement(child)) return <>{trigger}</>;
  const tp = child.props as TriggerProps;
  const childRef = (child as unknown as { ref?: Ref<HTMLElement> }).ref;
  const cloned = cloneElement(child as ReactElement<TriggerProps & Record<string, unknown>>, {
    ref: mergeRefs(childRef, triggerRef),
    "aria-haspopup": "menu",
    "aria-expanded": isOpen,
    "aria-controls": isOpen ? menuId : undefined,
    onClick: (e: MouseEvent<HTMLElement>) => {
      tp.onClick?.(e);
      if (e.defaultPrevented) return;
      setInitial("first");
      setOpen(!isOpen);
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
      tp.onKeyDown?.(e);
      if (e.defaultPrevented) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setInitial(e.key === "ArrowUp" ? "last" : "first");
        setOpen(true);
      }
    },
  });
  return (
    <>
      {cloned}
      {isOpen && (
        <MenuSurface
          id={menuId}
          items={items}
          getAnchor={() => rectOf(triggerRef.current)}
          ignoreRefs={[triggerRef as RefObject<HTMLElement>]}
          placement={placement}
          width={width}
          searchable={searchable}
          initial={initial}
          level={0}
          onClose={() => setOpen(false)}
          onCloseSelf={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** context menu on right-click (or Shift+F10 / the Menu key) of children */
export function ContextMenu(p: { items: MenuItem[] | (() => MenuItem[]); children: ReactElement }): JSX.Element {
  const [state, setState] = useState<{ at: Rect; items: MenuItem[] } | null>(null);
  const child = Children.only(p.children);
  if (!isValidElement(child)) return <>{p.children}</>;
  const cp = child.props as { onContextMenu?: (e: MouseEvent<HTMLElement>) => void; onKeyDown?: (e: ReactKeyboardEvent<HTMLElement>) => void };
  const resolve = () => (typeof p.items === "function" ? p.items() : p.items);
  const cloned = cloneElement(child as ReactElement<Record<string, unknown>>, {
    onContextMenu: (e: MouseEvent<HTMLElement>) => {
      cp.onContextMenu?.(e);
      if (e.defaultPrevented) return;
      e.preventDefault();
      const items = resolve();
      if (!items.length) return;
      setState({ at: { x: e.clientX, y: e.clientY, width: 0, height: 0 }, items });
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
      cp.onKeyDown?.(e);
      if (e.defaultPrevented) return;
      if ((e.key === "F10" && e.shiftKey) || e.key === "ContextMenu") {
        e.preventDefault();
        const items = resolve();
        const r = rectOf(e.currentTarget);
        if (!items.length || !r) return;
        setState({ at: { x: r.x + 8, y: r.y + r.height, width: 0, height: 0 }, items });
      }
    },
  });
  return (
    <>
      {cloned}
      {state && (
        <MenuSurface
          items={state.items}
          getAnchor={() => state.at}
          placement="bottom-start"
          initial="first"
          level={0}
          onClose={() => setState(null)}
          onCloseSelf={() => setState(null)}
        />
      )}
    </>
  );
}

function isNavigable(it: MenuItem): boolean {
  const t = it.type ?? "item";
  return t !== "separator" && t !== "header" && !it.disabled;
}

interface SurfaceProps {
  id?: string;
  items: MenuItem[];
  getAnchor: () => Rect | null;
  ignoreRefs?: RefObject<HTMLElement>[];
  placement: Placement;
  width?: number;
  searchable?: boolean;
  initial: "first" | "last";
  level: number;
  /** close the whole menu tree */
  onClose: () => void;
  /** close only this level (submenus) */
  onCloseSelf: () => void;
}

function MenuSurface(props: SurfaceProps): JSX.Element {
  return (
    <Layer zIndex="dropdown" onEscape={props.level === 0 ? props.onClose : props.onCloseSelf}>
      <MenuList {...props} />
    </Layer>
  );
}

function MenuList({ id, items, getAnchor, ignoreRefs, placement, width, searchable, initial, level, onClose, onCloseSelf }: SurfaceProps) {
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const autoId = useStableId("ui-menu");
  const menuId = id ?? autoId;
  const [query, setQuery] = useState("");
  const [openSub, setOpenSub] = useState<string | null>(null);
  const [subInitial, setSubInitial] = useState<"first" | "last">("first");
  const itemEls = useRef(new Map<string, HTMLElement>());
  const typeahead = useRef({ buf: "", at: 0 });
  const f = useFloating(ref, getAnchor, placement, width);

  // outside clicks close the whole tree (clicks in submenus are layers above → ignored)
  useDismiss(ref, onClose, { enabled: level === 0, escape: false, ignoreRefs });

  const shown = useMemo(() => {
    if (!searchable || !query.trim()) return items;
    const scored: { it: MenuItem; s: number; i: number }[] = [];
    items.forEach((it, i) => {
      const t = it.type ?? "item";
      if (t === "separator" || t === "header") return;
      const s = fuzzyScore(query, `${it.label ?? ""} ${it.hint ?? ""}`);
      if (s !== null) scored.push({ it, s, i });
    });
    return scored.sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.it);
  }, [items, query, searchable]);

  const nav = useMemo(() => shown.filter(isNavigable), [shown]);
  const [activeId, setActiveId] = useState<string | null>(() => {
    const n = items.filter(isNavigable);
    return (initial === "last" ? n[n.length - 1] : n[0])?.id ?? null;
  });

  // keep the active item valid when the list changes (search)
  useEffect(() => {
    if (!nav.some((it) => it.id === activeId)) setActiveId(nav[0]?.id ?? null);
  }, [nav, activeId]);

  useEffect(() => {
    if (searchable) inputRef.current?.focus({ preventScroll: true });
    else ref.current?.focus({ preventScroll: true });
  }, [searchable]);

  useEffect(() => {
    if (activeId) itemEls.current.get(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const move = (delta: 1 | -1 | "home" | "end") => {
    if (!nav.length) return;
    const i = nav.findIndex((it) => it.id === activeId);
    let next: number;
    if (delta === "home") next = 0;
    else if (delta === "end") next = nav.length - 1;
    else if (i < 0) next = delta === 1 ? 0 : nav.length - 1;
    else next = (i + delta + nav.length) % nav.length;
    setActiveId(nav[next].id);
    setOpenSub(null);
  };

  const activate = (it: MenuItem) => {
    if (it.disabled) return;
    const t = it.type ?? "item";
    if (t === "submenu") {
      setSubInitial("first");
      setOpenSub(it.id);
      return;
    }
    it.onSelect?.();
    if (!it.keepOpen) onClose();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // keys inside an open submenu are handled there (portals bubble through React)
    if (e.target instanceof Node && !ref.current?.contains(e.target)) return;
    const active = nav.find((it) => it.id === activeId);
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        move(1);
        return;
      case "ArrowUp":
        e.preventDefault();
        move(-1);
        return;
      case "Home":
        if (searchable && e.target === inputRef.current) return;
        e.preventDefault();
        move("home");
        return;
      case "End":
        if (searchable && e.target === inputRef.current) return;
        e.preventDefault();
        move("end");
        return;
      case "Enter":
        e.preventDefault();
        if (active) activate(active);
        return;
      case " ":
        if (searchable && e.target === inputRef.current) return;
        e.preventDefault();
        if (active) activate(active);
        return;
      case "ArrowRight":
        if (active && (active.type ?? "item") === "submenu") {
          e.preventDefault();
          setSubInitial("first");
          setOpenSub(active.id);
        }
        return;
      case "ArrowLeft":
        if (level > 0) {
          e.preventDefault();
          onCloseSelf();
        }
        return;
      case "Tab":
        e.preventDefault();
        onClose();
        return;
    }
    if (!searchable && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const now = Date.now();
      const t = typeahead.current;
      t.buf = now - t.at > 600 ? e.key.toLowerCase() : t.buf + e.key.toLowerCase();
      t.at = now;
      const start = Math.max(0, nav.findIndex((it) => it.id === activeId));
      const ordered = [...nav.slice(start + (t.buf.length === 1 ? 1 : 0)), ...nav.slice(0, start + (t.buf.length === 1 ? 1 : 0))];
      const hit = ordered.find((it) => (it.label ?? "").toLowerCase().startsWith(t.buf));
      if (hit) {
        e.preventDefault();
        setActiveId(hit.id);
      }
    }
  };

  let lastGroup: string | undefined;
  return (
    <div
      ref={ref}
      id={menuId}
      role="menu"
      tabIndex={-1}
      aria-activedescendant={activeId ? `${menuId}-${activeId}` : undefined}
      className={`ui-menu ui-float${f.placed ? " is-placed" : ""} ui-float--${f.placement.split("-")[0]}`}
      style={{ ...f.style, minWidth: width ? undefined : 200 }}
      onKeyDown={onKeyDown}
    >
      {searchable && (
        <div className="ui-menu-search">
          <Icon name="search" size={14} />
          <input
            ref={inputRef}
            value={query}
            placeholder="Search…"
            aria-label="Filter"
            aria-controls={menuId}
            aria-activedescendant={activeId ? `${menuId}-${activeId}` : undefined}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
      <div className="ui-menu-items">
        {shown.map((it) => {
          const t = it.type ?? "item";
          if (t === "separator") return <div key={it.id} className="ui-menu-sep" role="separator" />;
          if (t === "header")
            return (
              <div key={it.id} className="ui-menu-header" role="presentation">
                {it.label}
              </div>
            );
          const radioStart = t === "radio" && it.group !== lastGroup;
          lastGroup = t === "radio" ? it.group : undefined;
          const isActive = it.id === activeId;
          const role = t === "toggle" ? "menuitemcheckbox" : t === "radio" ? "menuitemradio" : "menuitem";
          return (
            <div
              key={it.id}
              ref={(el) => {
                if (el) itemEls.current.set(it.id, el);
                else itemEls.current.delete(it.id);
              }}
              id={`${menuId}-${it.id}`}
              role={role}
              aria-checked={t === "toggle" || t === "radio" ? !!it.checked : undefined}
              aria-disabled={it.disabled || undefined}
              aria-haspopup={t === "submenu" ? "menu" : undefined}
              aria-expanded={t === "submenu" ? openSub === it.id : undefined}
              data-group-start={radioStart || undefined}
              className={`ui-menu-item${isActive ? " is-active" : ""}${it.danger ? " is-danger" : ""}${it.disabled ? " is-disabled" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => {
                if (it.disabled) return;
                setActiveId(it.id);
                if (t === "submenu") {
                  setSubInitial("first");
                  setOpenSub(it.id);
                } else if (openSub) setOpenSub(null);
              }}
              onClick={() => activate(it)}
            >
              <span className="ui-menu-lead">
                {t === "radio" || (t === "item" && it.checked) ? (
                  it.checked ? <Icon name="check" size={14} /> : null
                ) : it.icon ? (
                  <Icon name={it.icon} size={14} />
                ) : null}
              </span>
              <span className="ui-menu-main">
                <span className="ui-menu-label">{it.label}</span>
                {it.hint && <span className="ui-menu-hint">{it.hint}</span>}
              </span>
              {it.badge !== undefined && it.badge !== null && <span className="ui-menu-badge">{it.badge}</span>}
              {it.kbd && <Kbd keys={it.kbd} />}
              {t === "toggle" && <span className={`ui-menu-switch${it.checked ? " is-on" : ""}`} aria-hidden="true" />}
              {t === "submenu" && <Icon name="chevron-right" size={14} className="ui-menu-chevron" />}
              {t === "submenu" && openSub === it.id && it.items && (
                <MenuSurface
                  items={it.items}
                  getAnchor={() => rectOf(itemEls.current.get(it.id))}
                  placement="right-start"
                  initial={subInitial}
                  level={level + 1}
                  onClose={onClose}
                  onCloseSelf={() => {
                    setOpenSub(null);
                    ref.current?.focus({ preventScroll: true });
                  }}
                />
              )}
            </div>
          );
        })}
        {!shown.length && <div className="ui-menu-empty">{query ? "No matches" : "Nothing here"}</div>}
      </div>
    </div>
  );
}
