// Library ▸ Memory (S, O5): global and per-project facts; add, edit, delete; the enable switch.
import { useEffect, useMemo, useState } from "react";
import type { MemoryItem } from "../core/types";
import { relativeTime, uid } from "../core/format";
import { setActive, updateSettings } from "../state/actions";
import { useStore } from "../state/createStore";
import { deleteMemory, upsertMemory } from "../state/library";
import { convStore, libraryStore, settingsStore } from "../state/stores";
import { closePage } from "../state/ui";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { TextArea } from "../ui/TextArea";
import { SearchField, TabHeader, flashElement, undoToast } from "./parts";

const MAX_FACT = 2000;
type ScopeKey = "global" | `project:${string}`;

export function scopeKey(m: MemoryItem): ScopeKey {
  return m.scope === "global" ? "global" : `project:${m.scope.projectId}`;
}

function scopeFromKey(k: ScopeKey): MemoryItem["scope"] {
  return k === "global" ? "global" : { projectId: k.slice("project:".length) };
}

/** Groups memory by scope: global first, then projects by name; newest first inside a group. */
export function groupMemory(items: MemoryItem[], projectName: (id: string) => string | undefined): { key: ScopeKey; title: string; items: MemoryItem[] }[] {
  const groups = new Map<ScopeKey, MemoryItem[]>();
  for (const m of items) {
    const k = scopeKey(m);
    const g = groups.get(k);
    if (g) g.push(m);
    else groups.set(k, [m]);
  }
  const out = [...groups.entries()].map(([key, list]) => ({
    key,
    title: key === "global" ? "Everywhere" : (projectName(key.slice(8)) ?? "Deleted project"),
    items: list.sort((a, b) => b.updatedAt - a.updatedAt),
  }));
  return out.sort((a, b) => (a.key === "global" ? -1 : b.key === "global" ? 1 : a.title.localeCompare(b.title)));
}

