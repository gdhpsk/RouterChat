// Sidebar (§2.3): mode switch with needs-you badges, Agents, New split button, search row, filter menu, grouped
// conversation list with stable ordering, bulk bar, footer. The icon rail (< 1024 px) lives in Rail.tsx.
import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import type { ConvMode, Conversation } from "../core/types";
import { fmtCost, relativeTime, shortModelName } from "../core/format";
import { useStore } from "../state/createStore";
import { useConvStatus, useConversation, useNeedsYouCounts, useSettings, useUi } from "../state/hooks";
import { selectSidebarGroups, type SidebarGroup } from "../state/selectors";
import { convStore, libraryStore, settingsStore, uiStore, type RunStoreState } from "../state/stores";
import { setActive } from "../state/actions";
import { openLibrary, setPalette, setSelection, setSidebar, setTagFilter } from "../state/ui";
import { upsertProject } from "../state/library";
import { Button, EmptyState, Icon, IconButton, Kbd, Menu, ContextMenu, Resizer, Segmented, StatusDot, VirtualList, useRovingFocus, type MenuItem } from "../ui";
import { effectiveKeys } from "../ui/registry/keymap";
import { buildChatMenu } from "./chatMenu";
import { openAgents } from "./commands";
import { useNeedsYouIds } from "./hooks";
import { SIDEBAR_MAX, SIDEBAR_MIN } from "./model/inspector";
import { recentWorkspaces } from "./model/newTarget";
import { branchLabel } from "./model/breadcrumb";
import { wsKey } from "./model/common";
import {
  applyOrder,
  canRecompute,
  flattenRows,
  rangeSelect,
  sameOrder,
  stabilizeOrder,
  toggleSelect,
  visibleConvOrder,
  VIRTUALIZE_ABOVE,
  type SidebarOrder,
} from "./model/sidebarOrder";
import {
  archiveConversations,
  deleteWithConfirm,
  locateWorkspace,
  moveToProject,
  newIncognitoChat,
  newInProject,
  newInView,
  newInWorkspace,
  newWithAssistant,
  openFolderFlow,
  removeWorkspace,
  renameConversation,
  revealFolder,
  switchView,
} from "./services";
import { patchShell, useShell } from "./store";
import { setSidebarVisibleOrder } from "./sidebarOrderState";
import { SidebarFooter } from "./SidebarFooter";

const EMPTY_RUNS: RunStoreState = { runs: {}, approvals: {}, queued: {} };
const DRAG_TYPE = "application/x-routerchat-convs";
const kbd = (id: string) => effectiveKeys(id)[0];

export const Sidebar = memo(function Sidebar(p: { overlay?: boolean; onNavigate?: () => void }) {
  const view = useUi((s) => s.view);
  const width = useUi((s) => s.sidebar.width);
  const counts = useNeedsYouCounts();
  const [w, setW] = useState(width);
  useEffect(() => setW(width), [width]);
  return (
    <aside className={`sh-sidebar${p.overlay ? " sh-sidebar--overlay" : ""}`} style={{ width: w }} aria-label="Sidebar">
      <div className="sh-side-top">
        <div className="sh-mode-row">
          <Segmented<ConvMode>
            ariaLabel="View"
            size="sm"
            fullWidth
            value={view}
            onChange={(v) => switchView(v)}
            options={[
              { value: "chat", label: "Chat", icon: "message", badge: counts.chat ? <NeedsBadge n={counts.chat} /> : undefined, title: "Chat (talk to a model)" },
              { value: "workspace", label: "Workspace", icon: "workspace", badge: counts.workspace ? <NeedsBadge n={counts.workspace} /> : undefined, title: "Workspace (an agent working in a folder)" },
            ]}
          />
          <IconButton icon="bot" label="Agents" kbd={kbd("app.agents")} size="sm" onClick={openAgents} />
        </div>
        <NewSplitButton view={view} onNavigate={p.onNavigate} />
        <div className="sh-search-row">
          <button type="button" className="sh-search" onClick={() => setPalette(true, "")}>
            <Icon name="search" size={14} />
            <span>Search</span>
            {kbd("app.palette") && <Kbd keys={kbd("app.palette") as string} />}
          </button>
          <FilterMenu />
        </div>
      </div>
      <BulkBar />
      <SidebarList view={view} onNavigate={p.onNavigate} />
      <SidebarFooter onNavigate={p.onNavigate} />
      {!p.overlay && (
        <Resizer side="left" value={w} min={SIDEBAR_MIN} max={SIDEBAR_MAX} onChange={setW} onCommit={(px) => setSidebar({ width: px })} ariaLabel="Resize sidebar" />
      )}
    </aside>
  );
});

