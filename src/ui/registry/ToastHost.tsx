import { useSyncExternalStore } from "react";
import { Icon, type IconName } from "../icons";
import { Layer } from "./layers";
import { pauseToasts, toast, type ToastEntry } from "./toastStore";

const TONE_ICON: Record<NonNullable<ToastEntry["tone"]>, IconName | null> = {
  neutral: null,
  ok: "check",
  warn: "warning",
  danger: "error",
};

/** bottom-center, max 3, aria-live polite (mounted by P09's AppLayout) */
export function ToastHost(): JSX.Element {
  const list = useSyncExternalStore(toast.subscribe, toast.list, toast.list);
  return (
    <Layer zIndex="toast" returnFocus={false}>
      <div
        className="ui-toasts"
        role="region"
        aria-label="Notifications"
        aria-live="polite"
        aria-relevant="additions text"
        onMouseEnter={() => pauseToasts(true)}
        onMouseLeave={() => pauseToasts(false)}
        onFocus={() => pauseToasts(true)}
        onBlur={() => pauseToasts(false)}
      >
        {list.map((t) => {
          const icon = TONE_ICON[t.tone ?? "neutral"];
          return (
            <div key={t.id} className={`ui-toast ui-tone-${t.tone ?? "neutral"}`} role="status">
              {icon && <Icon name={icon} size={14} className="ui-toast-icon" />}
              <span className="ui-toast-text">{t.text}</span>
              {t.action && (
                <button
                  type="button"
                  className="ui-toast-action"
                  onClick={() => {
                    try {
                      t.action?.run();
                    } finally {
                      toast.dismiss(t.id);
                    }
                  }}
                >
                  {t.action.label}
                </button>
              )}
              <button type="button" className="ui-toast-close" aria-label="Dismiss" onClick={() => toast.dismiss(t.id)}>
                <Icon name="x" size={12} />
              </button>
            </div>
          );
        })}
      </div>
    </Layer>
  );
}
