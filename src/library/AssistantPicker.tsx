// Slot "assistant-picker" (§4.6.5): a chip + menu (chat empty state) or an inline list (compact: composer + menu,
// Tune header). Selecting sets the conversation's assistant (and its model/params while the chat is empty).
import { memo, useMemo, useRef, useState } from "react";
import type { Assistant } from "../core/types";
import { useStore } from "../state/createStore";
import { convStore, libraryStore } from "../state/stores";
import { openLibrary } from "../state/ui";
import { Icon } from "../ui/icons";
import { Menu, type MenuItem } from "../ui/Menu";
import { useRovingFocus } from "../ui/hooks";
import type { SlotProps } from "../ui/registry/slots";
import { applyAssistantToConversation, listAssistants, startChatWithAssistant } from "./actions";
import "./pickers.css";

function useAssistants(): Assistant[] {
  const map = useStore(libraryStore, (s) => s.assistants);
  return useMemo(() => listAssistants(map), [map]);
}

function pick(convId: string | null, id: string | null): void {
  if (convId) applyAssistantToConversation(convId, id);
  else if (id) startChatWithAssistant(id);
}

export const AssistantPicker = memo(function AssistantPicker({ convId, compact, onPick }: SlotProps["assistant-picker"]): JSX.Element {
  const assistants = useAssistants();
  const currentId = useStore(convStore, (s) => (convId ? (s.byId[convId]?.assistantId ?? null) : null));
  const current = currentId ? assistants.find((a) => a.id === currentId) : undefined;
  const select = (id: string | null) => {
    pick(convId, id);
    onPick?.();
  };
  if (compact) return <AssistantList assistants={assistants} currentId={currentId} onPick={select} />;

  const items: MenuItem[] = [
    { id: "none", type: "radio", group: "assistant", label: "Default", hint: "No assistant", checked: !currentId, onSelect: () => select(null) },
    { id: "sep1", type: "separator" },
    ...assistants.map(
      (a): MenuItem => ({
        id: a.id,
        type: "radio",
        group: "assistant",
        label: `${a.emoji} ${a.name}`,
        hint: a.description,
        checked: a.id === currentId,
        onSelect: () => select(a.id),
      }),
    ),
    { id: "sep2", type: "separator" },
    { id: "browse", label: "Browse assistants…", icon: "book", onSelect: () => openLibrary("assistants") },
    { id: "new", label: "New assistant…", icon: "plus", onSelect: () => openLibrary("assistants", "new") },
  ];
  return (
    <Menu
      items={items}
      searchable
      width={320}
      trigger={
        <button type="button" className={`lb-pick-chip${current ? " is-set" : ""}`} title={current?.description || "Choose an assistant for this chat"}>
          {current ? (
            <span className="lb-pick-emoji" aria-hidden="true">
              {current.emoji}
            </span>
          ) : (
            <Icon name="bot" size={14} />
          )}
          <span className="lb-pick-label">Assistant: {current ? current.name : "Default"}</span>
          <Icon name="chevron-down" size={12} />
        </button>
      }
    />
  );
});

/** Inline list (used inside other packages' popovers). */
function AssistantList({ assistants, currentId, onPick }: { assistants: Assistant[]; currentId: string | null; onPick: (id: string | null) => void }): JSX.Element {
  const listRef = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState("");
  useRovingFocus(listRef, { selector: ".lb-alist-row" });
  const query = q.trim().toLowerCase();
  const shown = query ? assistants.filter((a) => `${a.name} ${a.description}`.toLowerCase().includes(query)) : assistants;
  return (
    <div className="lb-alist">
      {assistants.length > 8 && (
        <input
          className="lb-alist-search"
          type="search"
          placeholder="Search assistants"
          aria-label="Search assistants"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              listRef.current?.querySelector<HTMLElement>(".lb-alist-row")?.focus();
            }
          }}
        />
      )}
      <div ref={listRef} className="lb-alist-rows" role="listbox" aria-label="Assistants">
        {!query && (
          <button type="button" role="option" aria-selected={!currentId} className={`lb-alist-row${!currentId ? " is-current" : ""}`} onClick={() => onPick(null)}>
            <span className="lb-alist-emoji" aria-hidden="true">
              <Icon name="message" size={14} />
            </span>
            <span className="lb-alist-text">
              <span className="lb-alist-name">Default</span>
              <span className="lb-alist-desc">No assistant: your default model and instructions</span>
            </span>
            {!currentId && <Icon name="check" size={14} className="lb-alist-check" />}
          </button>
        )}
        {shown.map((a) => {
          const on = a.id === currentId;
          return (
            <button key={a.id} type="button" role="option" aria-selected={on} className={`lb-alist-row${on ? " is-current" : ""}`} onClick={() => onPick(a.id)} title={a.description}>
              <span className="lb-alist-emoji" aria-hidden="true">
                {a.emoji}
              </span>
              <span className="lb-alist-text">
                <span className="lb-alist-name">{a.name}</span>
                {a.description && <span className="lb-alist-desc">{a.description}</span>}
              </span>
              {on && <Icon name="check" size={14} className="lb-alist-check" />}
            </button>
          );
        })}
        {query && !shown.length && <div className="lb-alist-empty">No assistant matches "{q.trim()}"</div>}
      </div>
    </div>
  );
}