function NeedsBadge({ n }: { n: number }) {
  return (
    <span className="sh-needs-badge" aria-label={`${n} need you`}>
      <span className="sh-diamond sh-diamond--sm" aria-hidden="true" />
      {n}
    </span>
  );
}

/* ───────────────────────── New split button */

function NewSplitButton({ view, onNavigate }: { view: ConvMode; onNavigate?: () => void }) {
  const [open, setOpen] = useState(false);
  const items = useMemo<MenuItem[]>(() => {
    if (!open) return [];
    if (view === "chat") {
      const lib = libraryStore.get();
      const projects = Object.values(lib.projects)
        .filter((x) => !x.archived)
        .sort((a, b) => a.name.localeCompare(b.name));
      const assistants = Object.values(lib.assistants).sort((a, b) => Number(!!b.builtIn) - Number(!!a.builtIn) || a.name.localeCompare(b.name));
      return [
        {
          id: "proj",
          type: "submenu",
          label: "New chat in project",
          icon: "folder",
          items: projects.length
            ? projects.map((x) => ({
                id: x.id,
                label: `${x.emoji ? `${x.emoji} ` : ""}${x.name}`,
                onSelect: () => {
                  newInProject(x.id);
                  onNavigate?.();
                },
              }))
            : [
                {
                  id: "none",
                  label: "New project…",
                  icon: "plus",
                  onSelect: () => {
                    patchShell({ projectEditor: { projectId: null } });
                    onNavigate?.();
                  },
                },
              ],
        },
        {
          id: "asst",
          type: "submenu",
          label: "New with assistant",
          icon: "bot",
          items: assistants.map((a) => ({
            id: a.id,
            label: `${a.emoji} ${a.name}`,
            hint: a.description,
            onSelect: () => {
              newWithAssistant(a.id);
              onNavigate?.();
            },
          })),
        },
        {
          id: "incog",
          label: "New incognito chat",
          icon: "eye-off",
          onSelect: () => {
            newIncognitoChat();
            onNavigate?.();
          },
        },
      ];
    }
    const recent = recentWorkspaces(settingsStore.get().workspaces);
    const out: MenuItem[] = [
      {
        id: "open",
        label: "Open folder…",
        icon: "folder-open",
        kbd: kbd("app.openFolder"),
        onSelect: () => {
          onNavigate?.();
          void openFolderFlow();
        },
      },
    ];
    if (recent.length) {
      out.push({ id: "sep", type: "separator" }, { id: "hdr", type: "header", label: "Recent folders" });
      for (const r of recent)
        out.push({
          id: `ws:${r.path}`,
          label: r.name,
          hint: r.path,
          icon: "folder",
          onSelect: () => {
            newInWorkspace(r.path);
            onNavigate?.();
          },
        });
    }
    return out;
  }, [open, view, onNavigate]);
  return (
    <div className="sh-new">
      <Button
        className="sh-new-main"
        icon="plus"
        kbd={kbd("app.newInView")}
        fullWidth
        onClick={() => {
          newInView();
          onNavigate?.();
        }}
      >
        {view === "chat" ? "New chat" : "New session"}
      </Button>
      <Menu
        items={items}
        open={open}
        onOpenChange={setOpen}
        placement="bottom-end"
        width={280}
        trigger={<IconButton className="sh-new-more" icon="chevron-down" label="More ways to start" size="md" variant="secondary" />}
      />
    </div>
  );
}

