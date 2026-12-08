import { useEffect, useState } from "react";

const WIDTHS = ["92%", "78%", "86%", "64%", "71%", "88%"];

/** Placeholder rows; renders nothing for the first `delayMs` (default 300) so fast loads never flash. */
export function Skeleton(p: { rows?: number; height?: number; delayMs?: number }): JSX.Element | null {
  const delay = p.delayMs ?? 300;
  const [visible, setVisible] = useState(delay <= 0);
  useEffect(() => {
    if (delay <= 0) return;
    const t = setTimeout(() => setVisible(true), delay);
    return () => clearTimeout(t);
  }, [delay]);
  if (!visible) return null;
  const rows = Math.max(1, p.rows ?? 3);
  return (
    <div className="ui-skeleton" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="ui-skeleton-row" style={{ width: WIDTHS[i % WIDTHS.length], height: p.height }} />
      ))}
    </div>
  );
}
