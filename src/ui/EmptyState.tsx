import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";

export function EmptyState(p: { icon?: IconName; title: string; description?: ReactNode; actions?: ReactNode; compact?: boolean }): JSX.Element {
  return (
    <div className={`ui-empty${p.compact ? " ui-empty--compact" : ""}`}>
      {p.icon && (
        <span className="ui-empty-icon">
          <Icon name={p.icon} size={p.compact ? 16 : 20} />
        </span>
      )}
      <div className="ui-empty-title">{p.title}</div>
      {p.description && <div className="ui-empty-desc">{p.description}</div>}
      {p.actions && <div className="ui-empty-actions">{p.actions}</div>}
    </div>
  );
}