/* ───────────────────────── filter menu */

function FilterMenu() {
  const [open, setOpen] = useState(false);
  const tag = useUi((s) => s.tagFilter);
  const showArchived = useShell((s) => s.showArchived);
  const items = useMemo<MenuItem[]>(() => {
    if (!open) return [];
    const tags = new Set<string>();
    const byId = convStore.get().byId;
    for (const id in byId) for (const t of byId[id].tags ?? []) tags.add(t);
    const list: MenuItem[] = [
      { id: "h", type: "header", label: "Tags" },
      { id: "all", type: "radio", group: "tag", label: "All chats", checked: tag === null, onSelect: () => setTagFilter(null) },
    ];
    for (const t of [...tags].sort((a, b) => a.localeCompare(b))) {
      list.push({ id: `t:${t}`, type: "radio", group: "tag", label: t, icon: "tag", checked: tag?.toLowerCase() === t.toLowerCase(), onSelect: () => setTagFilter(t) });
    }
    if (!tags.size) list.push({ id: "none", label: "No tags yet", disabled: true });
    list.push({ id: "s", type: "separator" }, { id: "arch", type: "toggle", label: "Show archived", checked: showArchived, keepOpen: true, onSelect: () => patchShell((s) => ({ showArchived: !s.showArchived })) });
    return list;
  }, [open, tag, showArchived]);
  return (
    <Menu
      items={items}
      open={open}
      onOpenChange={setOpen}
      placement="bottom-end"
      width={220}
      trigger={<IconButton icon="filter" label={tag ? `Filter: ${tag}` : "Filter"} size="sm" active={!!tag || showArchived} />}
    />
  );
}

/* ───────────────────────── bulk bar */

function BulkBar() {
  const selection = useUi((s) => s.selection);
  const [open, setOpen] = useState(false);
  const items = useMemo<MenuItem[]>(() => {
    if (!open) return [];
    const projects = Object.values(libraryStore.get().projects).filter((x) => !x.archived);
    const list: MenuItem[] = projects.map((x) => ({ id: x.id, label: `${x.emoji ? `${x.emoji} ` : ""}${x.name}`, onSelect: () => moveToProject(selection, x.id) }));
    list.push({ id: "none", label: "Remove from project", onSelect: () => moveToProject(selection, null) });
    return list;
  }, [open, selection]);
  if (selection.length < 2) return null;
  return (
    <div className="sh-bulk" role="toolbar" aria-label="Selected chats">
      <span className="sh-bulk-count">{selection.length} selected</span>
      <Button size="sm" variant="ghost" icon="archive" onClick={() => archiveConversations(selection)}>
        Archive
      </Button>
      <Menu items={items} open={open} onOpenChange={setOpen} trigger={<Button size="sm" variant="ghost" iconRight="chevron-down">Move to project</Button>} />
      <Button size="sm" variant="ghost" icon="trash" onClick={() => void deleteWithConfirm(selection)}>
        Delete
      </Button>
      <IconButton icon="x" label="Clear selection" size="xs" onClick={() => setSelection([])} />
    </div>
  );
}

/* ───────────────────────── list */

type Row =
  | { type: "section"; key: string; label: string }
  | { type: "header"; key: string; group: SidebarGroup }
  | { type: "conv"; key: string; id: string; groupId: string }
  | { type: "empty"; key: string; kind: "projects" | "archived" | "group" };

function useRowHeight(): number {
  const density = useSettings((s) => s.density);
  return density === "compact" ? 27 : 32;
}

