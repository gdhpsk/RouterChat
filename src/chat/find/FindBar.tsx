// Find bar (Ctrl+F, §2.4): searches the loaded path, "3 of 17", Enter / Shift+Enter (F3 / Shift+F3) move,
// Esc closes. The root carries `data-rc-find` and a close callback for the keymap's Esc rule (P09).
import { useEffect, useRef } from "react";
import { IconButton } from "../../ui";
import { stepHit } from "../model/findInPath";
import { closeFind, findStore, useFind } from "../state";

/** element property holding the close callback (P09's onEscape: `document.querySelector("[data-rc-find]")?.rcClose?.()`) */
export interface FindBarElement extends HTMLDivElement {
  rcClose?: () => void;
}

export function moveFind(dir: 1 | -1): void {
  findStore.set((s) => ({ ...s, index: stepHit(s.index, s.hits.length, dir) }));
}

export function FindBar(): JSX.Element | null {
  const open = useFind((s) => s.open);
  const query = useFind((s) => s.query);
  const count = useFind((s) => s.hits.length);
  const index = useFind((s) => s.index);
  const focusTick = useFind((s) => s.focusTick);
  const rootRef = useRef<FindBarElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [open, focusTick]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    el.rcClose = closeFind;
    const onClose = (e: Event) => {
      e.preventDefault();
      closeFind();
    };
    el.addEventListener("rc-find-close", onClose);
    el.addEventListener("rc:close", onClose);
    return () => {
      el.removeEventListener("rc-find-close", onClose);
      el.removeEventListener("rc:close", onClose);
      delete el.rcClose;
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="ch-find" ref={rootRef} data-rc-find="" role="search" aria-label="Find in chat">
      <input
        ref={inputRef}
        className="ch-find-input"
        type="search"
        placeholder="Find in chat"
        aria-label="Find in chat"
        value={query}
        spellCheck={false}
        onChange={(e) => findStore.set((s) => ({ ...s, query: e.target.value }))}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === "F3") {
            e.preventDefault();
            e.stopPropagation();
            moveFind(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            closeFind();
          }
        }}
      />
      <span className="ch-find-count" aria-live="polite">
        {query.trim() ? (count ? `${(index + 1).toLocaleString()} of ${count.toLocaleString()}` : "No results") : ""}
      </span>
      <IconButton icon="chevron-left" size="xs" label="Previous match" kbd="Shift+Enter" disabled={!count} onClick={() => moveFind(-1)} />
      <IconButton icon="chevron-right" size="xs" label="Next match" kbd="Enter" disabled={!count} onClick={() => moveFind(1)} />
      <IconButton icon="x" size="xs" label="Close" kbd="Esc" data-rc-find-close="" onClick={closeFind} />
    </div>
  );
}
