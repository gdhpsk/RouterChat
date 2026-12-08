import { Spinner } from "./Spinner";

export type Status = "running" | "needs-you" | "unread" | "error" | "ok" | "idle";

const DEFAULT_LABEL: Record<Status, string> = {
  running: "Running",
  "needs-you": "Needs you",
  unread: "Unread",
  error: "Error",
  ok: "Done",
  idle: "",
};

/** distinct shapes, not only colours: running ◐ (spinner), needs-you ◆, unread ●, error !, ok ✓, idle nothing */
export function StatusDot(p: { status: Status; label?: string }): JSX.Element {
  const label = p.label ?? DEFAULT_LABEL[p.status];
  const a11y = label ? { role: "img" as const, "aria-label": label, title: label } : { "aria-hidden": true as const };
  if (p.status === "running") {
    return (
      <span className="ui-status ui-status--running" {...a11y}>
        <Spinner size={12} />
      </span>
    );
  }
  return (
    <span className={`ui-status ui-status--${p.status}`} {...a11y}>
      {p.status === "needs-you" && <span className="ui-status-diamond" />}
      {p.status === "unread" && <span className="ui-status-circle" />}
      {p.status === "error" && <span className="ui-status-glyph">!</span>}
      {p.status === "ok" && (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
      )}
    </span>
  );
}
