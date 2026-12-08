import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";

export interface ChipProps {
  children: ReactNode;
  icon?: IconName;
  tone?: "neutral" | "accent" | "info" | "warn" | "danger" | "ok";
  /** filled background (permission Full access) */
  solid?: boolean;
  size?: "xs" | "sm";
  onClick?: () => void;
  onRemove?: () => void;
  title?: string;
  caret?: boolean;
  className?: string;
}

export function Chip(p: ChipProps): JSX.Element {
  const size = p.size ?? "sm";
  const cls = ["ui-chip", `ui-chip--${size}`, `ui-tone-${p.tone ?? "neutral"}`, p.solid ? "ui-chip--solid" : "", p.onClick ? "ui-chip--action" : "", p.className ?? ""]
    .filter(Boolean)
    .join(" ");
  const iconSize = size === "xs" ? 12 : 14;
  const body = (
    <>
      {p.icon && <Icon name={p.icon} size={iconSize} />}
      <span className="ui-chip-label">{p.children}</span>
      {p.caret && <Icon name="chevron-down" size={12} className="ui-chip-caret" />}
    </>
  );
  return (
    <span className={cls} title={p.title}>
      {p.onClick ? (
        <button type="button" className="ui-chip-main" onClick={p.onClick}>
          {body}
        </button>
      ) : (
        <span className="ui-chip-main">{body}</span>
      )}
      {p.onRemove && (
        <button
          type="button"
          className="ui-chip-remove"
          aria-label={typeof p.children === "string" ? `Remove ${p.children}` : "Remove"}
          onClick={(e) => {
            e.stopPropagation();
            p.onRemove?.();
          }}
        >
          <Icon name="x" size={12} />
        </button>
      )}
    </span>
  );
}