export function MemoryTab({ itemId, clearItem }: { itemId?: string; clearItem: () => void }): JSX.Element {
  const memory = useStore(libraryStore, (s) => s.memory);
  const projects = useStore(libraryStore, (s) => s.projects);
  const enabled = useStore(settingsStore, (s) => s.memoryEnabled);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<"all" | ScopeKey>("all");
  const [newText, setNewText] = useState("");
  const [newScope, setNewScope] = useState<ScopeKey>("global");
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);

  useEffect(() => {
    if (!itemId) return;
    if (memory[itemId]) flashElement(`lb-mem-${itemId}`);
    clearItem();
  }, [itemId, memory, clearItem]);

  const projectOptions = useMemo(
    () =>
      Object.values(projects)
        .filter((p) => !p.archived)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((p) => ({ value: `project:${p.id}` as ScopeKey, label: `${p.emoji ? `${p.emoji} ` : ""}${p.name}` })),
    [projects],
  );
  const all = useMemo(() => Object.values(memory), [memory]);
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = all.filter((m) => (filter === "all" || scopeKey(m) === filter) && terms.every((t) => m.text.toLowerCase().includes(t)));
  const groups = groupMemory(filtered, (id) => projects[id]?.name);

  const add = () => {
    const text = newText.trim().slice(0, MAX_FACT);
    if (!text) return;
    const t = Date.now();
    upsertMemory({ id: uid(), text, scope: scopeFromKey(newScope), source: "user", createdAt: t, updatedAt: t });
    setNewText("");
  };

  const saveEdit = () => {
    if (!editing) return;
    const m = memory[editing.id];
    const text = editing.text.trim().slice(0, MAX_FACT);
    if (m && text && text !== m.text) upsertMemory({ ...m, text, updatedAt: Date.now() });
    setEditing(null);
  };

  const remove = (m: MemoryItem) => {
    deleteMemory(m.id);
    undoToast("Forgot that fact", () => upsertMemory(m));
  };

  const openChat = (convId: string) => {
    if (!convStore.get().byId[convId]) return;
    closePage();
    void setActive(convId);
  };

  return (
    <div className="lb-tab">
      <TabHeader
        title="Memory"
        description="Facts the model can use in every chat (or in one project). You and the model can add them; the model asks first unless the permission mode allows it."
        actions={<Switch checked={enabled} onChange={(v) => updateSettings({ memoryEnabled: v })} label={enabled ? "Memory on" : "Memory off"} />}
      />
      {!enabled && <p className="lb-note">Memory is off: facts are kept but not sent to models, and the model can't add new ones.</p>}
      <p className="lb-note lb-note--quiet">Incognito chats never read or write memory.</p>

      <form
        className={`lb-mem-add${enabled ? "" : " is-disabled"}`}
        onSubmit={(e) => {
          e.preventDefault();
          if (enabled) add();
        }}
      >
        <TextArea
          value={newText}
          rows={2}
          autoGrow
          maxHeight="20vh"
          maxLength={MAX_FACT}
          disabled={!enabled}
          placeholder={enabled ? "Add a fact, e.g. “I prefer metric units” or “Our API is written in Rust”" : "Turn Memory on to add facts"}
          aria-label="New fact"
          onChange={(e) => setNewText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (enabled) add();
            }
          }}
        />
        <div className="lb-mem-add-row">
          <Select<ScopeKey> size="sm" disabled={!enabled} ariaLabel="Where it applies" value={newScope} onChange={setNewScope} options={[{ value: "global", label: "Everywhere" }, ...projectOptions.map((o) => ({ ...o, group: "Projects" }))]} />
          <Button size="sm" variant="primary" icon="plus" type="submit" disabled={!enabled || !newText.trim()}>
            Remember
          </Button>
        </div>
      </form>

      {all.length > 0 && (
        <div className="lb-toolbar">
          <SearchField value={q} onChange={setQ} placeholder="Search memory" />
          <Select<"all" | ScopeKey>
            size="sm"
            ariaLabel="Show"
            value={filter}
            onChange={setFilter}
            options={[{ value: "all", label: "All scopes" }, { value: "global", label: "Everywhere" }, ...projectOptions.map((o) => ({ ...o, group: "Projects" }))]}
          />
        </div>
      )}

      {!all.length ? (
        <EmptyState icon="brain" title="RouterChat remembers nothing yet." description="Facts you or the model add appear here." />
      ) : !groups.length ? (
        <EmptyState icon="search" title="Nothing matches" compact />
      ) : (
        groups.map((g) => (
          <section key={g.key} className="lb-mem-group" aria-label={g.title}>
            <h3 className="lb-mem-title">
              {g.title} <span className="lb-tagcount">{g.items.length}</span>
            </h3>
            <ul className="lb-mem-list">
              {g.items.map((m) => {
                const conv = m.convId ? convStore.get().byId[m.convId] : undefined;
                const isEditing = editing?.id === m.id;
                return (
                  <li key={m.id} id={`lb-mem-${m.id}`} className="lb-mem">
                    {isEditing ? (
                      <div className="lb-mem-edit">
                        <TextArea
                          value={editing.text}
                          autoFocus
                          autoGrow
                          rows={2}
                          maxLength={MAX_FACT}
                          aria-label="Edit fact"
                          onChange={(e) => setEditing({ id: m.id, text: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              saveEdit();
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              e.stopPropagation();
                              setEditing(null);
                            }
                          }}
                        />
                        <div className="lb-inline-actions">
                          <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                            Cancel
                          </Button>
                          <Button size="sm" variant="primary" onClick={saveEdit} disabled={!editing.text.trim()}>
                            Save
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="lb-mem-body">
                          <p className="lb-mem-text">{m.text}</p>
                          <div className="lb-mem-meta">
                            <Badge tone={m.source === "model" ? "info" : "neutral"}>{m.source === "model" ? "Added by the model" : "Added by you"}</Badge>
                            <span>{relativeTime(m.updatedAt)}</span>
                            {conv && (
                              <button type="button" className="lb-link" onClick={() => openChat(conv.id)}>
                                {conv.title}
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="lb-row-actions">
                          <IconButton icon="edit" size="sm" label="Edit fact" onClick={() => setEditing({ id: m.id, text: m.text })} />
                          <IconButton icon="trash" size="sm" label="Forget this fact" onClick={() => remove(m)} />
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
