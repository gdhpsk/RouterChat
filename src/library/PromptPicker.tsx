// Slot "prompt-picker" (§4.6.5): search + recent templates; Enter or click calls onPick (the composer fills and
// marks the template used).
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../state/createStore";
import { libraryStore } from "../state/stores";
import { openLibrary } from "../state/ui";
import { Icon } from "../ui/icons";
import type { SlotProps } from "../ui/registry/slots";
import { filterPrompts, normalizeShortcut, promptSummary } from "./prompts";
import "./pickers.css";

const MAX_ROWS = 60;

export const PromptPicker = memo(function PromptPicker({ onPick }: SlotProps["prompt-picker"]): JSX.Element {
  const prompts = useStore(libraryStore, (s) => s.prompts);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const shown = useMemo(() => filterPrompts(Object.values(prompts), { query: q, sort: "recent" }).slice(0, MAX_ROWS), [prompts, q]);
  const total = Object.keys(prompts).length;

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    // focus the search field when the popover opens (after its own focus handling)
    const t = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!total) {
    return (
      <div className="lb-ppick-empty">
        <span>Save prompts you reuse, with {"{{variables}}"} you fill in when inserting.</span>
        <button type="button" className="lb-link" onClick={() => openLibrary("prompts", "new")}>
          New prompt
        </button>
      </div>
    );
  }

  const listId = "lb-ppick-list";
  return (
    <div className="lb-ppick">
      <div className="lb-ppick-search">
        <Icon name="search" size={14} />
        <input
          ref={inputRef}
          type="search"
          placeholder="Search prompts"
          aria-label="Search prompts"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown[active] ? `lb-ppick-${shown[active].id}` : undefined}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((i) => Math.min(shown.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              const t = shown[active];
              if (t) {
                e.preventDefault();
                onPick(t.id);
              }
            }
          }}
        />
      </div>
      <div ref={listRef} id={listId} className="lb-ppick-list" role="listbox" aria-label="Prompts">
        {shown.map((t, i) => (
          <div
            key={t.id}
            id={`lb-ppick-${t.id}`}
            data-index={i}
            role="option"
            aria-selected={i === active}
            className={`lb-ppick-row${i === active ? " is-active" : ""}`}
            onMouseMove={() => i !== active && setActive(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(t.id)}
          >
            <span className="lb-ppick-name">
              {t.name}
              {t.shortcut && <span className="lb-ppick-short">/{normalizeShortcut(t.shortcut)}</span>}
            </span>
            <span className="lb-ppick-desc">{promptSummary(t, 90)}</span>
          </div>
        ))}
        {!shown.length && <div className="lb-ppick-none">No prompt matches "{q.trim()}"</div>}
      </div>
    </div>
  );
});
