import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

/**
 * Drag handle for a panel edge. `side` is where the resized panel sits relative to the handle:
 * "left" = the panel is to the left (sidebar; dragging right grows it), "right" = the panel is to
 * the right (inspector; dragging left grows it). Keyboard: ←/→ 8 px (Shift 32 px), Home/End = min/max.
 */
export function Resizer(p: { side: "left" | "right"; value: number; min: number; max: number; onChange: (px: number) => void; onCommit?: (px: number) => void; ariaLabel: string }): JSX.Element {
  const drag = useRef<{ startX: number; startValue: number; last: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const clamp = (v: number) => Math.round(Math.min(p.max, Math.max(p.min, v)));

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startValue: p.value, last: p.value };
    setDragging(true);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const next = clamp(d.startValue + (p.side === "left" ? dx : -dx));
    if (next !== d.last) {
      d.last = next;
      p.onChange(next);
    }
  };
  const end = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    p.onCommit?.(d.last);
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 32 : 8;
    const grow = p.side === "left" ? "ArrowRight" : "ArrowLeft";
    const shrink = p.side === "left" ? "ArrowLeft" : "ArrowRight";
    let next: number | null = null;
    if (e.key === grow) next = p.value + step;
    else if (e.key === shrink) next = p.value - step;
    else if (e.key === "Home") next = p.min;
    else if (e.key === "End") next = p.max;
    if (next === null) return;
    e.preventDefault();
    const v = clamp(next);
    p.onChange(v);
    p.onCommit?.(v);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={p.ariaLabel}
      aria-valuemin={p.min}
      aria-valuemax={p.max}
      aria-valuenow={Math.round(p.value)}
      tabIndex={0}
      className={`ui-resizer ui-resizer--${p.side}${dragging ? " is-dragging" : ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
    />
  );
}