function SidebarList({ view, onNavigate }: { view: ConvMode; onNavigate?: () => void }) {
  const convs = useStore(convStore, (s) => s);
  const settings = useSettings((s) => s);
  const lib = useStore(libraryStore, (s) => s);
  const tag = useUi((s) => s.tagFilter);
  const activeId = useUi((s) => s.activeId);
  const selection = useUi((s) => s.selection);
  const showArchived = useShell((s) => s.showArchived);
  const collapsed = useShell((s) => s.collapsed);
  const epoch = useShell((s) => s.orderEpoch);
  const forceEpoch = useShell((s) => s.forceEpoch);
  const renamingId = useShell((s) => s.sidebarRename);
  const rowH = useRowHeight();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<string | null>(null);
  useRovingFocus(listRef, { selector: ".sh-row" });

  const live = useMemo(
    () => selectSidebarGroups(view, convs, settings, lib, EMPTY_RUNS, { showArchived, tag }),
    [view, convs, settings, lib, showArchived, tag],
  );

  // stable order (§2.3)
  const orderState = useRef<{ order: SidebarOrder | null; applied: number; view: ConvMode | null }>({ order: null, applied: -1, view: null });
  const st = orderState.current;
  const recompute =
    st.order === null ||
    st.view !== view ||
    canRecompute({ pending: st.applied !== epoch, hovered, focused, force: forceEpoch > st.applied });
  const nextOrder = stabilizeOrder(st.order, live, recompute);
  if (!st.order || !sameOrder(st.order, nextOrder)) st.order = nextOrder;
  if (recompute) {
    st.applied = epoch;
    st.view = view;
  }
  const groups = useMemo(() => applyOrder(live, st.order as SidebarOrder), [live, st.order]);
  const order = useMemo(() => visibleConvOrder(groups, collapsed), [groups, collapsed]);
  useEffect(() => {
    setSidebarVisibleOrder(order);
    return () => setSidebarVisibleOrder(null);
  }, [order]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    const projectGroups = groups.filter((g) => g.kind === "project");
    if (view === "chat") {
      out.push({ type: "section", key: "s:projects", label: "Projects" });
      if (!projectGroups.length && !tag) out.push({ type: "empty", key: "e:projects", kind: "projects" });
    }
    const flat = flattenRows(groups, collapsed);
    for (const r of flat) {
      if (r.type === "header") {
        out.push({ type: "header", key: r.key, group: r.group });
        if (r.group.kind === "archived" && !r.group.convIds.length && !collapsed[r.group.id]) out.push({ type: "empty", key: "e:archived", kind: "archived" });
      } else out.push({ type: "conv", key: r.key, id: r.id, groupId: r.groupId });
    }
    return out;
  }, [groups, collapsed, view, tag]);

  const onRowClick = useCallback(
    (e: MouseEvent, id: string) => {
      if (e.ctrlKey || e.metaKey) {
        const base = uiStore.get().selection.length ? uiStore.get().selection : activeId && activeId !== id ? [activeId] : [];
        setSelection(toggleSelect(base, id));
        anchorRef.current = id;
        return;
      }
      if (e.shiftKey) {
        setSelection(rangeSelect(order, anchorRef.current ?? activeId, id));
        return;
      }
      anchorRef.current = id;
      if (uiStore.get().selection.length) setSelection([]);
      void setActive(id);
      onNavigate?.();
    },
    [order, activeId, onNavigate],
  );

  const onRowKey = useCallback(
    (e: KeyboardEvent, id: string) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        void setActive(id);
        onNavigate?.();
      } else if (e.key === "Delete") {
        e.preventDefault();
        const sel = uiStore.get().selection;
        void deleteWithConfirm(sel.length && sel.includes(id) ? sel : [id]);
      }
    },
    [onNavigate],
  );

  const hasAny = groups.some((g) => g.convIds.length) || groups.some((g) => g.kind === "workspace" || g.kind === "project");
  const render = (r: Row) => {
    switch (r.type) {
      case "section":
        return <SectionHeader key={r.key} label={r.label} />;
      case "header":
        return <GroupHeader key={r.key} group={r.group} collapsed={!!collapsed[r.group.id]} />;
      case "empty":
        return <RowEmpty key={r.key} kind={r.kind} />;
      case "conv":
        return (
          <ConvRow
            key={r.key}
            id={r.id}
            active={r.id === activeId}
            selected={selection.includes(r.id)}
            renaming={renamingId === r.id}
            onClick={onRowClick}
            onKeyDown={onRowKey}
          />
        );
    }
  };

  return (
    <div
      className="sh-list"
      ref={listRef}
      role="list"
      aria-label={view === "chat" ? "Chats" : "Workspace sessions"}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
      style={{ ["--sh-row-h" as string]: `${rowH}px` }}
    >
      {!hasAny && <ListEmpty view={view} tag={tag} />}
      {rows.length > VIRTUALIZE_ABOVE ? (
        <VirtualList items={rows} getKey={(r) => r.key} render={(r) => render(r)} rowHeight={rowH} className="sh-vlist" ariaLabel="Conversations" />
      ) : (
        rows.map(render)
      )}
    </div>
  );
}

