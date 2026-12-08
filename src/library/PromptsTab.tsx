// Library ▸ Prompts: search, tag filter, sort; Insert (into the active composer), Edit, New, Duplicate, import/export.
import { useEffect, useMemo, useState } from "react";
import type { PromptTemplate } from "../core/types";
import { relativeTime } from "../core/format";
import { useStore } from "../state/createStore";
import { deletePrompt, upsertPrompt } from "../state/library";
import { libraryStore } from "../state/stores";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton";
import { Menu, type MenuItem } from "../ui/Menu";
import { Select } from "../ui/Select";
import { VirtualList } from "../ui/VirtualList";
import { insertPrompt } from "./actions";
import { exportPrompts, parsePromptsImport } from "./io";
import { SearchField, TabHeader, chooseJsonFile, downloadJson, reportImport, undoToast } from "./parts";
import { PromptEditor, blankPrompt, duplicatePrompt } from "./PromptEditor";
import { collectTags, filterPrompts, normalizeShortcut, promptSummary, type PromptSort } from "./prompts";

interface EditorState {
  draft: PromptTemplate;
  isNew: boolean;
}

const VIRTUAL_THRESHOLD = 150;

export function PromptsTab({ itemId, clearItem }: { itemId?: string; clearItem: () => void }): JSX.Element {
  const map = useStore(libraryStore, (s) => s.prompts);
  const all = useMemo(() => Object.values(map), [map]);
  const tags = useMemo(() => collectTags(all), [all]);
  const [q, setQ] = useState("");
  const [tag, setTag] = useState<string | null>(null);
  const [sort, setSort] = useState<PromptSort>("recent");
  const [editor, setEditor] = useState<EditorState | null>(null);

  useEffect(() => {
    if (!itemId) return;
    if (itemId === "new") setEditor({ draft: blankPrompt(), isNew: true });
    else if (map[itemId]) setEditor({ draft: map[itemId], isNew: false });
    clearItem();
  }, [itemId, map, clearItem]);

  // a tag that no longer exists stops filtering
  useEffect(() => {
    if (tag && !tags.some((t) => t.tag.toLowerCase() === tag.toLowerCase())) setTag(null);
  }, [tag, tags]);

  const shown = useMemo(() => filterPrompts(all, { query: q, tag, sort }), [all, q, tag, sort]);

  const onImport = async () => {
    const f = await chooseJsonFile();
    if (!f) return;
    const r = parsePromptsImport(f.text);
    for (const p of r.items) upsertPrompt(p);
    reportImport("prompt", r.items.length, r.errors);
  };

  const remove = (p: PromptTemplate) => {
    deletePrompt(p.id);
    undoToast(`Deleted "${p.name}"`, () => upsertPrompt(p));
  };

  const menuFor = (p: PromptTemplate): MenuItem[] => [
    { id: "dup", label: "Duplicate", icon: "copy", onSelect: () => setEditor({ draft: duplicatePrompt(p), isNew: true }) },
    { id: "export", label: "Export JSON", icon: "download", onSelect: () => downloadJson(`prompt-${p.name.replace(/[^\w-]+/g, "-").toLowerCase()}`, exportPrompts([p])) },
    { id: "sep", type: "separator" },
    { id: "delete", label: "Delete", icon: "trash", danger: true, onSelect: () => remove(p) },
  ];

  const row = (p: PromptTemplate) => (
    <div key={p.id} id={`lb-prompt-${p.id}`} className="lb-row" role="listitem" aria-label={p.name}>
      <button type="button" className="lb-row-main" onClick={() => setEditor({ draft: p, isNew: false })} title="Edit">
        <span className="lb-row-title">
          {p.name}
          {p.shortcut && <code className="lb-row-short">/{normalizeShortcut(p.shortcut)}</code>}
        </span>
        <span className="lb-row-sub">{promptSummary(p)}</span>
        {(p.tags.length > 0 || p.useCount) && (
          <span className="lb-row-meta">
            {p.tags.map((t) => (
              <span key={t} className="lb-tag">
                #{t}
              </span>
            ))}
            {p.useCount ? <span className="lb-muted">Used {p.useCount.toLocaleString()}×{p.lastUsedAt ? ` · ${relativeTime(p.lastUsedAt)}` : ""}</span> : null}
          </span>
        )}
      </button>
      <div className="lb-row-actions">
        <Button size="sm" variant="secondary" icon="send" onClick={() => void insertPrompt(p.id)}>
          Insert
        </Button>
        <Menu items={menuFor(p)} placement="bottom-end" trigger={<IconButton icon="more-horizontal" label={`More actions for ${p.name}`} size="sm" />} />
      </div>
    </div>
  );

  return (
    <div className="lb-tab">
      <TabHeader
        title="Prompts"
        description={
          <>
            Reusable prompts with variables. Insert them here, with <code>/</code> in the composer, or from the palette.
          </>
        }
        actions={
          <>
            <Button size="sm" variant="ghost" icon="upload" onClick={() => void onImport()}>
              Import
            </Button>
            <Button size="sm" variant="ghost" icon="download" disabled={!all.length} onClick={() => downloadJson("routerchat-prompts", exportPrompts(sortByName(all)))}>
              Export
            </Button>
            {all.length > 0 && (
              <Button size="sm" variant="primary" icon="plus" onClick={() => setEditor({ draft: blankPrompt(), isNew: true })}>
                New prompt
              </Button>
            )}
          </>
        }
      />
      {all.length > 0 && (
        <>
          <div className="lb-toolbar">
            <SearchField value={q} onChange={setQ} placeholder="Search prompts" />
            <Select<PromptSort>
              size="sm"
              ariaLabel="Sort prompts"
              value={sort}
              onChange={setSort}
              options={[
                { value: "recent", label: "Recently used" },
                { value: "name", label: "Name" },
                { value: "used", label: "Most used" },
              ]}
            />
          </div>
          {tags.length > 0 && (
            <div className="lb-tagbar" role="group" aria-label="Filter by tag">
              <button type="button" className={`lb-tagfilter${!tag ? " is-on" : ""}`} aria-pressed={!tag} onClick={() => setTag(null)}>
                All
              </button>
              {tags.map((t) => {
                const on = tag?.toLowerCase() === t.tag.toLowerCase();
                return (
                  <button key={t.tag} type="button" className={`lb-tagfilter${on ? " is-on" : ""}`} aria-pressed={on} onClick={() => setTag(on ? null : t.tag)}>
                    #{t.tag} <span className="lb-tagcount">{t.count}</span>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
      {!all.length ? (
        <EmptyState
          icon="book"
          title="Save prompts you reuse"
          description={"Use {{variables}} for the parts that change; you fill them in when inserting."}
          actions={
            <Button variant="primary" icon="plus" onClick={() => setEditor({ draft: blankPrompt(), isNew: true })}>
              New prompt
            </Button>
          }
        />
      ) : !shown.length ? (
        <EmptyState icon="search" title="No prompts match" description={tag && !q ? `Nothing tagged #${tag}.` : `Nothing matches "${q}".`} compact />
      ) : shown.length > VIRTUAL_THRESHOLD ? (
        <VirtualList className="lb-rows lb-rows--virtual" items={shown} getKey={(p) => p.id} estimate={() => 72} render={(p) => row(p)} ariaLabel="Prompts" role="list" />
      ) : (
        <div className="lb-rows" role="list">
          {shown.map(row)}
        </div>
      )}
      {editor && <PromptEditor key={editor.draft.id} initial={editor.draft} isNew={editor.isNew} onClose={() => setEditor(null)} />}
    </div>
  );
}

function sortByName(list: PromptTemplate[]): PromptTemplate[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name));
}
