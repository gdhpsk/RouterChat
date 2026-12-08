// Library ▸ Assistants: built-ins and custom assistants, New chat with…, edit, duplicate, import/export JSON.
import { useEffect, useMemo, useState } from "react";
import type { Assistant } from "../core/types";
import { shortModelName } from "../core/format";
import { BUILTIN_ASSISTANTS } from "../state/builtins";
import { useStore } from "../state/createStore";
import { deleteAssistant, upsertAssistant } from "../state/library";
import { libraryStore } from "../state/stores";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton";
import { Menu, type MenuItem } from "../ui/Menu";
import { Segmented } from "../ui/Segmented";
import { listAssistants, startChatWithAssistant } from "./actions";
import { AssistantEditor, blankAssistant, duplicateAssistant } from "./AssistantEditor";
import { exportAssistants, parseAssistantsImport } from "./io";
import { SearchField, TabHeader, chooseJsonFile, downloadJson, flashElement, reportImport, undoToast } from "./parts";

type Filter = "all" | "builtin" | "mine";
const BUILTIN_IDS = new Set(BUILTIN_ASSISTANTS.map((a) => a.id));

interface EditorState {
  draft: Assistant;
  isNew: boolean;
}

function isEditedBuiltin(a: Assistant): boolean {
  if (!BUILTIN_IDS.has(a.id)) return false;
  const orig = BUILTIN_ASSISTANTS.find((b) => b.id === a.id);
  return !!orig && orig !== a && a.updatedAt > 0;
}

export function matchesAssistant(a: Assistant, q: string): boolean {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = `${a.name} ${a.description} ${a.model ?? ""} ${a.instructions.slice(0, 400)}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

export function AssistantsTab({ itemId, clearItem }: { itemId?: string; clearItem: () => void }): JSX.Element {
  const map = useStore(libraryStore, (s) => s.assistants);
  const all = useMemo(() => listAssistants(map), [map]);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [editor, setEditor] = useState<EditorState | null>(null);

  // deep links: "new", or an assistant id (custom → editor, built-in → highlight)
  useEffect(() => {
    if (!itemId) return;
    if (itemId === "new") setEditor({ draft: blankAssistant(), isNew: true });
    else {
      const a = all.find((x) => x.id === itemId);
      if (a && !a.builtIn) setEditor({ draft: a, isNew: false });
      else if (a) flashElement(`lb-asst-${a.id}`);
    }
    clearItem();
  }, [itemId, all, clearItem]);

  const shown = all.filter((a) => (filter === "builtin" ? a.builtIn : filter === "mine" ? !a.builtIn : true) && matchesAssistant(a, q));
  const custom = all.filter((a) => !a.builtIn);

  const onImport = async () => {
    const f = await chooseJsonFile();
    if (!f) return;
    const r = parseAssistantsImport(f.text);
    for (const a of r.items) upsertAssistant(a);
    reportImport("assistant", r.items.length, r.errors);
  };

  const remove = (a: Assistant) => {
    deleteAssistant(a.id);
    undoToast(`Deleted "${a.name}"`, () => upsertAssistant(a));
  };

  const menuFor = (a: Assistant): MenuItem[] => {
    const items: MenuItem[] = [
      { id: "dup", label: a.builtIn ? "Duplicate to edit" : "Duplicate", icon: "copy", onSelect: () => setEditor({ draft: duplicateAssistant(a), isNew: true }) },
      { id: "export", label: "Export JSON", icon: "download", onSelect: () => downloadJson(`assistant-${a.name.replace(/[^\w-]+/g, "-").toLowerCase()}`, exportAssistants([a])) },
    ];
    if (isEditedBuiltin(a)) {
      items.push({ id: "sep", type: "separator" }, { id: "reset", label: "Reset to original", icon: "undo", onSelect: () => deleteAssistant(a.id) });
    } else if (!a.builtIn) {
      items.push({ id: "sep", type: "separator" }, { id: "delete", label: "Delete", icon: "trash", danger: true, onSelect: () => remove(a) });
    }
    return items;
  };

  return (
    <div className="lb-tab">
      <TabHeader
        title="Assistants"
        description="Assistants bundle a model, instructions and tools. Start a chat with one, or pick one from the composer."
        actions={
          <>
            <Button size="sm" variant="ghost" icon="upload" onClick={() => void onImport()}>
              Import
            </Button>
            <Button size="sm" variant="ghost" icon="download" disabled={!custom.length} title={custom.length ? "Export your assistants as JSON" : "No custom assistants yet"} onClick={() => downloadJson("routerchat-assistants", exportAssistants(custom))}>
              Export
            </Button>
            <Button size="sm" variant="primary" icon="plus" onClick={() => setEditor({ draft: blankAssistant(), isNew: true })}>
              New assistant
            </Button>
          </>
        }
      />
      <div className="lb-toolbar">
        <SearchField value={q} onChange={setQ} placeholder="Search assistants" />
        <Segmented<Filter>
          size="sm"
          ariaLabel="Show"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: "All" },
            { value: "builtin", label: "Built-in" },
            { value: "mine", label: `Mine${custom.length ? ` (${custom.length})` : ""}` },
          ]}
        />
      </div>
      {filter === "mine" && !custom.length && !q ? (
        <EmptyState
          icon="bot"
          title="Assistants bundle a model, instructions and tools"
          description="Create your own, or duplicate a built-in one to change it."
          actions={
            <Button variant="primary" icon="plus" onClick={() => setEditor({ draft: blankAssistant(), isNew: true })}>
              New assistant
            </Button>
          }
        />
      ) : shown.length ? (
        <div className="lb-cards" role="list">
          {shown.map((a) => (
            <article key={a.id} id={`lb-asst-${a.id}`} className="lb-card" role="listitem" aria-label={a.name}>
              <div className="lb-card-top">
                <span className="lb-card-emoji" aria-hidden="true">
                  {a.emoji}
                </span>
                <div className="lb-card-titles">
                  <h3 className="lb-card-title">{a.name}</h3>
                  <div className="lb-card-meta">
                    {a.builtIn && <Badge>Built-in</Badge>}
                    {a.model && <span className="lb-card-model" title={a.model}>{shortModelName(a.model)}</span>}
                    {a.tools?.web && <Badge tone="info">Web</Badge>}
                  </div>
                </div>
                <Menu items={menuFor(a)} placement="bottom-end" trigger={<IconButton icon="more-horizontal" label={`More actions for ${a.name}`} size="sm" />} />
              </div>
              {a.description && <p className="lb-card-desc">{a.description}</p>}
              <div className="lb-card-actions">
                <Button size="sm" variant="secondary" icon="message" onClick={() => startChatWithAssistant(a.id)}>
                  New chat
                </Button>
                {a.builtIn ? (
                  <Button size="sm" variant="ghost" icon="copy" onClick={() => setEditor({ draft: duplicateAssistant(a), isNew: true })}>
                    Duplicate to edit
                  </Button>
                ) : (
                  <Button size="sm" variant="ghost" icon="edit" onClick={() => setEditor({ draft: a, isNew: false })}>
                    Edit
                  </Button>
                )}
              </div>
            </article>
          ))}
        </div>
      ) : (
        <EmptyState icon="search" title="No assistants match" description={q ? `Nothing matches "${q}".` : undefined} compact />
      )}
      {editor && <AssistantEditor key={editor.draft.id} initial={editor.draft} isNew={editor.isNew} onClose={() => setEditor(null)} />}
    </div>
  );
}
