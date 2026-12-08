// Quick-ask hotkey recorder (§2.12): reads/writes settings.desktop.quickAskHotkey (the only source of the binding) and
// shows uiStore.desktop.quickAskError inline. Used by Settings ▸ General, Settings ▸ Keyboard and onboarding step 4.
import { updateSettings } from "../state/actions";
import { useSettings, useUi } from "../state/hooks";
import { Button } from "../ui/Button";
import { KeyRecorder } from "../ui/KeyRecorder";
import { QUICK_ASK_DEFAULT } from "../onboarding/logic";

/** "Shortcut in use by another app" for registration conflicts, else the raw error */
export function quickAskErrorText(error: string): string {
  return /in use|already|registered|conflict/i.test(error) ? "Shortcut in use by another app" : error;
}

export function QuickAskRecorder(): JSX.Element {
  const hotkey = useSettings((s) => s.desktop.quickAskHotkey);
  const error = useUi((s) => s.desktop.quickAskError);
  const set = (v: string | null) => updateSettings((s) => ({ ...s, desktop: { ...s.desktop, quickAskHotkey: v } }));
  return (
    <div className="st-stack-end">
      <span className="st-inline">
        <KeyRecorder value={hotkey} onChange={set} ariaLabel="Quick-ask hotkey" />
        {!hotkey && (
          <Button size="sm" variant="secondary" onClick={() => set(QUICK_ASK_DEFAULT)}>
            Use {QUICK_ASK_DEFAULT}
          </Button>
        )}
      </span>
      {hotkey && error && (
        <span className="st-field-error" role="alert">
          {quickAskErrorText(error)}
        </span>
      )}
    </div>
  );
}
