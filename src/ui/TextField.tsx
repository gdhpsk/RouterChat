import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";
import type { Size } from "./Button";
import { Icon, type IconName } from "./icons";

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: Size;
  icon?: IconName;
  /** right-side adornment */
  suffix?: ReactNode;
  invalid?: boolean;
  monospace?: boolean;
}

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
  { size = "md", icon, suffix, invalid, monospace, className, disabled, ...rest },
  ref,
) {
  const cls = ["ui-field", `ui-field--${size}`, invalid ? "is-invalid" : "", disabled ? "is-disabled" : "", monospace ? "ui-mono" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");
  return (
    <span className={cls}>
      {icon && <Icon name={icon} size={14} className="ui-field-icon" />}
      <input ref={ref} className="ui-field-input" disabled={disabled} aria-invalid={invalid || undefined} {...rest} />
      {suffix && <span className="ui-field-suffix">{suffix}</span>}
    </span>
  );
});
