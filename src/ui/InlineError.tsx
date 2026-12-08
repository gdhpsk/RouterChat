import { useState } from "react";
import { Button } from "./Button";
import { Icon } from "./icons";

export function InlineError(p: { message: string; onRetry?: () => void; details?: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className="ui-inline-error" role="alert">
      <div className="ui-inline-error-row">
        <Icon name="error" size={14} className="ui-inline-error-icon" />
        <span className="ui-inline-error-msg">{p.message}</span>
        <span className="ui-inline-error-actions">
          {p.details && (
            <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
              {open ? "Hide details" : "Details"}
            </Button>
          )}
          {p.onRetry && (
            <Button size="sm" variant="secondary" icon="refresh" onClick={p.onRetry}>
              Retry
            </Button>
          )}
        </span>
      </div>
      {open && p.details && <pre className="ui-inline-error-details">{p.details}</pre>}
    </div>
  );
}
