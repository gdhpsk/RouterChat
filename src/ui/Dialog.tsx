import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "./Button";
import { useStableId } from "./hooks";
import { IconButton } from "./IconButton";
import { focusableIn, Layer } from "./registry/layers";
import { TextField } from "./TextField";

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  ariaLabel?: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  /** 420 / 560 / 720 / 960 px */
  size?: "sm" | "md" | "lg" | "xl";
  /** prevent closing on scrim click (default false) */
  modal?: boolean;
  initialFocusRef?: RefObject<HTMLElement>;
}

export function Dialog(p: DialogProps): JSX.Element | null {
  if (!p.open) return null;
  return (
    <Layer zIndex="dialog" trapFocus onEscape={p.onClose}>
      <DialogPanel {...p} />
    </Layer>
  );
}

function DialogPanel({ onClose, title, ariaLabel, description, children, footer, size = "md", modal = false, initialFocusRef }: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useStableId("ui-dlg-t");
  const descId = useStableId("ui-dlg-d");
  const hasTitle = title !== undefined && title !== null && title !== "" && title !== false;
  useEffect(() => {
    const target = initialFocusRef?.current;
    if (target) {
      target.focus({ preventScroll: true });
      return;
    }
    const panel = panelRef.current;
    if (!panel) return;
    // first focusable in the body, else in the footer, else the panel itself (skip the header close button)
    const body = panel.querySelector<HTMLElement>(".ui-dialog-body");
    const foot = panel.querySelector<HTMLElement>(".ui-dialog-footer");
    const first = focusableIn(body)[0] ?? focusableIn(foot)[0];
    (first ?? panel).focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="ui-dialog-wrap">
      <div className="ui-scrim" aria-hidden="true" onClick={modal ? undefined : onClose} />
      <div
        ref={panelRef}
        className={`ui-dialog ui-dialog--${size}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={hasTitle ? titleId : undefined}
        aria-label={!hasTitle ? ariaLabel : undefined}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
      >
        <header className="ui-dialog-head">
          <div className="ui-dialog-titles">
            <h2 className="ui-dialog-title" id={titleId}>
              {title}
            </h2>
            {description && (
              <div className="ui-dialog-desc" id={descId}>
                {description}
              </div>
            )}
          </div>
          <IconButton icon="close" label="Close" size="sm" onClick={onClose} tooltipSide="bottom" />
        </header>
        {children !== undefined && children !== null && <div className="ui-dialog-body">{children}</div>}
        {footer && <footer className="ui-dialog-footer">{footer}</footer>}
      </div>
    </div>
  );
}

export function ConfirmDialog(p: {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** user must type this text to enable the confirm button ("DELETE") */
  requireText?: string;
  onConfirm: () => void;
  onClose: () => void;
}): JSX.Element | null {
  const [typed, setTyped] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!p.open) setTyped("");
  }, [p.open]);
  const ok = !p.requireText || typed.trim() === p.requireText;
  const confirm = () => {
    if (!ok) return;
    p.onConfirm();
    p.onClose();
  };
  return (
    <Dialog
      open={p.open}
      onClose={p.onClose}
      title={p.title}
      size="sm"
      initialFocusRef={p.requireText ? inputRef : p.danger ? cancelRef : confirmRef}
      footer={
        <>
          <Button ref={cancelRef} variant="ghost" onClick={p.onClose}>
            Cancel
          </Button>
          <Button ref={confirmRef} variant={p.danger ? "danger-solid" : "primary"} disabled={!ok} onClick={confirm}>
            {p.confirmLabel}
          </Button>
        </>
      }
    >
      <div className="ui-confirm-msg">{p.message}</div>
      {p.requireText && (
        <label className="ui-confirm-require">
          <span>
            Type <strong>{p.requireText}</strong> to confirm
          </span>
          <TextField
            ref={inputRef}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                confirm();
              }
            }}
            aria-label={`Type ${p.requireText} to confirm`}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      )}
    </Dialog>
  );
}
