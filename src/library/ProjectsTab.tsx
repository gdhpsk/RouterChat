// Library ▸ Projects: cards with New chat in project, Edit (sheet incl. knowledge), Archive, Delete.
import { useEffect, useMemo, useState } from "react";
import type { Project } from "../core/types";
import { fmtTokens, shortModelName } from "../core/format";
import { useStore } from "../state/createStore";
import { deleteProject, upsertProject } from "../state/library";
import { convStore, libraryStore } from "../state/stores";
import { confirm } from "../state/ui";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton";
import { Menu, type MenuItem } from "../ui/Menu";
import { Switch } from "../ui/Switch";
import { toast } from "../ui/registry/toastStore";
import { chatCountsByProject, startChatInProject } from "./actions";
import { knowledgeTotals } from "./knowledge";
import { SearchField, TabHeader } from "./parts";
import { ProjectEditor } from "./ProjectEditor";

/** shallow-equal record of numbers (chat counts) */
function sameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
}

export function matchesProject(p: Project, q: string): boolean {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = `${p.name} ${p.instructions.slice(0, 400)} ${p.knowledge.map((k) => k.name).join(" ")}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

export function ProjectsTab({ itemId, clearItem }: { itemId?: string; clearItem: () => void }): JSX.Element {
  const map = useStore(libraryStore, (s) => s.projects);
  const counts = useStore(convStore, (s) => chatCountsByProject(s.byId), sameCounts);
  const [q, setQ] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<{ id: string | null; key: number } | null>(null);

  useEffect(() => {
    if (!itemId) return;
    if (itemId === "new") setEditing({ id: null, key: Date.now() });
    else if (map[itemId]) {
      if (map[itemId].archived) setShowArchived(true);
      setEditing({ id: itemId, key: Date.now() });
    }
    clearItem();
  }, [itemId, map, clearItem]);

  const all = useMemo(() => Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name)), [map]);
  const archivedCount = all.filter((p) => p.archived).length;
  const shown = all.filter((p) => (showArchived || !p.archived) && matchesProject(p, q));

  const setArchived = (p: Project, archived: boolean) => {
    const next: Project = { ...p, updatedAt: Date.now() };
    if (archived) next.archived = true;
    else delete next.archived;
    upsertProject(next);
    toast.show({ text: archived ? `Archived "${p.name}"` : `Restored "${p.name}"`, action: { label: "Undo", run: () => upsertProject(p) } });
  };

  const remove = async (p: Project) => {
    const chats = counts[p.id] ?? 0;
    const ok = await confirm({
      title: `Delete "${p.name}"?`,
      message: `Its ${p.knowledge.length ? "knowledge files and " : ""}project memory are deleted. ${chats ? `Its ${chats.toLocaleString()} chat${chats === 1 ? " stays" : "s stay"} in your history, outside any project.` : ""}`.trim(),
      confirmLabel: "Delete project",
      danger: true,
    });
    if (!ok) return;
    deleteProject(p.id);
    toast.show({ text: `Deleted "${p.name}"` });
  };

  const menuFor = (p: Project): MenuItem[] => [
    p.archived
      ? { id: "unarchive", label: "Restore from archive", icon: "archive", onSelect: () => setArchived(p, false) }
      : { id: "archive", label: "Archive", icon: "archive", onSelect: () => setArchived(p, true) },
    { id: "sep", type: "separator" },
    { id: "delete", label: "Delete…", icon: "trash", danger: true, onSelect: () => void remove(p) },
  ];

  return (
    <div className="lb-tab">
      <TabHeader
        title="Projects"
        description="Group chats with shared instructions and knowledge files."
        actions={
          all.length > 0 ? (
            <Button size="sm" variant="primary" icon="plus" onClick={() => setEditing({ id: null, key: Date.now() })}>
              New project
            </Button>
          ) : undefined
        }
      />
      {all.length > 0 && (
        <div className="lb-toolbar">
          <SearchField value={q} onChange={setQ} placeholder="Search projects" />
          {archivedCount > 0 && <Switch size="sm" checked={showArchived} onChange={setShowArchived} label={`Show archived (${archivedCount})`} />}
        </div>
      )}
      {!all.length ? (
        <EmptyState
          icon="folder"
          title="Group chats and files"
          description="A project gives its chats shared instructions, knowledge files and a default model."
          actions={
            <Button variant="primary" icon="plus" onClick={() => setEditing({ id: null, key: Date.now() })}>
              New project
            </Button>
          }
        />
      ) : !shown.length ? (
        <EmptyState icon="search" title="No projects match" description={q ? `Nothing matches "${q}".` : "All projects are archived."} compact />
      ) : (
        <div className="lb-cards" role="list">
          {shown.map((p) => {
            const t = knowledgeTotals(p.knowledge);
            const chats = counts[p.id] ?? 0;
            return (
              <article key={p.id} id={`lb-proj-${p.id}`} className={`lb-card${p.archived ? " is-archived" : ""}`} role="listitem" aria-label={p.name}>
                {p.color && <span className="lb-card-stripe" style={{ background: p.color }} aria-hidden="true" />}
                <div className="lb-card-top">
                  <span className="lb-card-emoji" aria-hidden="true">
                    {p.emoji || "📁"}
                  </span>
                  <div className="lb-card-titles">
                    <h3 className="lb-card-title">{p.name}</h3>
                    <div className="lb-card-meta">
                      {p.archived && <Badge>Archived</Badge>}
                      <span>
                        {chats.toLocaleString()} {chats === 1 ? "chat" : "chats"}
                      </span>
                      {p.knowledge.length > 0 && (
                        <span>
                          · {p.knowledge.length.toLocaleString()} {p.knowledge.length === 1 ? "file" : "files"} ({fmtTokens(t.tokens)} tokens)
                        </span>
                      )}
                      {p.defaultModel && (
                        <span className="lb-card-model" title={p.defaultModel}>
                          · {shortModelName(p.defaultModel)}
                        </span>
                      )}
                    </div>
                  </div>
                  <Menu items={menuFor(p)} placement="bottom-end" trigger={<IconButton icon="more-horizontal" label={`More actions for ${p.name}`} size="sm" />} />
                </div>
                {p.instructions.trim() && <p className="lb-card-desc">{p.instructions.trim()}</p>}
                <div className="lb-card-actions">
                  <Button size="sm" variant="secondary" icon="message" onClick={() => startChatInProject(p.id)}>
                    New chat in project
                  </Button>
                  <Button size="sm" variant="ghost" icon="edit" onClick={() => setEditing({ id: p.id, key: Date.now() })}>
                    Edit
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {editing && <ProjectEditor key={editing.key} projectId={editing.id} onClose={() => setEditing(null)} />}
    </div>
  );
}
