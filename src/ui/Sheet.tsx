import { useEffect, useRef, type ReactNode } from "react";
import { useStableId } from "./hooks";
import { IconButton } from "./IconButton";
import { focusableIn, Layer } from "./registry/layers";

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  ariaLabel?: string;
  side?: "right" | "left";
  /** default --sheet-w */
  width?: number;
  children: ReactNode;
  footer?: ReactNode;
}

export function Sheet(p: SheetProps): JSX.Element | null {
  if (!p.open) return null;
  return (
    <Layer zIndex="sheet" trapFocus onEscape={p.onClose}>
      <SheetPanel {...p} />
    </Layer>
  );
}

function SheetPanel({ onClose, title, ariaLabel, side = "right", width, children, footer }: SheetProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useStableId("ui-sheet-t");
  const hasTitle = title !== undefined && title !== null && title !== "" && title !== false;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const body = el.querySelector<HTMLElement>(".ui-sheet-body");
    const first = focusableIn(body)[0];
    (first ?? el).focus({ preventScroll: true });
  }, []);
  return (
    <div className={`ui-sheet-wrap ui-sheet-wrap--${side}`}>
      <div className="ui-scrim" aria-hidden="true" onClick={onClose} />
      <div
        ref={ref}
        className={`ui-sheet ui-sheet--${side}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={hasTitle ? titleId : undefined}
        aria-label={!hasTitle ? ariaLabel : undefined}
        tabIndex={-1}
        style={width ? { width: `min(${width}px, 100vw)` } : undefined}
      >
        <header className="ui-sheet-head">
          <h2 className="ui-sheet-title" id={titleId}>
            {title}
          </h2>
          <IconButton icon="close" label="Close" size="sm" onClick={onClose} tooltipSide="bottom" />
        </header>
        <div className="ui-sheet-body">{children}</div>
        {footer && <footer className="ui-sheet-footer">{footer}</footer>}
      </div>
    </div>
  );
}
