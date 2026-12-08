import { forwardRef, type ButtonHTMLAttributes } from "react";
import { Icon, type IconName } from "./icons";
import { Tooltip } from "./Tooltip";

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "type"> {
  icon: IconName;
  /** required: aria-label and tooltip text */
  label: string;
  /** 22 / 28 / 32 px */
  size?: "xs" | "sm" | "md";
  variant?: "ghost" | "secondary" | "danger";
  active?: boolean;
  kbd?: string;
  badge?: "dot" | "warn" | "danger" | number;
  tooltipSide?: "top" | "bottom" | "left" | "right";
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, label, size = "sm", variant = "ghost", active, kbd, badge, tooltipSide = "top", className, ...rest },
  ref,
) {
  const iconSize = size === "xs" ? 14 : 16;
  const cls = ["ui-iconbtn", `ui-iconbtn--${size}`, `ui-iconbtn--${variant}`, active ? "is-active" : "", className ?? ""].filter(Boolean).join(" ");
  const badgeLabel = typeof badge === "number" ? ` (${badge.toLocaleString()})` : "";
  return (
    <Tooltip content={label} kbd={kbd} side={tooltipSide}>
      <button
        ref={ref}
        type="button"
        className={cls}
        aria-label={label + badgeLabel}
        aria-pressed={active === undefined ? undefined : active}
        {...rest}
      >
        <Icon name={icon} size={iconSize} />
        {badge !== undefined && badge !== 0 && (
          <span className={`ui-iconbtn-badge ui-iconbtn-badge--${typeof badge === "number" ? "count" : badge}`} aria-hidden="true">
            {typeof badge === "number" ? (badge > 99 ? "99+" : badge) : null}
          </span>
        )}
      </button>
    </Tooltip>
  );
});
