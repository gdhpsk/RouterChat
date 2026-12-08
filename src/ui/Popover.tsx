import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { observeResize, useDismiss, useEvent } from "./hooks";
import { computePosition, type Placement, type Rect } from "./position";
import { focusableIn, Layer } from "./registry/layers";

export type { Placement } from "./position";

export function rectOf(el: Element | null | undefined): Rect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

export interface FloatingState {
  style: CSSProperties;
  placement: Placement;
  placed: boolean;
}

/**
 * Positions `floatRef` (position: fixed) against an anchor rect with flip + viewport clamping.
 * Re-positions on window resize, any ancestor scroll and size changes of the floating element.
 */
export function useFloating(floatRef: RefObject<HTMLElement>, getAnchor: () => Rect | null, placement: Placement, width?: number | "anchor", gap = 4): FloatingState {
  const [state, setState] = useState<{ top: number; left: number; maxHeight: number; placement: Placement; width?: number } | null>(null);
  const update = useEvent(() => {
    const el = floatRef.current;
    const a = getAnchor();
    if (!el || !a) return;
    const w = width === "anchor" ? Math.round(a.width) : typeof width === "number" ? width : undefined;
    const size = { width: w ?? el.offsetWidth, height: el.scrollHeight };
    const p = computePosition(a, size, { width: window.innerWidth, height: window.innerHeight }, placement, gap);
    setState((s) =>
      s && s.top === p.top && s.left === p.left && s.maxHeight === p.maxHeight && s.placement === p.placement && s.width === w
        ? s
        : { top: p.top, left: p.left, maxHeight: p.maxHeight, placement: p.placement, width: w },
    );
  });
  useLayoutEffect(() => {
    update();
  });
  useEffect(() => {
    const el = floatRef.current;
    const onResize = () => update();
    const onScroll = (e: Event) => {
      const cur = floatRef.current;
      if (cur && e.target instanceof Node && cur.contains(e.target)) return;
      update();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    const un = el && typeof ResizeObserver !== "undefined" ? observeResize(el, () => update()) : null;
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      un?.();
    };
  }, [floatRef, update]);
  const style: CSSProperties = state
    ? { top: state.top, left: state.left, maxHeight: state.maxHeight || undefined, width: state.width, visibility: "visible" }
    : { top: 0, left: 0, visibility: "hidden", width: typeof width === "number" ? width : undefined };
  return { style, placement: state?.placement ?? placement, placed: !!state };
}

export interface PopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef: RefObject<HTMLElement>;
  placement?: Placement;
  children: ReactNode;
  /** focus the first focusable on open (default true) */
  autoFocus?: boolean;
  width?: number | "anchor";
  className?: string;
  /** label for screen readers */
  label?: string;
}

export function Popover(p: PopoverProps): JSX.Element | null {
  if (!p.open) return null;
  return (
    <Layer zIndex="dropdown" onEscape={() => p.onOpenChange(false)}>
      <PopoverSurface {...p} />
    </Layer>
  );
}

function PopoverSurface({ onOpenChange, anchorRef, placement = "bottom-start", children, autoFocus = true, width, className, label }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const getAnchor = () => rectOf(anchorRef.current);
  const f = useFloating(ref, getAnchor, placement, width);
  useDismiss(ref, () => onOpenChange(false), { ignoreRefs: [anchorRef] });
  useEffect(() => {
    if (!autoFocus) return;
    const el = ref.current;
    if (!el) return;
    const first = focusableIn(el)[0];
    (first ?? el).focus({ preventScroll: true });
  }, [autoFocus]);
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      className={`ui-popover ui-float${f.placed ? " is-placed" : ""} ui-float--${f.placement.split("-")[0]}${className ? ` ${className}` : ""}`}
      style={f.style}
    >
      {children}
    </div>
  );
}
