import { useRef, useState } from "react";
import { IconButton } from "./IconButton";
import { Kbd } from "./Kbd";
import { normalizeAccelerator } from "./registry/accelerator";

/**
 * Click to record a shortcut. While recording, every key goes to the recorder (`data-rc-keycapture`
 * keeps the keymap and layers out). Esc cancels; Backspace/Delete alone clears; Enter alone keeps
 * the current value. Bare modifier presses are ignored until a key arrives.
 */
export function KeyRecorder(p: { value: string | null; onChange: (accel: string | null) => void; onCancel?: () => void; autoRecord?: boolean; ariaLabel: string }): JSX.Element {
  const [recording, setRecording] = useState(!!p.autoRecord);
  const [preview, setPreview] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const stop = (cancelled = false) => {
    setRecording(false);
    setPreview(null);
    if (cancelled) p.onCancel?.();
  };

  return (
    <span className={`ui-keyrec${recording ? " is-recording" : ""}`}>
      <button
        ref={btnRef}
        type="button"
        className="ui-keyrec-btn"
        aria-label={`${p.ariaLabel}: ${p.value ?? "none"}. ${recording ? "Press the new shortcut, Esc to cancel" : "Click to change"}`}
        data-rc-keycapture={recording ? "" : undefined}
        onClick={() => (recording ? stop(true) : setRecording(true))}
        onBlur={() => { if (recording) stop(true); }}
        onKeyDown={(e) => {
          if (!recording) return;
          e.preventDefault();
          e.stopPropagation();
          const plain = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
          if (e.key === "Escape" && plain) {
            stop(true);
            return;
          }
          if ((e.key === "Backspace" || e.key === "Delete") && plain) {
            p.onChange(null);
            stop(false);
            return;
          }
          if (e.key === "Enter" && plain) {
            stop(true);
            return;
          }
          const accel = normalizeAccelerator(e.nativeEvent);
          if (!accel) {
            // modifiers only so far: show them as a hint
            const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Win"].filter(Boolean).join("+");
            setPreview(mods || null);
            return;
          }
          p.onChange(accel);
          stop(false);
        }}
      >
        {recording ? (
          <span className="ui-keyrec-prompt">{preview ? `${preview}+…` : "Press keys…"}</span>
        ) : p.value ? (
          <Kbd keys={p.value} />
        ) : (
          <span className="ui-keyrec-none">None</span>
        )}
      </button>
      {!recording && p.value && <IconButton icon="x" size="xs" label="Clear shortcut" onClick={() => p.onChange(null)} />}
    </span>
  );
}
