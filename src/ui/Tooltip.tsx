import { Children, cloneElement, isValidElement, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type MouseEvent, type ReactElement, type ReactNode, type Ref } from "react";
import { mergeRefs, useStableId } from "./hooks";
import { Kbd } from "./Kbd";
import { computeTooltipPosition, type Side } from "./position";
import { Layer } from "./registry/layers";

export interface TooltipProps {
  content: ReactNode;
  children: ReactElement;
  side?: "top" | "bottom" | "left" | "right";
  /** ms before showing (default 500); keyboard focus shows after the same delay */
  delay?: number;
  kbd?: string;
}

type ChildProps = {
  onMouseEnter?: (e: MouseEvent<HTMLElement>) => void;
  onMouseLeave?: (e: MouseEvent<HTMLElement>) => void;
  onFocus?: (e: FocusEvent<HTMLElement>) => void;
  onBlur?: (e: FocusEvent<HTMLElement>) => void;
  onPointerDown?: (e: MouseEvent<HTMLElement>) => void;
  "aria-describedby"?: string;
};

/** wait-for-hover window shared by all tooltips: moving between tooltipped items shows the next one immediately */
let lastHiddenAt = 0;
const WARM_MS = 400;

export function Tooltip({ content, children, side = "top", delay = 500, kbd }: TooltipProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const id = useStableId("ui-tt");
  const child = Children.only(children);

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const show = () => {
    clear();
    const warm = Date.now() - lastHiddenAt < WARM_MS;
    if (warm || delay <= 0) setOpen(true);
    else timer.current = setTimeout(() => setOpen(true), delay);
  };
  const hide = () => {
    clear();
    setOpen((o) => {
      if (o) lastHiddenAt = Date.now();
      return false;
    });
  };

  useEffect(() => clear, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    const onScroll = () => hide();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!isValidElement(child)) return <>{children}</>;
  const cp = child.props as ChildProps;
  const childRef = (child as unknown as { ref?: Ref<HTMLElement> }).ref;
  const hasContent = content !== null && content !== undefined && content !== "" && content !== false;

  const trigger = cloneElement(child as ReactElement<ChildProps & { ref?: Ref<HTMLElement> }>, {
    ref: mergeRefs(childRef, anchorRef),
    onMouseEnter: (e: MouseEvent<HTMLElement>) => {
      cp.onMouseEnter?.(e);
      if (hasContent) show();
    },
    onMouseLeave: (e: MouseEvent<HTMLElement>) => {
      cp.onMouseLeave?.(e);
      hide();
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      cp.onFocus?.(e);
      // only keyboard focus (focus-visible) shows the tooltip
      if (hasContent && e.currentTarget.matches(":focus-visible")) show();
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      cp.onBlur?.(e);
      hide();
    },
    onPointerDown: (e: MouseEvent<HTMLElement>) => {
      cp.onPointerDown?.(e);
      hide();
    },
    "aria-describedby": open ? [cp["aria-describedby"], id].filter(Boolean).join(" ") : cp["aria-describedby"],
  });

  return (
    <>
      {trigger}
      {open && hasContent && (
        <Layer zIndex="tooltip" returnFocus={false}>
          <TooltipBubble id={id} anchorRef={anchorRef} side={side} onLost={hide}>
            <span className="ui-tooltip-text">{content}</span>
            {kbd && <Kbd keys={kbd} />}
          </TooltipBubble>
        </Layer>
      )}
    </>
  );
}

function TooltipBubble({ id, anchorRef, side, children, onLost }: { id: string; anchorRef: { current: HTMLElement | null }; side: Side; children: ReactNode; onLost: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; side: Side } | null>(null);
  useLayoutEffect(() => {
    const a = anchorRef.current;
    const el = ref.current;
    if (!a || !el || !a.isConnected) {
      onLost();
      return;
    }
    const r = a.getBoundingClientRect();
    const size = { width: el.offsetWidth, height: el.offsetHeight };
    const p = computeTooltipPosition({ x: r.left, y: r.top, width: r.width, height: r.height }, size, { width: window.innerWidth, height: window.innerHeight }, side);
    setPos({ top: p.top, left: p.left, side: p.side });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [side]);
  return (
    <div
      ref={ref}
      id={id}
      role="tooltip"
      className={`ui-tooltip${pos ? ` ui-tooltip--${pos.side} is-placed` : ""}`}
      style={{ top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? "visible" : "hidden" }}
    >
      {children}
    </div>
  );
}