function SectionHeader({ label }: { label: string }) {
  return (
    <div className="sh-section" role="presentation">
      <span>{label}</span>
      <IconButton icon="plus" label="New project" size="xs" onClick={() => patchShell({ projectEditor: { projectId: null } })} />
    </div>
  );
}

function RowEmpty({ kind }: { kind: "projects" | "archived" | "group" }) {
  if (kind === "projects")
    return (
      <div className="sh-row-empty">
        Group chats and files ·{" "}
        <button type="button" className="sh-link" onClick={() => patchShell({ projectEditor: { projectId: null } })}>
          New project
        </button>
      </div>
    );
  if (kind === "archived") return <div className="sh-row-empty">Nothing archived</div>;
  return <div className="sh-row-empty">No sessions</div>;
}

function ListEmpty({ view, tag }: { view: ConvMode; tag: string | null }) {
  const workspaces = useSettings((s) => s.workspaces);
  if (tag)
    return (
      <EmptyState
        compact
        icon="tag"
        title={`No chats tagged "${tag}"`}
        actions={
          <Button size="sm" variant="ghost" onClick={() => setTagFilter(null)}>
            Clear filter
          </Button>
        }
      />
    );
  if (view === "chat")
    return (
      <EmptyState
        compact
        icon="message"
        title="No chats yet"
        actions={
          <Button size="sm" icon="plus" kbd={kbd("app.newInView")} onClick={() => newInView()}>
            Start a chat
          </Button>
        }
      />
    );
  const recent = recentWorkspaces(workspaces);
  return (
    <EmptyState
      compact
      icon="folder-open"
      title="Open a folder to let an agent work in it"
      actions={
        <div className="sh-empty-actions">
          <Button size="sm" icon="folder-open" kbd={kbd("app.openFolder")} onClick={() => void openFolderFlow()}>
            Open folder…
          </Button>
          {recent.map((r) => (
            <button key={r.path} type="button" className="sh-link" title={r.path} onClick={() => newInWorkspace(r.path)}>
              {r.name}
            </button>
          ))}
        </div>
      }
    />
  );
}

/* ───────────────────────── group header */

function GroupHeader({ group, collapsed }: { group: SidebarGroup; collapsed: boolean }) {
  const toggle = () => patchShell((s) => ({ collapsed: { ...s.collapsed, [group.id]: !s.collapsed[group.id] } }));
  if (group.kind === "workspace") return <WorkspaceHeader group={group} collapsed={collapsed} onToggle={toggle} />;
  if (group.kind === "project") return <ProjectHeader group={group} collapsed={collapsed} onToggle={toggle} />;
  if (!group.collapsible)
    return (
      <div className="sh-group-label" role="presentation">
        {group.title}
      </div>
    );
  return (
    <div className="sh-group">
      <button type="button" className="sh-group-btn" aria-expanded={!collapsed} onClick={toggle}>
        <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
        <span className="sh-ellipsis">{group.title}</span>
        <span className="sh-count">{group.convIds.length}</span>
      </button>
    </div>
  );
}

function useGroupNeeds(ids: string[]): number {
  const needs = useNeedsYouIds();
  return useMemo(() => {
    const set = new Set(needs);
    return ids.reduce((n, id) => n + (set.has(id) ? 1 : 0), 0);
  }, [needs, ids]);
}

