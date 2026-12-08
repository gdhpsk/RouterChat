import { forwardRef, useEffect, useState, type ButtonHTMLAttributes } from "react";
import { Icon, type IconName } from "./icons";
import { Kbd } from "./Kbd";
import { Spinner } from "./Spinner";

export type Size = "sm" | "md" | "lg";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  /** default "secondary" */
  variant?: "primary" | "secondary" | "ghost" | "danger" | "danger-solid";
  /** default "md" */
  size?: Size;
  icon?: IconName;
  iconRight?: IconName;
  loading?: boolean;
  /** shortcut hint shown as <Kbd> at the right */
  kbd?: string;
  type?: "button" | "submit";
  fullWidth?: boolean;
}

/** spinners only appear for actions that take longer than 300 ms (§2.15b) */
function useDelayedFlag(on: boolean, ms = 300): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) {
      setShown(false);
      return;
    }
    const t = setTimeout(() => setShown(true), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return shown;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", icon, iconRight, loading = false, kbd, type = "button", fullWidth, className, children, disabled, ...rest },
  ref,
) {
  const spin = useDelayedFlag(loading);
  const iconSize = size === "lg" ? 16 : 14;
  const cls = [
    "ui-btn",
    `ui-btn--${variant}`,
    `ui-btn--${size}`,
    fullWidth ? "ui-btn--full" : "",
    loading ? "is-loading" : "",
    !children ? "ui-btn--icon-only" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button ref={ref} type={type} className={cls} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {spin ? <Spinner size={iconSize} /> : icon ? <Icon name={icon} size={iconSize} /> : null}
      {children !== undefined && children !== null && children !== false && <span className="ui-btn-label">{children}</span>}
      {iconRight && <Icon name={iconRight} size={iconSize} />}
      {kbd && <Kbd keys={kbd} />}
    </button>
  );
});
