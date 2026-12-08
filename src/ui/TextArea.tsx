import { forwardRef, useLayoutEffect, useRef, type TextareaHTMLAttributes } from "react";
import { mergeRefs } from "./hooks";

export interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  autoGrow?: boolean;
  /** CSS length, e.g. "40vh" or "320px" */
  maxHeight?: string;
  monospace?: boolean;
  invalid?: boolean;
}

const supportsFieldSizing = (): boolean => typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(function TextArea(
  { autoGrow, maxHeight, monospace, invalid, className, style, ...rest },
  ref,
) {
  const inner = useRef<HTMLTextAreaElement>(null);
  // JS fallback for engines without `field-sizing: content`
  useLayoutEffect(() => {
    if (!autoGrow || supportsFieldSizing()) return;
    const el = inner.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  });
  const cls = ["ui-textarea", autoGrow ? "ui-textarea--grow" : "", invalid ? "is-invalid" : "", monospace ? "ui-mono" : "", className ?? ""].filter(Boolean).join(" ");
  return <textarea ref={mergeRefs(ref, inner)} className={cls} aria-invalid={invalid || undefined} style={{ maxHeight, ...style }} {...rest} />;
});