function WorkspaceHeader({ group, collapsed, onToggle }: { group: SidebarGroup; collapsed: boolean; onToggle: () => void }) {
  const path = group.workspacePath;
  const k = wsKey(path);
  const git = useShell((s) => (path ? s.git[k] : undefined));
  const missing = useShell((s) => (path ? s.folders[k] === false : false));
  const needs = useGroupNeeds(group.convIds);
  const [open, setOpen] = useState(false);
  const items = useMemo<MenuItem[]>(() => {
    if (!open || !path) return [];
    const list: MenuItem[] = [
      { id: "new", label: "New session", icon: "plus", disabled: missing, onSelect: () => newInWorkspace(path) },
      { id: "reveal", label: "Open in Explorer", icon: "external", disabled: missing, onSelect: () => void revealFolder(path) },
      { id: "settings", label: "Workspace settings…", icon: "settings", onSelect: () => patchShell({ workspaceSettings: path }) },
    ];
    if (missing) list.push({ id: "locate", label: "Locate…", icon: "folder-open", onSelect: () => void locateWorkspace(path) });
    list.push({ id: "sep", type: "separator" }, { id: "remove", label: "Remove from list", icon: "x", onSelect: () => void removeWorkspace(path) });
    return list;
  }, [open, path, missing]);
  const label = branchLabel(git ?? null);
  return (
    <div className="sh-group sh-group--ws" title={path}>
      <button type="button" className="sh-group-btn" aria-expanded={!collapsed} onClick={onToggle}>
        <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
        <span className="sh-ellipsis sh-group-name">{group.title}</span>
        {missing ? (
          <span className="sh-group-meta sh-warn">
            <Icon name="warning" size={12} /> Folder not found
          </span>
        ) : label ? (
          <span className="sh-group-meta">{label}</span>
        ) : null}
        {needs > 0 && <NeedsBadge n={needs} />}
      </button>
      {path && <Menu items={items} open={open} onOpenChange={setOpen} placement="bottom-end" width={220} trigger={<IconButton icon="more-horizontal" label={`${group.title} menu`} size="xs" className="sh-hover-btn" />} />}
    </div>
  );
}

function ProjectHeader({ group, collapsed, onToggle }: { group: SidebarGroup; collapsed: boolean; onToggle: () => void }) {
  const projectId = group.projectId as string;
  const needs = useGroupNeeds(group.convIds);
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  const items = useMemo<MenuItem[]>(() => {
    if (!open) return [];
    return [
      { id: "new", label: "New chat in project", icon: "plus", onSelect: () => newInProject(projectId) },
      { id: "edit", label: "Edit project…", icon: "edit", onSelect: () => patchShell({ projectEditor: { projectId } }) },
      {
        id: "lib",
        label: "Open in Library",
        icon: "book",
        onSelect: () => openLibrary("projects", projectId),
      },
      { id: "sep", type: "separator" },
      {
        id: "archive",
        label: "Archive project",
        icon: "archive",
        onSelect: () => {
          const pr = libraryStore.get().projects[projectId];
          if (pr) upsertProject({ ...pr, archived: true, updatedAt: Date.now() });
        },
      },
    ];
  }, [open, projectId]);
  const onDragOver = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setOver(true);
  };
  const onDrop = (e: DragEvent) => {
    setOver(false);
    const raw = e.dataTransfer.getData(DRAG_TYPE);
    if (!raw) return;
    e.preventDefault();
    try {
      const ids = JSON.parse(raw) as string[];
      if (Array.isArray(ids)) moveToProject(ids, projectId);
    } catch {
      /* foreign payload */
    }
  };
  return (
    <div className={`sh-group sh-group--project${over ? " is-drop" : ""}`} onDragOver={onDragOver} onDragLeave={() => setOver(false)} onDrop={onDrop}>
      <button type="button" className="sh-group-btn" aria-expanded={!collapsed} onClick={onToggle}>
        <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={12} />
        <span className="sh-ellipsis sh-group-name">{group.title}</span>
        {needs > 0 && <NeedsBadge n={needs} />}
        <span className="sh-count">{group.convIds.length || ""}</span>
      </button>
      <Menu items={items} open={open} onOpenChange={setOpen} placement="bottom-end" width={220} trigger={<IconButton icon="more-horizontal" label={`${group.title} menu`} size="xs" className="sh-hover-btn" />} />
    </div>
  );
}

/* ───────────────────────── conversation row */

function rowTooltip(c: Conversation): string {
  const parts = [c.title || "New chat", `${c.mode === "workspace" ? "Workspace" : "Chat"} · ${shortModelName(c.model)}`, `Updated ${relativeTime(c.updatedAt)}`];
  const cost = fmtCost(c.totalCost);
  if (cost) parts.push(`Cost ${cost}`);
  if (c.tags?.length) parts.push(`Tags: ${c.tags.join(", ")}`);
  return parts.join("\n");
}

interface ConvRowProps {
  id: string;
  active: boolean;
  selected: boolean;
  renaming: boolean;
  onClick: (e: MouseEvent, id: string) => void;
  onKeyDown: (e: KeyboardEvent, id: string) => void;
}

const ConvRow = memo(function ConvRow({ id, active, selected, renaming, onClick, onKeyDown }: ConvRowProps) {
  const c = useConversation(id);
  const status = useConvStatus(id);
  const [menuOpen, setMenuOpen] = useState(false);
  const handlers = useMemo(
    () => ({
      onRename: () => patchShell({ sidebarRename: id }),
      onTags: () => {
        void setActive(id);
        patchShell({ tagsOpen: true });
      },
    }),
    [id],
  );
  const items = useMemo(() => (menuOpen ? buildChatMenu(id, handlers) : []), [menuOpen, id, handlers]);
  if (!c) return null;
  const onDragStart = (e: DragEvent) => {
    const sel = uiStore.get().selection;
    const ids = sel.includes(id) ? sel : [id];
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
    e.dataTransfer.effectAllowed = "move";
  };
  return (
    <ContextMenu items={() => buildChatMenu(id, handlers)}>
      <div
        className={`sh-row${active ? " is-active" : ""}${selected ? " is-selected" : ""}${c.archived ? " is-archived" : ""}`}
        role="listitem"
        tabIndex={-1}
        data-conv-id={id}
        aria-current={active ? "true" : undefined}
        title={renaming ? undefined : rowTooltip(c)}
        draggable={!renaming && c.mode === "chat"}
        onDragStart={onDragStart}
        onClick={(e) => !renaming && onClick(e, id)}
        onKeyDown={(e) => {
          if (renaming || e.target !== e.currentTarget) return;
          onKeyDown(e, id);
        }}
      >
        {c.incognito && <Icon name="eye-off" size={14} className="sh-row-lead" title="Incognito" />}
        {renaming ? <RowRename conv={c} /> : <span className="sh-row-title sh-ellipsis">{c.title || "New chat"}</span>}
        {!renaming && (
          <span className="sh-row-end">
            <span className="sh-row-status">{status !== "idle" && <StatusDot status={status} />}</span>
            <Menu
              items={items}
              open={menuOpen}
              onOpenChange={setMenuOpen}
              placement="bottom-end"
              width={260}
              trigger={
                <IconButton
                  icon="more-horizontal"
                  label="Chat menu"
                  size="xs"
                  className="sh-hover-btn"
                  tabIndex={-1}
                  onClick={(e) => e.stopPropagation()}
                />
              }
            />
          </span>
        )}
      </div>
    </ContextMenu>
  );
});

function RowRename({ conv }: { conv: Conversation }) {
  const [draft, setDraft] = useState(conv.title);
  const done = (save: boolean) => {
    if (save) renameConversation(conv.id, draft);
    patchShell({ sidebarRename: null });
  };
  return (
    <input
      className="sh-rename-input sh-rename-input--row"
      aria-label="Chat title"
      autoFocus
      value={draft}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => done(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          done(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          done(false);
        }
      }}
    />
  );
}
